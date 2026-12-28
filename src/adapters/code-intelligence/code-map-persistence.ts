import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  CodeMapBucketDeltaCommitResult,
  CodeMapBucketDeltaInput,
  CodeMapBucketSnapshotMeta,
  CodeMapPersistedSnapshotStore,
  CodeMapRefreshJobReceipt,
  CodeMapSourceStateProvider,
  CodeMapSourceManifest,
  PersistedCodeMapSnapshotEnvelope,
  PersistedCodeMapSnapshotMetadata,
} from "../../application/code-map-persistence.js";
import {
  DEFAULT_CODE_MAP_IGNORED_DIRECTORIES,
  gitCodeMapPaths,
  safeCodeMapPath,
} from "./file-inventory.js";
import { isCodeMapPathExcluded } from "../../application/code-map-path-scope.js";
import { snapshotSizeError } from "../../application/code-map-resource-error.js";
import type { CodeMapSnapshotSize } from "../../application/code-map-persistence.js";
import {
  SqliteCodeMapBucketStore,
  discardStagedCodeMapBucketDelta,
  projectSnapshotSqlitePath,
  publishStagedCodeMapBucketDelta,
  stagedBucketDeltaPath,
  stagedBucketSqlitePath,
} from "./code-map-sqlite-store.js";

// Bounded configurable limit for large code snapshots.
function maxSnapshotBytes(): number {
  const raw = process.env.QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB?.trim();
  if (!raw) return 128 * 1024 * 1024;
  const mib = Number(raw);
  if (!Number.isSafeInteger(mib) || mib < 16 || mib > 2048) {
    throw new Error("QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB must be an integer from 16 to 2048");
  }
  return mib * 1024 * 1024;
}
const MAX_REFRESH_JOB_BYTES = 64 * 1024;
const DEFAULT_MAX_FILES = 50_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function projectSnapshotPath(storageRoot: string, projectId: string): string {
  return join(storageRoot, "snapshots", sha256(projectId), "snapshot.json");
}

function projectSnapshotMetaPath(storageRoot: string, projectId: string): string {
  return join(storageRoot, "snapshot-meta", `${sha256(projectId)}.json`);
}

function fileRevisionToken(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    // Snapshot writers always create a new inode and atomically rename.
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function buildSnapshotMetadata(
  snapshot: PersistedCodeMapSnapshotEnvelope,
  snapshotRevisionToken: string,
): PersistedCodeMapSnapshotMetadata {
  return {
    formatVersion: snapshot.formatVersion,
    graphSchemaVersion: snapshot.graphSchemaVersion,
    projectId: snapshot.projectId,
    rootIdentity: snapshot.rootIdentity,
    providerConfigFingerprint: snapshot.providerConfigFingerprint,
    ...(snapshot.sourceManifestFingerprint !== undefined ? { sourceManifestFingerprint: snapshot.sourceManifestFingerprint } : {}),
    ...(snapshot.sourceManifest !== undefined ? { sourceManifest: snapshot.sourceManifest } : {}),
    ...(snapshot.indexedExcludedPaths !== undefined ? { indexedExcludedPaths: snapshot.indexedExcludedPaths } : {}),
    ...(snapshot.graphDigest !== undefined ? { graphDigest: snapshot.graphDigest } : {}),
    ...(snapshot.snapshotId !== undefined ? { snapshotId: snapshot.snapshotId } : {}),
    ...(snapshot.providerRunFingerprint !== undefined ? { providerRunFingerprint: snapshot.providerRunFingerprint } : {}),
    persistedAt: snapshot.persistedAt,
    indexedAt: snapshot.graph.indexedAt,
    nodeCount: snapshot.graph.nodes.length,
    relationCount: snapshot.graph.relations.length,
    snapshotRevisionToken,
    ...(snapshot.graph.coverage?.providers ? {
      providerSummary: snapshot.graph.coverage.providers.map((provider) => ({
        providerId: provider.providerId,
        status: provider.status,
        nodeCount: provider.nodeCount,
      })),
    } : {}),
  };
}

function writeSnapshotMetadataFile(path: string, metadata: PersistedCodeMapSnapshotMetadata): void {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(metadata)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tempPath, path);
  } catch {
    rmSync(tempPath, { force: true });
    // Metadata sidecar is a best-effort read accelerator; snapshot.json remains authoritative.
  }
}

