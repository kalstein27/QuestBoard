import { createHash } from "node:crypto";
import type { CodeGraphSnapshot } from "./code-intelligence.js";
import { CodeMapQueryError } from "./code-map-query.js";

/** Stable serialization independent of object property insertion order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: unknown): string {
  const hash = createHash("sha256");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return hash.update(canonical(value)).digest("hex");
  }
  // The graph's node/relation arrays dominate its canonical representation.
  // Feed the exact existing serialization in bounded batches instead of
  // materializing the entire graph as one string. Keep nested canonical
  // ordering and the persisted digest contract unchanged.
  let chunk = "";
  const append = (text: string) => {
    chunk += text;
    if (chunk.length >= 64 * 1024) {
      hash.update(chunk);
      chunk = "";
    }
  };
  append("{");
  let first = true;
  for (const [key, entry] of Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))) {
    if (!first) append(",");
    first = false;
    append(JSON.stringify(key) + ":");
    if (Array.isArray(entry)) {
      append("[");
      for (let i = 0; i < entry.length; i++) {
        if (i) append(",");
        append(canonical(entry[i]) ?? "");
      }
      append("]");
    } else {
      append(String(canonical(entry)));
    }
  }
  append("}");
  return hash.update(chunk).digest("hex");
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
