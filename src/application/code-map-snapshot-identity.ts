import { createHash } from "node:crypto";
import type { CodeGraphSnapshot } from "./code-intelligence.js";
import { CodeMapQueryError } from "./code-map-query.js";

interface CachedKeyOrder {
  readonly keys: readonly string[];
  readonly prefixes: readonly string[];
}

const EMPTY_KEY_ORDER: CachedKeyOrder = { keys: [], prefixes: [] };
const MAX_CACHED_KEY_SHAPES = 512;
const keyOrderCache = new Map<string, CachedKeyOrder>();

function sortedKeysFor(obj: Record<string, unknown>): CachedKeyOrder {
  const rawKeys = Object.keys(obj);
  const length = rawKeys.length;
  if (length === 0) return EMPTY_KEY_ORDER;
  if (length === 1) {
    const key = rawKeys[0]!;
    const hit = keyOrderCache.get(key);
    if (hit) return hit;
    const entry: CachedKeyOrder = { keys: [key], prefixes: [`${JSON.stringify(key)}:`] };
    if (keyOrderCache.size < MAX_CACHED_KEY_SHAPES) keyOrderCache.set(key, entry);
    return entry;
  }
  const shapeKey = rawKeys.join("\0");
  const hit = keyOrderCache.get(shapeKey);
  if (hit) return hit;
  const sorted = rawKeys.slice().sort((a, b) => a.localeCompare(b));
  const entry: CachedKeyOrder = {
    keys: sorted,
    prefixes: sorted.map((key) => `${JSON.stringify(key)}:`),
  };
  if (keyOrderCache.size < MAX_CACHED_KEY_SHAPES) keyOrderCache.set(shapeKey, entry);
  return entry;
}

/** Streams exact localeCompare-ordered canonical JSON without intermediate allocations. */
function writeCanonical(value: unknown, append: (text: string) => void): void {
  if (value === null) {
    append("null");
    return;
  }
  const type = typeof value;
  if (type === "string") {
    append(JSON.stringify(value));
    return;
  }
  if (type === "number") {
    append(Number.isFinite(value as number) ? String(value) : "null");
    return;
  }
  if (type === "boolean") {
    append((value as boolean) ? "true" : "false");
    return;
  }
  if (Array.isArray(value)) {
    append("[");
    for (let i = 0; i < value.length; i++) {
      if (i) append(",");
      const element = value[i];
      if (element !== undefined) writeCanonical(element, append);
    }
    append("]");
    return;
  }
  if (type === "object") {
    const obj = value as Record<string, unknown>;
    const order = sortedKeysFor(obj);
    append("{");
    let first = true;
    for (let i = 0; i < order.keys.length; i++) {
      const entry = obj[order.keys[i]!];
      if (entry === undefined) continue;
      if (!first) append(",");
      first = false;
      append(order.prefixes[i]!);
      writeCanonical(entry, append);
    }
    append("}");
    return;
  }
  const serialized = JSON.stringify(value);
  if (serialized !== undefined) append(serialized);
}

function sha256(value: unknown): string {
  const hash = createHash("sha256");
  // Feed the exact canonical representation in bounded batches instead of
  // materializing the entire graph as one string or re-sorting identical
  // object shapes with ICU localeCompare millions of times.
  let chunk = "";
  const append = (text: string) => {
    chunk += text;
    if (chunk.length >= 64 * 1024) {
      hash.update(chunk);
      chunk = "";
    }
  };
  writeCanonical(value, append);
  if (chunk) hash.update(chunk);
  return hash.digest("hex");
}

export interface CodeMapSnapshotIdentity {
  graphDigest: string;
  snapshotId: string;
  /** Absent if no exact provider-native artifact/run fingerprint is available. */
  providerRunFingerprint?: string;
}

/** Offset pages must belong to the same exact raw graph, not merely the same indexing timestamp. */
export function assertCodeMapExactPageSnapshot(
  input: { offset: number; expectedSnapshotId?: string | undefined; expectedSourceIndexedAt?: string | undefined },
  current: { snapshotId?: string | undefined; indexedAt: string },
  surface: "continuation" | "subsystem",
): void {
  const expectedIndexedAt = input.expectedSourceIndexedAt?.trim();
  const expectedId = input.expectedSnapshotId?.trim();
  if (input.offset > 0 && !expectedIndexedAt) {
    throw new CodeMapQueryError("code_map_query_invalid", `expectedSourceIndexedAt is required when ${surface} query offset is greater than zero`);
  }
  if (input.offset > 0 && !expectedId) {
    throw new CodeMapQueryError("code_map_query_invalid", `expectedSnapshotId is required when ${surface} query offset is greater than zero`);
  }
  if (expectedIndexedAt && expectedIndexedAt !== current.indexedAt) {
    throw new CodeMapQueryError("code_map_subsystem_snapshot_stale", `${surface} page source snapshot has changed`);
  }
  if (expectedId && expectedId !== current.snapshotId || input.offset > 0 && !current.snapshotId) {
    throw new CodeMapQueryError("code_map_snapshot_changed", "Requested Code Map snapshot is not the current exact snapshot");
  }
}

export function computeCodeMapSnapshotIdentity(input: {
  projectId: string;
  rootIdentity: string;
  providerConfigFingerprint: string;
  sourceManifestFingerprint?: string | undefined;
  graph: CodeGraphSnapshot;
}): CodeMapSnapshotIdentity {
  for (const run of input.graph.providerRuns ?? []) {
    const expected = createHash("sha256")
      .update(JSON.stringify([run.providerId, run.nativeArtifactSha256, run.indexedAt]))
      .digest("hex");
    if (expected !== run.fingerprint) throw new Error("Invalid native provider run fingerprint");
  }
  const graphDigest = sha256(input.graph);
  const runs = [...(input.graph.providerRuns ?? [])]
    .map(({ providerId, nativeArtifactSha256, indexedAt, fingerprint }) =>
      ({ providerId, nativeArtifactSha256, indexedAt, fingerprint }))
    .sort((a, b) => a.providerId.localeCompare(b.providerId));
  const providerRunFingerprint = runs.length ? sha256(runs) : undefined;
  const snapshotId = sha256({
    projectId: input.projectId,
    rootIdentity: input.rootIdentity,
    providerConfigFingerprint: input.providerConfigFingerprint,
    sourceManifestFingerprint: input.sourceManifestFingerprint ?? null,
    sourceIndexedAt: input.graph.indexedAt,
    graphDigest,
    providerRunFingerprint: providerRunFingerprint ?? null,
  });
  return {
    graphDigest,
    snapshotId,
    ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
  };
}
