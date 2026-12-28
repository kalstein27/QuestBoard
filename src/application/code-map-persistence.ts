import type {
  CodeGraphCoverage,
  CodeGraphSnapshot,
  CodeNode,
  CodeProviderRunEvidence,
  CodeRelation,
} from "./code-intelligence.js";
import type { CodeMapResourceDiagnostic } from "./code-map-resource-error.js";

export interface CodeMapSnapshotSize {
  bytes: number;
  limitBytes: number;
  usagePercent: number;
  warning?: "snapshot_near_size_limit" | "snapshot_size_limit_exceeded";
  environmentVariable: "QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB";
}

export const CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION = 1 as const;

export type CodeMapSnapshotSource = "fresh-index" | "persisted";
export type CodeMapSnapshotFreshness = "current" | "stale" | "unknown";
export type CodeMapSnapshotStaleReason = "source_changed" | "source_check_failed" | "snapshot_save_failed" | "index_scope_changed";

export interface CodeMapSourceManifest {
  fingerprint: string;
  /** File metadata only, no contents. Entries are bounded by the inventory limit. */
  entries: readonly string[];
  truncated: boolean;
}
export type CodeMapHydrationRejectReason =
  | "corrupt"
  | "format_changed"
  | "schema_changed"
  | "project_changed"
  | "root_changed"
  | "provider_changed"
  | "storage_inside_project"
  | "graph_invalid"
  | "identity_invalid";

export interface PersistedCodeMapSnapshotEnvelope {
  formatVersion: typeof CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION;
  graphSchemaVersion: CodeGraphSnapshot["schemaVersion"];
  projectId: string;
  rootIdentity: string;
  providerConfigFingerprint: string;
  sourceManifestFingerprint?: string;
  sourceManifest?: CodeMapSourceManifest;
  indexedExcludedPaths?: readonly string[];
  /** Additive exact-content/run pin. Legacy snapshots without these remain unpinned. */
  graphDigest?: string;
  snapshotId?: string;
  providerRunFingerprint?: string;
  /** Optional digest algorithm discriminator; absent means legacy canonical-v1. */
  digestAlgorithm?: "canonical-v1" | "merkle-v1";
  persistedAt: string;
  graph: CodeGraphSnapshot;
}

export interface PersistedCodeMapSnapshotMetadata {
  formatVersion: typeof CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION;
  graphSchemaVersion: CodeGraphSnapshot["schemaVersion"];
  projectId: string;
  rootIdentity: string;
  providerConfigFingerprint: string;
  sourceManifestFingerprint?: string;
  sourceManifest?: CodeMapSourceManifest;
  indexedExcludedPaths?: readonly string[];
  graphDigest?: string;
  snapshotId?: string;
  providerRunFingerprint?: string;
  persistedAt: string;
  indexedAt: string;
  nodeCount: number;
  relationCount: number;
  /** Exact live revision token of snapshot.json when this metadata was committed. */
  snapshotRevisionToken: string;
  providerSummary?: readonly {
    providerId: string;
    status: "fresh" | "stale" | "failed";
    nodeCount: number;
  }[];
}

export interface CodeMapBucketSnapshotMeta {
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
  readonly coverage?: CodeGraphCoverage;
  readonly providerRuns?: readonly CodeProviderRunEvidence[];
}