function stagedSnapshotPath(storageRoot: string, projectId: string, token: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)) {
    throw new TypeError("Invalid isolated snapshot publication token");
  }
  return projectSnapshotPath(storageRoot, projectId) + "." + token + ".staged";
}

function stagedSnapshotMetaPath(storageRoot: string, projectId: string, token: string): string {
  return join(storageRoot, "snapshot-meta", `${sha256(projectId)}.${token}.staged.json`);
}

/** Child prepares the same durable envelope without replacing the last-good snapshot. */
export function stageCodeMapSnapshot(storageRoot: string, projectId: string, token: string,
  snapshot: Parameters<CodeMapPersistedSnapshotStore["save"]>[1]): void {
  const path = stagedSnapshotPath(storageRoot, projectId, token);
  writeSnapshot(path, snapshot, path + ".tmp");
  const stagedToken = fileRevisionToken(path);
  if (stagedToken) {
    writeSnapshotMetadataFile(
      stagedSnapshotMetaPath(storageRoot, projectId, token),
      buildSnapshotMetadata(snapshot, stagedToken),
    );
    try {
      const stagedSqlite = stagedBucketSqlitePath(storageRoot, projectId, token);
      new SqliteCodeMapBucketStore(storageRoot).saveFullToPath(stagedSqlite, projectId, snapshot, stagedToken, true);
    } catch {
      // Bucket SQLite mirror is an accelerator; snapshot.json remains authoritative.
    }
  }
}

/** Called synchronously by the parent only after the trusted root/scope fence. */
export function publishStagedCodeMapSnapshot(storageRoot: string, projectId: string, token: string): void {
  const deltaPath = stagedBucketDeltaPath(storageRoot, projectId, token);
  if (existsSync(deltaPath)) {
    publishStagedCodeMapBucketDelta(storageRoot, projectId, token);
    rmSync(projectSnapshotMetaPath(storageRoot, projectId), { force: true });
    return;
  }
  const stagedPath = stagedSnapshotPath(storageRoot, projectId, token);
  const livePath = projectSnapshotPath(storageRoot, projectId);
  const stagedMetaPath = stagedSnapshotMetaPath(storageRoot, projectId, token);
  const liveMetaPath = projectSnapshotMetaPath(storageRoot, projectId);
  const stagedSqlite = stagedBucketSqlitePath(storageRoot, projectId, token);
  const liveSqlite = projectSnapshotSqlitePath(storageRoot, projectId);
  renameSync(stagedPath, livePath);
  const liveToken = fileRevisionToken(livePath);
  if (liveToken && existsSync(stagedMetaPath)) {
    try {
      const parsed = JSON.parse(readFileSync(stagedMetaPath, "utf8")) as PersistedCodeMapSnapshotMetadata;
      writeSnapshotMetadataFile(liveMetaPath, { ...parsed, snapshotRevisionToken: liveToken });
    } catch {
      rmSync(liveMetaPath, { force: true });
    } finally {
      rmSync(stagedMetaPath, { force: true });
    }
  } else {
    rmSync(stagedMetaPath, { force: true });
    rmSync(liveMetaPath, { force: true });
  }
  if (liveToken && existsSync(stagedSqlite)) {
    try {
      mkdirSync(dirname(liveSqlite), { recursive: true });
      rmSync(`${liveSqlite}-wal`, { force: true });
      rmSync(`${liveSqlite}-shm`, { force: true });
      renameSync(stagedSqlite, liveSqlite);
      new SqliteCodeMapBucketStore(storageRoot).updateLegacyJsonRevisionToken(projectId, liveToken);
    } catch {
      rmSync(stagedSqlite, { force: true });
      rmSync(`${stagedSqlite}-wal`, { force: true });
      rmSync(`${stagedSqlite}-shm`, { force: true });
    }
  } else {
    rmSync(stagedSqlite, { force: true });
    rmSync(`${stagedSqlite}-wal`, { force: true });
    rmSync(`${stagedSqlite}-shm`, { force: true });
  }
}

