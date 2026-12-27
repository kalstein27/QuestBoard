import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolveQuestBoardCodeMapConfig } from "./code-map-config.js";
import { publishStagedCodeMapSnapshot, discardStagedCodeMapSnapshot } from "../adapters/code-intelligence/code-map-persistence.js";
import { isAbsolute } from "node:path";
import { workerTimeoutError, snapshotSizeErrorFromReply } from "../application/code-map-resource-error.js";
import { resolveIsolatedCodeMapHeapMiB } from "./code-map-isolated-heap.js";
import { isolatedCodeMapEnv, isolatedWorkerExit, isIsolatedWorkerHeapOom } from "./code-map-isolated-env.js";
import { startIndexMemoryTrace } from "./code-map-index-memory-trace.js";
import type { CodeMapIndexDiagnostics } from "../application/code-map-index-observability.js";
import type { CodeIndexRequest } from "../application/code-intelligence.js";
import type {
  CodeMapIsolatedRefreshExecutor,
  CodeMapIsolatedRefreshReceipt,
} from "../application/code-map-service.js";

type ChildReply =
  | { type: "complete"; receipt: CodeMapIsolatedRefreshReceipt; childMaxRssMiB: number; reusedExistingSnapshot?: boolean }
  | { type: "failed"; code: "index_failed"; message: string; resource?: unknown; diagnostics?: CodeMapIndexDiagnostics };

export interface IsolatedCodeMapRefreshOptions {
  timeoutMs?: number;
  maxOldSpaceMiB?: number;
  maxConcurrent?: number;
  /** Observer receives only non-sensitive process metrics, never the raw graph. */
  onProcessMetrics?: (metrics: {
    childMaxRssMiB: number;
    tracePath?: string;
    processTreePeakRssMiB?: number;
    treeAndDaemonPeakRssMiB?: number;
  }) => void;
}

const MAX_IPC_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_MAX_CONCURRENT = 2;
const activeChildren = new Set<ChildProcess>();
let exitHandlerInstalled = false;
export function resolveIsolatedRefreshTimeoutMs(env: NodeJS.ProcessEnv, override?: number): number {
  const raw = env.QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS?.trim();
  const value = override ?? (raw ? Number(raw) : DEFAULT_TIMEOUT_MS);
  if (!Number.isSafeInteger(value) || value < 100 || value > 1_800_000 || (override === undefined && raw && !/^\d+$/.test(raw)))
    throw new RangeError("QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS must be an integer from 100 to 1800000");
  return value;
}

export function resolveIsolatedRefreshConcurrency(env: NodeJS.ProcessEnv, override?: number): number {
  const raw = env.QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY?.trim();
  const value = override ?? (raw ? Number(raw) : DEFAULT_MAX_CONCURRENT);
  if (!Number.isSafeInteger(value) || value < 1 || value > 4 || (override === undefined && raw && !/^\d+$/.test(raw)))
    throw new RangeError("QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY must be an integer from 1 to 4");
  return value;
}

function isReceipt(value: unknown, request: CodeIndexRequest): value is CodeMapIsolatedRefreshReceipt {
  if (!value || typeof value !== "object") return false;
  const receipt = value as Partial<CodeMapIsolatedRefreshReceipt>;
  return receipt.projectId === request.projectId
    && typeof receipt.indexedAt === "string" && !Number.isNaN(Date.parse(receipt.indexedAt))
    && typeof receipt.snapshotId === "string" && receipt.snapshotId.length > 0
    && (receipt.mode === "full" || receipt.mode === "incremental" || receipt.mode === "cache-hit")
    && [receipt.nodeCount, receipt.relationCount, receipt.changedCodeNodeCount, receipt.changedArchitectureNodeCount]
      .every((value) => Number.isSafeInteger(value) && (value as number) >= 0)
    && (receipt.midIndexSourceChanged === undefined || typeof receipt.midIndexSourceChanged === "boolean");
}

