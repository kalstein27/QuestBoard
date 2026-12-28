import { randomUUID } from "node:crypto";
import { createCodeMapIndexObserver, indexDiagnosticsFromError, measureCodeMapIndexStage,
  recordCodeMapIncrementalDecision, type CodeMapIndexDiagnostics } from "./code-map-index-observability.js";
import { findCodeMapResourceError } from "./code-map-resource-error.js";
import type { CodeMapSnapshotSize } from "./code-map-persistence.js";
import {
  computeCodeMapSnapshotIdentity,
  computeMerkleCodeMapSnapshotIdentity,
  type CodeMapSnapshotIdentity,
} from "./code-map-snapshot-identity.js";
import {
  assertValidCodeGraphSnapshot,
  type CodeGraphSnapshot,
  type CodeNode,
  type CodeIndexRequest,
  type CodeIntelligenceProvider,
} from "./code-intelligence.js";
import {
  overlayCodeMapTasks,
  type CodeMapTaskLink,
  type CodeMapTaskOverlay,
} from "./code-map-overlay.js";
import {
  projectCodeArchitecture,
  type CodeArchitectureProjection,
} from "./code-map-projection.js";
import {
  createCodeSourceSubsystemRead,
  queryCodeSourceSubsystems,
  type CodeSourceSubsystemQueryInput,
  type CodeSourceSubsystemQueryResult,
  type CodeSourceSubsystemRead,
} from "./code-map-subsystem-read.js";
import {
  inferCodeLanguageFromPath,
  materializeCodeFileHierarchy,
  type CodeFileInventory,
} from "./code-map-hierarchy.js";
import { normalizeCodeMapExcludedPaths, scopedCodeMapFiles, scopedCodeMapGraph } from "./code-map-path-scope.js";
import {
  inspectCodeMapPreflight,
  type CodeMapPreflightReport,
} from "./code-map-preflight.js";
import {
  CodeMapQueryError,
  queryCodeGraph,
  type CodeMapQueryInput,
  type CodeMapQueryResult,
} from "./code-map-query.js";
import {
  queryCodeMapContinuations,
  type CodeMapContinuationQueryInput,
  type CodeMapContinuationResult,
} from "./code-map-continuation.js";
import {
  CodeMapProviderRegistry,
  CodeProviderLifecycleError,
  type CodeMapProviderCapabilityReport,
  type CodeProviderInstallRequest,
} from "./code-map-provider-registry.js";
import {
  augmentCodeGraphWithManualRelations,
  projectCodeMapManualRelations,
  type CodeMapManualRelationReader,
  type CodeMapManualRelationView,
} from "./code-map-augmentation.js";
import { CODE_GRAPH_SCHEMA_VERSION } from "./code-intelligence.js";
import {
  CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION,
  type CodeMapHydrationDiagnostic,
  type CodeMapHydrationRejectReason,
  type CodeMapPersistenceConfig,
  type CodeMapSnapshotLifecycleState,
  type CodeMapSourceManifest,
  type PersistedCodeMapSnapshotEnvelope,
} from "./code-map-persistence.js";
import type { CodeMapRefreshJobReceipt } from "./code-map-persistence.js";
import type { SourceStructureChannelSelection } from "./source-structure-channel.js";
import type { SourceStructureSyncGraph } from "./source-structure-sync-graph.js";
import type {
  TaskCodeScopeBinding, CodeScopePinnedRelink,
} from "./code-scope-binding.js";
import type { SourceStructureSelection } from "./source-structure-sync-graph.js";
import {
  createCodeMapSourceTreePage,
  type CodeMapSourceTreeRequest,
  type CodeMapSourceTreePage,
} from "./code-map-web-read.js";

/** Bounded daemon event. Never passes request paths, worker output, or error messages. */
export type CodeMapRefreshLogEvent = Readonly<Pick<
  CodeMapRefreshJobReceipt, "jobId" | "projectId" | "state" | "phase" | "incremental"
> & { elapsedMs: number; errorCode?: string }>;

export type CodeMapRefreshMode = "full" | "incremental" | "cache-hit";

const INDEXED_SOURCE_LANGUAGES = new Set([
  "typescript", "javascript", "php", "swift", "powershell", "shellscript", "csharp",
]);

function isIndexedSourceOrConfigPath(relativePath: string): boolean {
  const language = inferCodeLanguageFromPath(relativePath)?.toLowerCase();
  if (language && INDEXED_SOURCE_LANGUAGES.has(language)) return true;
  const base = relativePath.split("/").pop()?.toLowerCase() ?? "";
  return base === "buildserver.json"
    || base === "questboard-code-map.json"
    || base === "composer.json"
    || base === "composer.lock"
    || base === "package.json"
    || base === "package-lock.json"
    || /^tsconfig(?:\..+)?\.json$/.test(base)
    || /^jsconfig(?:\..+)?\.json$/.test(base)
    || base === "package.swift"
    || base === "package.resolved";
}

export function diffCodeMapManifestEntries(
  before: CodeMapSourceManifest,
  after: CodeMapSourceManifest,
): {
  added: string[];
  modified: string[];
  deleted: string[];
  changes: Array<{ path: string; kind: "added" | "modified" | "deleted" }>;
} {
  const parse = (manifest: CodeMapSourceManifest): Map<string, string> => {
    const map = new Map<string, string>();
    for (const entry of manifest.entries) {
      const idx = entry.indexOf("\0");
      if (idx > 0) map.set(entry.slice(0, idx), entry.slice(idx + 1));
    }
    return map;
  };
  const prev = parse(before);
  const next = parse(after);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [path, meta] of next) {
    const prior = prev.get(path);
    if (prior === undefined) added.push(path);
    else if (prior !== meta) modified.push(path);
  }
  for (const path of prev.keys()) {
    if (!next.has(path)) deleted.push(path);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  const changes: Array<{ path: string; kind: "added" | "modified" | "deleted" }> = [
    ...added.map((path) => ({ path, kind: "added" as const })),
    ...modified.map((path) => ({ path, kind: "modified" as const })),
    ...deleted.map((path) => ({ path, kind: "deleted" as const })),
  ].sort((a, b) => a.path.localeCompare(b.path));
  return { added, modified, deleted, changes };
}
export type CodeMapIsolatedReadOperation =
  "query" | "continuations" | "subsystems" | "subsystem_read" | "status"
  | "source_structure_preview" | "source_structure_apply" | "web_bootstrap"
  | "source_tree" | "investigation_preview" | "code_scope_relink";
export interface SourceStructureApplySource {
  graph: SourceStructureSyncGraph;
  selection: SourceStructureSelection;
}
export interface CodeMapIsolatedReadRequest {
  projectId: string;
  rootPath: string;
  operation: CodeMapIsolatedReadOperation;
  /** Exact on-disk revision, resolved only by the trusted parent. */
  snapshotRevision?: string;
  input?: unknown;
  manualRelations: readonly ReturnType<CodeMapManualRelationReader["listCodeMapManualRelations"]>[number][];
  excludedPaths?: readonly string[];
}
export type CodeMapIsolatedReadExecutor = (request: CodeMapIsolatedReadRequest, signal?: AbortSignal) => Promise<unknown>;

export interface CodeMapSnapshotReadSummary {
  snapshotSize?: CodeMapSnapshotSize;
  indexed: boolean;
  indexedAt?: string;
  nodeCount?: number;
  relationCount?: number;
  projectionQuality?: CodeArchitectureProjection["quality"];
  snapshotState?: CodeMapSnapshotLifecycleState;
  snapshotIdentity?: CodeMapSnapshotIdentity;
  hydrationDiagnostic?: CodeMapHydrationDiagnostic;
  providerCapabilities?: CodeMapProviderCapabilityReport;
}
export interface CodeMapWebBootstrap extends CodeMapSnapshotReadSummary {
  /** Light compatibility-only lens; no raw member/relation ID arrays. */
  projection?: {
    projectId: string;
    sourceIndexedAt: string;
    quality: CodeArchitectureProjection["quality"];
    nodes: readonly (Pick<CodeArchitectureProjection["nodes"][number], "id" | "kind" | "title"> & { memberCount: number })[];
    relations: readonly (Pick<CodeArchitectureProjection["relations"][number], "id" | "from" | "to" | "kind"> & { sourceRelationCount: number })[];
  };
  nodeKinds: readonly string[];
  manualRelations: readonly CodeMapManualRelationView[];
}
export interface CodeMapInvestigationPreviewSource {
  projection: CodeArchitectureProjection;
  /** Only requested raw IDs that actually exist. Never the full raw graph. */
  matchedRawCodeNodeIds: readonly string[];
}
/** Bounded IPC receipt from a separate indexing process, never a full graph. */
export interface CodeMapIsolatedRefreshReceipt {
  projectId: string;
  indexedAt: string;
  snapshotId: string;
  mode: CodeMapRefreshMode;
  nodeCount: number;
  relationCount: number;
  changedCodeNodeCount: number;
  changedArchitectureNodeCount: number;
  midIndexSourceChanged?: boolean;
  diagnostics?: CodeMapIndexDiagnostics;
}
export type CodeMapIsolatedRefreshExecutor = (
  request: CodeIndexRequest,
  assertCurrent?: () => void,
  onStart?: () => void,
) => Promise<CodeMapIsolatedRefreshReceipt>;

export interface CodeMapSnapshot {
  /** Canonical provider-neutral Code Map source of truth. */
  graph: CodeGraphSnapshot;
  /** Compatibility / optional human architecture lens derived from graph. */
  projection: CodeArchitectureProjection;
}

export interface CodeMapRefreshResult extends CodeMapSnapshot {
  mode: CodeMapRefreshMode;
  changedCodeNodeIds: readonly string[];
  /** Compatibility signal for consumers that still use the architecture lens. */
  changedArchitectureNodeIds: readonly string[];
  /** True when indexed source/config files changed mid-pass and a catch-up pass can converge to current. */
  midIndexSourceChanged?: boolean;
}

const MAX_MID_INDEX_CATCH_UP_PASSES = 2;

function stripMidIndexMutatedFingerprints(
  graph: CodeGraphSnapshot,
  mutatedPaths: ReadonlySet<string>,
): CodeGraphSnapshot {
  if (mutatedPaths.size === 0 || !graph.coverage?.languages.length) return graph;
  const affectedNodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (node.location?.path && mutatedPaths.has(node.location.path)) affectedNodeIds.add(node.id);
  }
  if (affectedNodeIds.size === 0) return graph;
  let changed = false;
  const languages = graph.coverage.languages.map((lang) => {
    if (!lang.semanticSymbolFingerprints) return lang;
    const nextFingerprints: Record<string, string> = {};
    let langChanged = false;
    for (const [nodeId, hash] of Object.entries(lang.semanticSymbolFingerprints)) {
      if (affectedNodeIds.has(nodeId)) {
        langChanged = true;
      } else {
        nextFingerprints[nodeId] = hash;
      }
    }
    if (!langChanged) return lang;
    changed = true;
    const { semanticSymbolFingerprints: _removed, ...rest } = lang;
    return Object.keys(nextFingerprints).length > 0
      ? { ...rest, semanticSymbolFingerprints: nextFingerprints }
      : rest;
  });
  if (!changed) return graph;
  return { ...graph, coverage: { ...graph.coverage, languages } };
}

function sameCodeLocation(
  left: CodeGraphSnapshot["nodes"][number]["location"],
  right: CodeGraphSnapshot["nodes"][number]["location"],
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.path === right.path
    && left.startLine === right.startLine
    && left.startColumn === right.startColumn
    && left.endLine === right.endLine
    && left.endColumn === right.endColumn;
}

