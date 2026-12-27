import { isAbsolute, resolve } from "node:path";
import { realpathSync } from "node:fs";
import type { CodeIndexRequest } from "../application/code-intelligence.js";
import { normalizeCodeMapExcludedPaths } from "../application/code-map-path-scope.js";
import type { CodeMapIsolatedRefreshReceipt } from "../application/code-map-service.js";
import type { CodeMapManualRelationReader } from "../application/code-map-augmentation.js";
import type { QuestBoardRepository } from "../application/quest-board-repository.js";
import { createConfiguredCodeMapRuntime } from "./code-map-config.js";
import { isolatedWorkerDiagnostic } from "./code-map-isolated-env.js";
import { findCodeMapResourceError } from "../application/code-map-resource-error.js";
import { createCodeMapIndexObserver, type CodeMapIndexDiagnostics } from "../application/code-map-index-observability.js";

/**
 * Dedicated, single-use Code Map index process.
 * No operational SQLite handle, network server, or Flow write APIs are created.
 * The full graph never crosses IPC. The child stages the durable envelope;
 * the parent checks trusted project identity before atomic publication.
 */
type Start = { type: "start"; request: CodeIndexRequest; publicationToken: string };
type Finish =
  | { type: "complete"; receipt: CodeMapIsolatedRefreshReceipt; childMaxRssMiB: number; reusedExistingSnapshot?: boolean }
  | { type: "failed"; code: "index_failed"; message: string; resource?: unknown; diagnostics?: CodeMapIndexDiagnostics };

let started = false;
function finish(message: Finish): void {
  if (!process.send) {
    process.exitCode = 1;
    return;
  }
  process.send(message, () => {
    process.disconnect();
    if (message.type === "failed") process.exitCode = 1;
  });
}

process.once("message", (data: unknown) => {
  if (started) return;
  started = true;
  const observer = createCodeMapIndexObserver();
  void observer.run(async () => {
    if (!data || typeof data !== "object" || (data as Start).type !== "start") {
      throw new Error("Invalid isolated Code Map start message");
    }
    const request = (data as Start).request;
    const publicationToken = (data as Start).publicationToken;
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

    // Preserve previous change-count semantics without opening SQLite:
    // a repository-shaped readonly root lookup is solely used for hydration.
    const rootReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) =>
        id === request.projectId ? { id, rootPath: request.rootPath, codeMapExcludedPaths: excludedPaths } : undefined,
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const runtime = createConfiguredCodeMapRuntime(process.env, rootReader, publicationToken);
    if (!runtime.service) throw new Error("Isolated Code Map runtime is not configured");
    const result = await runtime.service.refresh({ ...request, excludedPaths });
    const snapshotId = runtime.service.snapshotIdentity(request.projectId)?.snapshotId;
    if (!snapshotId) throw new Error("Isolated Code Map snapshot was not persisted and pinned");
    const diagnostics = observer.snapshot();
    const reusedExistingSnapshot = result.mode === "cache-hit"
      && !diagnostics.stages.some((stage) => stage.stage === "snapshot_save");
    const receipt: CodeMapIsolatedRefreshReceipt = {
      projectId: request.projectId,
      indexedAt: result.graph.indexedAt,
      snapshotId,
      mode: result.mode,
      nodeCount: result.graph.nodes.length,
      relationCount: result.graph.relations.length,
      changedCodeNodeCount: result.changedCodeNodeIds.length,
      changedArchitectureNodeCount: result.changedArchitectureNodeIds.length,
      ...(result.midIndexSourceChanged ? { midIndexSourceChanged: true } : {}),
      diagnostics,
    };
    finish({
      type: "complete",
      receipt,
      childMaxRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
      ...(reusedExistingSnapshot ? { reusedExistingSnapshot: true } : {}),
    });
  }).catch(error => {
    const resource = findCodeMapResourceError(error);
    finish({ type: "failed", code: "index_failed", message: isolatedWorkerDiagnostic(error),
      diagnostics: observer.snapshot(),
      ...(resource ? { resource: resource.diagnostic } : {}) });
  });
});
