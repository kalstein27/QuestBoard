import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CODE_GRAPH_SCHEMA_VERSION, type CodeGraphSnapshot } from "../src/application/code-intelligence.js";
import { CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION } from "../src/application/code-map-persistence.js";
import { computeCodeMapSnapshotIdentity } from "../src/application/code-map-snapshot-identity.js";
import { stageCodeMapSnapshot, publishStagedCodeMapSnapshot, discardStagedCodeMapSnapshot } from "../src/adapters/code-intelligence/code-map-persistence.js";
import { CodeMapResourceError } from "../src/application/code-map-resource-error.js";

function legacyCanonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(legacyCanonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => JSON.stringify(key) + ":" + legacyCanonical(entry)).join(",") + "}";
  }
  return JSON.stringify(value);
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const indexedAt = "2026-12-04T00:00:00.000Z";
const nativeArtifactSha256 = hash("fixture native artifact");
const providerId = "scip-php";
const fingerprint = hash(JSON.stringify([providerId, nativeArtifactSha256, indexedAt]));
const provenance = [{ providerId, fidelity: "semantic-call" as const, freshness: "fresh" as const }];
function fixture(): CodeGraphSnapshot {
  return {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION, projectId: "snapshot-streaming", rootPath: "/fixture", indexedAt,
    nodes: Array.from({ length: 300 }, (_, i) => ({
      id: "node:" + i, kind: "method" as const, name: "한글🚀\"\\\n" + i,
      canonicalIdentity: "App\\Worker#" + i, language: "php",
      location: { path: "src/Worker.php", startLine: i + 1 },
      signature: ("文字🚀\ud800\t").repeat(32), provenance,
    })),
    relations: Array.from({ length: 299 }, (_, i) => ({
      id: "relation:" + i, from: "node:" + i, to: "node:" + (i + 1),
      kind: "calls" as const, confidence: 1, provenance,
      evidence: [{ location: { path: "src/Worker.php", startLine: i + 1, startColumn: 4 }, label: "実測🚀" }],
    })),
    providerRuns: [{ providerId, nativeArtifactSha256, indexedAt, fingerprint,
      nativeReferences: [{ canonicalIdentity: "App\\Worker#1", referenceOccurrenceCount: 1 }] }],
  };
}
test("bounded snapshot hashing exactly preserves legacy graph, provider-run and page identities", () => {
  const graph = fixture();
  const input = { projectId: graph.projectId, rootIdentity: "fixture", providerConfigFingerprint: "config",
    sourceManifestFingerprint: "manifest", graph };
  const graphDigest = hash(legacyCanonical(graph));
  const providerRunFingerprint = hash(legacyCanonical([{ providerId, nativeArtifactSha256, indexedAt, fingerprint }]));
  const snapshotId = hash(legacyCanonical({
    projectId: input.projectId, rootIdentity: input.rootIdentity,
    providerConfigFingerprint: input.providerConfigFingerprint,
    sourceManifestFingerprint: input.sourceManifestFingerprint, sourceIndexedAt: indexedAt,
    graphDigest, providerRunFingerprint,
  }));
  assert.ok(Buffer.byteLength(legacyCanonical(graph)) > 65536);
  assert.deepEqual(computeCodeMapSnapshotIdentity(input), { graphDigest, providerRunFingerprint, snapshotId });
  assert.deepEqual(computeCodeMapSnapshotIdentity({ ...input, graph: JSON.parse(JSON.stringify(graph)) }),
    { graphDigest, providerRunFingerprint, snapshotId });
  const changed = { ...graph, nodes: [...graph.nodes].reverse() };
  assert.notEqual(computeCodeMapSnapshotIdentity({ ...input, graph: changed }).graphDigest, graphDigest);
});