function sameCodeProvenance(
  left: CodeGraphSnapshot["nodes"][number]["provenance"],
  right: CodeGraphSnapshot["nodes"][number]["provenance"],
): boolean {
  if (left === right) return true;
  const aLen = left?.length ?? 0;
  const bLen = right?.length ?? 0;
  if (aLen !== bLen) return false;
  if (aLen === 0) return true;
  if (aLen === 1) {
    const a = left![0]!;
    const b = right![0]!;
    return a.providerId === b.providerId && a.fidelity === b.fidelity && a.freshness === b.freshness;
  }
  const norm = (items: NonNullable<typeof left>) =>
    items.map((entry) => `${entry.providerId}\0${entry.fidelity ?? ""}\0${entry.freshness}`).sort();
  const aKeys = norm(left!);
  const bKeys = norm(right!);
  for (let i = 0; i < aLen; i++) {
    if (aKeys[i] !== bKeys[i]) return false;
  }
  return true;
}

function sameCodeEvidence(
  left: CodeGraphSnapshot["relations"][number]["evidence"],
  right: CodeGraphSnapshot["relations"][number]["evidence"],
): boolean {
  if (left === right) return true;
  const aLen = left?.length ?? 0;
  const bLen = right?.length ?? 0;
  if (aLen !== bLen) return false;
  if (aLen === 0) return true;
  if (aLen === 1) {
    const a = left![0]!;
    const b = right![0]!;
    return a.label === b.label
      && a.receiverClass === b.receiverClass
      && sameCodeLocation(a.location, b.location);
  }
  const norm = (items: NonNullable<typeof left>) =>
    items.map((entry) => JSON.stringify({
      location: entry.location,
      label: entry.label,
      receiverClass: entry.receiverClass,
    })).sort();
  const aKeys = norm(left!);
  const bKeys = norm(right!);
  for (let i = 0; i < aLen; i++) {
    if (aKeys[i] !== bKeys[i]) return false;
  }
  return true;
}

function sameCodeNodeFields(
  left: CodeGraphSnapshot["nodes"][number],
  right: CodeGraphSnapshot["nodes"][number],
): boolean {
  if (left === right) return true;
  return left.kind === right.kind
    && left.name === right.name
    && left.canonicalIdentity === right.canonicalIdentity
    && left.language === right.language
    && left.signature === right.signature
    && left.exported === right.exported
    && sameCodeLocation(left.location, right.location)
    && sameCodeProvenance(left.provenance, right.provenance);
}

function sameCodeRelationFields(
  left: CodeGraphSnapshot["relations"][number],
  right: CodeGraphSnapshot["relations"][number],
): boolean {
  if (left === right) return true;
  return left.from === right.from
    && left.to === right.to
    && left.kind === right.kind
    && left.confidence === right.confidence
    && sameCodeEvidence(left.evidence, right.evidence)
    && sameCodeProvenance(left.provenance, right.provenance);
}

function changedCodeNodeIds(
  previous: CodeGraphSnapshot | undefined,
  next: CodeGraphSnapshot,
): string[] {
  if (!previous) return next.nodes.map((node) => node.id).sort();
  if (previous === next) return [];

  const previousById = new Map<string, CodeGraphSnapshot["nodes"][number]>();
  for (const node of previous.nodes) previousById.set(node.id, node);
  const nextById = new Map<string, CodeGraphSnapshot["nodes"][number]>();
  for (const node of next.nodes) nextById.set(node.id, node);

  const changed = new Set<string>();
  for (const [id, before] of previousById) {
    const after = nextById.get(id);
    if (!after || !sameCodeNodeFields(before, after)) {
      changed.add(id);
    }
  }
  for (const id of nextById.keys()) {
    if (!previousById.has(id)) changed.add(id);
  }

  // Relation IDs are unique within each valid snapshot, so a node's attached
  // relation fingerprint list changes iff an incident relation was added,
  // removed, or modified. Skipping reference-equal untouched relations avoids
  // serializing hundreds of thousands of unchanged edges during incremental refresh.
  const prevRelById = new Map<string, CodeGraphSnapshot["relations"][number]>();
  for (const relation of previous.relations) prevRelById.set(relation.id, relation);
  const seenPrevIds = new Set<string>();
  for (const relation of next.relations) {
    const before = prevRelById.get(relation.id);
    if (before === relation) {
      seenPrevIds.add(relation.id);
      continue;
    }
    if (!before) {
      if (previousById.has(relation.from) || nextById.has(relation.from)) changed.add(relation.from);
      if (previousById.has(relation.to) || nextById.has(relation.to)) changed.add(relation.to);
      continue;
    }
    seenPrevIds.add(relation.id);
    if (!sameCodeRelationFields(before, relation)) {
      for (const endpoint of [before.from, before.to, relation.from, relation.to]) {
        if (previousById.has(endpoint) || nextById.has(endpoint)) changed.add(endpoint);
      }
    }
  }
  if (seenPrevIds.size < previous.relations.length) {
    for (const before of previous.relations) {
      if (seenPrevIds.has(before.id)) continue;
      if (previousById.has(before.from) || nextById.has(before.from)) changed.add(before.from);
      if (previousById.has(before.to) || nextById.has(before.to)) changed.add(before.to);
    }
  }
  return [...changed].sort();
}

function pushAttachedRelation(
  index: Map<string, string[]>,
  nodeId: string,
  fingerprint: string,
): void {
  const existing = index.get(nodeId);
  if (existing) existing.push(fingerprint);
  else index.set(nodeId, [fingerprint]);
}

function createLazyCodeMapSnapshot(graph: CodeGraphSnapshot): CodeMapSnapshot {
  let projection: CodeArchitectureProjection | undefined;
  return {
    graph,
    get projection(): CodeArchitectureProjection {
      projection ??= projectCodeArchitecture(graph);
      return projection;
    },
  };
}

function architectureRelationFingerprintsByNode(
  projection: CodeArchitectureProjection,
): Map<string, readonly string[]> {
  const index = new Map<string, string[]>();
  for (const relation of projection.relations) {
    const fingerprint = `${relation.from}:${relation.kind}:${relation.to}`;
    pushAttachedRelation(index, relation.from, fingerprint);
    if (relation.to !== relation.from) pushAttachedRelation(index, relation.to, fingerprint);
  }
  for (const fingerprints of index.values()) fingerprints.sort();
  return index;
}

function architectureNodeFingerprint(
  node: CodeArchitectureProjection["nodes"][number],
  attachedRelations: readonly string[],
): string {
  return JSON.stringify({
    kind: node.kind,
    title: node.title,
    members: [...node.memberNodeIds].sort(),
    relations: attachedRelations,
  });
}

