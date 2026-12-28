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
  | {
      type: "complete";
      receipt: CodeMapIsolatedRefreshReceipt;
      childMaxRssMiB: number;
      reusedExistingSnapshot?: boolean;
      retireWorker?: boolean;
    }
  | { type: "failed"; code: "index_failed"; message: string; resource?: unknown; diagnostics?: CodeMapIndexDiagnostics };

export interface IsolatedCodeMapRefreshOptions {
  timeoutMs?: number;
  maxOldSpaceMiB?: number;
  maxConcurrent?: number;
  /** Retain warm idle refresh worker per project (ms); 0 or undefined = disposable per refresh. */
  idleTimeoutMs?: number;
  /** Optional lifecycle observer for diagnostics/tests. */
  onWorkerStarted?: (worker: { pid: number; projectId: string; keepAlive: boolean }) => void;
  /** Observer receives only non-sensitive process metrics, never the raw graph. */
  onProcessMetrics?: (metrics: {
    childMaxRssMiB: number;
    tracePath?: string;
    processTreePeakRssMiB?: number;
    treeAndDaemonPeakRssMiB?: number;
  }) => void;
}

const MAX_IPC_BYTES = 8192;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_MAX_CONCURRENT = 2;
const activeChildren = new Set<ChildProcess>();
let exitHandlerInstalled = false;

export function stopIsolatedCodeMapRefreshWorkers(): void {
  for (const child of activeChildren) killOwnedProcessGroup(child);
}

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

export function resolveIsolatedRefreshIdleTimeoutMs(env: NodeJS.ProcessEnv, defaultMs = 0): number {
  const raw = env.QUESTBOARD_CODE_MAP_REFRESH_WORKER_IDLE_MS?.trim();
  if (!raw) return defaultMs;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 0 || value > 3_600_000) {
    throw new RangeError("QUESTBOARD_CODE_MAP_REFRESH_WORKER_IDLE_MS must be an integer from 0 to 3600000");
  }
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