export function discardStagedCodeMapSnapshot(storageRoot: string, projectId: string, token: string): void {
  const path = stagedSnapshotPath(storageRoot, projectId, token);
  const metaPath = stagedSnapshotMetaPath(storageRoot, projectId, token);
  const stagedSqlite = stagedBucketSqlitePath(storageRoot, projectId, token);
  // The isolated parent retries discard on child close, including after a
  // timeout. Both names belong exclusively to this publication token.
  try {
    rmSync(path, { force: true });
  } finally {
    rmSync(path + ".tmp", { force: true });
    rmSync(metaPath, { force: true });
    rmSync(stagedSqlite, { force: true });
    rmSync(`${stagedSqlite}-wal`, { force: true });
    rmSync(`${stagedSqlite}-shm`, { force: true });
    discardStagedCodeMapBucketDelta(storageRoot, projectId, token);
  }
}

function streamSnapshot(snapshot: Parameters<CodeMapPersistedSnapshotStore["save"]>[1],
  consume: (chunk: string) => void): void {
    // Persist the same JSON envelope, but serialize the large graph arrays
    // incrementally. Graph/envelope values are plain JSON data. Preserve
    // property order, optional fields, UTF-8 bytes and the trailing newline.
    let parts: string[] = [];
    let partChars = 0;
    const flush = () => {
      if (parts.length === 0) return;
      consume(parts.length === 1 ? parts[0]! : parts.join(""));
      parts = [];
      partChars = 0;
    };
    const append = (text: string) => {
      parts.push(text);
      partChars += text.length;
      if (partChars >= 256 * 1024) flush();
    };
    const writeObject = (object: object, graph: boolean) => {
      append("{");
      let first = true;
      for (const [key, value] of Object.entries(object)) {
        const nestedGraph = !graph && key === "graph";
        const array = graph && Array.isArray(value);
        const encoded = nestedGraph || array ? undefined : JSON.stringify(value);
        if (!nestedGraph && !array && encoded === undefined) continue;
        if (!first) append(",");
        first = false;
        append(JSON.stringify(key) + ":");
        if (nestedGraph) {
          writeObject(value, true);
        } else if (array) {
          append("[");
          for (let i = 0; i < value.length; i++) {
            if (i) append(",");
            append(JSON.stringify(value[i]) ?? "null");
          }
          append("]");
        } else {
          append(encoded!);
        }
      }
      append("}");
    };
    writeObject(snapshot, false);
    append("\n");
    flush();
}

function writeSnapshot(path: string, snapshot: Parameters<CodeMapPersistedSnapshotStore["save"]>[1],
  temporaryPath = path + "." + process.pid + "." + randomUUID() + ".tmp"): void {
  const limitBytes = maxSnapshotBytes();
  // Preflight exact UTF-8 size without allocating the whole envelope or
  // touching disk. An oversized snapshot must report its size even on a
  // full filesystem. Serialization operates on the same synchronous data.
  let bytes = 0;
  streamSnapshot(snapshot, chunk => { bytes += Buffer.byteLength(chunk); });
  if (bytes > limitBytes) throw snapshotSizeError(bytes, limitBytes);
  mkdirSync(dirname(path), { recursive: true });
  let descriptor: number | undefined;
  let ownsTemporary = false;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    ownsTemporary = true;
    const fd = descriptor;
    streamSnapshot(snapshot, chunk => { writeFileSync(fd, chunk, "utf8"); });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, path);
  } finally {
    try {
      if (descriptor !== undefined) closeSync(descriptor);
    } finally {
      if (ownsTemporary) rmSync(temporaryPath, { force: true });
    }
  }
}

