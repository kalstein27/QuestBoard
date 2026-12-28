import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CodeGraphCoverage,
  CodeGraphSnapshot,
  CodeNode,
  CodeRelation,
} from "../../application/code-intelligence.js";

type CodeProviderRun = NonNullable<CodeGraphSnapshot["providerRuns"]>[number];
import type {
  CodeMapSourceManifest,
  PersistedCodeMapSnapshotEnvelope,
  PersistedCodeMapSnapshotMetadata,
} from "../../application/code-map-persistence.js";
import {
  CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION,
} from "../../application/code-map-persistence.js";
import {
  CODE_MAP_EXTERNAL_BUCKET_PATH,
  computeCodeMapBucketSha256,
  computeMerkleCodeMapGraphDigest,
  computeMerkleCodeMapSnapshotId,
} from "../../application/code-map-snapshot-identity.js";

export const CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION = 1 as const;
export const EXTERNAL_BUCKET_PATH = CODE_MAP_EXTERNAL_BUCKET_PATH;

export interface CodeMapBucketEntry {
  readonly path: string;
  readonly nodes: readonly CodeNode[];
  readonly relations: readonly CodeRelation[];
  readonly bucketSha256: string;
}

export interface CodeMapBucketMeta {
  readonly schemaVersion: typeof CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION;
  readonly formatVersion: typeof CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION;
  readonly graphSchemaVersion: CodeGraphSnapshot["schemaVersion"];
  readonly projectId: string;
  readonly rootPath: string;
  readonly rootIdentity: string;
  readonly providerConfigFingerprint: string;
  readonly sourceManifestFingerprint?: string;
  readonly sourceManifest?: CodeMapSourceManifest;
  readonly indexedExcludedPaths: readonly string[];
  readonly indexedAt: string;
  readonly persistedAt: string;
  readonly generation: number;
  readonly nodeCount: number;
  readonly relationCount: number;
  readonly graphDigest: string;
  readonly snapshotId: string;
  readonly providerRunFingerprint?: string;
  readonly digestAlgorithm?: "canonical-v1" | "merkle-v1";
  readonly coverage?: CodeGraphCoverage;
  readonly providerRuns?: readonly CodeProviderRun[];
  readonly unresolvedPhpMethodCalls?: readonly { name: string; count: number }[];
  /** Live revisionToken of legacy snapshot.json when this sqlite generation was committed. */
  readonly legacyJsonRevisionToken?: string;
}

export interface StagedCodeMapBucketDelta {
  readonly projectId: string;
  readonly expectedGeneration: number;
  readonly dropPaths: readonly string[];
  readonly updatedBuckets: readonly {
    path: string;
    nodes: readonly CodeNode[];
    relations: readonly CodeRelation[];
  }[];
  readonly externalNodesAddOrReplace?: readonly CodeNode[];
  readonly externalNodesRemoveIds?: readonly string[];
  readonly indexedAt: string;
  readonly persistedAt: string;
  readonly rootPath: string;
  readonly rootIdentity: string;
  readonly providerConfigFingerprint: string;
  readonly sourceManifestFingerprint?: string;
  readonly sourceManifest?: CodeMapSourceManifest;
  readonly indexedExcludedPaths: readonly string[];
  readonly coverage?: CodeGraphCoverage;
  readonly providerRuns?: readonly CodeProviderRun[];
  readonly unresolvedPhpMethodCalls?: readonly { name: string; count: number }[];
  readonly providerId?: string;
}

export interface BucketDeltaCommitResult {
  readonly generation: number;
  readonly snapshotId: string;
  readonly graphDigest: string;
  readonly nodeCount: number;
  readonly relationCount: number;
  readonly changedCodeNodeCount: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function bucketPathHash(projectId: string): string {
  return sha256Hex(projectId);
}

export function projectSnapshotSqlitePath(storageRoot: string, projectId: string): string {
  return join(storageRoot, "snapshot-buckets", `${bucketPathHash(projectId)}.sqlite`);
}

export function stagedBucketDeltaPath(storageRoot: string, projectId: string, token: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)) {
    throw new TypeError("Invalid isolated bucket delta publication token");
  }
  return join(storageRoot, "snapshot-buckets", `${bucketPathHash(projectId)}.${token}.delta.json`);
}

export function stagedBucketSqlitePath(storageRoot: string, projectId: string, token: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)) {
    throw new TypeError("Invalid isolated bucket sqlite publication token");
  }
  return join(storageRoot, "snapshot-buckets", `${bucketPathHash(projectId)}.${token}.staged.sqlite`);
}

export const computeBucketSha256 = computeCodeMapBucketSha256;
export const computeMerkleGraphDigest = computeMerkleCodeMapGraphDigest;
export const computeMerkleSnapshotId = computeMerkleCodeMapSnapshotId;

function versionlessPhpSymbolKey(node: CodeNode): string | undefined {
  const id = node.canonicalIdentity;
  if (id.startsWith("scip:php-project:")) {
    const rest = id.slice("scip:php-project:".length);
    const sep = rest.indexOf(":scip-php ");
    if (sep > 0) return rest.slice(sep + 1);
  }
  if (id.startsWith("scip:scip-php ")) {
    const sym = id.slice("scip:".length);
    const parts = sym.split(" ");
    if (parts.length >= 5 && parts[0] === "scip-php" && parts[1] === "composer") {
      return `${parts[0]} ${parts[1]} ${parts[2]} ${parts.slice(4).join(" ")}`;
    }
    return sym;
  }
  return undefined;
}

function exactScipSymbolKey(node: CodeNode): string | undefined {
  const id = node.canonicalIdentity;
  if (id.startsWith("scip:") && !id.startsWith("scip:php-project:")) {
    return id.slice("scip:".length);
  }
  return undefined;
}

function parsePhpClassKeyFromSymbol(symbol: string): { kind: "class" | "virtual_doc"; classKey: string } | undefined {
  if (!symbol.startsWith("scip-php ")) return undefined;
  const rawDescriptor = symbol.split(" ").at(-1);
  if (!rawDescriptor) return undefined;
  const phpPathIdx = rawDescriptor.toLowerCase().lastIndexOf(".php/");
  const stripped = (phpPathIdx >= 0 ? rawDescriptor.slice(phpPathIdx + 5) : rawDescriptor).replaceAll("`", "");
  const hashIdx = stripped.indexOf("#");
  if (hashIdx <= 0 || stripped.indexOf("#", hashIdx + 1) >= 0) return undefined;
  const className = stripped.slice(0, hashIdx).replaceAll("/", "\\").replace(/^\\+/, "");
  if (!className) return undefined;
  const member = stripped.slice(hashIdx + 1);
  if (member === "") return { kind: "class", classKey: className.toLowerCase() };
  return undefined;
}

