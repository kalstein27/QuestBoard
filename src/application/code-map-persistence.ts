import type { CodeGraphSnapshot } from "./code-intelligence.js";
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

export interface CodeMapPersistedSnapshotStore {
  load(projectId: string): unknown | undefined;
  /** Lightweight metadata sidecar pinned to live snapshot.json revisionToken; never parses graph. */
  loadMetadata?(projectId: string): PersistedCodeMapSnapshotMetadata | undefined;
  /** Cheap transaction-time revision pin; never deserialize a raw graph. */
  revisionToken?(projectId: string): string | undefined;
  snapshotSize?(projectId: string): CodeMapSnapshotSize | undefined;
  save(projectId: string, snapshot: PersistedCodeMapSnapshotEnvelope): void;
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