function killOwnedProcessGroup(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    // The child owns a fresh process group. This also reaps a stuck SCIP child
    // process on POSIX; it never targets the QuestBoard daemon's process group.
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already exited */ }
  }
}

async function runOne(
  request: CodeIndexRequest,
  env: NodeJS.ProcessEnv,
  options: IsolatedCodeMapRefreshOptions,
  assertCurrent?: () => void,
  onStart?: () => void,
): Promise<CodeMapIsolatedRefreshReceipt> {
  if (!isAbsolute(request.rootPath) || !request.projectId || request.changes?.length) {
    throw new Error("Isolated Code Map requires a canonical full-index project request");
  }
  const limitMs = resolveIsolatedRefreshTimeoutMs(env, options.timeoutMs);
  const heapMiB = resolveIsolatedCodeMapHeapMiB(env, "refresh", options.maxOldSpaceMiB);
  const childEnv = isolatedCodeMapEnv(env);
  const config = resolveQuestBoardCodeMapConfig(childEnv);
  if (!config) throw new Error("Isolated Code Map runtime is not configured");
  const publicationToken = randomUUID();
  assertCurrent?.();
  onStart?.();
  // An isolated process may decode/normalize directly without a nested worker
  // copying the entire SCIP graph across another thread boundary.
  childEnv.QUESTBOARD_CODE_MAP_ISOLATED_CHILD = "1";

  return await new Promise<CodeMapIsolatedRefreshReceipt>((resolve, reject) => {
    const started = performance.now();
    const child = fork(new URL("./code-map-index-child.js", import.meta.url), [], {
      cwd: process.cwd(),
      env: childEnv,
      execArgv: [`--max-old-space-size=${heapMiB}`],
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const trace = startIndexMemoryTrace(env, config.storageRoot, request.projectId,
      publicationToken, child.pid ?? 0);
    let stderr = "";
    let detectedOom = false;
    child.stderr?.on("data", (chunk: Buffer) => {
      const observed = stderr + chunk.toString("utf8");
      detectedOom ||= isIsolatedWorkerHeapOom(observed);
      stderr = observed.slice(-4096);
    });
    activeChildren.add(child);
    if (!exitHandlerInstalled) {
      exitHandlerInstalled = true;
      process.once("exit", () => {
        for (const active of activeChildren) killOwnedProcessGroup(active);
      });
    }
    let settled = false;
    let reply: ChildReply | undefined;
    const timeout = setTimeout(() => {
      finish(workerTimeoutError("refresh", limitMs, Math.round(performance.now() - started)));
      killOwnedProcessGroup(child);
    }, limitMs);
    timeout.unref();

    function discard(): void {
      try { discardStagedCodeMapSnapshot(config!.storageRoot, request.projectId, publicationToken); } catch { /* best effort cleanup */ }
    }
    function finish(error?: Error, receipt?: CodeMapIsolatedRefreshReceipt): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) { discard(); reject(error); }
      else resolve(receipt!);
    }
    child.on("message", (message: unknown) => {
      let serialized: string;
      try { serialized = JSON.stringify(message); } catch { serialized = ""; }
      if (!serialized || Buffer.byteLength(serialized) > MAX_IPC_BYTES) {
        finish(new Error("Isolated Code Map IPC message exceeded its bounded contract"));
        killOwnedProcessGroup(child);
        return;
      }
      const result = message as Partial<ChildReply> | null;
      if (!result || (result.type !== "complete" && result.type !== "failed") || reply) {
        finish(new Error("Invalid isolated Code Map IPC message"));
        killOwnedProcessGroup(child);
        return;
      }
      if (result.type === "complete"
        && (!isReceipt(result.receipt, request)
          || !Number.isFinite(result.childMaxRssMiB)
          || (result.childMaxRssMiB as number) < 0
          || (result.reusedExistingSnapshot !== undefined && typeof result.reusedExistingSnapshot !== "boolean"))) {
        finish(new Error("Invalid isolated Code Map completion receipt"));
        killOwnedProcessGroup(child);
        return;
      }
      reply = result as ChildReply;
    });
    child.once("error", (error) => finish(error));
    child.once("close", (exitCode, signal) => { void (async () => {
      activeChildren.delete(child);
      clearTimeout(timeout);
      if (settled) {
        await trace?.finish({ state: "failed" });
        discard();
        return;
      }
      if (exitCode !== 0 || reply?.type !== "complete") {
        await trace?.finish({ state: "failed" });
        const resource = reply?.type === "failed" ? snapshotSizeErrorFromReply(reply.resource) : undefined;
        const failure = !detectedOom && !isIsolatedWorkerHeapOom(stderr) && resource ? resource :
          isolatedWorkerExit("refresh", exitCode, signal, stderr, reply?.type === "failed" ? reply.message : undefined, detectedOom, heapMiB, Math.round(performance.now() - started));
        if (reply?.type === "failed" && reply.diagnostics) {
          Object.assign(failure, { indexDiagnostics: reply.diagnostics });
        }
        finish(failure);
        return;
      }
      try {
        assertCurrent?.();
        if (!reply.reusedExistingSnapshot) {
          publishStagedCodeMapSnapshot(config.storageRoot, request.projectId, publicationToken);
        }
      } catch (error) {
        await trace?.finish({ state: "failed" });
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const summary = await trace?.finish({ state: "succeeded", childMaxRssMiB: reply.childMaxRssMiB });
      try { options.onProcessMetrics?.({
        childMaxRssMiB: reply.childMaxRssMiB,
        ...(summary ? {
          tracePath: summary.path,
          processTreePeakRssMiB: summary.peakProcessTreeRssMiB,
          treeAndDaemonPeakRssMiB: summary.peakTreeAndDaemonRssMiB,
        } : {}),
      }); } catch {
        // Instrumentation must never turn a completed snapshot into a failed job.
      }
      finish(undefined, reply.receipt);
    })().catch(error => finish(error instanceof Error ? error : new Error(String(error)))); });
    child.send({ type: "start", publicationToken, request: {
      projectId: request.projectId, rootPath: request.rootPath,
      excludedPaths: request.excludedPaths ?? [],
    } }, (error) => {
      if (error) {
        finish(error);
        killOwnedProcessGroup(child);
      }
    });
  });
}

/** Bounded cross-project concurrency (default 2) with strict per-project serialization. */
export function createIsolatedCodeMapRefreshExecutor(
  env: NodeJS.ProcessEnv,
  options: IsolatedCodeMapRefreshOptions = {},
): CodeMapIsolatedRefreshExecutor {
  const maxConcurrent = resolveIsolatedRefreshConcurrency(env, options.maxConcurrent);
  let active = 0;
  const activeProjects = new Set<string>();
  const pending: Array<{
    request: CodeIndexRequest;
    assertCurrent?: () => void;
    onStart?: () => void;
    resolve: (receipt: CodeMapIsolatedRefreshReceipt) => void;
    reject: (error: unknown) => void;
  }> = [];

  const pump = (): void => {
    while (active < maxConcurrent) {
      const nextIndex = pending.findIndex((entry) => !activeProjects.has(entry.request.projectId));
      if (nextIndex < 0) return;
      const entry = pending.splice(nextIndex, 1)[0]!;
      active++;
      activeProjects.add(entry.request.projectId);
      void (async () => {
        try {
          const receipt = await runOne(entry.request, env, options, entry.assertCurrent, entry.onStart);
          entry.resolve(receipt);
        } catch (error) {
          entry.reject(error);
        } finally {
          active--;
          activeProjects.delete(entry.request.projectId);
          pump();
        }
      })();
    }
  };

  return (request, assertCurrent, onStart) =>
    new Promise<CodeMapIsolatedRefreshReceipt>((resolve, reject) => {
      pending.push({
        request,
        ...(assertCurrent ? { assertCurrent } : {}),
        ...(onStart ? { onStart } : {}),
        resolve,
        reject,
      });
      pump();
    });
}
