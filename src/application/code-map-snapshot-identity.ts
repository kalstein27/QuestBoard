import { createHash } from "node:crypto";
import type { CodeGraphCoverage, CodeGraphSnapshot, CodeNode, CodeRelation } from "./code-intelligence.js";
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

export const CODE_MAP_EXTERNAL_BUCKET_PATH = "__external__";

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Deterministic SHA-256 for one file bucket (Merkle leaf). */
export function computeCodeMapBucketSha256(
  path: string,
  nodes: readonly CodeNode[],
  relations: readonly CodeRelation[],
): string {
  const sortedNodes = nodes.length <= 1 ? nodes : [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const sortedRelations = relations.length <= 1 ? relations : [...relations].sort((a, b) => a.id.localeCompare(b.id));
  return sha256Text(JSON.stringify([path, sortedNodes, sortedRelations]));
}

/** Merkle root digest over sorted (path, bucketSha256) entries. */
export function computeMerkleCodeMapGraphDigest(
  bucketHashes: readonly { path: string; bucketSha256: string }[],
  metadata: {
    schemaVersion: number;
    projectId: string;
    rootPath: string;
    indexedAt: string;
    coverage?: CodeGraphCoverage;
    providerRuns?: CodeGraphSnapshot["providerRuns"];
    unresolvedPhpMethodCalls?: CodeGraphSnapshot["unresolvedPhpMethodCalls"];
  },
): { graphDigest: string; providerRunFingerprint?: string } {
  const hash = createHash("sha256");
  hash.update("merkle-v1\0");
  hash.update(JSON.stringify([
    metadata.schemaVersion,
    metadata.projectId,
    metadata.rootPath,
    metadata.indexedAt,
    metadata.coverage ?? null,
    metadata.unresolvedPhpMethodCalls ?? null,
  ]));
  hash.update("\0");
  for (const entry of bucketHashes) {
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.bucketSha256);
    hash.update("\n");
  }
  const graphDigest = hash.digest("hex");
  const runs = [...(metadata.providerRuns ?? [])]
    .map(({ providerId, nativeArtifactSha256, indexedAt, fingerprint }) =>
      ({ providerId, nativeArtifactSha256, indexedAt, fingerprint }))
    .sort((a, b) => a.providerId.localeCompare(b.providerId));
  const providerRunFingerprint = runs.length ? sha256Text(JSON.stringify(runs)) : undefined;
  return {
    graphDigest,
    ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
  };
}

export function computeMerkleCodeMapSnapshotId(input: {
  projectId: string;
  rootIdentity: string;
  providerConfigFingerprint: string;
  sourceManifestFingerprint?: string | undefined;
  indexedAt: string;
  graphDigest: string;
  providerRunFingerprint?: string | undefined;
}): string {
  return sha256Text(JSON.stringify([
    "merkle-v1",
    input.projectId,
    input.rootIdentity,
    input.providerConfigFingerprint,
    input.sourceManifestFingerprint ?? null,
    input.indexedAt,
    input.graphDigest,
    input.providerRunFingerprint ?? null,
  ]));
}

/** Verifiable Merkle snapshot identity over a full graph (for merkle-v1 hydration verification). */
export function computeMerkleCodeMapSnapshotIdentity(input: {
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
  const buckets = new Map<string, { nodes: CodeNode[]; relations: CodeRelation[] }>();
  const ensure = (path: string) => {
    let bucket = buckets.get(path);
    if (!bucket) {
      bucket = { nodes: [], relations: [] };
      buckets.set(path, bucket);
    }
    return bucket;
  };
  const nodePath = new Map<string, string>();
  for (const node of input.graph.nodes) {
    const path = node.location?.path || CODE_MAP_EXTERNAL_BUCKET_PATH;
    nodePath.set(node.id, path);
    ensure(path).nodes.push(node);
  }
  for (const relation of input.graph.relations) {
    const fromPath = nodePath.get(relation.from) ?? CODE_MAP_EXTERNAL_BUCKET_PATH;
    ensure(fromPath).relations.push(relation);
  }
  const bucketHashes = [...buckets.keys()].sort().map((path) => {
    const bucket = buckets.get(path)!;
    return { path, bucketSha256: computeCodeMapBucketSha256(path, bucket.nodes, bucket.relations) };
  });
  const { graphDigest, providerRunFingerprint } = computeMerkleCodeMapGraphDigest(bucketHashes, {
    schemaVersion: input.graph.schemaVersion,
    projectId: input.graph.projectId,
    rootPath: input.graph.rootPath,
    indexedAt: input.graph.indexedAt,
    ...(input.graph.coverage ? { coverage: input.graph.coverage } : {}),
    ...(input.graph.providerRuns ? { providerRuns: input.graph.providerRuns } : {}),
    ...(input.graph.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: input.graph.unresolvedPhpMethodCalls } : {}),
  });
  const snapshotId = computeMerkleCodeMapSnapshotId({
    projectId: input.projectId,
    rootIdentity: input.rootIdentity,
    providerConfigFingerprint: input.providerConfigFingerprint,
    ...(input.sourceManifestFingerprint ? { sourceManifestFingerprint: input.sourceManifestFingerprint } : {}),
    indexedAt: input.graph.indexedAt,
    graphDigest,
    ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
  });
  return {
    graphDigest,
    snapshotId,
    ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
  };
}