// Isolated child fault injection: never fill a real disk or patch the parent.
const faultChild = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [moduleUrl, storage, token, mode] = process.argv.slice(1);
  const snapshot = JSON.parse(fs.readFileSync(0, "utf8"));
  const original = fs.writeFileSync;
  let writes = 0;
  fs.writeFileSync = function (...args) {
    if (typeof args[0] !== "number") return original.apply(this, args);
    writes++;
    if (mode === "enospc") throw Object.assign(new Error("injected disk full"), { code: "ENOSPC" });
    original.apply(this, args);
    fs.writeSync(1, "READY\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  syncBuiltinESMExports();
  const { stageCodeMapSnapshot } = await import(moduleUrl);
  try {
    stageCodeMapSnapshot(storage, snapshot.projectId, token, snapshot);
    console.log(JSON.stringify({ writes, unexpectedSuccess: true }));
  } catch (error) {
    console.log(JSON.stringify({ writes, code: error.code, diagnostic: error.diagnostic }));
  }
`;
const persistenceUrl = new URL("../src/adapters/code-intelligence/code-map-persistence.js", import.meta.url).href;

test("oversize diagnosis takes precedence over disk write failure and killed writer cleanup is token-scoped", { timeout: 20000 }, async () => {
  const storage = mkdtempSync(join(tmpdir(), "qb-streamed-fault-"));
  const graph = fixture(), projectId = graph.projectId;
  const token = "12345678-1234-1234-1234-123456789abc";
  const other = "87654321-4321-4321-4321-cba987654321";
  const envelope = { formatVersion: CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION,
    graphSchemaVersion: graph.schemaVersion, projectId, rootIdentity: "fixture",
    providerConfigFingerprint: "config", persistedAt: indexedAt, graph };
  const dir = join(storage, "snapshots", hash(projectId));
  const current = join(dir, "snapshot.json");
  const otherPath = current + "." + other + ".staged";
  const env = { ...process.env, QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB: "16" };
  const args = (mode: string) => ["--input-type=module", "-e", faultChild, persistenceUrl, storage, token, mode];
  try {
    stageCodeMapSnapshot(storage, projectId, token, envelope);
    publishStagedCodeMapSnapshot(storage, projectId, token);
    const expected = readFileSync(current);
    const big = { ...envelope, graph: { ...graph, nodes: graph.nodes.map(n => ({ ...n, signature: "漢".repeat(22000) })) } };
    const bigInput = JSON.stringify(big);
    const oversize = spawnSync(process.execPath, args("enospc"), { input: bigInput, env, encoding: "utf8", timeout: 10000 });
    assert.equal(oversize.status, 0, oversize.stderr);
    const failure = JSON.parse(oversize.stdout);
    assert.equal(failure.diagnostic?.code, "snapshot_size_limit_exceeded", JSON.stringify(failure));
    assert.equal(failure.diagnostic.snapshotBytes, Buffer.byteLength(bigInput + "\n"));
    assert.equal(failure.writes, 0);
    const diskFull = spawnSync(process.execPath, args("enospc"), { input: JSON.stringify(envelope), env, encoding: "utf8", timeout: 10000 });
    assert.equal(diskFull.status, 0, diskFull.stderr);
    assert.deepEqual(JSON.parse(diskFull.stdout), { writes: 1, code: "ENOSPC" });
    assert.deepEqual(readdirSync(dir), ["snapshot.json"]);
    writeFileSync(otherPath, "other stage");
    writeFileSync(otherPath + ".tmp", "other temporary write");
    const child = spawn(process.execPath, args("kill"), { env, stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close");
    let ready = false;
    try {
      child.stdin.end(JSON.stringify(envelope));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("writer did not reach first write")), 5000);
        child.stdout.once("data", data => {
          clearTimeout(timer);
          ready = data.toString().includes("READY");
          if (ready) resolve(); else reject(new Error(data.toString()));
        });
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); if (!ready) reject(new Error("writer exited before first write")); });
      });
      const owned = readdirSync(dir).filter(name => name.startsWith("snapshot.json." + token + ".staged"));
      assert.equal(owned.length, 1);
      assert.ok(readFileSync(join(dir, owned[0]!)).length > 0);
    } finally {
      child.kill("SIGKILL");
      await closed;
    }
    discardStagedCodeMapSnapshot(storage, projectId, token);
    assert.deepEqual(readFileSync(current), expected);
    assert.deepEqual(readdirSync(dir).sort(), ["snapshot.json", "snapshot.json." + other + ".staged", "snapshot.json." + other + ".staged.tmp"].sort());
  } finally { rmSync(storage, { recursive: true, force: true }); }
});
test("bounded durable snapshot write preserves exact legacy UTF-8 bytes and rejects oversized publication", () => {
  const storage = mkdtempSync(join(tmpdir(), "qb-streamed-snapshot-"));
  const graph = fixture();
  const projectId = graph.projectId;
  const token = "12345678-1234-1234-1234-123456789abc";
  const envelope = { formatVersion: CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION,
    graphSchemaVersion: graph.schemaVersion, projectId, rootIdentity: "fixture", providerConfigFingerprint: "config",
    persistedAt: indexedAt, ...computeCodeMapSnapshotIdentity({
      projectId, rootIdentity: "fixture", providerConfigFingerprint: "config", graph,
    }), graph };
  const old = process.env.QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB;
  try {
    process.env.QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB = "16";
    const expected = JSON.stringify(envelope) + "\n";
    const dir = join(storage, "snapshots", hash(projectId));
    const current = join(dir, "snapshot.json");
    stageCodeMapSnapshot(storage, projectId, token, envelope);
    assert.deepEqual(readFileSync(current + "." + token + ".staged"), Buffer.from(expected));
    publishStagedCodeMapSnapshot(storage, projectId, token);
    assert.deepEqual(readFileSync(current), Buffer.from(expected));
    const big = { ...envelope, graph: { ...graph, nodes: graph.nodes.map(n => ({ ...n, signature: "漢".repeat(22000) })) } };
    const expectedBytes = Buffer.byteLength(JSON.stringify(big) + "\n");
    assert.ok(expectedBytes > 16 * 1048576);
    assert.throws(() => stageCodeMapSnapshot(storage, projectId, token, big), (error: unknown) => {
      assert.ok(error instanceof CodeMapResourceError);
      assert.equal(error.diagnostic.code, "snapshot_size_limit_exceeded");
      assert.equal(error.diagnostic.snapshotBytes, expectedBytes);
      return true;
    });
    assert.deepEqual(readFileSync(current), Buffer.from(expected));
    assert.deepEqual(readdirSync(dir), ["snapshot.json"]);
  } finally {
    if (old === undefined) delete process.env.QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB;
    else process.env.QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB = old;
    rmSync(storage, { recursive: true, force: true });
  }
});