function changedArchitectureNodeIds(
  previous: CodeArchitectureProjection | undefined,
  next: CodeArchitectureProjection,
): string[] {
  if (!previous) return next.nodes.map((node) => node.id);

  const previousById = new Map(previous.nodes.map((node) => [node.id, node] as const));
  const nextById = new Map(next.nodes.map((node) => [node.id, node] as const));
  const previousRelationsByNode = architectureRelationFingerprintsByNode(previous);
  const nextRelationsByNode = architectureRelationFingerprintsByNode(next);
  const allIds = new Set([...previousById.keys(), ...nextById.keys()]);
  const changed: string[] = [];

  for (const id of allIds) {
    const before = previousById.get(id);
    const after = nextById.get(id);
    if (!before || !after) {
      changed.push(id);
      continue;
    }
    if (
      architectureNodeFingerprint(before, previousRelationsByNode.get(id) ?? []) !==
      architectureNodeFingerprint(after, nextRelationsByNode.get(id) ?? [])
    ) {
      changed.push(id);
    }
  }
  return changed.sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRefreshJobReceipt(
  value: unknown,
  projectId: string,
  providerId: string,
): CodeMapRefreshJobReceipt | undefined {
  if (!isRecord(value)) return undefined;
  if (value.projectId !== projectId || value.providerId !== providerId) return undefined;
  if (typeof value.jobId !== "string" || typeof value.startedAt !== "string" || typeof value.updatedAt !== "string") return undefined;
  if (value.state !== "running" && value.state !== "succeeded" && value.state !== "failed") return undefined;
  if (value.phase !== "queued" && value.phase !== "indexing" && value.phase !== "complete" && value.phase !== "interrupted") return undefined;
  return value as unknown as CodeMapRefreshJobReceipt;
}

function persistedEnvelopeOrReason(
  raw: unknown,
  expectedProjectId: string,
  expectedRootIdentity: string,
  expectedProviderFingerprint: string,
): { envelope?: PersistedCodeMapSnapshotEnvelope; reason?: CodeMapHydrationRejectReason } {
  if (!isRecord(raw)) return { reason: "corrupt" };
  if (raw.formatVersion !== CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION) return { reason: "format_changed" };
  if (raw.graphSchemaVersion !== CODE_GRAPH_SCHEMA_VERSION) return { reason: "schema_changed" };
  if (raw.projectId !== expectedProjectId) return { reason: "project_changed" };
  if (raw.rootIdentity !== expectedRootIdentity) return { reason: "root_changed" };
  if (raw.providerConfigFingerprint !== expectedProviderFingerprint) return { reason: "provider_changed" };
  if (!isRecord(raw.graph)) return { reason: "corrupt" };
  if (raw.indexedExcludedPaths !== undefined) {
    try {
      if (JSON.stringify(normalizeCodeMapExcludedPaths(raw.indexedExcludedPaths)) !== JSON.stringify(raw.indexedExcludedPaths))
        return { reason: "corrupt" };
    } catch { return { reason: "corrupt" }; }
  }
  return { envelope: raw as unknown as PersistedCodeMapSnapshotEnvelope };
}

export class CodeMapService {
  readonly #provider: CodeIntelligenceProvider;
  readonly #fileInventory: CodeFileInventory | undefined;
  readonly #preflightInventory: CodeFileInventory | undefined;
  readonly #providerRegistry: CodeMapProviderRegistry | undefined;
  readonly #manualRelations: CodeMapManualRelationReader | undefined;
  readonly #persistence: CodeMapPersistenceConfig | undefined;
  readonly #cache = new Map<string, CodeMapSnapshot>();
  /** Bounded repeat-read results scoped to one immutable graph, held weakly so refreshes release them. */
  readonly #sourceSubsystemQueryCache = new WeakMap<CodeGraphSnapshot, Map<string, CodeSourceSubsystemQueryResult>>();
  readonly #snapshotStates = new Map<string, CodeMapSnapshotLifecycleState>();
  readonly #snapshotIdentities = new Map<string, CodeMapSnapshotIdentity>();
  readonly #indexedRootIdentities = new Map<string, string>();
  readonly #sourceManifestFingerprints = new Map<string, string | undefined>();
  readonly #sourceManifests = new Map<string, CodeMapSourceManifest>();
  readonly #indexedExcludedPaths = new Map<string, readonly string[]>();
  readonly #hydrationDiagnostics = new Map<string, CodeMapHydrationDiagnostic>();
  readonly #hydrationAttempted = new Set<string>();
  readonly #refreshJobs = new Map<string, CodeMapRefreshJobReceipt>();
  readonly #refreshTasks = new Map<string, Promise<void>>();
  readonly #refreshScopes = new Map<string, string>();
  #refreshLogSink: ((event: CodeMapRefreshLogEvent) => void) | undefined;
  #isolatedRefreshExecutor: CodeMapIsolatedRefreshExecutor | undefined;
  #isolatedReadExecutor: CodeMapIsolatedReadExecutor | undefined;
  #prewarmOnRefresh = false;
  readonly #verifiedSnapshotAvailability = new Map<string, { rootIdentity: string; revision: string; indexed: boolean }>();

  /** Refresh polling only needs availability, not the complete graph summary. */
  async lastGoodSnapshotAvailableAsync(projectId: string): Promise<boolean> {
    const rootPath = this.#persistence?.rootPathForProject?.(projectId);
    const store = this.#persistence?.store;
    if (this.isolatedReadsEnabled && rootPath && store?.revisionToken) {
      const revision = store.revisionToken(projectId);
      if (!revision) return false;
      const verified = this.#verifiedSnapshotAvailability.get(projectId);
      const rootIdentity = this.#currentRootIdentity(rootPath);
      if (rootIdentity && verified?.rootIdentity === rootIdentity && verified.revision === revision) return verified.indexed;
    }
    return (await this.snapshotReadSummary(projectId)).indexed;
  }

  /** Opt in only for daemon background refresh; direct refresh keeps its tested contract. */
  setIsolatedRefreshExecutor(executor: CodeMapIsolatedRefreshExecutor): void {
    if (this.#isolatedRefreshExecutor) throw new Error("Code Map isolated refresh executor already configured");
    this.#isolatedRefreshExecutor = executor;
  }

  /** The daemon alone owns logging; standalone services stay silent. */
  setRefreshLogSink(sink: (event: CodeMapRefreshLogEvent) => void): void {
    if (this.#refreshLogSink) throw new Error("Code Map refresh log sink already configured");
    this.#refreshLogSink = sink;
  }

  #emitRefreshLog(receipt: CodeMapRefreshJobReceipt, monotonicElapsedMs?: number): void {
    if (!this.#refreshLogSink) return;
    const started = Date.parse(receipt.startedAt);
    const ended = Date.parse(receipt.finishedAt ?? receipt.updatedAt);
    const elapsedMs = monotonicElapsedMs ?? (Number.isFinite(started) && Number.isFinite(ended)
      ? Math.max(0, ended - started) : 0);
    try {
      this.#refreshLogSink({
        jobId: receipt.jobId,
        projectId: receipt.projectId,
        state: receipt.state,
        phase: receipt.phase,
        elapsedMs,
        ...(receipt.incremental ? { incremental: receipt.incremental } : {}),
        ...(receipt.error ? { errorCode: receipt.error.code } : {}),
      });
    } catch {
      // Logging must never change refresh status or replace a last-good snapshot.
    }
  }

  /** Isolate graph-heavy *read* work while preserving existing sync domain APIs. */
  setIsolatedReadExecutor(executor: CodeMapIsolatedReadExecutor, options: { prewarmOnRefresh?: boolean } = {}): void {
    if (this.#isolatedReadExecutor) throw new Error("Code Map isolated read executor already configured");
    this.#isolatedReadExecutor = executor;
    this.#prewarmOnRefresh = options.prewarmOnRefresh === true;
  }

  /** Warm only one existing snapshot; no indexing or graph hydration in the daemon. */
  async prewarmIsolatedRead(projectIds: readonly string[]): Promise<void> {
    if (!this.#isolatedReadExecutor) return;
    const store = this.#persistence?.store;
    const candidates = projectIds.filter(id => this.#persistence?.rootPathForProject?.(id) && store?.revisionToken?.(id));
    candidates.sort((a, b) => (this.refreshJob(b)?.finishedAt ?? "").localeCompare(this.refreshJob(a)?.finishedAt ?? ""));
    if (candidates[0]) await this.snapshotReadSummary(candidates[0]);
  }

  get isolatedReadsEnabled(): boolean {
    return Boolean(this.#isolatedReadExecutor);
  }

  get isolatedRefreshEnabled(): boolean {
    return Boolean(this.#isolatedRefreshExecutor);
  }

  async #isolatedRead<T>(
    projectId: string, operation: CodeMapIsolatedReadOperation, input?: unknown,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const executor = this.#isolatedReadExecutor;
    if (!executor) return undefined;
    // Use only a root resolved from the server-owned Project registry, never
    // accept a client-supplied file system path through the read transport.
    const rootPath = this.#persistence?.rootPathForProject?.(projectId);
    if (!rootPath) throw new CodeMapQueryError("code_map_not_indexed",
      "Code Map has no trusted project root for isolated read");
    const rootIdentity = this.#currentRootIdentity(rootPath);
    if (!rootIdentity) throw new CodeMapQueryError("code_map_not_indexed", "Code Map project root is unavailable");
    const snapshotRevision = this.#persistence?.store.revisionToken?.(projectId);
    const excludedPaths = this.#persistence?.excludedPathsForProject?.(projectId);
    // Only graph queries overlay manual edges and the Web bootstrap projects
    // manual relation views. Other pinned snapshot reads must not synchronously
    // scan SQLite or copy unrelated relation rows into every IPC request.
    const needsManualRelations = operation === "query" || operation === "web_bootstrap";
    const result = await executor({
      projectId, rootPath, operation,
      ...(excludedPaths !== undefined ? { excludedPaths } : {}),
      ...(snapshotRevision ? { snapshotRevision } : {}),
      ...(input !== undefined ? { input } : {}),
      manualRelations: needsManualRelations
        ? this.#manualRelations?.listCodeMapManualRelations(projectId) ?? [] : [],
    }, signal) as T;
    const currentRoot = this.#persistence?.rootPathForProject?.(projectId);
    if (!currentRoot || this.#currentRootIdentity(currentRoot) !== rootIdentity) {
      throw new CodeMapQueryError("code_map_snapshot_changed", "Code Map project root changed during read");
    }
    if (operation === "status" && snapshotRevision
      && this.#persistence?.store.revisionToken?.(projectId) === snapshotRevision
      && this.#persistence?.rootPathForProject?.(projectId) === rootPath) {
      const indexed = (result as { indexed?: unknown } | undefined)?.indexed;
      if (typeof indexed === "boolean") this.#verifiedSnapshotAvailability.set(projectId, { rootIdentity, revision: snapshotRevision, indexed });
    }
    return result;
  }

  async queryAsync(projectId: string, input: CodeMapQueryInput, signal?: AbortSignal): Promise<CodeMapQueryResult> {
    return await this.#isolatedRead<CodeMapQueryResult>(projectId, "query", input, signal)
      ?? this.query(projectId, input);
  }

  async queryContinuationsAsync(
    projectId: string, input: CodeMapContinuationQueryInput, signal?: AbortSignal,
  ): Promise<CodeMapContinuationResult> {
    return await this.#isolatedRead<CodeMapContinuationResult>(projectId, "continuations", input, signal)
      ?? this.queryContinuations(projectId, input);
  }

  async querySourceSubsystemsAsync(
    projectId: string, input: CodeSourceSubsystemQueryInput, signal?: AbortSignal,
  ): Promise<CodeSourceSubsystemQueryResult> {
    return await this.#isolatedRead<CodeSourceSubsystemQueryResult>(projectId, "subsystems", input, signal)
      ?? this.querySourceSubsystems(projectId, input);
  }

  async sourceSubsystemsAsync(projectId: string, signal?: AbortSignal): Promise<CodeSourceSubsystemRead> {
    return await this.#isolatedRead<CodeSourceSubsystemRead>(projectId, "subsystem_read", undefined, signal)
      ?? this.sourceSubsystems(projectId);
  }

  /** A bounded, server-owned pinned source selection for read-only Flow preview.
   * Never exposes a raw CodeGraphSnapshot to the daemon or the client. */
  async sourceStructurePreviewGraphAsync(
    projectId: string, selection: SourceStructureChannelSelection, signal?: AbortSignal,
  ): Promise<SourceStructureSyncGraph> {
    if (!this.#isolatedReadExecutor) {
      throw new CodeMapQueryError("code_map_query_invalid",
        "Source Structure isolated preview requires an isolated Code Map reader");
    }
    if (selection.projectId !== projectId) {
      throw new CodeMapQueryError("code_map_query_invalid", "Source Structure project identity mismatch");
    }
    const result = await this.#isolatedRead<SourceStructureSyncGraph>(
      projectId, "source_structure_preview", selection, signal,
    );
    if (!result || result.projectId !== projectId
      || result.snapshotId !== selection.expectedSnapshotId
      || result.sourceIndexedAt !== selection.expectedSourceIndexedAt) {
      throw new CodeMapQueryError("code_map_snapshot_changed",
        "Source Structure isolated preview snapshot identity changed");
    }
    return result;
  }

  /** Web initial read with no full graph or full six-role member lists in IPC. */
  async webBootstrapAsync(projectId: string, signal?: AbortSignal): Promise<CodeMapWebBootstrap> {
    return await this.#isolatedRead<CodeMapWebBootstrap>(projectId, "web_bootstrap", undefined, signal)
      ?? this.webBootstrap(projectId);
  }

  /** Both page and graph are derived in the SAME disposable child from one
   * exact pinned snapshot. Never trust a client-created subsystem page. */
  async sourceStructureApplySourceAsync(
    projectId: string, selection: SourceStructureChannelSelection, signal?: AbortSignal,
  ): Promise<SourceStructureApplySource> {
    if (!this.#isolatedReadExecutor || selection.projectId !== projectId) {
      throw new CodeMapQueryError("code_map_query_invalid",
        "Source Structure apply requires a trusted isolated reader");
    }
    const result = await this.#isolatedRead<SourceStructureApplySource>(
      projectId, "source_structure_apply", selection, signal,
    );
    if (!result || result.graph.projectId !== projectId
      || result.graph.snapshotId !== selection.expectedSnapshotId
      || result.graph.sourceIndexedAt !== selection.expectedSourceIndexedAt
      || result.selection.expectedSnapshotId !== selection.expectedSnapshotId
      || result.selection.expectedSourceIndexedAt !== selection.expectedSourceIndexedAt) {
      throw new CodeMapQueryError("code_map_snapshot_changed",
        "Source Structure apply read returned a different snapshot");
    }
    return result;
  }

  async sourceTreePageAsync(
    projectId: string, input: CodeMapSourceTreeRequest, signal?: AbortSignal,
  ): Promise<CodeMapSourceTreePage> {
    return await this.#isolatedRead<CodeMapSourceTreePage>(projectId, "source_tree", input, signal)
      ?? this.sourceTreePage(projectId, input);
  }

  /** Called only inside the disposable read process when isolated mode is on. */
  async webBootstrap(projectId: string): Promise<CodeMapWebBootstrap> {
    const summary = await this.snapshotReadSummary(projectId);
    const cached = this.getCached(projectId);
    return {
      ...summary,
      nodeKinds: cached ? [...new Set(cached.graph.nodes.map((node) => node.kind))].sort() : [],
      manualRelations: cached ? this.manualRelations(projectId) : [],
      ...(cached ? { projection: {
        projectId: cached.projection.projectId,
        sourceIndexedAt: cached.projection.sourceIndexedAt,
        quality: cached.projection.quality,
        nodes: cached.projection.nodes.map(({ id, kind, title, memberNodeIds }) =>
          ({ id, kind, title, memberCount: memberNodeIds.length })),
        relations: cached.projection.relations.map(({ id, from, to, kind, sourceRelationIds }) =>
          ({ id, from, to, kind, sourceRelationCount: sourceRelationIds.length })),
      } } : {}),
    };
  }

  sourceTreePage(projectId: string, input: CodeMapSourceTreeRequest): CodeMapSourceTreePage {
    const cached = this.getCached(projectId);
    if (!cached) throw new CodeMapQueryError("code_map_not_indexed", "Code Map is not indexed");
    return createCodeMapSourceTreePage(cached.graph, this.#snapshotIdentities.get(projectId), input);
  }

  async investigationPreviewSourceAsync(
    projectId: string, requestedCodeNodeIds?: readonly string[], signal?: AbortSignal,
  ): Promise<CodeMapInvestigationPreviewSource> {
    return await this.#isolatedRead<CodeMapInvestigationPreviewSource>(
      projectId, "investigation_preview", requestedCodeNodeIds ?? [], signal,
    ) ?? this.investigationPreviewSource(projectId, requestedCodeNodeIds);
  }

  /** Exact compatibility projection and raw-ID validation evidence, evaluated
   * inside the disposable worker in isolated mode. Apply retains its own CAS. */
  investigationPreviewSource(
    projectId: string, requestedCodeNodeIds?: readonly string[],
  ): CodeMapInvestigationPreviewSource {
    const cached = this.getCached(projectId);
    if (!cached) throw new CodeMapQueryError("code_map_not_indexed", "Code Map is not indexed");
    const selected = new Set(requestedCodeNodeIds ?? []);
    return {
      projection: cached.projection,
      matchedRawCodeNodeIds: selected.size
        ? cached.graph.nodes.filter((node) => selected.has(node.id)).map((node) => node.id) : [],
    };
  }

  async snapshotReadSummary(projectId: string, signal?: AbortSignal): Promise<CodeMapSnapshotReadSummary> {
    const isolated = await this.#isolatedRead<CodeMapSnapshotReadSummary>(projectId, "status", undefined, signal);
    if (isolated) return isolated;
    const cached = this.getCached(projectId);
    const snapshotState = this.snapshotLifecycleState(projectId);
    const snapshotIdentity = this.snapshotIdentity(projectId);
    const hydrationDiagnostic = this.hydrationDiagnostic(projectId);
    const providerCapabilities = this.providerCapabilities(projectId);
    const snapshotSize = this.snapshotSize(projectId);
    return {
      indexed: Boolean(cached),
      ...(snapshotSize ? { snapshotSize } : {}),
      ...(cached ? {
        indexedAt: cached.graph.indexedAt,
        nodeCount: cached.graph.nodes.length,
        relationCount: cached.graph.relations.length,
        projectionQuality: cached.projection.quality,
      } : {}),
      ...(snapshotState ? { snapshotState } : {}),
      ...(snapshotIdentity ? { snapshotIdentity } : {}),
      ...(hydrationDiagnostic ? { hydrationDiagnostic } : {}),
      ...(providerCapabilities ? { providerCapabilities } : {}),
    };
  }

  /** File metadata only; no graph deserialization or source scan. */
  snapshotSize(projectId: string): CodeMapSnapshotSize | undefined {
    return this.#persistence?.store.snapshotSize?.(projectId);
  }

  /** Pre-index provider discovery does not hydrate any giant cached raw graph. */
  snapshotRevisionToken(projectId: string): string {
    const token = this.#persistence?.store.revisionToken?.(projectId);
    if (!token) throw new CodeMapQueryError("code_map_not_indexed",
      "Trusted persisted Code Map snapshot revision is unavailable");
    return token;
  }

  assertSnapshotRevision(projectId: string, expected: string): void {
    if (this.snapshotRevisionToken(projectId) !== expected) {
      throw new CodeMapQueryError("code_map_snapshot_changed",
        "Trusted Code Map snapshot changed while preparing the mutation");
    }
  }

  /** A single native exact-node fact from a pinned child, coupled with the
   * synchronous revision fence that must run inside the SQLite transaction. */
  async pinnedNodeForMutation(
    projectId: string, nodeId: string,
  ): Promise<{ node: CodeNode; assertCurrent: () => void }> {
    if (!this.#isolatedReadExecutor) {
      throw new CodeMapQueryError("code_map_query_invalid",
        "Pinned CodeScope mutation requires an isolated Code Map reader");
    }
    const revision = this.snapshotRevisionToken(projectId);
    const result = await this.queryAsync(projectId, {
      operation: "get_node", nodeId, limit: 1,
    });
    if (result.operation !== "get_node" || result.node.id !== nodeId || !result.snapshotId) {
      throw new CodeMapQueryError("code_map_snapshot_changed",
        "Pinned CodeScope node does not match the trusted source");
    }
    const assertCurrent = () => this.assertSnapshotRevision(projectId, revision);
    assertCurrent();
    return { node: result.node, assertCurrent };
  }

  async pinnedRelinkForMutation(binding: TaskCodeScopeBinding): Promise<CodeScopePinnedRelink> {
    if (!this.#isolatedReadExecutor) {
      throw new CodeMapQueryError("code_map_query_invalid",
        "Pinned CodeScope relink requires an isolated Code Map reader");
    }
    const revision = this.snapshotRevisionToken(binding.projectId);
    const result = await this.#isolatedRead<{
      snapshotId: string; analysis: CodeScopePinnedRelink["analysis"];
    }>(binding.projectId, "code_scope_relink", binding);
    if (!result?.snapshotId || !result.analysis?.state) {
      throw new CodeMapQueryError("code_map_snapshot_changed",
        "CodeScope relink analysis has no trusted source identity");
    }
    const assertCurrent = () => this.assertSnapshotRevision(binding.projectId, revision);
    assertCurrent();
    return { binding, analysis: result.analysis, assertCurrent };
  }

  /** Pre-index provider discovery does not hydrate any giant cached raw graph. */
  async unindexedProviderCapabilities(
    projectId: string, canonicalRootPath?: string,
    excludedPaths: readonly string[] = this.#persistence?.excludedPathsForProject?.(projectId) ?? [],
  ): Promise<CodeMapProviderCapabilityReport | undefined> {
    const rootPath = canonicalRootPath ?? this.#persistence?.rootPathForProject?.(projectId);
    if (!this.#providerRegistry) return undefined;
    const preflight = await inspectCodeMapPreflight(rootPath, this.#preflightInventory, excludedPaths);
    return this.#providerRegistry.report(undefined, rootPath, preflight);
  }

  constructor(
    provider: CodeIntelligenceProvider,
    fileInventory?: CodeFileInventory,
    providerRegistry?: CodeMapProviderRegistry,
    manualRelations?: CodeMapManualRelationReader,
    persistence?: CodeMapPersistenceConfig,
    preflightInventory?: CodeFileInventory,
  ) {
    this.#provider = provider;
    this.#fileInventory = fileInventory;
    this.#preflightInventory = preflightInventory ?? fileInventory;
    this.#providerRegistry = providerRegistry;
    this.#manualRelations = manualRelations;
    this.#persistence = persistence;
  }

  get capabilities(): CodeIntelligenceProvider["capabilities"] {
    return this.#provider.capabilities;
  }

  get providerId(): string {
    return this.#provider.providerId ?? "unknown";
  }

  getCached(projectId: string): CodeMapSnapshot | undefined {
    const cached = this.#cache.get(projectId);
    const rootForProject = this.#persistence?.rootPathForProject;
    if (cached && this.#persistence) {
      const registered = rootForProject ? rootForProject(projectId) : cached.graph.rootPath;
      const indexedRoot = this.#indexedRootIdentities.get(projectId);
      if (!registered || !indexedRoot || this.#currentRootIdentity(registered) !== indexedRoot
        || this.#currentRootIdentity(cached.graph.rootPath) !== indexedRoot) this.invalidate(projectId);
    }
    if (!this.#cache.has(projectId)) this.#hydrate(projectId);
    return this.#cache.get(projectId);
  }

  snapshotLifecycleState(projectId: string): CodeMapSnapshotLifecycleState | undefined {
    const cached = this.getCached(projectId);
    if (!cached) return undefined;
    return this.#refreshFreshness(projectId, cached.graph.rootPath);
  }

  snapshotIdentity(projectId: string): CodeMapSnapshotIdentity | undefined {
    this.getCached(projectId);
    return this.#snapshotIdentities.get(projectId);
  }

  hydrationDiagnostic(projectId: string): CodeMapHydrationDiagnostic | undefined {
    this.getCached(projectId);
    return this.#hydrationDiagnostics.get(projectId);
  }

  async preflight(projectId: string): Promise<CodeMapPreflightReport> {
    const cached = this.getCached(projectId)?.graph;
    const rootPath = cached?.rootPath ?? this.#persistence?.rootPathForProject?.(projectId);
    return inspectCodeMapPreflight(rootPath, this.#preflightInventory,
      this.#persistence?.excludedPathsForProject?.(projectId) ?? []);
  }

  providerCapabilities(projectId: string): CodeMapProviderCapabilityReport | undefined {
    const cached = this.getCached(projectId)?.graph;
    const rootPath = cached?.rootPath ?? this.#persistence?.rootPathForProject?.(projectId);
    return this.#providerRegistry?.report(cached, rootPath);
  }

  sourceSubsystems(projectId: string): CodeSourceSubsystemRead {
    const cached = this.getCached(projectId);
    if (!cached) {
      throw new CodeMapQueryError(
        "code_map_not_indexed",
        `Code Map has not been indexed for project ${projectId}`,
      );
    }
    return createCodeSourceSubsystemRead(
      cached.graph,
      cached.projection,
      this.providerCapabilities(projectId),
    );
  }

  querySourceSubsystems(
    projectId: string,
    input: CodeSourceSubsystemQueryInput,
  ): CodeSourceSubsystemQueryResult {
    const cached = this.getCached(projectId);
    if (!cached) {
      throw new CodeMapQueryError(
        "code_map_not_indexed",
        `Code Map has not been indexed for project ${projectId}`,
      );
    }
    // A slow list_relations can outlive the MCP reply. Its next exact retry
    // should reuse the completed bounded page instead of re-deriving the graph.
    // The graph object changes on refresh/invalidation; a WeakMap never pins
    // the retired snapshot in memory. Keep only eight pages per live graph.
    const key = JSON.stringify([projectId, input, this.#snapshotIdentities.get(projectId)?.snapshotId]);
    const pages = this.#sourceSubsystemQueryCache.get(cached.graph);
    const hit = pages?.get(key);
    if (hit) return hit;
    const result = queryCodeSourceSubsystems(
      cached.graph,
      cached.projection,
      input,
      this.providerCapabilities(projectId),
      this.#snapshotIdentities.get(projectId)?.snapshotId,
    );
    const store = pages ?? new Map<string, CodeSourceSubsystemQueryResult>();
    if (store.size >= 8) store.delete(store.keys().next().value!);
    store.set(key, result);
    if (!pages) this.#sourceSubsystemQueryCache.set(cached.graph, store);
    return result;
  }

  async providerCapabilitiesWithPreflight(
    projectId: string,
    canonicalRootPath?: string,
  ): Promise<CodeMapProviderCapabilityReport | undefined> {
    if (!this.#providerRegistry) return undefined;
    const cached = this.getCached(projectId)?.graph;
    const rootPath = cached?.rootPath ?? canonicalRootPath ?? this.#persistence?.rootPathForProject?.(projectId);
    if (cached) return this.#providerRegistry.report(cached, rootPath);
    const preflight = await inspectCodeMapPreflight(rootPath, this.#preflightInventory,
      this.#persistence?.excludedPathsForProject?.(projectId) ?? []);
    return this.#providerRegistry.report(undefined, rootPath, preflight);
  }

  async requestProviderInstall(
    projectId: string,
    providerId: string,
    canonicalRootPath?: string,
  ): Promise<CodeProviderInstallRequest> {
    if (!this.#providerRegistry) {
      throw new Error("Code Map provider registry is not available in this runtime");
    }
    const capabilities = await this.providerCapabilitiesWithPreflight(projectId, canonicalRootPath);
    const projectProvider = capabilities?.providers.find((provider) => provider.providerId === providerId);
    if (projectProvider?.requirement === "not_needed") {
      throw new CodeProviderLifecycleError(
        "code_map_provider_not_needed",
        `Code Map provider ${providerId} is not needed for the languages detected in this project`,
      );
    }
    if (projectProvider?.requirement === "unknown") {
      throw new CodeProviderLifecycleError(
        "code_map_provider_requirement_unknown",
        `Code Map provider ${providerId} requirement cannot be determined until project language inventory is available`,
      );
    }
    const rootPath = this.getCached(projectId)?.graph.rootPath
      ?? canonicalRootPath
      ?? this.#persistence?.rootPathForProject?.(projectId);
    return this.#providerRegistry.requestInstall(projectId, providerId, rootPath);
  }

  refreshJob(projectId: string): CodeMapRefreshJobReceipt | undefined {
    const cached = this.#refreshJobs.get(projectId);
    if (cached) return cached;
    const load = this.#persistence?.store.loadRefreshJob;
    if (!load) return undefined;
    let parsed: CodeMapRefreshJobReceipt | undefined;
    try {
      parsed = parseRefreshJobReceipt(load.call(this.#persistence!.store, projectId), projectId, this.providerId);
    } catch {
      return undefined;
    }
    if (!parsed) return undefined;
    if (parsed.state === "running") {
      const now = this.#now();
      parsed = {
        ...parsed,
        state: "failed",
        phase: "interrupted",
        updatedAt: now,
        finishedAt: now,
        error: {
          code: "refresh_interrupted",
          message: "Code Map refresh was interrupted by a service restart",
        },
      };
      this.#persistRefreshJob(parsed);
      this.#emitRefreshLog(parsed);
    }
    this.#refreshJobs.set(projectId, parsed);
    return parsed;
  }

  /** Only inspect live in-memory jobs; do not hydrate or scan snapshots. */
  hasActiveRefresh(): boolean {
    return this.#refreshTasks.size !== 0 || [...this.#refreshJobs.values()].some(job => job.state === "running");
  }

  startRefresh(request: CodeIndexRequest): CodeMapRefreshJobReceipt {
    request = this.#normalizedRefreshRequest(request);
    this.#persistence?.validateStorageRootForProject?.(request.rootPath);
    const assertCurrent = this.#refreshFence(request);
    const scope = JSON.stringify([request.rootPath, request.excludedPaths]);
    const existing = this.refreshJob(request.projectId);
    if (existing?.state === "running") {
      if (this.#refreshScopes.get(request.projectId) !== scope) {
        throw new CodeMapQueryError("code_map_snapshot_changed", "A refresh for a different project root or scope is running; retry after it finishes");
      }
      return existing;
    }

    const now = this.#now();
    const startedMonotonic = performance.now();
    const receipt: CodeMapRefreshJobReceipt = {
      jobId: `refresh_${randomUUID()}`,
      projectId: request.projectId,
      providerId: this.providerId,
      state: "running",
      phase: "queued",
      startedAt: now,
      updatedAt: now,
    };
    this.#refreshJobs.set(request.projectId, receipt);
    this.#refreshScopes.set(request.projectId, scope);
    this.#persistRefreshJob(receipt);
    this.#emitRefreshLog(receipt, 0);

    queueMicrotask(() => {
      const task = this.#runRefreshJob(request, receipt.jobId, assertCurrent, startedMonotonic);
      this.#refreshTasks.set(request.projectId, task);
      void task.finally(() => {
        if (this.#refreshTasks.get(request.projectId) === task) {
          this.#refreshTasks.delete(request.projectId);
          this.#refreshScopes.delete(request.projectId);
        }
      });
    });
    return receipt;
  }

  manualRelations(projectId: string): CodeMapManualRelationView[] {
    const cached = this.getCached(projectId);
    if (!cached || !this.#manualRelations) return [];
    return projectCodeMapManualRelations(
      cached.graph,
      this.#manualRelations.listCodeMapManualRelations(projectId),
    );
  }

  #currentRootIdentity(rootPath: string): string | undefined {
    try { return this.#persistence?.sourceState.rootIdentity(rootPath); }
    catch { return undefined; }
  }

  #normalizedRefreshRequest(request: CodeIndexRequest): CodeIndexRequest {
    return { ...request, excludedPaths: normalizeCodeMapExcludedPaths(request.excludedPaths
      ?? this.#persistence?.excludedPathsForProject?.(request.projectId) ?? []) };
  }

  #refreshFence(request: CodeIndexRequest): () => void {
    const persistence = this.#persistence;
    const rootIdentity = persistence?.sourceState.rootIdentity(request.rootPath);
    const scope = JSON.stringify(request.excludedPaths ?? []);
    const assertCurrent = () => {
      const registered = persistence?.rootPathForProject?.(request.projectId);
      if (persistence?.rootPathForProject && (!registered
        || persistence.sourceState.rootIdentity(registered) !== rootIdentity)
        || persistence && persistence.sourceState.rootIdentity(request.rootPath) !== rootIdentity
        || persistence?.excludedPathsForProject && JSON.stringify(normalizeCodeMapExcludedPaths(
          persistence.excludedPathsForProject(request.projectId) ?? [])) !== scope) {
        throw new CodeMapQueryError("code_map_snapshot_changed", "Project root or index scope changed during refresh; retry");
      }
    };
    assertCurrent();
    return assertCurrent;
  }

  incrementalIndexingStatus(projectId: string, rootPath?: string): { ready: boolean; reason: string } {
    const resolvedRoot = rootPath ?? this.#persistence?.rootPathForProject?.(projectId);
    if (!resolvedRoot) return { ready: false, reason: "root_path_not_configured" };
    if (this.#provider.describeIncrementalReadiness) {
      return this.#provider.describeIncrementalReadiness(resolvedRoot);
    }
    return {
      ready: this.#provider.capabilities.incrementalIndexing || Boolean(this.#provider.indexIncremental),
      reason: this.#provider.capabilities.incrementalIndexing || this.#provider.indexIncremental
        ? "provider_supported" : "provider_not_supported",
    };
  }

  async indexIncremental(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly import("./code-intelligence.js").CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null> {
    if (!this.#provider.indexIncremental) return null;
    const normalized = this.#normalizedRefreshRequest(request);
    return this.#provider.indexIncremental(normalized, baseline, changes);
  }

  /**
   * Isolated refresh fast-path: checks live source manifest against the pinned
   * snapshot-meta.json sidecar before ever loading or parsing snapshot.json.
   * Falls back seamlessly to a full refresh (reusing the computed manifest) when
   * any file changed or metadata is absent/stale.
   */
  async refreshForIsolatedReceipt(request: CodeIndexRequest): Promise<{
    receipt: CodeMapIsolatedRefreshReceipt;
    reusedExistingSnapshot: boolean;
  }> {
    request = this.#normalizedRefreshRequest(request);
    this.#persistence?.validateStorageRootForProject?.(request.rootPath);
    this.#refreshFence(request);

    const persistence = this.#persistence;
    const sourceState = persistence?.sourceState;
    let beforeManifest: CodeMapSourceManifest | undefined;
    let before: string | undefined;
    let beforeTruncated = false;
    try {
      beforeManifest = measureCodeMapIndexStage("file_inventory",
        () => sourceState?.sourceManifest?.(request.rootPath, request.excludedPaths));
      before = beforeManifest?.fingerprint ?? measureCodeMapIndexStage("file_inventory",
        () => sourceState?.sourceManifestFingerprint(request.rootPath, request.excludedPaths));
      beforeTruncated = beforeManifest?.truncated ?? false;
    } catch { /* No verified baseline: fall through to standard refresh. */ }

    if (persistence && !request.changes?.length && before && !beforeTruncated) {
      const meta = persistence.store.loadMetadata?.(request.projectId);
      const currentRoot = this.#currentRootIdentity(request.rootPath);
      const providersReusable = Boolean(
        meta?.providerSummary
        && meta.providerSummary.every((entry) =>
          entry.status === "fresh" || (entry.status === "failed" && entry.nodeCount === 0)),
      );
      if (meta
        && meta.formatVersion === CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION
        && meta.graphSchemaVersion === CODE_GRAPH_SCHEMA_VERSION
        && meta.projectId === request.projectId
        && currentRoot !== undefined && meta.rootIdentity === currentRoot
        && meta.providerConfigFingerprint === persistence.providerConfigFingerprint
        && JSON.stringify(normalizeCodeMapExcludedPaths(meta.indexedExcludedPaths ?? []))
          === JSON.stringify(request.excludedPaths ?? [])
        && meta.snapshotId && meta.graphDigest
        && meta.sourceManifestFingerprint === before
        && meta.sourceManifest && !meta.sourceManifest.truncated
        && providersReusable) {
        recordCodeMapIncrementalDecision({
          attempted: true,
          applied: true,
          reason: "cache_hit",
          changedFileCount: 0,
        });
        return {
          receipt: {
            projectId: request.projectId,
            indexedAt: meta.indexedAt,
            snapshotId: meta.snapshotId,
            mode: "cache-hit",
            nodeCount: meta.nodeCount,
            relationCount: meta.relationCount,
            changedCodeNodeCount: 0,
            changedArchitectureNodeCount: 0,
          },
          reusedExistingSnapshot: true,
        };
      }
    }

    if (persistence && !request.changes?.length && before && !beforeTruncated && beforeManifest && !beforeManifest.truncated) {
      const bucketReceipt = await this.#tryBucketDeltaIncrementalRefresh(request, beforeManifest, before);
      if (bucketReceipt) {
        return { receipt: bucketReceipt, reusedExistingSnapshot: false };
      }
    }

    const result = await this.#refreshInternal(request, {
      manifest: beforeManifest,
      fingerprint: before,
      truncated: beforeTruncated,
      computed: true,
    });
    const snapshotId = this.snapshotIdentity(request.projectId)?.snapshotId;
    if (!snapshotId) throw new Error("Isolated Code Map snapshot was not persisted and pinned");
    return {
      receipt: {
        projectId: request.projectId,
        indexedAt: result.graph.indexedAt,
        snapshotId,
        mode: result.mode,
        nodeCount: result.graph.nodes.length,
        relationCount: result.graph.relations.length,
        changedCodeNodeCount: result.changedCodeNodeIds.length,
        changedArchitectureNodeCount: result.changedArchitectureNodeIds.length,
        ...(result.midIndexSourceChanged ? { midIndexSourceChanged: true } : {}),
      },
      reusedExistingSnapshot: result.mode === "cache-hit",
    };
  }

  async #tryBucketDeltaIncrementalRefresh(
    request: CodeIndexRequest,
    beforeManifest: CodeMapSourceManifest,
    before: string,
  ): Promise<CodeMapIsolatedRefreshReceipt | undefined> {
    const persistence = this.#persistence;
    if (!persistence || !this.#provider.indexIncrementalBucketDelta) return undefined;
    const store = persistence.store;
    if (!store.storageRoot || !store.readBucketMeta || !store.findReverseCallerPaths
      || !store.listUntouchedNativePhpPaths || !store.commitBucketDelta) {
      return undefined;
    }
    const bucketMeta = store.readBucketMeta(request.projectId);
    const currentRoot = this.#currentRootIdentity(request.rootPath);
    if (!bucketMeta
      || bucketMeta.formatVersion !== CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION
      || bucketMeta.graphSchemaVersion !== CODE_GRAPH_SCHEMA_VERSION
      || bucketMeta.projectId !== request.projectId
      || currentRoot === undefined || bucketMeta.rootIdentity !== currentRoot
      || bucketMeta.providerConfigFingerprint !== persistence.providerConfigFingerprint
      || JSON.stringify(normalizeCodeMapExcludedPaths(bucketMeta.indexedExcludedPaths ?? []))
        !== JSON.stringify(request.excludedPaths ?? [])
      || !bucketMeta.sourceManifest || bucketMeta.sourceManifest.truncated) {
      return undefined;
    }
    const manifestDelta = diffCodeMapManifestEntries(bucketMeta.sourceManifest, beforeManifest);
    if (manifestDelta.changes.length === 0) return undefined;

    const assertCurrent = this.#refreshFence(request);
    const baselinePaths = new Set<string>();
    const inventoryFiles: Array<{ path: string; language?: string }> = [];
    for (const entry of beforeManifest.entries) {
      const idx = entry.indexOf("\0");
      const path = idx > 0 ? entry.slice(0, idx) : entry;
      baselinePaths.add(path);
      inventoryFiles.push({ path });
    }
    const providerRequest: CodeIndexRequest = {
      ...request,
      baselinePaths,
      inventoryFiles,
    };
    const deltaResult = await this.#provider.indexIncrementalBucketDelta(
      providerRequest,
      {
        storageRoot: store.storageRoot,
        generation: bucketMeta.generation,
        schemaVersion: bucketMeta.graphSchemaVersion,
        ...(bucketMeta.coverage ? { coverage: bucketMeta.coverage } : {}),
        ...(bucketMeta.providerRuns ? { providerRuns: bucketMeta.providerRuns } : {}),
        findReverseCallerPaths: (targets) => store.findReverseCallerPaths!(request.projectId, targets),
        listUntouchedNativePhpPaths: (drop) => store.listUntouchedNativePhpPaths!(request.projectId, drop),
      },
      manifestDelta.changes,
    );
    if (!deltaResult) return undefined;

    // Verify whether indexed source/config files changed while indexing ran.
    let midIndexSourceChanged = false;
    let persistedManifest: CodeMapSourceManifest = beforeManifest;
    let persistedFingerprint = before;
    let state: CodeMapSnapshotLifecycleState = {
      snapshotSource: "fresh-index",
      freshness: "current",
    };
    try {
      const afterManifest = measureCodeMapIndexStage("file_inventory",
        () => persistence.sourceState.sourceManifest?.(request.rootPath, request.excludedPaths));
      const after = afterManifest?.fingerprint
        ?? measureCodeMapIndexStage("file_inventory",
          () => persistence.sourceState.sourceManifestFingerprint(request.rootPath, request.excludedPaths));
      if (after && after !== before) {
        if (afterManifest && !afterManifest.truncated) {
          const midDelta = diffCodeMapManifestEntries(beforeManifest, afterManifest);
          midIndexSourceChanged = [...midDelta.added, ...midDelta.modified, ...midDelta.deleted]
            .some(isIndexedSourceOrConfigPath);
          persistedManifest = beforeManifest;
          persistedFingerprint = before;
          state = { snapshotSource: "fresh-index", freshness: "stale", staleReason: "source_changed" };
        } else {
          throw new CodeMapQueryError("code_map_snapshot_changed", "Source changed during indexing; previous snapshot preserved, retry refresh");
        }
      }
    } catch (error) {
      if (error instanceof CodeMapQueryError) throw error;
      state = { snapshotSource: "fresh-index", freshness: "unknown", staleReason: "source_check_failed" };
    }

    assertCurrent();
    const persistedAt = persistence.now?.() ?? new Date().toISOString();
    const commit = measureCodeMapIndexStage("snapshot_save", () => store.commitBucketDelta!(request.projectId, {
      projectId: request.projectId,
      expectedGeneration: bucketMeta.generation,
      dropPaths: deltaResult.dropPaths,
      updatedBuckets: deltaResult.updatedBuckets,
      ...(deltaResult.externalNodesAddOrReplace ? { externalNodesAddOrReplace: deltaResult.externalNodesAddOrReplace } : {}),
      ...(deltaResult.externalNodesRemoveIds ? { externalNodesRemoveIds: deltaResult.externalNodesRemoveIds } : {}),
      indexedAt: deltaResult.indexedAt,
      persistedAt,
      rootPath: request.rootPath,
      rootIdentity: currentRoot,
      providerConfigFingerprint: persistence.providerConfigFingerprint,
      sourceManifestFingerprint: persistedFingerprint,
      sourceManifest: persistedManifest,
      indexedExcludedPaths: request.excludedPaths ?? [],
      ...(deltaResult.coverage ? { coverage: deltaResult.coverage } : {}),
      ...(deltaResult.providerRuns ? { providerRuns: deltaResult.providerRuns } : {}),
      ...(deltaResult.unresolvedPhpMethodCalls ? { unresolvedPhpMethodCalls: deltaResult.unresolvedPhpMethodCalls } : {}),
      ...(deltaResult.providerId ? { providerId: deltaResult.providerId } : {}),
    }));

    // Keep in-process metadata consistent without hydrating the full graph.
    this.#cache.delete(request.projectId);
    this.#hydrationAttempted.delete(request.projectId);
    this.#hydrationDiagnostics.delete(request.projectId);
    this.#indexedRootIdentities.set(request.projectId, currentRoot);
    this.#sourceManifestFingerprints.set(request.projectId, persistedFingerprint);
    this.#sourceManifests.set(request.projectId, persistedManifest);
    this.#indexedExcludedPaths.set(request.projectId, request.excludedPaths ?? []);
    this.#snapshotStates.set(request.projectId, state);
    this.#snapshotIdentities.set(request.projectId, {
      graphDigest: commit.graphDigest,
      snapshotId: commit.snapshotId,
    });

    const affectedModules = new Set<string>();
    if (commit.changedCodeNodeCount > 0) {
      for (const path of [...deltaResult.dropPaths, ...deltaResult.updatedBuckets.map((b) => b.path)]) {
        const slash = path.indexOf("/");
        affectedModules.add(slash > 0 ? path.slice(0, slash) : ".");
      }
    }
    return {
      projectId: request.projectId,
      indexedAt: deltaResult.indexedAt,
      snapshotId: commit.snapshotId,
      mode: "incremental",
      nodeCount: commit.nodeCount,
      relationCount: commit.relationCount,
      changedCodeNodeCount: commit.changedCodeNodeCount,
      changedArchitectureNodeCount: affectedModules.size,
      ...(midIndexSourceChanged ? { midIndexSourceChanged: true } : {}),
    };
  }

  async refresh(request: CodeIndexRequest): Promise<CodeMapRefreshResult> {
    return await this.#refreshInternal(request);
  }

  async #refreshInternal(
    request: CodeIndexRequest,
    precomputedBefore?: {
      manifest: CodeMapSourceManifest | undefined;
      fingerprint: string | undefined;
      truncated: boolean;
      computed: boolean;
    },
  ): Promise<CodeMapRefreshResult> {
    request = this.#normalizedRefreshRequest(request);
    this.#persistence?.validateStorageRootForProject?.(request.rootPath);
    const assertCurrent = this.#refreshFence(request);
    const cached = this.getCached(request.projectId);
    const sameScope = cached && (this.#persistence
      ? this.#indexedRootIdentities.get(request.projectId) === this.#currentRootIdentity(request.rootPath)
      : cached.graph.rootPath === request.rootPath)
      && JSON.stringify(this.#indexedExcludedPaths.get(request.projectId) ?? []) === JSON.stringify(request.excludedPaths);
    const incremental = Boolean(sameScope && this.#provider.capabilities.incrementalIndexing && request.changes !== undefined);
    if (incremental && cached && request.changes?.length === 0
      && (!this.#persistence || this.#refreshFreshness(request.projectId, request.rootPath).freshness === "current")) {
      return {
        graph: cached.graph,
        get projection() { return cached.projection; },
        mode: "cache-hit",
        changedCodeNodeIds: [],
        changedArchitectureNodeIds: [],
      };
    }

    // A change hint is not proof of provider delta support. Never send it for a full pass.
    if (!incremental || request.changes?.length === 0) {
      const { changes: _ignored, ...full } = request;
      request = full;
    }
    const sourceState = this.#persistence?.sourceState;
    let beforeManifest: CodeMapSourceManifest | undefined = precomputedBefore?.manifest;
    let before: string | undefined = precomputedBefore?.fingerprint;
    let beforeTruncated = precomputedBefore?.truncated ?? false;
    if (!precomputedBefore?.computed) {
      try {
        beforeManifest = measureCodeMapIndexStage("file_inventory",
          () => sourceState?.sourceManifest?.(request.rootPath, request.excludedPaths));
        before = beforeManifest?.fingerprint ?? measureCodeMapIndexStage("file_inventory",
          () => sourceState?.sourceManifestFingerprint(request.rootPath, request.excludedPaths));
        beforeTruncated = beforeManifest?.truncated ?? false;
      } catch { /* No verified baseline: persist unknown, not current. */ }
    }

    // Freeze the file universe to files present when indexing begins so files
    // added mid-refresh are ignored cleanly and picked up by the next refresh.
    const baselinePaths = beforeManifest && !beforeManifest.truncated
      ? new Set(beforeManifest.entries.map((entry) => {
          const idx = entry.indexOf("\0");
          return idx > 0 ? entry.slice(0, idx) : entry;
        }))
      : undefined;

    const previousManifest = this.#sourceManifests.get(request.projectId);
    const previousFingerprint = this.#sourceManifestFingerprints.get(request.projectId);
    const hasPinnedIdentity = !this.#persistence || this.#snapshotIdentities.has(request.projectId);
    const canZeroWriteCacheHit = Boolean(
      sameScope && cached && !request.changes?.length && hasPinnedIdentity
      && before && previousFingerprint && before === previousFingerprint
      && !beforeTruncated && (!previousManifest || !previousManifest.truncated)
      && this.#snapshotStates.get(request.projectId)?.staleReason !== "snapshot_save_failed",
    );
    let incrementalBaseline: CodeIndexRequest["incrementalBaseline"];
    if (sameScope && cached && previousManifest && !previousManifest.truncated
      && beforeManifest && !beforeManifest.truncated) {
      const manifestDelta = diffCodeMapManifestEntries(previousManifest, beforeManifest);
      incrementalBaseline = { graph: cached.graph, changes: manifestDelta.changes };
    }
    let reportedMode: CodeMapRefreshMode | undefined;
    const providerRequest: CodeIndexRequest = {
      ...request,
      ...(baselinePaths ? { baselinePaths } : {}),
      ...(incrementalBaseline ? { incrementalBaseline } : {}),
      onIncrementalApplied: (mode) => { reportedMode = mode; },
    };
    const rawProviderGraph = await this.#provider.indexProject(providerRequest);
    if (canZeroWriteCacheHit && cached && reportedMode === "cache-hit" && rawProviderGraph === cached.graph) {
      return {
        graph: cached.graph,
        get projection() { return cached.projection; },
        mode: "cache-hit",
        changedCodeNodeIds: [],
        changedArchitectureNodeIds: [],
      };
    }
    const providerGraph = scopedCodeMapGraph(rawProviderGraph, request);
    if (providerGraph.projectId !== request.projectId) {
      throw new Error(
        `Code intelligence provider returned project ${providerGraph.projectId} for ${request.projectId}`,
      );
    }
    if (providerGraph.rootPath !== request.rootPath) {
      throw new Error(
        `Code intelligence provider returned root ${providerGraph.rootPath} for ${request.rootPath}`,
      );
    }
    assertValidCodeGraphSnapshot(providerGraph);

    const graph = this.#fileInventory
      ? await measureCodeMapIndexStage("file_inventory", async () => {
          const listed = scopedCodeMapFiles(await this.#fileInventory!.listFiles(request.rootPath), request);
          const bounded = baselinePaths ? listed.filter((entry) => baselinePaths.has(entry.path)) : listed;
          return materializeCodeFileHierarchy(providerGraph, bounded);
        })
      : providerGraph;

    const changedRawNodeIds = measureCodeMapIndexStage("scip_normalization", () => changedCodeNodeIds(cached?.graph, graph));
    let eagerProjection: CodeArchitectureProjection | undefined;
    let changedMacroNodeIds: string[];
    if (cached && changedRawNodeIds.length === 0) {
      // Purely identical node/relation content cannot change the deterministic
      // architecture projection; avoid projecting both giant graphs unnecessarily.
      changedMacroNodeIds = [];
    } else {
      eagerProjection = measureCodeMapIndexStage("scip_normalization", () => projectCodeArchitecture(graph));
      changedMacroNodeIds = measureCodeMapIndexStage("scip_normalization",
        () => changedArchitectureNodeIds(cached?.projection, eagerProjection!));
    }
    // Publish only after a durable write succeeds. Otherwise a restart
    // exposes the previous snapshot while the daemon claims "current".
    assertCurrent();
    const persisted = await measureCodeMapIndexStage("snapshot_save", () => this.#recordFreshIndex(
      request.projectId, request.rootPath, graph, request.excludedPaths ?? [],
      beforeManifest, before, beforeTruncated, assertCurrent));
    const savedSnapshot: CodeMapSnapshot = eagerProjection
      ? { graph: persisted.graph, projection: eagerProjection }
      : createLazyCodeMapSnapshot(persisted.graph);
    this.#cache.set(request.projectId, savedSnapshot);
    this.#hydrationAttempted.add(request.projectId);
    this.#hydrationDiagnostics.delete(request.projectId);

    const mode = reportedMode ?? (request.changes?.length ? "incremental" : "full");
    return {
      graph: savedSnapshot.graph,
      get projection() { return savedSnapshot.projection; },
      mode,
      changedCodeNodeIds: changedRawNodeIds,
      changedArchitectureNodeIds: changedMacroNodeIds,
      ...(persisted.midIndexSourceChanged ? { midIndexSourceChanged: true } : {}),
    };
  }

  async #runRefreshJob(
    request: CodeIndexRequest, jobId: string, assertCurrent: () => void, startedMonotonic: number,
  ): Promise<void> {
    const current = this.#refreshJobs.get(request.projectId);
    if (!current || current.jobId !== jobId) return;
    let active: CodeMapRefreshJobReceipt = current;
    const markIndexing = () => {
      if (active.phase === "indexing") return;
      const next: CodeMapRefreshJobReceipt = {
        ...active,
        phase: "indexing",
        updatedAt: this.#now(),
      };
      active = next;
      this.#refreshJobs.set(request.projectId, next);
      this.#persistRefreshJob(next);
    };
    const observer = createCodeMapIndexObserver();

    try {
      assertCurrent();
      let lastIsolated: CodeMapIsolatedRefreshReceipt | undefined;
      let lastRefreshed: CodeMapRefreshResult | undefined;
      let initialMode: CodeMapRefreshMode | undefined;
      for (let pass = 0; pass <= MAX_MID_INDEX_CATCH_UP_PASSES; pass++) {
        try {
          assertCurrent();
          let isolated: CodeMapIsolatedRefreshReceipt | undefined;
          if (this.#isolatedRefreshExecutor) {
            isolated = await this.#isolatedRefreshExecutor(request, assertCurrent, markIndexing);
          } else {
            markIndexing();
          }
          // Child has already written a fully pinned immutable snapshot. Do not
          // pass or deserialize the graph through IPC. Existing sync readers still
          // hydrate lazily on their next request (migration to child read API is P2).
          if (isolated) {
            assertCurrent();
            if (isolated.projectId !== request.projectId || !isolated.snapshotId
              || !isolated.indexedAt || !Number.isSafeInteger(isolated.nodeCount)
              || isolated.nodeCount < 0 || !Number.isSafeInteger(isolated.relationCount)
              || isolated.relationCount < 0) {
              throw new Error("Isolated Code Map receipt is invalid");
            }
            this.invalidate(request.projectId);
            lastIsolated = isolated;
            initialMode ??= isolated.mode;
            if (!isolated.midIndexSourceChanged) break;
          } else {
            const refreshed = await observer.run(() => this.refresh(request));
            lastRefreshed = refreshed;
            initialMode ??= refreshed.mode;
            if (!refreshed.midIndexSourceChanged) break;
          }
        } catch (error) {
          // A catch-up pass failing (e.g. half-typed mid-edit syntax error) must
          // never retroactively fail a job whose baseline pass already persisted.
          if (pass > 0 && (lastIsolated || lastRefreshed)) break;
          throw error;
        }
      }
      const diagnostics = lastIsolated?.diagnostics ?? observer.snapshot();
      const finishedAt = this.#now();
      const latestMode = lastIsolated?.mode ?? lastRefreshed!.mode;
      const completed: CodeMapRefreshJobReceipt = {
        ...active,
        state: "succeeded",
        phase: "complete",
        updatedAt: finishedAt,
        finishedAt,
        indexedAt: lastIsolated?.indexedAt ?? lastRefreshed!.graph.indexedAt,
        mode: initialMode === "full" ? "full" : latestMode,
        nodeCount: lastIsolated?.nodeCount ?? lastRefreshed!.graph.nodes.length,
        relationCount: lastIsolated?.relationCount ?? lastRefreshed!.graph.relations.length,
        changedCodeNodeCount: lastIsolated?.changedCodeNodeCount ?? lastRefreshed!.changedCodeNodeIds.length,
        changedArchitectureNodeCount: lastIsolated?.changedArchitectureNodeCount ?? lastRefreshed!.changedArchitectureNodeIds.length,
        ...(diagnostics.incremental ? { incremental: diagnostics.incremental } : {}),
        ...(diagnostics.stages.length || diagnostics.indexers.length || diagnostics.incremental ? { diagnostics } : {}),
      };
      this.#refreshJobs.set(request.projectId, completed);
      this.#persistRefreshJob(completed);
      this.#emitRefreshLog(completed, performance.now() - startedMonotonic);
      if (this.#prewarmOnRefresh) void this.prewarmIsolatedRead([request.projectId]).catch(() => {});
    } catch (error) {
      const finishedAt = this.#now();
      const diagnostics = indexDiagnosticsFromError(error) ?? observer.snapshot();
      const failed: CodeMapRefreshJobReceipt = {
        ...active,
        state: "failed",
        phase: "complete",
        updatedAt: finishedAt,
        finishedAt,
        ...(diagnostics.incremental ? { incremental: diagnostics.incremental } : {}),
        ...(diagnostics.stages.length || diagnostics.indexers.length || diagnostics.incremental ? { diagnostics } : {}),
        error: findCodeMapResourceError(error)?.diagnostic ?? {
          code: "refresh_failed",
          message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        },
      };
      this.#refreshJobs.set(request.projectId, failed);
      this.#persistRefreshJob(failed);
      this.#emitRefreshLog(failed, performance.now() - startedMonotonic);
    }
  }

  #now(): string {
    return this.#persistence?.now?.() ?? new Date().toISOString();
  }

  #persistRefreshJob(receipt: CodeMapRefreshJobReceipt): void {
    try {
      this.#persistence?.store.saveRefreshJob?.(receipt.projectId, receipt);
    } catch {
      // Job receipts improve restart recovery. In-memory lifecycle remains authoritative for this process.
    }
  }

  query(projectId: string, input: CodeMapQueryInput): CodeMapQueryResult {
    const cached = this.getCached(projectId);
    if (!cached) {
      throw new CodeMapQueryError(
        "code_map_not_indexed",
        `Code Map has not been indexed for project ${projectId}`,
      );
    }
    const identity = this.#snapshotIdentities.get(projectId);
    if (input.expectedSnapshotId && identity?.snapshotId !== input.expectedSnapshotId) {
      throw new CodeMapQueryError("code_map_snapshot_changed", "Requested Code Map snapshot is not the current exact snapshot");
    }
    const graph = this.#manualRelations
      ? augmentCodeGraphWithManualRelations(
          cached.graph,
          this.#manualRelations.listCodeMapManualRelations(projectId),
        )
      : cached.graph;
    const result = queryCodeGraph(graph, this.providerId, input);
    return identity ? { ...result, snapshotId: identity.snapshotId } : result;
  }

  queryContinuations(
    projectId: string,
    input: CodeMapContinuationQueryInput,
  ): CodeMapContinuationResult {
    const cached = this.getCached(projectId);
    if (!cached) {
      throw new CodeMapQueryError(
        "code_map_not_indexed",
        `Code Map has not been indexed for project ${projectId}`,
      );
    }
    const identity = this.#snapshotIdentities.get(projectId);
    if (input.expectedSnapshotId && identity?.snapshotId !== input.expectedSnapshotId) {
      throw new CodeMapQueryError("code_map_snapshot_changed", "Requested Code Map snapshot is not the current exact snapshot");
    }
    const result = queryCodeMapContinuations(cached.graph, input, identity?.snapshotId);
    return identity ? { ...result, snapshotId: identity.snapshotId } : result;
  }

  overlayTasks(projectId: string, links: readonly CodeMapTaskLink[]): CodeMapTaskOverlay {
    const cached = this.getCached(projectId);
    if (!cached) {
      throw new Error(`Code Map has not been indexed for project ${projectId}`);
    }
    return overlayCodeMapTasks(cached.projection, links);
  }

  invalidate(projectId: string): void {
    this.#cache.delete(projectId);
    this.#snapshotStates.delete(projectId);
    this.#snapshotIdentities.delete(projectId);
    this.#indexedRootIdentities.delete(projectId);
    this.#verifiedSnapshotAvailability.delete(projectId);
    this.#sourceManifestFingerprints.delete(projectId);
    this.#sourceManifests.delete(projectId);
    this.#indexedExcludedPaths.delete(projectId);
    this.#hydrationDiagnostics.delete(projectId);
    this.#hydrationAttempted.delete(projectId);
  }

  #recordFreshIndex(projectId: string, rootPath: string, graph: CodeGraphSnapshot, excludedPaths: readonly string[],
    beforeManifest: CodeMapSourceManifest | undefined, before: string | undefined, beforeTruncated: boolean, assertCurrent: () => void): {
      graph: CodeGraphSnapshot;
      midIndexSourceChanged: boolean;
    } {
    const persistence = this.#persistence;
    if (!persistence) {
      this.#indexedExcludedPaths.set(projectId, normalizeCodeMapExcludedPaths(excludedPaths));
      this.#snapshotStates.set(projectId, { snapshotSource: "fresh-index", freshness: "unknown" });
      return { graph, midIndexSourceChanged: false };
    }

    let sourceManifestFingerprint: string | undefined;
    let sourceManifest: CodeMapSourceManifest | undefined;
    const indexedExcludedPaths = normalizeCodeMapExcludedPaths(excludedPaths);
    let state: CodeMapSnapshotLifecycleState;
    let midIndexSourceChanged = false;
    try {
      sourceManifest = persistence.sourceState.sourceManifest?.(rootPath, indexedExcludedPaths);
      sourceManifestFingerprint = sourceManifest?.fingerprint
        ?? persistence.sourceState.sourceManifestFingerprint(rootPath, indexedExcludedPaths);
      state = { snapshotSource: "fresh-index", freshness: sourceManifest?.truncated || beforeTruncated ? "unknown" : "current" };
    } catch {
      state = {
        snapshotSource: "fresh-index",
        freshness: "unknown",
        staleReason: "source_check_failed",
      };
    }
    if (before !== undefined && sourceManifestFingerprint !== undefined && before !== sourceManifestFingerprint) {
      if (beforeManifest && !beforeManifest.truncated && sourceManifest && !sourceManifest.truncated) {
        const midDelta = diffCodeMapManifestEntries(beforeManifest, sourceManifest);
        const midMutatedSources = [...midDelta.modified, ...midDelta.deleted]
          .filter(isIndexedSourceOrConfigPath);
        midIndexSourceChanged = midMutatedSources.length > 0
          || midDelta.added.some(isIndexedSourceOrConfigPath);
        if (midMutatedSources.length > 0) {
          // Strip symbol body fingerprints for files mutated mid-index so the
          // catch-up incremental pass always re-queries them cleanly via LSP.
          graph = stripMidIndexMutatedFingerprints(graph, new Set(midMutatedSources));
        }
        // Preserve the completed indexing work honestly against the exact
        // pre-index baseline (marked stale); a bounded catch-up pass or the
        // next incremental refresh updates only the files touched mid-index.
        sourceManifest = beforeManifest;
        sourceManifestFingerprint = beforeManifest.fingerprint;
        state = { snapshotSource: "fresh-index", freshness: "stale", staleReason: "source_changed" };
      } else {
        throw new CodeMapQueryError("code_map_snapshot_changed", "Source changed during indexing; previous snapshot preserved, retry refresh");
      }
    }
    if (before === undefined || beforeTruncated) {
      sourceManifestFingerprint = undefined;
      sourceManifest = undefined;
      state = { snapshotSource: "fresh-index", freshness: "unknown", staleReason: "source_check_failed" };
    }
    assertCurrent();
    try {
      const rootIdentity = persistence.sourceState.rootIdentity(rootPath);
      const envelope: PersistedCodeMapSnapshotEnvelope = {
        formatVersion: CODE_MAP_PERSISTED_SNAPSHOT_FORMAT_VERSION,
        graphSchemaVersion: graph.schemaVersion,
        projectId,
        rootIdentity,
        providerConfigFingerprint: persistence.providerConfigFingerprint,
        ...computeCodeMapSnapshotIdentity({
          projectId,
          rootIdentity,
          providerConfigFingerprint: persistence.providerConfigFingerprint,
          sourceManifestFingerprint,
          graph,
        }),
        ...(sourceManifestFingerprint ? { sourceManifestFingerprint } : {}),
        ...(sourceManifest ? { sourceManifest } : {}),
        indexedExcludedPaths,
        persistedAt: persistence.now?.() ?? new Date().toISOString(),
        graph,
      };
      persistence.store.save(projectId, envelope);
      this.#indexedRootIdentities.set(projectId, rootIdentity);
      this.#sourceManifestFingerprints.set(projectId, sourceManifestFingerprint);
      if (sourceManifest) this.#sourceManifests.set(projectId, sourceManifest);
      else this.#sourceManifests.delete(projectId);
      this.#indexedExcludedPaths.set(projectId, indexedExcludedPaths);
      this.#snapshotStates.set(projectId, state);
      this.#snapshotIdentities.set(projectId, {
        graphDigest: envelope.graphDigest!,
        snapshotId: envelope.snapshotId!,
        ...(envelope.providerRunFingerprint ? { providerRunFingerprint: envelope.providerRunFingerprint } : {}),
      });
      return { graph, midIndexSourceChanged };
    } catch (error) {
      // Durable-write failure cannot be reported as a successful refresh.
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      const prior = this.#snapshotStates.get(projectId);
      this.#snapshotStates.set(projectId, {
        snapshotSource: prior?.snapshotSource ?? "persisted",
        freshness: "stale",
        staleReason: "snapshot_save_failed",
        persistenceWarning: "Newest index was NOT saved; previous disk snapshot remains: " + reason,
      });
      throw new Error("Code Map snapshot not saved; refresh not committed: " + reason, { cause: error });
    }
  }

  #refreshFreshness(projectId: string, rootPath: string): CodeMapSnapshotLifecycleState {
    const currentState = this.#snapshotStates.get(projectId)
      ?? { snapshotSource: "fresh-index" as const, freshness: "unknown" as const };
    if (currentState.staleReason === "snapshot_save_failed") return currentState;
    const persistence = this.#persistence;
    if (!persistence) return currentState;
    const indexedExcludedPaths = this.#indexedExcludedPaths.get(projectId) ?? [];
    const configured = persistence.excludedPathsForProject?.(projectId);
    if (configured !== undefined
      && JSON.stringify(normalizeCodeMapExcludedPaths(configured)) !== JSON.stringify(indexedExcludedPaths)) {
      const next: CodeMapSnapshotLifecycleState = { snapshotSource: currentState.snapshotSource,
        freshness: "stale", staleReason: "index_scope_changed" };
      this.#snapshotStates.set(projectId, next);
      return next;
    }

    if (!this.#sourceManifestFingerprints.has(projectId)) {
      const unknown: CodeMapSnapshotLifecycleState = {
        snapshotSource: currentState.snapshotSource,
        freshness: "unknown",
        staleReason: "source_check_failed",
      };
      this.#snapshotStates.set(projectId, unknown);
      return unknown;
    }
    const baseline = this.#sourceManifestFingerprints.get(projectId);
    if (!baseline) {
      const unknown: CodeMapSnapshotLifecycleState = {
        snapshotSource: currentState.snapshotSource,
        freshness: "unknown",
        staleReason: "source_check_failed",
      };
      this.#snapshotStates.set(projectId, unknown);
      return unknown;
    }

    try {
      const manifest = persistence.sourceState.sourceManifest?.(rootPath, indexedExcludedPaths);
      const current = manifest?.fingerprint ?? persistence.sourceState.sourceManifestFingerprint(rootPath, indexedExcludedPaths);
      const previous = this.#sourceManifests.get(projectId);
      const diagnostics = current !== baseline && previous && manifest && !previous.truncated && !manifest.truncated
        ? changedManifestPaths(previous, manifest) : {};
      const next: CodeMapSnapshotLifecycleState = current === baseline
        ? { snapshotSource: currentState.snapshotSource, freshness: previous?.truncated || manifest?.truncated ? "unknown" : "current" }
        : { snapshotSource: currentState.snapshotSource, freshness: "stale", staleReason: "source_changed", ...diagnostics };
      this.#snapshotStates.set(projectId, next);
      return next;
    } catch {
      const unknown: CodeMapSnapshotLifecycleState = {
        snapshotSource: currentState.snapshotSource,
        freshness: "unknown",
        staleReason: "source_check_failed",
      };
      this.#snapshotStates.set(projectId, unknown);
      return unknown;
    }
  }

  #hydrate(projectId: string): void {
    const persistence = this.#persistence;
    if (!persistence || this.#hydrationAttempted.has(projectId)) return;
    this.#hydrationAttempted.add(projectId);

    const rootPath = persistence.rootPathForProject?.(projectId);
    if (!rootPath) return;

    try {
      persistence.validateStorageRootForProject?.(rootPath);
    } catch {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "storage_inside_project" });
      return;
    }

    let raw: unknown;
    try {
      raw = persistence.store.load(projectId);
    } catch (error) {
      const resource = findCodeMapResourceError(error);
      if (resource) {
        this.#hydrationAttempted.delete(projectId);
        throw resource;
      }
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "corrupt" });
      return;
    }
    if (raw === undefined) return;

    let rootIdentity: string;
    try {
      rootIdentity = persistence.sourceState.rootIdentity(rootPath);
    } catch {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "root_changed" });
      return;
    }

    const parsed = persistedEnvelopeOrReason(
      raw,
      projectId,
      rootIdentity,
      persistence.providerConfigFingerprint,
    );
    if (!parsed.envelope) {
      this.#hydrationDiagnostics.set(projectId, {
        hydrationRejectReason: parsed.reason ?? "corrupt",
      });
      return;
    }

    const envelope = parsed.envelope;
    const graph = envelope.graph;
    if (graph.projectId !== projectId) {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "project_changed" });
      return;
    }
    if (graph.schemaVersion !== CODE_GRAPH_SCHEMA_VERSION) {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "schema_changed" });
      return;
    }
    let persistedGraphRootIdentity: string;
    try {
      persistedGraphRootIdentity = persistence.sourceState.rootIdentity(graph.rootPath);
    } catch {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "root_changed" });
      return;
    }
    if (persistedGraphRootIdentity !== rootIdentity) {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "root_changed" });
      return;
    }
    try {
      assertValidCodeGraphSnapshot(graph);
    } catch {
      this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "graph_invalid" });
      return;
    }

    // Older envelopes hydrate without an exact pin; partial or tampered new
    // identity fields fail closed instead of being treated as legacy snapshots.
    if (envelope.graphDigest !== undefined || envelope.snapshotId !== undefined
      || envelope.providerRunFingerprint !== undefined) {
      try {
        const identity = envelope.digestAlgorithm === "merkle-v1"
          ? computeMerkleCodeMapSnapshotIdentity({
              projectId, rootIdentity,
              providerConfigFingerprint: persistence.providerConfigFingerprint,
              sourceManifestFingerprint: envelope.sourceManifestFingerprint,
              graph,
            })
          : computeCodeMapSnapshotIdentity({
              projectId, rootIdentity,
              providerConfigFingerprint: persistence.providerConfigFingerprint,
              sourceManifestFingerprint: envelope.sourceManifestFingerprint,
              graph,
            });
        if (envelope.graphDigest !== identity.graphDigest || envelope.snapshotId !== identity.snapshotId
          || envelope.providerRunFingerprint !== identity.providerRunFingerprint) {
          throw new Error("Persisted identity does not match the graph or provider runs");
        }
        this.#snapshotIdentities.set(projectId, identity);
      } catch {
        this.#hydrationDiagnostics.set(projectId, { hydrationRejectReason: "identity_invalid" });
        return;
      }
    }
    const snapshot: CodeMapSnapshot = createLazyCodeMapSnapshot(graph);
    this.#cache.set(projectId, snapshot);
    this.#indexedRootIdentities.set(projectId, rootIdentity);
    this.#sourceManifestFingerprints.set(projectId, envelope.sourceManifestFingerprint);
    if (envelope.sourceManifest && envelope.sourceManifest.fingerprint === envelope.sourceManifestFingerprint
      && Array.isArray(envelope.sourceManifest.entries)
      && envelope.sourceManifest.entries.every(entry => typeof entry === "string" && entry.includes("\0"))) {
      this.#sourceManifests.set(projectId, envelope.sourceManifest);
    }
    if (envelope.indexedExcludedPaths !== undefined) {
      this.#indexedExcludedPaths.set(projectId, normalizeCodeMapExcludedPaths(envelope.indexedExcludedPaths));
    }
    this.#snapshotStates.set(projectId, { snapshotSource: "persisted", freshness: "unknown" });
    this.#hydrationDiagnostics.delete(projectId);
  }
}

function changedManifestPaths(before: CodeMapSourceManifest, after: CodeMapSourceManifest):
  Pick<CodeMapSnapshotLifecycleState, "changedPaths" | "changedPathCount" | "changedPathsTruncated"> {
  const byPath = (entries: readonly string[]) => new Map(entries.map(entry => {
    const split = entry.indexOf("\0");
    return [entry.slice(0, split), entry.slice(split + 1)] as const;
  }));
  const previous = byPath(before.entries), current = byPath(after.entries);
  const changedPaths: NonNullable<CodeMapSnapshotLifecycleState["changedPaths"]>[number][] = [];
  let changedPathCount = 0;
  for (const path of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    if (previous.get(path) === current.get(path)) continue;
    changedPathCount += 1;
    if (changedPaths.length < 64) changedPaths.push({ path, change: !previous.has(path) ? "added"
      : !current.has(path) ? "deleted" : "modified" });
  }
  return { changedPaths, changedPathCount, changedPathsTruncated: changedPathCount > changedPaths.length };
}
