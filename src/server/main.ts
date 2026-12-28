import { randomUUID } from "node:crypto";
import { writeCodeMapRefreshLog } from "./code-map-refresh-log.js";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { QuestBoardService } from "../application/quest-board-service.js";
import { CodeMapAutoRefreshCoordinator } from "./code-map-auto-refresh.js";
import { resolveQuestBoardCodeMapConfig } from "./code-map-config.js";
import { CodeMapInvestigationSyncService } from "../application/code-map-investigation-sync.js";
import { SourceStructureFlowSyncService } from "../application/source-structure-flow-sync.js";
import { SourceStructureChannelError } from "../application/source-structure-channel.js";
import { CodeMapAugmentationService } from "../application/code-map-augmentation.js";
import { CodeScopeBindingService } from "../application/code-scope-binding.js";
import { AgentFocusService } from "../application/agent-focus.js";
import { createStderrConcurrencyDiagnosticSink } from "../observability/concurrency-log.js";
import { SqliteQuestBoardRepository } from "../storage/sqlite/sqlite-quest-board-repository.js";
import { createConfiguredCodeMapRuntime, withManagedServiceCodeMapDefault } from "./code-map-config.js";
import { pinQuestBoardDaemonIdentity, QUESTBOARD_DAEMON_PROTOCOL } from "./daemon-identity.js";
import { createIsolatedCodeMapReadExecutor } from "./code-map-isolated-read.js";
import {
  createIsolatedCodeMapRefreshExecutor,
  resolveIsolatedRefreshIdleTimeoutMs,
  stopIsolatedCodeMapRefreshWorkers,
} from "./code-map-isolated-refresh.js";
import { startQuestBoardHttpRuntime } from "./runtime.js";
import { attachSupervisorChild, SupervisorRequestGate } from "./daemon-supervised-child.js";
import { rejectOrdinaryDaemonDuringUpdate, verifyExistingUpdateDatabase } from "./daemon-update-storage.js";
import { stopIsolatedCodeMapReadWorkers } from "./code-map-isolated-read.js";
import { resolveIsolatedReadIdleMs } from "./code-map-isolated-read.js";
import {
  parseManagedServiceHealthPort,
  resolveQuestBoardRuntimePaths,
  startManagedServiceHealthRuntime,
} from "./managed-service.js";

const managedServiceMode = process.argv.includes("--managed-service");
const supervised = process.argv.includes("--supervised");
if (supervised && (managedServiceMode || !process.connected || !process.send)) {
  throw new Error("Standalone supervisor IPC required; managed service has its own lifecycle owner");
}
const gate = supervised ? new SupervisorRequestGate() : undefined;
const runtimePaths = resolveQuestBoardRuntimePaths(process.env, process.cwd(), managedServiceMode || supervised);
if (supervised && !runtimePaths.pinnedIdentity) throw new Error("Supervisor requires an existing pinned daemon identity");
const databasePath = runtimePaths.databasePath;
if (supervised) verifyExistingUpdateDatabase(runtimePaths.pinnedIdentity!);
else rejectOrdinaryDaemonDuringUpdate(databasePath);
mkdirSync(dirname(databasePath), { recursive: true });

const repository = new SqliteQuestBoardRepository(databasePath);
const workspacePath = runtimePaths.workspacePath;
const canonicalDatabasePath = realpathSync.native(databasePath);
const daemonIdentity = pinQuestBoardDaemonIdentity({
  protocol: QUESTBOARD_DAEMON_PROTOCOL,
  databaseId: repository.databaseId,
  workspacePath,
  databasePath: canonicalDatabasePath,
});
const daemonGenerationId = randomUUID();
const service = new QuestBoardService(repository, undefined, undefined, createStderrConcurrencyDiagnosticSink());
service.setDiagnosticContext({ daemonGenerationId, databaseId: repository.databaseId });
const codeMapEnv = withManagedServiceCodeMapDefault(process.env, managedServiceMode);
const codeMapRuntime = createConfiguredCodeMapRuntime(codeMapEnv, repository);
codeMapRuntime.service?.setRefreshLogSink(writeCodeMapRefreshLog);
// The auto indexer is strictly opt-in until its live workload is verified.
// It never starts during ordinary development daemon launches by default.
const autoIndexConfig = codeMapRuntime.service && codeMapEnv.QUESTBOARD_CODE_MAP_AUTO_INDEX === "1"
  ? resolveQuestBoardCodeMapConfig(codeMapEnv) : null;
const autoCodeMap = autoIndexConfig && codeMapRuntime.service
  ? new CodeMapAutoRefreshCoordinator({
      config: autoIndexConfig,
      listProjects: () => repository.listProjects(),
      refresh: codeMapRuntime.service,
      onError: (projectId, code) =>
        console.warn("QuestBoard Code Map auto-index:", code, "project:", projectId),
    }) : undefined;