function partitionGraphByFile(graph: CodeGraphSnapshot): Map<string, { nodes: CodeNode[]; relations: CodeRelation[] }> {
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
  for (const node of graph.nodes) {
    const path = node.location?.path || EXTERNAL_BUCKET_PATH;
    nodePath.set(node.id, path);
    ensure(path).nodes.push(node);
  }
  for (const relation of graph.relations) {
    const fromPath = nodePath.get(relation.from) ?? EXTERNAL_BUCKET_PATH;
    ensure(fromPath).relations.push(relation);
  }
  return buckets;
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;

    CREATE TABLE IF NOT EXISTS snapshot_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      meta_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS file_buckets (
      path TEXT PRIMARY KEY,
      nodes_json TEXT NOT NULL,
      relations_json TEXT NOT NULL,
      node_count INTEGER NOT NULL,
      relation_count INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bucket_hashes (
      path TEXT PRIMARY KEY,
      bucket_sha256 TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS cross_refs (
      from_path TEXT NOT NULL,
      to_path TEXT NOT NULL,
      PRIMARY KEY (from_path, to_path)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_cross_refs_to_path ON cross_refs(to_path);

    CREATE TABLE IF NOT EXISTS symbol_lookup (
      node_id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      canonical_identity TEXT NOT NULL,
      versionless_php TEXT,
      exact_scip TEXT,
      php_class_key TEXT,
      is_virtual_doc INTEGER NOT NULL DEFAULT 0,
      node_kind TEXT NOT NULL,
      node_name TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_symbol_path ON symbol_lookup(path);
    CREATE INDEX IF NOT EXISTS idx_symbol_vphp ON symbol_lookup(versionless_php) WHERE versionless_php IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_symbol_exact ON symbol_lookup(exact_scip) WHERE exact_scip IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_symbol_class ON symbol_lookup(php_class_key) WHERE php_class_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS class_hierarchy (
      from_path TEXT NOT NULL,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      provenance_json TEXT,
      PRIMARY KEY (from_path, from_id, to_id, kind)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_hierarchy_from_id ON class_hierarchy(from_id);
  `);
}

function openBucketDb(dbPath: string, readonly = false): DatabaseSync {
  if (!readonly) mkdirSync(dirname(dbPath), { recursive: true });
  const db = readonly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  if (!readonly) initSchema(db);
  else db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

/**
 * File-bucketed SQLite snapshot store using Node 24 built-in node:sqlite.
 * Enables O(changed files) incremental reads, 1-hop caller lookup, baseline
 * symbol resolution, Merkle graphDigest updates, and atomic WAL commits.
 */
export class SqliteCodeMapBucketStore {
  readonly #storageRoot: string;

  constructor(storageRoot: string) {
    this.#storageRoot = storageRoot;
  }

  dbPath(projectId: string): string {
    return projectSnapshotSqlitePath(this.#storageRoot, projectId);
  }

  exists(projectId: string): boolean {
    return existsSync(this.dbPath(projectId));
  }

  readMeta(projectId: string): CodeMapBucketMeta | undefined {
    const path = this.dbPath(projectId);
    if (!existsSync(path)) return undefined;
    let db: DatabaseSync | undefined;
    try {
      db = openBucketDb(path, true);
      const row = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      if (!row?.meta_json) return undefined;
      const parsed = JSON.parse(row.meta_json) as CodeMapBucketMeta;
      if (parsed.schemaVersion !== CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION) return undefined;
      return parsed;
    } catch {
      return undefined;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  revisionToken(projectId: string): string | undefined {
    const meta = this.readMeta(projectId);
    if (!meta) return undefined;
    return `sqlite:${meta.generation}:${meta.snapshotId}`;
  }

  loadMetadata(projectId: string, legacyJsonRevisionToken?: string): PersistedCodeMapSnapshotMetadata | undefined {
    const meta = this.readMeta(projectId);
    if (!meta) return undefined;
    // If legacy snapshot.json exists and was modified out-of-band after this sqlite generation, fail closed.
    if (legacyJsonRevisionToken && meta.legacyJsonRevisionToken !== legacyJsonRevisionToken) {
      return undefined;
    }
    return {
      formatVersion: meta.formatVersion,
      graphSchemaVersion: meta.graphSchemaVersion,
      projectId: meta.projectId,
      rootIdentity: meta.rootIdentity,
      providerConfigFingerprint: meta.providerConfigFingerprint,
      ...(meta.sourceManifestFingerprint !== undefined ? { sourceManifestFingerprint: meta.sourceManifestFingerprint } : {}),
      ...(meta.sourceManifest !== undefined ? { sourceManifest: meta.sourceManifest } : {}),
      indexedExcludedPaths: meta.indexedExcludedPaths,
      graphDigest: meta.graphDigest,
      snapshotId: meta.snapshotId,
      ...(meta.providerRunFingerprint !== undefined ? { providerRunFingerprint: meta.providerRunFingerprint } : {}),
      persistedAt: meta.persistedAt,
      indexedAt: meta.indexedAt,
      nodeCount: meta.nodeCount,
      relationCount: meta.relationCount,
      snapshotRevisionToken: `sqlite:${meta.generation}:${meta.snapshotId}`,
      ...(meta.coverage?.providers ? {
        providerSummary: meta.coverage.providers.map((provider) => ({
          providerId: provider.providerId,
          status: provider.status,
          nodeCount: provider.nodeCount,
        })),
      } : {}),
    };
  }

  /** Replaces the entire bucket store atomically from a full snapshot envelope. */
  saveFull(
    projectId: string,
    envelope: PersistedCodeMapSnapshotEnvelope,
    legacyJsonRevisionToken?: string,
  ): CodeMapBucketMeta {
    return this.saveFullToPath(this.dbPath(projectId), projectId, envelope, legacyJsonRevisionToken, false);
  }

  /** Builds a full bucket SQLite DB at an arbitrary path (used for staging isolated full refreshes). */
  saveFullToPath(
    targetPath: string,
    _projectId: string,
    envelope: PersistedCodeMapSnapshotEnvelope,
    legacyJsonRevisionToken?: string,
    finalizeSingleFile = false,
  ): CodeMapBucketMeta {
    const db = openBucketDb(targetPath, false);
    try {
      const prevRow = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      const prevGen = prevRow?.meta_json ? ((JSON.parse(prevRow.meta_json) as Partial<CodeMapBucketMeta>).generation ?? 0) : 0;
      const generation = prevGen + 1;

      const graph = envelope.graph;
      const buckets = partitionGraphByFile(graph);
      const nodePathById = new Map<string, string>();
      for (const node of graph.nodes) {
        nodePathById.set(node.id, node.location?.path || EXTERNAL_BUCKET_PATH);
      }

      const sortedBucketPaths = [...buckets.keys()].sort();
      const bucketHashes: Array<{ path: string; bucketSha256: string }> = [];

      const insertBucket = db.prepare(
        "INSERT INTO file_buckets(path, nodes_json, relations_json, node_count, relation_count) VALUES (?, ?, ?, ?, ?)",
      );
      const insertBucketHash = db.prepare(
        "INSERT INTO bucket_hashes(path, bucket_sha256) VALUES (?, ?)",
      );
      const insertCrossRef = db.prepare(
        "INSERT OR IGNORE INTO cross_refs(from_path, to_path) VALUES (?, ?)",
      );
      const insertSymbol = db.prepare(
        "INSERT INTO symbol_lookup(node_id, path, canonical_identity, versionless_php, exact_scip, php_class_key, is_virtual_doc, node_kind, node_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertHierarchy = db.prepare(
        "INSERT OR IGNORE INTO class_hierarchy(from_path, from_id, to_id, kind, provenance_json) VALUES (?, ?, ?, ?, ?)",
      );

      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM file_buckets; DELETE FROM bucket_hashes; DELETE FROM cross_refs; DELETE FROM symbol_lookup; DELETE FROM class_hierarchy;");

        const classNodeIds = new Set<string>();
        for (const bucketPath of sortedBucketPaths) {
          const { nodes, relations } = buckets.get(bucketPath)!;
          const bucketSha256 = computeBucketSha256(bucketPath, nodes, relations);
          bucketHashes.push({ path: bucketPath, bucketSha256 });
          insertBucket.run(
            bucketPath,
            JSON.stringify(nodes),
            JSON.stringify(relations),
            nodes.length,
            relations.length,
          );
          insertBucketHash.run(bucketPath, bucketSha256);
          for (const node of nodes) {
            const vphp = versionlessPhpSymbolKey(node) ?? null;
            const exact = exactScipSymbolKey(node) ?? null;
            const parsedClass = parsePhpClassKeyFromSymbol(vphp ?? exact ?? "");
            const isVirtualDoc = Boolean(
              node.signature?.includes("[PHPDoc @method virtual declaration]")
              || node.signature?.startsWith("PHPDoc @method virtual declaration"),
            );
            const phpClassKey = parsedClass?.kind === "class" ? parsedClass.classKey : null;
            if (phpClassKey) classNodeIds.add(node.id);
            insertSymbol.run(
              node.id,
              bucketPath,
              node.canonicalIdentity,
              vphp,
              exact,
              phpClassKey,
              isVirtualDoc ? 1 : 0,
              node.kind,
              node.name,
            );
          }
        }

        for (const bucketPath of sortedBucketPaths) {
          const { relations } = buckets.get(bucketPath)!;
          const seenTo = new Set<string>();
          for (const rel of relations) {
            const toPath = nodePathById.get(rel.to);
            if (toPath && toPath !== bucketPath && !seenTo.has(toPath)) {
              seenTo.add(toPath);
              insertCrossRef.run(bucketPath, toPath);
            }
            if (classNodeIds.has(rel.from)
              && (rel.kind === "extends" || rel.kind === "implements" || rel.kind === "contains"
                || (rel.kind === "depends_on" && rel.provenance?.some((p) => p.providerId === "questboard-php-ast")))) {
              insertHierarchy.run(
                bucketPath,
                rel.from,
                rel.to,
                rel.kind,
                rel.provenance ? JSON.stringify(rel.provenance) : null,
              );
            }
          }
        }

        const { graphDigest, providerRunFingerprint } = computeMerkleGraphDigest(bucketHashes, {
          schemaVersion: graph.schemaVersion,
          projectId: graph.projectId,
          rootPath: graph.rootPath,
          indexedAt: graph.indexedAt,
          ...(graph.coverage ? { coverage: graph.coverage } : {}),
          ...(graph.providerRuns ? { providerRuns: graph.providerRuns } : {}),
          ...(graph.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: graph.unresolvedPhpMethodCalls } : {}),
        });
        const snapshotId = envelope.snapshotId ?? computeMerkleSnapshotId({
          projectId: envelope.projectId,
          rootIdentity: envelope.rootIdentity,
          providerConfigFingerprint: envelope.providerConfigFingerprint,
          ...(envelope.sourceManifestFingerprint ? { sourceManifestFingerprint: envelope.sourceManifestFingerprint } : {}),
          indexedAt: graph.indexedAt,
          graphDigest,
          ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
        });

        const meta: CodeMapBucketMeta = {
          schemaVersion: CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION,
          formatVersion: envelope.formatVersion,
          graphSchemaVersion: envelope.graphSchemaVersion,
          projectId: envelope.projectId,
          rootPath: graph.rootPath,
          rootIdentity: envelope.rootIdentity,
          providerConfigFingerprint: envelope.providerConfigFingerprint,
          ...(envelope.sourceManifestFingerprint ? { sourceManifestFingerprint: envelope.sourceManifestFingerprint } : {}),
          ...(envelope.sourceManifest ? { sourceManifest: envelope.sourceManifest } : {}),
          indexedExcludedPaths: envelope.indexedExcludedPaths ?? [],
          indexedAt: graph.indexedAt,
          persistedAt: envelope.persistedAt,
          generation,
          nodeCount: graph.nodes.length,
          relationCount: graph.relations.length,
          graphDigest: envelope.graphDigest ?? graphDigest,
          snapshotId,
          digestAlgorithm: envelope.digestAlgorithm ?? "canonical-v1",
          ...(envelope.providerRunFingerprint ?? providerRunFingerprint
            ? { providerRunFingerprint: envelope.providerRunFingerprint ?? providerRunFingerprint } : {}),
          ...(graph.coverage ? { coverage: graph.coverage } : {}),
          ...(graph.providerRuns ? { providerRuns: graph.providerRuns } : {}),
          ...(graph.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: graph.unresolvedPhpMethodCalls } : {}),
          ...(legacyJsonRevisionToken ? { legacyJsonRevisionToken } : {}),
        };
        db.prepare("INSERT OR REPLACE INTO snapshot_meta(singleton, meta_json) VALUES (1, ?)").run(JSON.stringify(meta));
        db.exec("COMMIT");
        if (finalizeSingleFile) {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
        }
        return meta;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    } finally {
      db.close();
    }
  }

  /** Updates only legacyJsonRevisionToken after an atomic staged publish (~1 ms). */
  updateLegacyJsonRevisionToken(projectId: string, legacyJsonRevisionToken: string): void {
    const path = this.dbPath(projectId);
    if (!existsSync(path)) return;
    const db = openBucketDb(path, false);
    try {
      const row = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      if (!row?.meta_json) return;
      const meta = JSON.parse(row.meta_json) as CodeMapBucketMeta;
      const updated: CodeMapBucketMeta = { ...meta, legacyJsonRevisionToken };
      db.prepare("INSERT OR REPLACE INTO snapshot_meta(singleton, meta_json) VALUES (1, ?)").run(JSON.stringify(updated));
    } finally {
      db.close();
    }
  }

  /** O(1-hop callers) indexed SQL lookup without loading any graph JSON. */
  findReverseCallerPaths(projectId: string, targetPaths: readonly string[]): string[] {
    if (targetPaths.length === 0) return [];
    const path = this.dbPath(projectId);
    if (!existsSync(path)) return [];
    const db = openBucketDb(path, true);
    try {
      const results = new Set<string>();
      const stmt = db.prepare("SELECT from_path FROM cross_refs WHERE to_path = ?");
      for (const target of targetPaths) {
        const rows = stmt.all(target) as { from_path: string }[];
        for (const row of rows) {
          if (row.from_path !== EXTERNAL_BUCKET_PATH) results.add(row.from_path);
        }
      }
      return [...results].sort();
    } finally {
      db.close();
    }
  }

  /** Returns all untouched file paths containing at least one native SCIP PHP node. */
  listUntouchedNativePhpPaths(projectId: string, dropPaths: ReadonlySet<string>): Set<string> {
    const path = this.dbPath(projectId);
    const result = new Set<string>();
    if (!existsSync(path)) return result;
    const db = openBucketDb(path, true);
    try {
      const rows = db.prepare(
        "SELECT DISTINCT path FROM symbol_lookup WHERE path != ? AND canonical_identity LIKE 'scip:%' AND lower(path) LIKE '%.php'",
      ).all(EXTERNAL_BUCKET_PATH) as { path: string }[];
      for (const row of rows) {
        if (!dropPaths.has(row.path)) result.add(row.path);
      }
      return result;
    } finally {
      db.close();
    }
  }

  /**
   * Read-only preview of a bucket delta commit: computes the exact next
   * generation, Merkle graphDigest, snapshotId, counts, and adjusted coverage
   * without mutating live snapshot.sqlite (used by isolated refresh child).
   */
  previewBucketDelta(projectId: string, delta: StagedCodeMapBucketDelta): {
    result: BucketDeltaCommitResult;
    adjustedCoverage?: CodeGraphCoverage;
  } {
    const path = this.dbPath(projectId);
    const db = openBucketDb(path, true);
    try {
      const prevRow = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      if (!prevRow?.meta_json) {
        throw new Error("Cannot preview incremental bucket delta without an existing SQLite snapshot");
      }
      const prevMeta = JSON.parse(prevRow.meta_json) as CodeMapBucketMeta;
      if (prevMeta.generation !== delta.expectedGeneration) {
        throw new Error(`Snapshot generation mismatch: expected ${delta.expectedGeneration}, found ${prevMeta.generation}`);
      }
      const selectOldBucket = db.prepare("SELECT nodes_json, relations_json, node_count, relation_count FROM file_buckets WHERE path = ?");
      const changedNodeIds = new Set<string>();
      const oldBuckets = new Map<string, { nodes: CodeNode[]; relations: CodeRelation[] }>();
      const touchedPaths = new Set<string>([...delta.dropPaths, ...delta.updatedBuckets.map((b) => b.path)]);
      let nodeDelta = 0;
      let relationDelta = 0;
      let providerNodeDelta = 0;
      let providerRelationDelta = 0;
      const trackProviderId = delta.providerId;
      const hasProvider = (prov: readonly { providerId: string }[] | undefined) =>
        Boolean(trackProviderId && prov?.some((p) => p.providerId === trackProviderId));

      for (const bucketPath of touchedPaths) {
        const oldRow = selectOldBucket.get(bucketPath) as {
          nodes_json: string; relations_json: string; node_count: number; relation_count: number;
        } | undefined;
        if (oldRow) {
          nodeDelta -= oldRow.node_count;
          relationDelta -= oldRow.relation_count;
          const oldNodes = JSON.parse(oldRow.nodes_json) as CodeNode[];
          const oldRels = JSON.parse(oldRow.relations_json) as CodeRelation[];
          oldBuckets.set(bucketPath, { nodes: oldNodes, relations: oldRels });
          if (trackProviderId) {
            for (const n of oldNodes) if (hasProvider(n.provenance)) providerNodeDelta--;
            for (const r of oldRels) if (hasProvider(r.provenance)) providerRelationDelta--;
          }
        }
      }

      const hashOverrides = new Map<string, string | null>();
      for (const bucketPath of touchedPaths) hashOverrides.set(bucketPath, null);

      if (delta.externalNodesAddOrReplace?.length || delta.externalNodesRemoveIds?.length) {
        const oldExtRow = selectOldBucket.get(EXTERNAL_BUCKET_PATH) as {
          nodes_json: string; relations_json: string; node_count: number; relation_count: number;
        } | undefined;
        const extMap = new Map<string, CodeNode>();
        const oldExtRelations: CodeRelation[] = oldExtRow ? JSON.parse(oldExtRow.relations_json) : [];
        if (oldExtRow) {
          nodeDelta -= oldExtRow.node_count;
          relationDelta -= oldExtRow.relation_count;
          const oldExtNodes = JSON.parse(oldExtRow.nodes_json) as CodeNode[];
          for (const n of oldExtNodes) {
            extMap.set(n.id, n);
            if (hasProvider(n.provenance)) providerNodeDelta--;
          }
        }
        for (const id of delta.externalNodesRemoveIds ?? []) {
          if (extMap.delete(id)) changedNodeIds.add(id);
        }
        for (const n of delta.externalNodesAddOrReplace ?? []) {
          const prev = extMap.get(n.id);
          if (!prev || JSON.stringify(prev) !== JSON.stringify(n)) changedNodeIds.add(n.id);
          extMap.set(n.id, n);
        }
        if (extMap.size > 0 || oldExtRelations.length > 0) {
          const extNodes = [...extMap.values()];
          hashOverrides.set(EXTERNAL_BUCKET_PATH, computeBucketSha256(EXTERNAL_BUCKET_PATH, extNodes, oldExtRelations));
          nodeDelta += extNodes.length;
          relationDelta += oldExtRelations.length;
          if (trackProviderId) {
            for (const n of extNodes) if (hasProvider(n.provenance)) providerNodeDelta++;
          }
        } else {
          hashOverrides.set(EXTERNAL_BUCKET_PATH, null);
        }
      }

      const updatedBucketByPath = new Map(delta.updatedBuckets.map((b) => [b.path, b] as const));
      for (const bucket of delta.updatedBuckets) {
        hashOverrides.set(bucket.path, computeBucketSha256(bucket.path, bucket.nodes, bucket.relations));
        nodeDelta += bucket.nodes.length;
        relationDelta += bucket.relations.length;
        if (trackProviderId) {
          for (const n of bucket.nodes) if (hasProvider(n.provenance)) providerNodeDelta++;
          for (const r of bucket.relations) if (hasProvider(r.provenance)) providerRelationDelta++;
        }
      }

      for (const bucketPath of touchedPaths) {
        const oldBucket = oldBuckets.get(bucketPath);
        const newBucket = updatedBucketByPath.get(bucketPath);
        const oldNodeById = new Map((oldBucket?.nodes ?? []).map((n) => [n.id, n] as const));
        const newNodeById = new Map((newBucket?.nodes ?? []).map((n) => [n.id, n] as const));
        for (const [id, n] of oldNodeById) {
          const after = newNodeById.get(id);
          if (!after || JSON.stringify(n) !== JSON.stringify(after)) changedNodeIds.add(id);
        }
        for (const id of newNodeById.keys()) {
          if (!oldNodeById.has(id)) changedNodeIds.add(id);
        }
        const oldRelById = new Map((oldBucket?.relations ?? []).map((r) => [r.id, r] as const));
        const newRelById = new Map((newBucket?.relations ?? []).map((r) => [r.id, r] as const));
        for (const [id, r] of oldRelById) {
          const after = newRelById.get(id);
          if (!after || JSON.stringify(r) !== JSON.stringify(after)) {
            changedNodeIds.add(r.from);
            changedNodeIds.add(r.to);
          }
        }
        for (const [id, r] of newRelById) {
          if (!oldRelById.has(id)) {
            changedNodeIds.add(r.from);
            changedNodeIds.add(r.to);
          }
        }
      }

      const adjustedCoverage = delta.coverage && trackProviderId
        ? {
            ...delta.coverage,
            providers: delta.coverage.providers.map((p) =>
              p.providerId === trackProviderId
                ? {
                    ...p,
                    nodeCount: Math.max(0, p.nodeCount + providerNodeDelta),
                    relationCount: Math.max(0, p.relationCount + providerRelationDelta),
                  }
                : p),
          }
        : delta.coverage;

      const existingHashes = db.prepare("SELECT path, bucket_sha256 FROM bucket_hashes ORDER BY path").all() as {
        path: string; bucket_sha256: string;
      }[];
      const mergedHashMap = new Map<string, string>();
      for (const row of existingHashes) mergedHashMap.set(row.path, row.bucket_sha256);
      for (const [p, h] of hashOverrides) {
        if (h === null) mergedHashMap.delete(p);
        else mergedHashMap.set(p, h);
      }
      const sortedHashes = [...mergedHashMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([p, bucketSha256]) => ({ path: p, bucketSha256 }));

      const nodeCount = Math.max(0, prevMeta.nodeCount + nodeDelta);
      const relationCount = Math.max(0, prevMeta.relationCount + relationDelta);
      const generation = prevMeta.generation + 1;
      const { graphDigest, providerRunFingerprint } = computeMerkleGraphDigest(sortedHashes, {
        schemaVersion: prevMeta.graphSchemaVersion,
        projectId: delta.projectId,
        rootPath: delta.rootPath,
        indexedAt: delta.indexedAt,
        ...(adjustedCoverage ? { coverage: adjustedCoverage } : {}),
        ...(delta.providerRuns ? { providerRuns: delta.providerRuns } : {}),
        ...(delta.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: delta.unresolvedPhpMethodCalls } : {}),
      });
      const snapshotId = computeMerkleSnapshotId({
        projectId: delta.projectId,
        rootIdentity: delta.rootIdentity,
        providerConfigFingerprint: delta.providerConfigFingerprint,
        ...(delta.sourceManifestFingerprint ? { sourceManifestFingerprint: delta.sourceManifestFingerprint } : {}),
        indexedAt: delta.indexedAt,
        graphDigest,
        ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
      });
      return {
        result: {
          generation,
          snapshotId,
          graphDigest,
          nodeCount,
          relationCount,
          changedCodeNodeCount: changedNodeIds.size,
        },
        ...(adjustedCoverage ? { adjustedCoverage } : {}),
      };
    } finally {
      db.close();
    }
  }

  /**
   * Applies an O(changed files) incremental bucket delta inside one atomic SQLite
   * transaction and recomputes the Merkle graphDigest from bucket hashes (~2 ms).
   */
  applyBucketDelta(projectId: string, delta: StagedCodeMapBucketDelta): BucketDeltaCommitResult {
    const path = this.dbPath(projectId);
    const db = openBucketDb(path, false);
    try {
      const prevRow = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      if (!prevRow?.meta_json) {
        throw new Error("Cannot apply incremental bucket delta without an existing SQLite snapshot");
      }
      const prevMeta = JSON.parse(prevRow.meta_json) as CodeMapBucketMeta;
      if (prevMeta.generation !== delta.expectedGeneration) {
        throw new Error(`Snapshot generation mismatch: expected ${delta.expectedGeneration}, found ${prevMeta.generation}`);
      }

      const selectOldBucket = db.prepare("SELECT nodes_json, relations_json, node_count, relation_count FROM file_buckets WHERE path = ?");
      const deleteBucket = db.prepare("DELETE FROM file_buckets WHERE path = ?");
      const deleteBucketHash = db.prepare("DELETE FROM bucket_hashes WHERE path = ?");
      const deleteCrossRef = db.prepare("DELETE FROM cross_refs WHERE from_path = ?");
      const deleteSymbols = db.prepare("DELETE FROM symbol_lookup WHERE path = ?");
      const deleteHierarchy = db.prepare("DELETE FROM class_hierarchy WHERE from_path = ?");
      const insertBucket = db.prepare(
        "INSERT OR REPLACE INTO file_buckets(path, nodes_json, relations_json, node_count, relation_count) VALUES (?, ?, ?, ?, ?)",
      );
      const insertBucketHash = db.prepare(
        "INSERT OR REPLACE INTO bucket_hashes(path, bucket_sha256) VALUES (?, ?)",
      );
      const insertCrossRef = db.prepare(
        "INSERT OR IGNORE INTO cross_refs(from_path, to_path) VALUES (?, ?)",
      );
      const insertSymbol = db.prepare(
        "INSERT OR REPLACE INTO symbol_lookup(node_id, path, canonical_identity, versionless_php, exact_scip, php_class_key, is_virtual_doc, node_kind, node_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertHierarchy = db.prepare(
        "INSERT OR IGNORE INTO class_hierarchy(from_path, from_id, to_id, kind, provenance_json) VALUES (?, ?, ?, ?, ?)",
      );
      const lookupNodePath = db.prepare("SELECT path FROM symbol_lookup WHERE node_id = ?");

      db.exec("BEGIN IMMEDIATE");
      try {
        const changedNodeIds = new Set<string>();
        const oldBuckets = new Map<string, { nodes: CodeNode[]; relations: CodeRelation[] }>();
        const touchedPaths = new Set<string>([...delta.dropPaths, ...delta.updatedBuckets.map((b) => b.path)]);
        let nodeDelta = 0;
        let relationDelta = 0;
        let providerNodeDelta = 0;
        let providerRelationDelta = 0;
        const trackProviderId = delta.providerId;
        const hasProvider = (prov: readonly { providerId: string }[] | undefined) =>
          Boolean(trackProviderId && prov?.some((p) => p.providerId === trackProviderId));

        for (const bucketPath of touchedPaths) {
          const oldRow = selectOldBucket.get(bucketPath) as {
            nodes_json: string; relations_json: string; node_count: number; relation_count: number;
          } | undefined;
          if (oldRow) {
            nodeDelta -= oldRow.node_count;
            relationDelta -= oldRow.relation_count;
            const oldNodes = JSON.parse(oldRow.nodes_json) as CodeNode[];
            const oldRels = JSON.parse(oldRow.relations_json) as CodeRelation[];
            oldBuckets.set(bucketPath, { nodes: oldNodes, relations: oldRels });
            if (trackProviderId) {
              for (const n of oldNodes) if (hasProvider(n.provenance)) providerNodeDelta--;
              for (const r of oldRels) if (hasProvider(r.provenance)) providerRelationDelta--;
            }
          }
          deleteBucket.run(bucketPath);
          deleteBucketHash.run(bucketPath);
          deleteCrossRef.run(bucketPath);
          deleteSymbols.run(bucketPath);
          deleteHierarchy.run(bucketPath);
        }

        // Update external bucket if needed.
        if (delta.externalNodesAddOrReplace?.length || delta.externalNodesRemoveIds?.length) {
          const oldExtRow = selectOldBucket.get(EXTERNAL_BUCKET_PATH) as {
            nodes_json: string; relations_json: string; node_count: number; relation_count: number;
          } | undefined;
          const extMap = new Map<string, CodeNode>();
          const oldExtRelations: CodeRelation[] = oldExtRow ? JSON.parse(oldExtRow.relations_json) : [];
          if (oldExtRow) {
            nodeDelta -= oldExtRow.node_count;
            relationDelta -= oldExtRow.relation_count;
            for (const n of JSON.parse(oldExtRow.nodes_json) as CodeNode[]) {
              extMap.set(n.id, n);
              if (hasProvider(n.provenance)) providerNodeDelta--;
            }
          }
          for (const id of delta.externalNodesRemoveIds ?? []) {
            if (extMap.delete(id)) changedNodeIds.add(id);
          }
          for (const n of delta.externalNodesAddOrReplace ?? []) {
            const prev = extMap.get(n.id);
            if (!prev || JSON.stringify(prev) !== JSON.stringify(n)) changedNodeIds.add(n.id);
            extMap.set(n.id, n);
          }
          deleteSymbols.run(EXTERNAL_BUCKET_PATH);
          if (extMap.size > 0 || oldExtRelations.length > 0) {
            const extNodes = [...extMap.values()];
            const extSha = computeBucketSha256(EXTERNAL_BUCKET_PATH, extNodes, oldExtRelations);
            insertBucket.run(
              EXTERNAL_BUCKET_PATH,
              JSON.stringify(extNodes),
              JSON.stringify(oldExtRelations),
              extNodes.length,
              oldExtRelations.length,
            );
            insertBucketHash.run(EXTERNAL_BUCKET_PATH, extSha);
            nodeDelta += extNodes.length;
            relationDelta += oldExtRelations.length;
            for (const node of extNodes) {
              if (hasProvider(node.provenance)) providerNodeDelta++;
              insertSymbol.run(
                node.id, EXTERNAL_BUCKET_PATH, node.canonicalIdentity,
                versionlessPhpSymbolKey(node) ?? null, exactScipSymbolKey(node) ?? null,
                null, 0, node.kind, node.name,
              );
            }
          } else {
            deleteBucket.run(EXTERNAL_BUCKET_PATH);
            deleteBucketHash.run(EXTERNAL_BUCKET_PATH);
          }
        }

        // First pass: insert all updated buckets' nodes & symbols so cross_ref target lookups find newly added nodes.
        const newNodePathById = new Map<string, string>();
        const newClassNodeIds = new Set<string>();
        for (const bucket of delta.updatedBuckets) {
          const bucketSha256 = computeBucketSha256(bucket.path, bucket.nodes, bucket.relations);
          insertBucket.run(
            bucket.path,
            JSON.stringify(bucket.nodes),
            JSON.stringify(bucket.relations),
            bucket.nodes.length,
            bucket.relations.length,
          );
          insertBucketHash.run(bucket.path, bucketSha256);
          nodeDelta += bucket.nodes.length;
          relationDelta += bucket.relations.length;
          for (const node of bucket.nodes) {
            if (hasProvider(node.provenance)) providerNodeDelta++;
            newNodePathById.set(node.id, bucket.path);
            const vphp = versionlessPhpSymbolKey(node) ?? null;
            const exact = exactScipSymbolKey(node) ?? null;
            const parsedClass = parsePhpClassKeyFromSymbol(vphp ?? exact ?? "");
            const isVirtualDoc = Boolean(
              node.signature?.includes("[PHPDoc @method virtual declaration]")
              || node.signature?.startsWith("PHPDoc @method virtual declaration"),
            );
            const phpClassKey = parsedClass?.kind === "class" ? parsedClass.classKey : null;
            if (phpClassKey) newClassNodeIds.add(node.id);
            insertSymbol.run(
              node.id, bucket.path, node.canonicalIdentity,
              vphp, exact, phpClassKey, isVirtualDoc ? 1 : 0, node.kind, node.name,
            );
          }
          if (trackProviderId) {
            for (const r of bucket.relations) if (hasProvider(r.provenance)) providerRelationDelta++;
          }
        }

        // Second pass: insert cross_refs & class_hierarchy + compute exact changed node IDs for touched buckets.
        const updatedBucketByPath = new Map(delta.updatedBuckets.map((b) => [b.path, b] as const));
        for (const bucketPath of touchedPaths) {
          const oldBucket = oldBuckets.get(bucketPath);
          const newBucket = updatedBucketByPath.get(bucketPath);
          const oldNodeById = new Map((oldBucket?.nodes ?? []).map((n) => [n.id, n] as const));
          const newNodeById = new Map((newBucket?.nodes ?? []).map((n) => [n.id, n] as const));
          for (const [id, n] of oldNodeById) {
            const after = newNodeById.get(id);
            if (!after || JSON.stringify(n) !== JSON.stringify(after)) changedNodeIds.add(id);
          }
          for (const id of newNodeById.keys()) {
            if (!oldNodeById.has(id)) changedNodeIds.add(id);
          }
          const oldRelById = new Map((oldBucket?.relations ?? []).map((r) => [r.id, r] as const));
          const newRelById = new Map((newBucket?.relations ?? []).map((r) => [r.id, r] as const));
          for (const [id, r] of oldRelById) {
            const after = newRelById.get(id);
            if (!after || JSON.stringify(r) !== JSON.stringify(after)) {
              changedNodeIds.add(r.from);
              changedNodeIds.add(r.to);
            }
          }
          for (const [id, r] of newRelById) {
            if (!oldRelById.has(id)) {
              changedNodeIds.add(r.from);
              changedNodeIds.add(r.to);
            }
          }
        }

        for (const bucket of delta.updatedBuckets) {
          const seenTo = new Set<string>();
          for (const rel of bucket.relations) {
            let toPath = newNodePathById.get(rel.to);
            if (!toPath) {
              const row = lookupNodePath.get(rel.to) as { path?: string } | undefined;
              toPath = row?.path;
            }
            if (toPath && toPath !== bucket.path && !seenTo.has(toPath)) {
              seenTo.add(toPath);
              insertCrossRef.run(bucket.path, toPath);
            }
            if (newClassNodeIds.has(rel.from)
              && (rel.kind === "extends" || rel.kind === "implements" || rel.kind === "contains"
                || (rel.kind === "depends_on" && rel.provenance?.some((p) => p.providerId === "questboard-php-ast")))) {
              insertHierarchy.run(
                bucket.path,
                rel.from,
                rel.to,
                rel.kind,
                rel.provenance ? JSON.stringify(rel.provenance) : null,
              );
            }
          }
        }

        const bucketHashRows = db.prepare(
          "SELECT path, bucket_sha256 FROM bucket_hashes ORDER BY path",
        ).all() as { path: string; bucket_sha256: string }[];
        const nodeCount = Math.max(0, prevMeta.nodeCount + nodeDelta);
        const relationCount = Math.max(0, prevMeta.relationCount + relationDelta);
        const generation = prevMeta.generation + 1;

        const adjustedCoverage = delta.coverage && trackProviderId
          ? {
              ...delta.coverage,
              providers: delta.coverage.providers.map((p) =>
                p.providerId === trackProviderId
                  ? {
                      ...p,
                      nodeCount: Math.max(0, p.nodeCount + providerNodeDelta),
                      relationCount: Math.max(0, p.relationCount + providerRelationDelta),
                    }
                  : p),
            }
          : delta.coverage;

        const { graphDigest, providerRunFingerprint } = computeMerkleGraphDigest(
          bucketHashRows.map((row) => ({ path: row.path, bucketSha256: row.bucket_sha256 })),
          {
            schemaVersion: prevMeta.graphSchemaVersion,
            projectId: delta.projectId,
            rootPath: delta.rootPath,
            indexedAt: delta.indexedAt,
            ...(adjustedCoverage ? { coverage: adjustedCoverage } : {}),
            ...(delta.providerRuns ? { providerRuns: delta.providerRuns } : {}),
            ...(delta.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: delta.unresolvedPhpMethodCalls } : {}),
          },
        );
        const snapshotId = computeMerkleSnapshotId({
          projectId: delta.projectId,
          rootIdentity: delta.rootIdentity,
          providerConfigFingerprint: delta.providerConfigFingerprint,
          ...(delta.sourceManifestFingerprint ? { sourceManifestFingerprint: delta.sourceManifestFingerprint } : {}),
          indexedAt: delta.indexedAt,
          graphDigest,
          ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
        });

        const nextMeta: CodeMapBucketMeta = {
          schemaVersion: CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION,
          formatVersion: prevMeta.formatVersion,
          graphSchemaVersion: prevMeta.graphSchemaVersion,
          projectId: delta.projectId,
          rootPath: delta.rootPath,
          rootIdentity: delta.rootIdentity,
          providerConfigFingerprint: delta.providerConfigFingerprint,
          ...(delta.sourceManifestFingerprint ? { sourceManifestFingerprint: delta.sourceManifestFingerprint } : {}),
          ...(delta.sourceManifest ? { sourceManifest: delta.sourceManifest } : {}),
          indexedExcludedPaths: delta.indexedExcludedPaths,
          indexedAt: delta.indexedAt,
          persistedAt: delta.persistedAt,
          generation,
          nodeCount,
          relationCount,
          graphDigest,
          snapshotId,
          digestAlgorithm: "merkle-v1",
          ...(providerRunFingerprint ? { providerRunFingerprint } : {}),
          ...(adjustedCoverage ? { coverage: adjustedCoverage } : {}),
          ...(delta.providerRuns ? { providerRuns: delta.providerRuns } : {}),
          ...(delta.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: delta.unresolvedPhpMethodCalls } : {}),
          // Preserve legacyJsonRevisionToken so we detect out-of-band snapshot.json edits while
          // recognizing that snapshot.sqlite is now ahead of the old snapshot.json.
          ...(prevMeta.legacyJsonRevisionToken ? { legacyJsonRevisionToken: prevMeta.legacyJsonRevisionToken } : {}),
        };
        db.prepare("INSERT OR REPLACE INTO snapshot_meta(singleton, meta_json) VALUES (1, ?)").run(JSON.stringify(nextMeta));
        db.exec("COMMIT");
        return {
          generation,
          snapshotId,
          graphDigest,
          nodeCount,
          relationCount,
          changedCodeNodeCount: changedNodeIds.size,
        };
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    } finally {
      db.close();
    }
  }

  /** Reconstructs the complete envelope from all SQLite buckets (for legacy full-graph consumers). */
  loadFullEnvelope(projectId: string): PersistedCodeMapSnapshotEnvelope | undefined {
    const path = this.dbPath(projectId);
    if (!existsSync(path)) return undefined;
    const db = openBucketDb(path, true);
    try {
      const metaRow = db.prepare("SELECT meta_json FROM snapshot_meta WHERE singleton = 1").get() as { meta_json?: string } | undefined;
      if (!metaRow?.meta_json) return undefined;
      const meta = JSON.parse(metaRow.meta_json) as CodeMapBucketMeta;
      if (meta.schemaVersion !== CODE_MAP_SQLITE_BUCKET_SCHEMA_VERSION) return undefined;
      const rows = db.prepare("SELECT nodes_json, relations_json FROM file_buckets ORDER BY path").all() as {
        nodes_json: string; relations_json: string;
      }[];
      const nodes: CodeNode[] = [];
      const relations: CodeRelation[] = [];
      for (const row of rows) {
        for (const n of JSON.parse(row.nodes_json) as CodeNode[]) nodes.push(n);
        for (const r of JSON.parse(row.relations_json) as CodeRelation[]) relations.push(r);
      }
      const graph: CodeGraphSnapshot = {
        schemaVersion: meta.graphSchemaVersion,
        projectId: meta.projectId,
        rootPath: meta.rootPath,
        indexedAt: meta.indexedAt,
        nodes,
        relations,
        ...(meta.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: meta.unresolvedPhpMethodCalls } : {}),
        ...(meta.providerRuns ? { providerRuns: meta.providerRuns } : {}),
        ...(meta.coverage ? { coverage: meta.coverage } : {}),
      };
      return {
        formatVersion: meta.formatVersion,
        graphSchemaVersion: meta.graphSchemaVersion,
        projectId: meta.projectId,
        rootIdentity: meta.rootIdentity,
        providerConfigFingerprint: meta.providerConfigFingerprint,
        ...(meta.sourceManifestFingerprint ? { sourceManifestFingerprint: meta.sourceManifestFingerprint } : {}),
        ...(meta.sourceManifest ? { sourceManifest: meta.sourceManifest } : {}),
        indexedExcludedPaths: meta.indexedExcludedPaths,
        graphDigest: meta.graphDigest,
        snapshotId: meta.snapshotId,
        ...(meta.providerRunFingerprint ? { providerRunFingerprint: meta.providerRunFingerprint } : {}),
        ...(meta.digestAlgorithm ? { digestAlgorithm: meta.digestAlgorithm } : {}),
        persistedAt: meta.persistedAt,
        graph,
      };
    } finally {
      db.close();
    }
  }

  /** Targeted SQL lookup of untouched baseline nodes + hierarchy needed for SCIP delta normalization. */
  loadBaselineContextForDelta(
    projectId: string,
    referencedSymbols: readonly string[],
    dropPaths: ReadonlySet<string>,
  ): {
    nodes: CodeNode[];
    relations: Pick<CodeRelation, "from" | "to" | "kind" | "provenance">[];
  } {
    const path = this.dbPath(projectId);
    if (!existsSync(path) || referencedSymbols.length === 0) return { nodes: [], relations: [] };
    const db = openBucketDb(path, true);
    try {
      const targetPaths = new Set<string>();
      const stmtVphp = db.prepare("SELECT path FROM symbol_lookup WHERE versionless_php = ?");
      const stmtExact = db.prepare("SELECT path FROM symbol_lookup WHERE exact_scip = ?");
      const stmtClass = db.prepare("SELECT path FROM symbol_lookup WHERE php_class_key = ?");

      for (const sym of referencedSymbols) {
        const vphp = sym.startsWith("scip-php composer ")
          ? (() => {
              const parts = sym.split(" ");
              return parts.length >= 5 ? `${parts[0]} ${parts[1]} ${parts[2]} ${parts.slice(4).join(" ")}` : sym;
            })()
          : undefined;
        if (vphp) {
          for (const row of stmtVphp.all(vphp) as { path: string }[]) {
            if (!dropPaths.has(row.path) && row.path !== EXTERNAL_BUCKET_PATH) targetPaths.add(row.path);
          }
        }
        for (const row of stmtExact.all(sym) as { path: string }[]) {
          if (!dropPaths.has(row.path) && row.path !== EXTERNAL_BUCKET_PATH) targetPaths.add(row.path);
        }
        // Also resolve class-name keys directly (e.g. from PHP AST calls/ancestors)
        if (!sym.includes(" ")) {
          for (const row of stmtClass.all(sym.toLowerCase()) as { path: string }[]) {
            if (!dropPaths.has(row.path) && row.path !== EXTERNAL_BUCKET_PATH) targetPaths.add(row.path);
          }
        }
      }

      // Bounded transitive ancestor expansion via class_hierarchy so extends/implements/trait chains resolve.
      const visitedPaths = new Set<string>(targetPaths);
      let frontierPaths = [...targetPaths];
      const stmtHier = db.prepare(
        "SELECT DISTINCT s.path AS to_path FROM class_hierarchy h JOIN symbol_lookup s ON s.node_id = h.to_id WHERE h.from_path = ?",
      );
      for (let depth = 0; depth < 16 && frontierPaths.length > 0 && visitedPaths.size < 256; depth++) {
        const next: string[] = [];
        for (const p of frontierPaths) {
          for (const row of stmtHier.all(p) as { to_path: string }[]) {
            if (!row.to_path || dropPaths.has(row.to_path) || row.to_path === EXTERNAL_BUCKET_PATH || visitedPaths.has(row.to_path)) continue;
            visitedPaths.add(row.to_path);
            next.push(row.to_path);
            if (visitedPaths.size >= 256) break;
          }
          if (visitedPaths.size >= 256) break;
        }
        frontierPaths = next;
      }

      const nodes: CodeNode[] = [];
      const relations: Pick<CodeRelation, "from" | "to" | "kind" | "provenance">[] = [];
      const stmtBucket = db.prepare("SELECT nodes_json FROM file_buckets WHERE path = ?");
      const stmtHierRows = db.prepare("SELECT from_id, to_id, kind, provenance_json FROM class_hierarchy WHERE from_path = ?");
      for (const p of visitedPaths) {
        const row = stmtBucket.get(p) as { nodes_json?: string } | undefined;
        if (row?.nodes_json) {
          for (const n of JSON.parse(row.nodes_json) as CodeNode[]) nodes.push(n);
        }
        for (const h of stmtHierRows.all(p) as {
          from_id: string; to_id: string; kind: CodeRelation["kind"]; provenance_json: string | null;
        }[]) {
          relations.push({
            from: h.from_id,
            to: h.to_id,
            kind: h.kind,
            ...(h.provenance_json ? { provenance: JSON.parse(h.provenance_json) as NonNullable<CodeRelation["provenance"]> } : {}),
          });
        }
      }
      return { nodes, relations };
    } finally {
      db.close();
    }
  }
}

export function stageCodeMapBucketDelta(
  storageRoot: string,
  projectId: string,
  token: string,
  delta: StagedCodeMapBucketDelta,
): BucketDeltaCommitResult {
  const store = new SqliteCodeMapBucketStore(storageRoot);
  const { result } = store.previewBucketDelta(projectId, delta);
  const path = stagedBucketDeltaPath(storageRoot, projectId, token);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(delta), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  return result;
}

export function publishStagedCodeMapBucketDelta(
  storageRoot: string,
  projectId: string,
  token: string,
): BucketDeltaCommitResult {
  const path = stagedBucketDeltaPath(storageRoot, projectId, token);
  const delta = JSON.parse(readFileSync(path, "utf8")) as StagedCodeMapBucketDelta;
  try {
    return new SqliteCodeMapBucketStore(storageRoot).applyBucketDelta(projectId, delta);
  } finally {
    rmSync(path, { force: true });
  }
}

export function discardStagedCodeMapBucketDelta(storageRoot: string, projectId: string, token: string): void {
  const path = stagedBucketDeltaPath(storageRoot, projectId, token);
  rmSync(path, { force: true });
}