interface WarmWorker {
  child: ChildProcess;
  key: string;
  stderr: string;
  detectedOom: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

type IdleWorkerPool = Map<string, WarmWorker>;

function retireWorker(worker: WarmWorker): void {
  clearTimeout(worker.timer);
  worker.timer = undefined;
  try {
    if (worker.child.connected) {
      worker.child.send({ type: "shutdown" }, () => {
        try { worker.child.disconnect(); } catch { /* ignore */ }
      });
    }
  } catch { /* ignore */ }
  killOwnedProcessGroup(worker.child);
}

function takeIdleWorker(pool: IdleWorkerPool, key: string): WarmWorker | undefined {
  const worker = pool.get(key);
  if (!worker) return undefined;
  pool.delete(key);
  clearTimeout(worker.timer);
  worker.timer = undefined;
  if (worker.child.connected && worker.child.exitCode === null && !worker.child.killed) {
    worker.child.ref();
    return worker;
  }
  retireWorker(worker);
  return undefined;
}

function retainIdleWorker(pool: IdleWorkerPool, worker: WarmWorker, idleTimeoutMs: number, maxIdle: number): void {
  const existing = pool.get(worker.key);
  if (existing && existing !== worker) retireWorker(existing);
  // Enforce bounded idle worker count across projects.
  while (pool.size >= maxIdle) {
    const oldestKey = pool.keys().next().value;
    if (!oldestKey) break;
    const oldest = pool.get(oldestKey)!;
    pool.delete(oldestKey);
    retireWorker(oldest);
  }
  pool.set(worker.key, worker);
  worker.child.unref();
  worker.timer = setTimeout(() => {
    if (pool.get(worker.key) === worker) pool.delete(worker.key);
    retireWorker(worker);
  }, idleTimeoutMs);
  worker.timer.unref();
}

async function runOne(
  request: CodeIndexRequest,
  env: NodeJS.ProcessEnv,
  options: IsolatedCodeMapRefreshOptions,
  idlePool: IdleWorkerPool,
  maxConcurrent: number,
  assertCurrent?: () => void,
  onStart?: () => void,
): Promise<CodeMapIsolatedRefreshReceipt> {
  if (!isAbsolute(request.rootPath) || !request.projectId || request.changes?.length) {
    throw new Error("Isolated Code Map requires a canonical full-index project request");
  }
  const limitMs = resolveIsolatedRefreshTimeoutMs(env, options.timeoutMs);
  const heapMiB = resolveIsolatedCodeMapHeapMiB(env, "refresh", options.maxOldSpaceMiB);
  const idleTimeoutMs = options.idleTimeoutMs ?? resolveIsolatedRefreshIdleTimeoutMs(env, 0);
  const childEnv = isolatedCodeMapEnv(env);
  const config = resolveQuestBoardCodeMapConfig(childEnv);
  if (!config) throw new Error("Isolated Code Map runtime is not configured");
  const publicationToken = randomUUID();
  assertCurrent?.();
  onStart?.();
  // An isolated process may decode/normalize directly without a nested worker
  // copying the entire SCIP graph across another thread boundary.
  childEnv.QUESTBOARD_CODE_MAP_ISOLATED_CHILD = "1";

  const tracing = env.QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE === "1";
  const warm = idleTimeoutMs > 0 && !tracing;
  const workerKey = JSON.stringify([request.projectId, request.rootPath]);

  return await new Promise<CodeMapIsolatedRefreshReceipt>((resolve, reject) => {
    const started = performance.now();
    let worker = warm ? takeIdleWorker(idlePool, workerKey) : undefined;
    if (!worker) {
      const child = fork(new URL("./code-map-index-child.js", import.meta.url), warm ? ["--keep-alive"] : [], {
        cwd: process.cwd(),
        env: childEnv,
        execArgv: [`--max-old-space-size=${heapMiB}`],
        detached: process.platform !== "win32",
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const created: WarmWorker = { child, key: workerKey, stderr: "", detectedOom: false };
      worker = created;
      child.stderr?.on("data", (chunk: Buffer) => {
        const observed = created.stderr + chunk.toString("utf8");
        created.detectedOom ||= isIsolatedWorkerHeapOom(observed);
        created.stderr = observed.slice(-4096);
      });
      activeChildren.add(child);
      child.once("close", () => {
        activeChildren.delete(child);
        clearTimeout(created.timer);
        if (idlePool.get(created.key) === created) idlePool.delete(created.key);
      });
      try {
        if (child.pid) options.onWorkerStarted?.({ pid: child.pid, projectId: request.projectId, keepAlive: warm });
      } catch { /* diagnostic only */ }
    } else {
      worker.stderr = "";
      worker.detectedOom = false;
    }

    const current = worker;
    const child = current.child;
    const trace = startIndexMemoryTrace(env, config.storageRoot, request.projectId,
      publicationToken, child.pid ?? 0);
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
    function cleanupListeners(): void {
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("close", onClose);
    }
    function finish(error?: Error, receipt?: CodeMapIsolatedRefreshReceipt): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cleanupListeners();
      if (error) { discard(); reject(error); }
      else resolve(receipt!);
    }

    async function handleComplete(completed: Extract<ChildReply, { type: "complete" }>): Promise<void> {
      try {
        assertCurrent?.();
        if (!completed.reusedExistingSnapshot) {
          publishStagedCodeMapSnapshot(config!.storageRoot, request.projectId, publicationToken);
        }
      } catch (error) {
        await trace?.finish({ state: "failed" });
        if (warm) killOwnedProcessGroup(child);
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const summary = await trace?.finish({ state: "succeeded", childMaxRssMiB: completed.childMaxRssMiB });
      try { options.onProcessMetrics?.({
        childMaxRssMiB: completed.childMaxRssMiB,
        ...(summary ? {
          tracePath: summary.path,
          processTreePeakRssMiB: summary.peakProcessTreeRssMiB,
          treeAndDaemonPeakRssMiB: summary.peakTreeAndDaemonRssMiB,
        } : {}),
      }); } catch {
        // Instrumentation must never turn a completed snapshot into a failed job.
      }
      cleanupListeners();
      if (warm && !completed.retireWorker && child.connected && child.exitCode === null && !child.killed) {
        retainIdleWorker(idlePool, current, idleTimeoutMs, maxConcurrent);
      }
      finish(undefined, completed.receipt);
    }

    const onMessage = (message: unknown): void => {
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
          || (result.reusedExistingSnapshot !== undefined && typeof result.reusedExistingSnapshot !== "boolean")
          || (result.retireWorker !== undefined && typeof result.retireWorker !== "boolean"))) {
        finish(new Error("Invalid isolated Code Map completion receipt"));
        killOwnedProcessGroup(child);
        return;
      }
      reply = result as ChildReply;
      // In warm --keep-alive mode, complete immediately upon receiving the reply without waiting for exit.
      if (warm && reply.type === "complete" && !reply.retireWorker) {
        void handleComplete(reply).catch(error => finish(error instanceof Error ? error : new Error(String(error))));
      }
    };
    const onError = (error: Error): void => {
      killOwnedProcessGroup(child);
      finish(error);
    };
    const onClose = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      void (async () => {
        clearTimeout(timeout);
        if (settled) {
          await trace?.finish({ state: "failed" });
          discard();
          return;
        }
        if (exitCode !== 0 || reply?.type !== "complete") {
          await trace?.finish({ state: "failed" });
          const resource = reply?.type === "failed" ? snapshotSizeErrorFromReply(reply.resource) : undefined;
          const failure = !current.detectedOom && !isIsolatedWorkerHeapOom(current.stderr) && resource ? resource :
            isolatedWorkerExit("refresh", exitCode, signal, current.stderr, reply?.type === "failed" ? reply.message : undefined, current.detectedOom, heapMiB, Math.round(performance.now() - started));
          if (reply?.type === "failed" && reply.diagnostics) {
            Object.assign(failure, { indexDiagnostics: reply.diagnostics });
          }
          finish(failure);
          return;
        }
        await handleComplete(reply);
      })().catch(error => finish(error instanceof Error ? error : new Error(String(error))));
    };

    child.on("message", onMessage);
    child.once("error", onError);
    child.once("close", onClose);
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
  const idlePool: IdleWorkerPool = new Map();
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
          const receipt = await runOne(entry.request, env, options, idlePool, maxConcurrent, entry.assertCurrent, entry.onStart);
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