export interface CodeMapBucketDeltaInput {
  readonly projectId: string;
  readonly expectedGeneration: number;
  readonly dropPaths: readonly string[];
  readonly updatedBuckets: readonly {
    readonly path: string;
    readonly nodes: readonly CodeNode[];
    readonly relations: readonly CodeRelation[];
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
  readonly providerRuns?: readonly CodeProviderRunEvidence[];
  readonly unresolvedPhpMethodCalls?: readonly { name: string; count: number }[];
  readonly providerId?: string;
}

export interface CodeMapBucketDeltaCommitResult {
  readonly generation: number;
  readonly snapshotId: string;
  readonly graphDigest: string;
  readonly nodeCount: number;
  readonly relationCount: number;
  readonly changedCodeNodeCount: number;
}

export interface CodeMapPersistedSnapshotStore {
  load(projectId: string): unknown | undefined;
  /** Lightweight metadata sidecar pinned to live snapshot revisionToken; never parses graph. */
  loadMetadata?(projectId: string): PersistedCodeMapSnapshotMetadata | undefined;
  /** Cheap transaction-time revision pin; never deserialize a raw graph. */
  revisionToken?(projectId: string): string | undefined;
  snapshotSize?(projectId: string): CodeMapSnapshotSize | undefined;
  save(projectId: string, snapshot: PersistedCodeMapSnapshotEnvelope): void;
  /** Optional storage root exposure for file-bucket SQLite incremental paths. */
  storageRoot?: string;
  /** Authoritative bucket metadata (undefined when bucket store is absent or superseded by snapshot.json). */
  readBucketMeta?(projectId: string): CodeMapBucketSnapshotMeta | undefined;
  /** Indexed 1-hop reverse caller lookup without loading graph JSON. */
  findReverseCallerPaths?(projectId: string, targetPaths: readonly string[]): string[];
  /** Indexed list of untouched native PHP file paths. */
  listUntouchedNativePhpPaths?(projectId: string, dropPaths: ReadonlySet<string>): Set<string>;
  /** Atomically commit (or stage in isolated mode) an O(changed files) bucket delta. */
  commitBucketDelta?(projectId: string, delta: CodeMapBucketDeltaInput): CodeMapBucketDeltaCommitResult;
}

export interface CodeMapSourceStateProvider {
  rootIdentity(rootPath: string): string;
  sourceManifestFingerprint(rootPath: string, excludedPaths?: readonly string[]): string;
  sourceManifest?(rootPath: string, excludedPaths?: readonly string[]): CodeMapSourceManifest;
}

export interface CodeMapPersistenceConfig {
  store: CodeMapPersistedSnapshotStore;
  sourceState: CodeMapSourceStateProvider;
  providerConfigFingerprint: string;
  rootPathForProject?: (projectId: string) => string | undefined;
  excludedPathsForProject?: (projectId: string) => readonly string[] | undefined;
  validateStorageRootForProject?: (rootPath: string) => void;
  now?: () => string;
}

export interface CodeMapSnapshotLifecycleState {
  snapshotSource: CodeMapSnapshotSource;
  freshness: CodeMapSnapshotFreshness;
  staleReason?: CodeMapSnapshotStaleReason;
  changedPaths?: readonly { path: string; change: "added" | "modified" | "deleted" }[];
  changedPathCount?: number;
  changedPathsTruncated?: boolean;
  /** A previous disk snapshot remains, and the newest refresh was rejected. */
  persistenceWarning?: string;
}

export interface CodeMapHydrationDiagnostic {
  hydrationRejectReason: CodeMapHydrationRejectReason;
}

export type CodeMapRefreshJobState = "running" | "succeeded" | "failed";
export type CodeMapRefreshJobPhase = "queued" | "indexing" | "complete" | "interrupted";

export interface CodeMapRefreshJobReceipt {
  jobId: string;
  projectId: string;
  providerId: string;
  state: CodeMapRefreshJobState;
  phase: CodeMapRefreshJobPhase;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  indexedAt?: string;
  mode?: "full" | "incremental" | "cache-hit";
  nodeCount?: number;
  relationCount?: number;
  changedCodeNodeCount?: number;
  changedArchitectureNodeCount?: number;
  /** Bounded incremental decision recorded for this refresh (reason if declined). */
  incremental?: import("./code-map-index-observability.js").CodeMapIncrementalDecision;
  /** Bounded OS-independent timings and external indexer execution evidence. */
  diagnostics?: import("./code-map-index-observability.js").CodeMapIndexDiagnostics;
  error?: CodeMapResourceDiagnostic | {
    code: "refresh_failed" | "refresh_interrupted";
    message: string;
  };
}

export interface CodeMapPersistedSnapshotStore {
  loadRefreshJob?(projectId: string): unknown | undefined;
  saveRefreshJob?(projectId: string, receipt: CodeMapRefreshJobReceipt): void;
}