function projectRefreshJobPath(storageRoot: string, projectId: string): string {
  return join(storageRoot, "snapshots", sha256(projectId), "refresh-job.json");
}

function canonicalPathAllowingMissingLeaf(path: string): string {
  let cursor = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  return resolve(realpathSync.native(cursor), ...suffix);
}

export function assertCodeMapStorageRootOutsideProject(storageRoot: string, projectRoot: string): void {
  const canonicalProjectRoot = realpathSync.native(resolve(projectRoot));
  const canonicalStorageRoot = canonicalPathAllowingMissingLeaf(storageRoot);
  const relation = relative(canonicalProjectRoot, canonicalStorageRoot);
  const insideProject = relation === ""
    || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
  if (insideProject) {
    throw new Error("Code Map storage root must be outside the project checkout");
  }
}

export class FileSystemCodeMapPersistedSnapshotStore implements CodeMapPersistedSnapshotStore {
  readonly storageRoot: string;
  readonly #storageRoot: string;
  readonly #buckets: SqliteCodeMapBucketStore;

  constructor(storageRoot: string) {
    if (!storageRoot.trim()) throw new TypeError("Code Map snapshot storage root must not be empty");
    this.#storageRoot = resolve(storageRoot);
    this.storageRoot = this.#storageRoot;
    this.#buckets = new SqliteCodeMapBucketStore(this.#storageRoot);
  }

