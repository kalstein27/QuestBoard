import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { codeMapAutoRefreshPersistence, type QuestBoardCodeMapConfig } from "./code-map-config.js";
import { normalizeCodeMapExcludedPaths } from "../application/code-map-path-scope.js";
import type { CodeMapSourceManifest } from "../application/code-map-persistence.js";

export interface CodeMapManifestScanRequest {
  projectId: string;
  rootPath: string;
  excludedPaths: readonly string[];
  config: QuestBoardCodeMapConfig;
  /** Event hints only: metadata-only manifests cannot prove same-size/mtime saves unchanged. */
  hintPaths?: readonly string[];
  ambiguousHint?: boolean;
}

export type CodeMapManifestScanResult =
  | { kind: "current"; changedPathCount: 0 }
  | { kind: "changed"; changedPathCount: number; changedPaths: readonly string[] }
  | { kind: "full"; reason: string };

// One heavy source/graph envelope scan at a time for this daemon. The
// isolated index executor has the same single-owner resource contract.
let scanTail: Promise<void> = Promise.resolve();

/**
 * Full source inventory and persisted-snapshot decoding run only in a disposable
 * worker. This deliberately reuses the indexer's canonical sync inventory
 * rules, but never runs git ls-files/stat or loads a graph on the daemon loop.
 * "changedPaths" is bounded for diagnostics; future delta execution must get
 * its complete verified change set inside the isolated indexing boundary.
 */
export function scanCodeMapManifest(
  request: CodeMapManifestScanRequest,
  signal?: AbortSignal,
): Promise<CodeMapManifestScanResult> {
  const scan = scanTail.then(() => scanWorker(request, signal));
  scanTail = scan.then(() => undefined, () => undefined);
  return scan;
}

function scanWorker(
  request: CodeMapManifestScanRequest,
  signal?: AbortSignal,
): Promise<CodeMapManifestScanResult> {
  if (signal?.aborted) return Promise.reject(new Error("Code Map manifest scan aborted"));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { codeMapAutoManifestScan: true, request },
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const deadline = setTimeout(() => {
      void worker.terminate();
      finish(new Error("Code Map manifest scan exceeded its time limit"));
    }, 60_000);
    deadline.unref();
    const finish = (error?: Error, result?: CodeMapManifestScanResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new Error("Code Map manifest worker exited without a result"));
    };
    const onAbort = () => {
      void worker.terminate();
      finish(new Error("Code Map manifest scan aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: unknown) => {
      if (!message || typeof message !== "object") {
        finish(new Error("Invalid Code Map manifest scan result"));
        return;
      }
      const result = message as { ok?: boolean; value?: CodeMapManifestScanResult; error?: string };
      if (result.ok && result.value &&
        ["current", "changed", "full"].includes(result.value.kind)) finish(undefined, result.value);
      else finish(new Error(result.error ?? "Code Map manifest scan failed"));
    });
    worker.once("error", error => finish(error));
    worker.once("exit", code => {
      if (!settled) finish(new Error("Code Map manifest worker exited: " + code));
    });
    if (signal?.aborted) onAbort();
  });
}

function diffManifest(before: CodeMapSourceManifest, after: CodeMapSourceManifest): CodeMapManifestScanResult {
  const entries = (manifest: CodeMapSourceManifest) => new Map(manifest.entries.map(entry => {
    const delimiter = entry.indexOf("\0");
    if (delimiter < 1) throw new Error("Malformed Code Map source manifest entry");
    return [entry.slice(0, delimiter), entry.slice(delimiter + 1)] as const;
  }));
  const previous = entries(before);
  const current = entries(after);
  const paths = new Set([...previous.keys(), ...current.keys()]);
  let count = 0;
  const samples: string[] = [];
  for (const path of paths) {
    if (previous.get(path) === current.get(path)) continue;
    count += 1;
    if (samples.length < 64) samples.push(path);
  }
  return { kind: "changed", changedPathCount: count, changedPaths: samples.sort() };
}

function scanSync(request: CodeMapManifestScanRequest): CodeMapManifestScanResult {
  const persistence = codeMapAutoRefreshPersistence(request.config);
  const excludedPaths = normalizeCodeMapExcludedPaths(request.excludedPaths);
  persistence.validateStorageRootForProject?.(request.rootPath);
  const rootIdentity = persistence.sourceState.rootIdentity(request.rootPath);
  // Parse the heavy envelope in the worker, never hydrate it in the daemon.
  let stored: unknown;
  try { stored = persistence.store.load(request.projectId); }
  catch { return { kind: "full", reason: "snapshot_unreadable" }; }
  if (!stored || typeof stored !== "object") return { kind: "full", reason: "no_snapshot" };
  const manifest = persistence.sourceState.sourceManifest?.(request.rootPath, excludedPaths);
  if (!manifest || manifest.truncated) return { kind: "full", reason: "manifest_unavailable_or_truncated" };

  const baseline = stored as {
    formatVersion?: number;
    projectId?: string;
    rootIdentity?: string;
    providerConfigFingerprint?: string;
    indexedExcludedPaths?: readonly string[];
    snapshotId?: string;
    graphDigest?: string;
    graph?: { projectId?: string; nodes?: unknown[]; relations?: unknown[] };
    sourceManifest?: CodeMapSourceManifest;
    sourceManifestFingerprint?: string;
  };
  if (baseline.formatVersion !== 1 || baseline.projectId !== request.projectId ||
    baseline.rootIdentity !== rootIdentity ||
    baseline.providerConfigFingerprint !== persistence.providerConfigFingerprint ||
    !baseline.snapshotId || !baseline.graphDigest ||
    baseline.graph?.projectId !== request.projectId ||
    !Array.isArray(baseline.graph.nodes) || !Array.isArray(baseline.graph.relations) ||
    JSON.stringify(baseline.indexedExcludedPaths ?? []) !== JSON.stringify(excludedPaths)) {
    return { kind: "full", reason: "snapshot_root_provider_or_scope_changed" };
  }
  const previous = baseline.sourceManifest;
  if (!previous || previous.truncated ||
    previous.fingerprint !== baseline.sourceManifestFingerprint ||
    !Array.isArray(previous.entries)) {
    return { kind: "full", reason: "snapshot_manifest_unverified" };
  }
  if (previous.fingerprint === manifest.fingerprint) {
    if (request.ambiguousHint) return { kind: "full", reason: "unverified_unattributed_watch_event" };
    if (request.hintPaths?.some(hint => [previous, manifest].some(state =>
      state.entries.some(entry => entry.startsWith(hint + "\0") || entry.startsWith(hint + "/"))))) {
      return { kind: "full", reason: "unverified_same_metadata_watch_event" };
    }
    return { kind: "current", changedPathCount: 0 };
  }
  try { return diffManifest(previous, manifest); }
  catch { return { kind: "full", reason: "snapshot_manifest_invalid" }; }
}

if (!isMainThread && workerData?.codeMapAutoManifestScan === true) {
  try {
    const result = scanSync((workerData as { request: CodeMapManifestScanRequest }).request);
    parentPort?.postMessage({ ok: true, value: result });
  } catch {
    parentPort?.postMessage({ ok: false, error: "Unable to inspect Code Map source manifest" });
  }
}