if (autoCodeMap) service.setProjectChangeListener(project => autoCodeMap.projectChanged(project));
// Heavy background refreshes run in a disposable process. Keep direct service
// APIs unchanged and allow an explicit opt-out during phased rollout.
if (codeMapRuntime.service && codeMapEnv.QUESTBOARD_CODE_MAP_ISOLATED_REFRESH !== "0") {
  codeMapRuntime.service.setIsolatedRefreshExecutor(
    createIsolatedCodeMapRefreshExecutor(codeMapEnv, {
      idleTimeoutMs: resolveIsolatedRefreshIdleTimeoutMs(codeMapEnv, 180_000),
    }),
  );
}
if (codeMapRuntime.service && codeMapEnv.QUESTBOARD_CODE_MAP_ISOLATED_READ !== "0") {
  // Bounded reads and server-owned P2 mutation preflights reuse one pinned
  // idle worker. Flow Apply still commits synchronously in SQLite, with an exact
  // persisted-snapshot revision fence before and after transactional writes.
  codeMapRuntime.service.setIsolatedReadExecutor(
    createIsolatedCodeMapReadExecutor(codeMapEnv, { idleTimeoutMs: resolveIsolatedReadIdleMs(codeMapEnv) }),
    { prewarmOnRefresh: true },
  );
}
const codeMapInvestigationSyncService = codeMapRuntime.service
  ? new CodeMapInvestigationSyncService(codeMapRuntime.service, repository)
  : undefined;
const sourceStructureFlowSyncService = codeMapRuntime.service
  ? new SourceStructureFlowSyncService(repository, {
      read(projectId) {
        const cached = codeMapRuntime.service!.getCached(projectId);
        const snapshotId = codeMapRuntime.service!.snapshotIdentity(projectId)?.snapshotId;
        if (!cached || !snapshotId) {
          throw new SourceStructureChannelError("source_structure_not_indexed",
            "An exact trusted Code Map snapshot is required for Source Structure sync");
        }
        return { graph: cached.graph, snapshotId };
      },
    })
  : undefined;
const codeMapAugmentationService = codeMapRuntime.service
  ? new CodeMapAugmentationService(codeMapRuntime.service, repository)
  : undefined;
const codeScopeBindingService = codeMapRuntime.service
  ? new CodeScopeBindingService(codeMapRuntime.service, repository, service)
  : undefined;
const agentFocusService = new AgentFocusService(
  repository,
  undefined,
  undefined,
  codeMapRuntime.service
    ? (projectId, codeNodeId) => {
        try {
          codeMapRuntime.service!.query(projectId, { operation: "get_node", nodeId: codeNodeId, limit: 1 });
          return true;
        } catch {
          return false;
        }
      }
    : undefined,
);
const tailnetMode = process.argv.includes("--tailnet") || process.env.QUESTBOARD_TAILNET === "1";
const httpRuntime = await startQuestBoardHttpRuntime(service, {
  tailnetMode,
  ...(process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN !== undefined
    ? { sourceStructureApplyLocalToken: process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN } : {}),
  ...(gate ? { requestGate: gate } : {}),
  daemonIdentity,
  ...(codeMapRuntime.service ? { codeMapService: codeMapRuntime.service } : {}),
  ...(codeMapInvestigationSyncService ? { codeMapInvestigationSyncService } : {}),
  ...(sourceStructureFlowSyncService ? { sourceStructureFlowSyncService } : {}),
  ...(codeMapAugmentationService ? { codeMapAugmentationService } : {}),
  ...(codeScopeBindingService ? { codeScopeBindingService } : {}),
  agentFocusService,
  codeMapAvailability: codeMapRuntime.availability,
  log: (message) => console.log(message),
});
// Headless Flow captures must use the real Web/API listener, not the separate
// managed-service health port (4318). This is a daemon-internal setting.
process.env.QUESTBOARD_FLOW_CAPTURE_URL =
  httpRuntime.host === "0.0.0.0" || httpRuntime.host === "::"
    ? `http://127.0.0.1:${httpRuntime.port}`
    : httpRuntime.url;
const managedHealthRuntime = managedServiceMode
  ? await startManagedServiceHealthRuntime(
      () => httpRuntime.server.listening,
      { port: parseManagedServiceHealthPort(process.env.QUESTBOARD_MANAGED_HEALTH_PORT) },
    )
  : null;
if (managedHealthRuntime) {
  console.log(`QuestBoard managed-service health listening on ${managedHealthRuntime.url}`);
}
// Watchers start only after the listeners are ready. Initial scans are async.
autoCodeMap?.start();
if (!supervised && codeMapRuntime.service?.isolatedReadsEnabled) {
  void codeMapRuntime.service.prewarmIsolatedRead(repository.listProjects().map(project => project.id)).catch(() => {});
}

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  autoCodeMap?.stop();
  gate?.close();
  try {
    if (managedHealthRuntime) await managedHealthRuntime.close();
  } finally {
    await httpRuntime.close();
    stopIsolatedCodeMapRefreshWorkers();
    stopIsolatedCodeMapReadWorkers();
    repository.close();
  }
}

if (gate) attachSupervisorChild(gate, daemonIdentity, httpRuntime.url,
  () => codeMapRuntime.service?.hasActiveRefresh() ?? false, shutdown);
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });