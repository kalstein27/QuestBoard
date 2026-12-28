import { isAbsolute, resolve } from "node:path";
import { realpathSync } from "node:fs";
import type { CodeIndexRequest } from "../application/code-intelligence.js";
import { normalizeCodeMapExcludedPaths } from "../application/code-map-path-scope.js";
import type { CodeMapIsolatedRefreshReceipt } from "../application/code-map-service.js";
import type { CodeMapManualRelationReader } from "../application/code-map-augmentation.js";
import type { QuestBoardRepository } from "../application/quest-board-repository.js";
import { FileSystemCodeMapSourceStateProvider } from "../adapters/code-intelligence/code-map-persistence.js";
import { DirtyManifestTracker } from "../adapters/code-intelligence/code-map-file-watcher.js";
import { stopPhpLexicalScopeDaemons } from "../adapters/code-intelligence/php-lexical-scopes.js";
import { createConfiguredCodeMapRuntime } from "./code-map-config.js";
import { isolatedWorkerDiagnostic } from "./code-map-isolated-env.js";
import { findCodeMapResourceError } from "../application/code-map-resource-error.js";
import { createCodeMapIndexObserver, type CodeMapIndexDiagnostics } from "../application/code-map-index-observability.js";

/**
 * Dedicated Code Map index process (single-use or --keep-alive resident).
 * No operational SQLite handle, network server, or Flow write APIs are created.
 * The full graph never crosses IPC. The child stages the durable envelope or
 * bucket delta; the parent checks trusted project identity before atomic publication.
 */
type Start =
  | { type: "start"; request: CodeIndexRequest; publicationToken: string }
  | { type: "shutdown" };
type Finish =
  | {
      type: "complete";
      receipt: CodeMapIsolatedRefreshReceipt;
      childMaxRssMiB: number;
      reusedExistingSnapshot?: boolean;
      retireWorker?: boolean;
    }
  | { type: "failed"; code: "index_failed"; message: string; resource?: unknown; diagnostics?: CodeMapIndexDiagnostics };

const keepAlive = process.argv.includes("--keep-alive");
const RETIRE_RSS_BYTES = 256 * 1024 * 1024;

function shouldEnableFileWatcher(env: NodeJS.ProcessEnv): boolean {
  const raw = env.QUESTBOARD_CODE_MAP_FILE_WATCHER?.trim();
  if (raw === "1") return true;
  if (raw === "0") return false;
  // Default enabled in resident refresh workers on Windows (real-time ReadDirectoryChangesW).
  return keepAlive && process.platform === "win32";
}

let busy = false;
let resident: {
  projectId: string;
  rootPath: string;
  excludedPaths: readonly string[];
  publicationToken: string;
  watcher: DirtyManifestTracker | undefined;
  runtime: ReturnType<typeof createConfiguredCodeMapRuntime>;
} | undefined;

function disposeResident(): void {
  try { resident?.watcher?.close(); } catch { /* ignore */ }
  try { stopPhpLexicalScopeDaemons(); } catch { /* ignore */ }
  resident = undefined;
}

function finish(message: Finish): void {
  if (!process.send) {
    disposeResident();
    process.exitCode = 1;
    return;
  }
  if (keepAlive && message.type === "complete" && !message.retireWorker) {
    busy = false;
    process.send(message);
    return;
  }
  disposeResident();
  process.send(message, () => {
    process.disconnect();
    if (message.type === "failed") process.exitCode = 1;
  });
}

process.on("disconnect", () => {
  disposeResident();
});

process.on("message", (data: unknown) => {
  if (data && typeof data === "object" && (data as Start).type === "shutdown") {
    disposeResident();
    if (process.connected) process.disconnect();
    return;
  }
  if (busy) {
    disposeResident();
    process.exitCode = 1;
    if (process.connected) process.disconnect();
    return;
  }
  busy = true;
  const observer = createCodeMapIndexObserver();
  void observer.run(async () => {
    if (!data || typeof data !== "object" || (data as Start).type !== "start") {
      throw new Error("Invalid isolated Code Map start message");
    }
    const startMsg = data as Extract<Start, { type: "start" }>;
    const request = startMsg.request;
    const publicationToken = startMsg.publicationToken;
    if (typeof publicationToken !== "string") throw new Error("Missing isolated snapshot publication token");
    if (!request || typeof request.projectId !== "string"
      || request.projectId.length < 1 || request.projectId.length > 120
      || typeof request.rootPath !== "string" || !isAbsolute(request.rootPath)) {
      throw new Error("Invalid isolated Code Map project identity");
    }
    const canonicalRoot = realpathSync.native(request.rootPath);
    if (canonicalRoot !== resolve(request.rootPath)) {
      throw new Error("Isolated Code Map root must be canonical");
    }
    if (request.changes?.length) throw new Error("Isolated Code Map supports full refresh only");
    const excludedPaths = normalizeCodeMapExcludedPaths(request.excludedPaths ?? []);

    if (resident && (resident.projectId !== request.projectId || resident.rootPath !== request.rootPath)) {
      disposeResident();
    }

    if (!resident) {
      const next = {
        projectId: request.projectId,
        rootPath: request.rootPath,
        excludedPaths,
        publicationToken,
        watcher: shouldEnableFileWatcher(process.env)
          ? new DirtyManifestTracker({ fallback: new FileSystemCodeMapSourceStateProvider() })
          : undefined,
        runtime: undefined as unknown as ReturnType<typeof createConfiguredCodeMapRuntime>,
      };
      // Preserve previous change-count semantics without opening SQLite:
      // a repository-shaped readonly root lookup is solely used for hydration.
      const rootReader = {
        listCodeMapManualRelations: () => [],
        getProject: (id: string) =>
          id === next.projectId ? { id, rootPath: next.rootPath, codeMapExcludedPaths: next.excludedPaths } : undefined,
      } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
      next.runtime = createConfiguredCodeMapRuntime(
        process.env,
        rootReader,
        () => next.publicationToken,
        next.watcher ? { sourceStateOverride: next.watcher } : undefined,
      );
      resident = next;
    } else {
      resident.excludedPaths = excludedPaths;
      resident.publicationToken = publicationToken;
    }

    const activeResident = resident!;
    if (!activeResident.runtime.service) throw new Error("Isolated Code Map runtime is not configured");
    const { receipt: baseReceipt, reusedExistingSnapshot: fastReused } =
      await activeResident.runtime.service.refreshForIsolatedReceipt({ ...request, excludedPaths });
    const diagnostics = observer.snapshot();
    const reusedExistingSnapshot = fastReused
      || (baseReceipt.mode === "cache-hit" && !diagnostics.stages.some((stage) => stage.stage === "snapshot_save"));
    const receipt: CodeMapIsolatedRefreshReceipt = {
      ...baseReceipt,
      diagnostics,
    };
    const rssBytes = process.memoryUsage().rss;
    const retireWorker = keepAlive && baseReceipt.mode === "full" && rssBytes > RETIRE_RSS_BYTES;
    finish({
      type: "complete",
      receipt,
      childMaxRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
      ...(reusedExistingSnapshot ? { reusedExistingSnapshot: true } : {}),
      ...(retireWorker ? { retireWorker: true } : {}),
    });
  }).catch(error => {
    const resource = findCodeMapResourceError(error);
    finish({ type: "failed", code: "index_failed", message: isolatedWorkerDiagnostic(error),
      diagnostics: observer.snapshot(),
      ...(resource ? { resource: resource.diagnostic } : {}) });
  });
});