  readBucketMeta(projectId: string): CodeMapBucketSnapshotMeta | undefined {
    if (!this.#isSqliteAuthoritative(projectId)) return undefined;
    return this.#buckets.readMeta(projectId);
  }

  findReverseCallerPaths(projectId: string, targetPaths: readonly string[]): string[] {
    if (!this.#isSqliteAuthoritative(projectId)) return [];
    return this.#buckets.findReverseCallerPaths(projectId, targetPaths);
  }

  listUntouchedNativePhpPaths(projectId: string, dropPaths: ReadonlySet<string>): Set<string> {
    if (!this.#isSqliteAuthoritative(projectId)) return new Set();
    return this.#buckets.listUntouchedNativePhpPaths(projectId, dropPaths);
  }

  commitBucketDelta(projectId: string, delta: CodeMapBucketDeltaInput): CodeMapBucketDeltaCommitResult {
    const result = this.#buckets.applyBucketDelta(projectId, delta);
    rmSync(projectSnapshotMetaPath(this.#storageRoot, projectId), { force: true });
    return result;
  }

  #isSqliteAuthoritative(projectId: string): boolean {
    const meta = this.#buckets.readMeta(projectId);
    if (!meta) return false;
    const liveJsonToken = fileRevisionToken(projectSnapshotPath(this.#storageRoot, projectId));
    // If legacy snapshot.json exists and was modified out-of-band after sqlite recorded its token,
    // snapshot.json takes precedence (preserves tamper/oversize tests and external recovery).
    if (liveJsonToken && meta.legacyJsonRevisionToken !== liveJsonToken) return false;
    return true;
  }

  revisionToken(projectId: string): string | undefined {
    if (this.#isSqliteAuthoritative(projectId)) {
      const sqliteToken = this.#buckets.revisionToken(projectId);
      if (sqliteToken) return sqliteToken;
    }
    return fileRevisionToken(projectSnapshotPath(this.#storageRoot, projectId));
  }

  loadMetadata(projectId: string): PersistedCodeMapSnapshotMetadata | undefined {
    const liveJsonToken = fileRevisionToken(projectSnapshotPath(this.#storageRoot, projectId));
    if (this.#isSqliteAuthoritative(projectId)) {
      const sqliteMeta = this.#buckets.loadMetadata(projectId, liveJsonToken);
      if (sqliteMeta) return sqliteMeta;
    }
    if (!liveJsonToken) return undefined;
    const metaPath = projectSnapshotMetaPath(this.#storageRoot, projectId);
    try {
      if (!existsSync(metaPath)) return undefined;
      const stat = statSync(metaPath);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return undefined;
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<PersistedCodeMapSnapshotMetadata> | null;
      if (!parsed || typeof parsed !== "object" || parsed.snapshotRevisionToken !== liveJsonToken) {
        return undefined;
      }
      return parsed as PersistedCodeMapSnapshotMetadata;
    } catch {
      return undefined;
    }
  }

  load(projectId: string): unknown | undefined {
    const path = projectSnapshotPath(this.#storageRoot, projectId);
    if (this.#isSqliteAuthoritative(projectId)) {
      const meta = this.#buckets.readMeta(projectId);
      // When SQLite holds a newer incremental generation (merkle-v1) or snapshot.json is absent,
      // reconstruct the exact envelope from SQLite buckets.
      if (meta && (meta.digestAlgorithm === "merkle-v1" || !existsSync(path))) {
        return this.#buckets.loadFullEnvelope(projectId);
      }
    }
    if (!existsSync(path)) return undefined;
    const metadata = statSync(path);
    if (!metadata.isFile()) throw new Error("Persisted Code Map snapshot is not a regular file");
    const limitBytes = maxSnapshotBytes();
    if (metadata.size > limitBytes) throw snapshotSizeError(metadata.size, limitBytes);
    return JSON.parse(readFileSync(path, "utf8"));
  }

  snapshotSize(projectId: string): CodeMapSnapshotSize | undefined {
    try {
      const metadata = statSync(projectSnapshotPath(this.#storageRoot, projectId));
      if (!metadata.isFile()) return undefined;
      const bytes = metadata.size;
      const limitBytes = maxSnapshotBytes();
      const ratio = bytes / limitBytes;
      return { bytes, limitBytes, usagePercent: Math.round(ratio * 1000) / 10,
        environmentVariable: "QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB",
        ...(ratio > 1 ? { warning: "snapshot_size_limit_exceeded" as const }
          : ratio >= 0.8 ? { warning: "snapshot_near_size_limit" as const } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  loadRefreshJob(projectId: string): unknown | undefined {
    const path = projectRefreshJobPath(this.#storageRoot, projectId);
    if (!existsSync(path)) return undefined;
    const metadata = statSync(path);
    if (!metadata.isFile()) throw new Error("Persisted Code Map refresh job is not a regular file");
    if (metadata.size > MAX_REFRESH_JOB_BYTES) throw new Error("Persisted Code Map refresh job exceeds the read limit");
    return JSON.parse(readFileSync(path, "utf8"));
  }

  saveRefreshJob(projectId: string, receipt: CodeMapRefreshJobReceipt): void {
    const path = projectRefreshJobPath(this.#storageRoot, projectId);
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = `${JSON.stringify(receipt)}\n`;
    if (Buffer.byteLength(serialized) > MAX_REFRESH_JOB_BYTES) {
      throw new Error("Persisted Code Map refresh job exceeds the write limit");
    }

    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporaryPath, "wx", 0o600);
      writeFileSync(descriptor, serialized, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporaryPath, path);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      rmSync(temporaryPath, { force: true });
    }
  }

  save(projectId: string, snapshot: PersistedCodeMapSnapshotEnvelope): void {
    const path = projectSnapshotPath(this.#storageRoot, projectId);
    writeSnapshot(path, snapshot);
    const liveToken = fileRevisionToken(path);
    if (liveToken) {
      writeSnapshotMetadataFile(
        projectSnapshotMetaPath(this.#storageRoot, projectId),
        buildSnapshotMetadata(snapshot, liveToken),
      );
      try {
        this.#buckets.saveFull(projectId, snapshot, liveToken);
      } catch {
        // Bucket SQLite mirror is an accelerator; snapshot.json remains authoritative on mirror failure.
      }
    }
  }
}

export interface FileSystemCodeMapSourceStateOptions {
  maxFiles?: number;
  ignoredDirectories?: ReadonlySet<string>;
}

function portableRelativePath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(sep).join("/");
}

export class FileSystemCodeMapSourceStateProvider implements CodeMapSourceStateProvider {
  readonly #maxFiles: number;
  readonly #ignoredDirectories: ReadonlySet<string>;

  constructor(options: FileSystemCodeMapSourceStateOptions = {}) {
    this.#maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.#ignoredDirectories = options.ignoredDirectories ?? DEFAULT_CODE_MAP_IGNORED_DIRECTORIES;
  }

  rootIdentity(rootPath: string): string {
    const resolved = resolve(rootPath);
    const canonical = realpathSync.native(resolved);
    return sha256(canonical);
  }

  sourceManifestFingerprint(rootPath: string, excludedPaths?: readonly string[]): string {
    return this.sourceManifest(rootPath, excludedPaths).fingerprint;
  }

  sourceManifest(rootPath: string, excludedPaths?: readonly string[]): CodeMapSourceManifest {
    const root = realpathSync.native(resolve(rootPath));
    const gitPaths = gitCodeMapPaths(root);
    const entries: string[] = [];
    const excludeComposerVendor = existsSync(join(root, "composer.json"))
      && existsSync(join(root, "composer.lock"));
    let truncated = false;
    if (gitPaths) {
      const hash = createHash("sha256");
      let count = 0;
      for (const path of gitPaths) {
        if (isCodeMapPathExcluded(path, excludedPaths)) continue;
        if (excludeComposerVendor && path.startsWith("vendor/")) continue;
        if (path.split("/").some((segment) => this.#ignoredDirectories.has(segment))) continue;
        const full = resolve(root, path);
        let metadata;
        try {
          metadata = lstatSync(full, { bigint: true });
        } catch { continue; }
        if (!metadata.isFile()) continue;
        if (++count > this.#maxFiles) {
          truncated = true;
          hash.update("truncated:git:" + this.#maxFiles + "\n");
          process.emitWarning(
            "Code Map source manifest truncated to " + this.#maxFiles + " files; freshness is checked for a subset",
            { code: "QUESTBOARD_CODE_MAP_MANIFEST_TRUNCATED" },
          );
          break;
        }
        const entry = [path, String(metadata.size), String(metadata.mtimeNs)].join("\0");
        entries.push(entry);
        hash.update(entry).update("\n");
      }
      return { fingerprint: hash.digest("hex"), entries, truncated };
    }
    const directories = [root];

    while (directories.length > 0) {
      const directory = directories.pop()!;
      const children = readdirSync(directory, { withFileTypes: true });
      children.sort((left, right) => left.name.localeCompare(right.name));
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        const absolutePath = resolve(directory, child.name);
        const relativePath = portableRelativePath(root, absolutePath);
        if (excludeComposerVendor && (relativePath === "vendor" || relativePath.startsWith("vendor/"))) continue;
        if (child.isDirectory()) {
          // A wildcard matching a directory is not necessarily a recursive glob.
          if (!this.#ignoredDirectories.has(child.name)
            && !isCodeMapPathExcluded(relativePath, excludedPaths?.filter(path => !/[*?]/.test(path)))) directories.push(absolutePath);
          continue;
        }
        if (!child.isFile()) continue;
        if (!safeCodeMapPath(relativePath) || isCodeMapPathExcluded(relativePath, excludedPaths)) continue;
        const metadata = statSync(absolutePath, { bigint: true });
        if (entries.length >= this.#maxFiles) {
          truncated = true;
          entries.push("truncated:filesystem:" + this.#maxFiles);
          process.emitWarning(
            "Code Map source manifest truncated to " + this.#maxFiles + " files; freshness is checked for a subset",
            { code: "QUESTBOARD_CODE_MAP_MANIFEST_TRUNCATED" },
          );
          directories.length = 0;
          break;
        }
        entries.push(`${relativePath}\0${metadata.size}\0${metadata.mtimeNs}`);
      }
    }

    entries.sort();
    const hash = createHash("sha256");
    for (const entry of entries) hash.update(entry).update("\n");
    return { fingerprint: hash.digest("hex"), entries: entries.filter(entry => entry.includes("\0")), truncated };
  }
}
