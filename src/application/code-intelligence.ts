export const CODE_GRAPH_SCHEMA_VERSION = 1 as const;

/** A semantic provider began indexing but failed. Never commit a file-only replacement. */
export class CodeMapSemanticIndexFailureError extends Error {
  readonly code = "code_map_semantic_index_failed" as const;

  constructor(providerId: string, cause: unknown) {
    super(providerId + " semantic indexing failed after execution started; "
      + "refusing file-only snapshot replacement", { cause });
    this.name = "CodeMapSemanticIndexFailureError";
  }
}

export const CODE_NODE_KINDS = [
  "file",
  "module",
  "namespace",
  "class",
  "interface",
  "function",
  "method",
  "constructor",
  "property",
  "variable",
  "type",
  "enum",
  "package",
  "unknown",
] as const;

export type CodeNodeKind = (typeof CODE_NODE_KINDS)[number];

export const CODE_RELATION_KINDS = [
  "calls",
  "depends_on",
  "implements",
  "overrides",
  "extends",
  "references_type",
  "instantiates",
  "imports",
  "contains",
  "reads",
  "writes",
  "unknown",
] as const;

export type CodeRelationKind = (typeof CODE_RELATION_KINDS)[number];

export const CODE_FILE_CHANGE_KINDS = ["added", "modified", "deleted"] as const;
export type CodeFileChangeKind = (typeof CODE_FILE_CHANGE_KINDS)[number];

export const CODE_FIDELITY_LEVELS = [
  "file-only",
  "syntax",
  "semantic-reference",
  "semantic-call",
] as const;
export type CodeFidelityLevel = (typeof CODE_FIDELITY_LEVELS)[number];

export const CODE_FACT_FRESHNESS = ["fresh", "stale"] as const;
export type CodeFactFreshness = (typeof CODE_FACT_FRESHNESS)[number];

export const CODE_PROVIDER_COVERAGE_STATUSES = ["fresh", "stale", "failed"] as const;
export type CodeProviderCoverageStatus = (typeof CODE_PROVIDER_COVERAGE_STATUSES)[number];

export function normalizeCodeLanguage(value: string | undefined): string {
  return value?.trim().toLowerCase() || "unknown";
}

export interface CodeFactProvenance {
  /** Stable provider/derivation identity. Never a backend-native node or edge id. */
  providerId: string;
  fidelity?: CodeFidelityLevel;
  freshness?: CodeFactFreshness;
}

export interface CodeProviderCoverage {
  providerId: string;
  status: CodeProviderCoverageStatus;
  fidelity?: CodeFidelityLevel;
  languages?: readonly string[];
  nodeCount: number;
  relationCount: number;
}

/** Invocation route, not proof of an indexer's internal exclusion policy. */
export type PhpNativeSelectionMode = "explicit_project_files" | "external_indexer";

export interface CodeLanguageCoverage {
  language: string;
  fileCount: number;
  /** Files inside the semantic provider's configured compiler/project scope. */
  semanticEligibleFileCount?: number;
  /** Eligible files that the semantic provider actually indexed. */
  semanticIndexedFileCount?: number;
  /** Repository files intentionally outside the semantic provider project scope. */
  semanticExcludedFileCount?: number;
  semanticExclusionReason?: "provider_project_scope";
  /** Bounded, provider-reported counts of eligible files without complete semantic coverage. */
  semanticFileGapReasons?: readonly { reason: string; fileCount: number }[];
  /** Exact provider scope/document gaps, retained for paged file lookup rather than status output. */
  semanticFileDiagnostics?: readonly {
    path: string;
    reason: "scip_php_document_missing" | "scip_php_outside_composer_scope" | "scip_php_template_excluded" | "scip_php_parse_failed";
    nativeSelectionMode?: PhpNativeSelectionMode;
    line?: number;
    message?: string;
  }[];
  /** Diagnostic only: complete-file counts above retain their existing strict meaning. */
  semanticFunctionDiagnostics?: {
    attemptedCount: number;
    preparedCount: number;
    resolvedCount: number;
    partiallyIndexedFileCount: number;
    missingDeclarationPositionCount: number;
    rejectedEvidenceRangeCount: number;
    /** Valid evidence ranges discarded as duplicate call sites, not failures. */
    deduplicatedEvidenceRangeCount: number;
    /** Only genuinely unverifiable source ranges count as rejections. */
    rejectedEvidenceReasons: readonly { reason: string; rangeCount: number }[];
    failureReasons: readonly { reason: string; functionCount: number }[];
    /** Bounded examples, with LSP query positions (not asserted current-source locations). */
    failureExamples: readonly { path: string; symbol: string; lspLine: number; reason: string }[];
  };
  /** Per-file unindexed reason map used for exact incremental coverage merging. */
  semanticUnindexedFileReasons?: Readonly<Record<string, string>>;
  /** Per-owner-node body fingerprints used for intra-file Swift incremental reuse. */
  semanticSymbolFingerprints?: Readonly<Record<string, string>>;
  /** Per-file [attempted, prepared, resolved] function counts used for exact incremental totals. */
  semanticFileFunctionCounts?: Readonly<Record<string, readonly [number, number, number]>>;
  fidelity: CodeFidelityLevel;
  providerIds: readonly string[];
  /** True only when a configured provider that could contribute to this language is stale/failed. */
  degraded: boolean;
}

export interface CodeGraphCoverage {
  degraded: boolean;
  providers: readonly CodeProviderCoverage[];
  languages: readonly CodeLanguageCoverage[];
}

export interface CodeSourceLocation {
  path: string;
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
}

export interface CodeEvidence {
  location: CodeSourceLocation;
  label?: string;
  /** AST-proven invocation receiver, or the implementing class context of an inherited interface method. */
  receiverClass?: string;
}

/** Marks an existing containment fact proven by a PHP AST executable scope. */
export const PHP_AST_CLOSURE_OWNER_EVIDENCE = "PHP AST verified immediate closure owner";
/** An inherited method satisfies an interface only in the recorded class context. */
export const PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE = "PHP AST inherited interface implementation";
/** A method declared on the class that explicitly implements the interface. */
export const PHP_AST_DIRECT_IMPLEMENTATION_EVIDENCE = "PHP AST verified interface implementation";

export interface CodeClosureOwner {
  id: string;
  name: string;
  kind: CodeNodeKind;
  path: string;
  line?: number;
  relationId: string;
  provenance: readonly CodeFactProvenance[];
}

export interface CodeNode {
  /** Stable QuestBoard-facing identity. Never expose a backend-native node id here. */
  id: string;
  kind: CodeNodeKind;
  name: string;
  /** Stable language-aware identity such as a qualified symbol name or canonical file path. */
  canonicalIdentity: string;
  language?: string;
  location?: CodeSourceLocation;
  /** SCIP definition enclosingRange. Native lexical scope, not an inferred body. */
  lexicalExtent?: CodeSourceLocation | undefined;
  /** Query-only annotation from a verified immediate containment edge, not a call. */
  lexicalOwner?: CodeClosureOwner;
  signature?: string;
  exported?: boolean;
  /** One or more normalized sources that assert this exact fact. */
  provenance?: readonly CodeFactProvenance[];
}

export interface CodeRelation {
  /** Stable QuestBoard-facing identity. Never expose a backend-native edge id here. */
  id: string;
  from: string;
  to: string;
  kind: CodeRelationKind;
  /** Normalized confidence in the inclusive range 0..1. */
  confidence: number;
  evidence?: readonly CodeEvidence[];
  /** One or more normalized sources that assert this exact relation. */
  provenance?: readonly CodeFactProvenance[];
}

export interface CodeNativeReferenceCount {
  canonicalIdentity: string;
  referenceOccurrenceCount: number;
}

export interface CodeProviderRunEvidence {
  providerId: string;
  nativeArtifactSha256: string;
  indexedAt: string;
  /** SHA-256 over the exact providerId/artifact/indexedAt tuple. */
  fingerprint: string;
  nativeReferences: readonly CodeNativeReferenceCount[];
}

export interface CodeGraphSnapshot {
  schemaVersion: typeof CODE_GRAPH_SCHEMA_VERSION;
  projectId: string;
  rootPath: string;
  indexedAt: string;
  nodes: readonly CodeNode[];
  relations: readonly CodeRelation[];
  /** Unresolved syntactic PHP object call sites grouped by method name; name-only, not attributed to a target. */
  unresolvedPhpMethodCalls?: readonly { name: string; count: number }[];
  /** Native index audit, absent when an exact provider artifact is unavailable. */
  providerRuns?: readonly CodeProviderRunEvidence[];
  /** Optional mixed-provider fidelity/health summary. Facts remain canonical without it. */
  coverage?: CodeGraphCoverage;
}

export interface CodeFileChange {
  path: string;
  kind: CodeFileChangeKind;
}

export interface CodeIndexRequest {
  projectId: string;
  rootPath: string;
  /** Trusted project-owned relative prefixes, never a caller-supplied root override. */
  excludedPaths?: readonly string[];
  /** Omit for a full index. Providers may use this hint for incremental refresh. */
  changes?: readonly CodeFileChange[];
  /** Internal baseline path allowlist captured before indexing; files added during indexing are ignored. */
  baselinePaths?: ReadonlySet<string>;
  /** Internal precomputed project file inventory shared across providers during one refresh. */
  inventoryFiles?: readonly { path: string; language?: string }[] & { truncated?: boolean | undefined };
  /** Internal verified previous snapshot and manifest-derived delta for incremental reuse. */
  incrementalBaseline?: {
    graph: CodeGraphSnapshot;
    changes: readonly CodeFileChange[];
  };
  /** Internal callback invoked when composite/provider executed incrementally or via cache-hit. */
  onIncrementalApplied?: (mode: "incremental" | "cache-hit" | "full") => void;
}

export interface CodeIntelligenceCapabilities {
  incrementalIndexing: boolean;
  impactAnalysis: boolean;
  callTrace: boolean;
}

export interface CodeMapBucketIncrementalBaseline {
  readonly storageRoot: string;
  readonly generation: number;
  readonly schemaVersion: CodeGraphSnapshot["schemaVersion"];
  readonly coverage?: CodeGraphCoverage;
  readonly providerRuns?: readonly CodeProviderRunEvidence[];
  readonly findReverseCallerPaths: (targetPaths: readonly string[]) => string[];
  readonly listUntouchedNativePhpPaths: (dropPaths: ReadonlySet<string>) => Set<string>;
}

export interface CodeMapBucketIncrementalResult {
  readonly dropPaths: readonly string[];
  readonly updatedBuckets: readonly {
    readonly path: string;
    readonly nodes: readonly CodeNode[];
    readonly relations: readonly CodeRelation[];
  }[];
  readonly externalNodesAddOrReplace?: readonly CodeNode[];
  readonly externalNodesRemoveIds?: readonly string[];
  readonly indexedAt: string;
  readonly coverage?: CodeGraphCoverage;
  readonly providerRuns?: readonly CodeProviderRunEvidence[];
  readonly unresolvedPhpMethodCalls?: readonly { name: string; count: number }[];
  readonly providerId?: string;
}

/**
 * Vendor-neutral application port for code intelligence backends.
 *
 * Adapters are responsible for translating backend-native ids, edge kinds,
 * confidence, and diagnostics before returning a snapshot through this port.
 */
export interface CodeIntelligenceProvider {
  /** Stable adapter identity for diagnostics/UI; never changes graph semantics. */
  readonly providerId?: string;
  /** Languages explicitly known to this provider. Omit for language-agnostic providers. */
  readonly languages?: readonly string[];
  /** Strongest fidelity this provider can assert when it succeeds. */
  readonly fidelity?: CodeFidelityLevel;
  readonly capabilities: CodeIntelligenceCapabilities;
  indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot>;
  /** Optional provider-owned file-level incremental pass. Returning null falls back to full indexProject. */
  indexIncremental?(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null>;
  /** Optional O(changed files) bucket-delta incremental pass without loading full snapshot.json. */
  indexIncrementalBucketDelta?(
    request: CodeIndexRequest,
    baseline: CodeMapBucketIncrementalBaseline,
    changes: readonly CodeFileChange[],
  ): Promise<CodeMapBucketIncrementalResult | null>;
  /** Optional cheap readiness summary for get_code_map_status (no external process spawns). */
  describeIncrementalReadiness?(rootPath: string): { ready: boolean; reason: string };
}

export type CodeGraphValidationIssueCode =
  | "schema_version"
  | "project_id"
  | "root_path"
  | "indexed_at"
  | "duplicate_node_id"
  | "duplicate_relation_id"
  | "dangling_relation"
  | "invalid_confidence"
  | "invalid_location"
  | "invalid_provenance"
  | "invalid_native_evidence";

export interface CodeGraphValidationIssue {
  code: CodeGraphValidationIssueCode;
  message: string;
}

function validateLocation(location: CodeSourceLocation, owner: string, issues: CodeGraphValidationIssue[]): void {
  if (!location.path.trim()) {
    issues.push({ code: "invalid_location", message: `${owner} has an empty source path` });
  }
  for (const [name, value] of [
    ["startLine", location.startLine],
    ["startColumn", location.startColumn],
    ["endLine", location.endLine],
    ["endColumn", location.endColumn],
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      issues.push({ code: "invalid_location", message: `${owner} has invalid ${name}: ${value}` });
    }
  }
}

function validateProvenance(
  provenance: readonly CodeFactProvenance[] | undefined,
  owner: string,
  issues: CodeGraphValidationIssue[],
): void {
  const providers = new Set<string>();
  for (const entry of provenance ?? []) {
    if (!entry.providerId.trim()) {
      issues.push({ code: "invalid_provenance", message: `${owner} has an empty provenance providerId` });
      continue;
    }
    if (providers.has(entry.providerId)) {
      issues.push({ code: "invalid_provenance", message: `${owner} repeats provenance provider ${entry.providerId}` });
    }
    providers.add(entry.providerId);
    if (entry.fidelity !== undefined && !(CODE_FIDELITY_LEVELS as readonly string[]).includes(entry.fidelity)) {
      issues.push({ code: "invalid_provenance", message: `${owner} has invalid provenance fidelity: ${entry.fidelity}` });
    }
    if (entry.freshness !== undefined && !(CODE_FACT_FRESHNESS as readonly string[]).includes(entry.freshness)) {
      issues.push({ code: "invalid_provenance", message: `${owner} has invalid provenance freshness: ${entry.freshness}` });
    }
  }
}

export function validateCodeGraphSnapshot(snapshot: CodeGraphSnapshot): CodeGraphValidationIssue[] {
  const issues: CodeGraphValidationIssue[] = [];

  if (snapshot.schemaVersion !== CODE_GRAPH_SCHEMA_VERSION) {
    issues.push({
      code: "schema_version",
      message: `Unsupported code graph schema version: ${snapshot.schemaVersion}`,
    });
  }
  if (!snapshot.projectId.trim()) {
    issues.push({ code: "project_id", message: "Code graph projectId must not be empty" });
  }
  if (!snapshot.rootPath.trim()) {
    issues.push({ code: "root_path", message: "Code graph rootPath must not be empty" });
  }
  if (Number.isNaN(Date.parse(snapshot.indexedAt))) {
    issues.push({ code: "indexed_at", message: `Invalid indexedAt timestamp: ${snapshot.indexedAt}` });
  }

  const nodeIds = new Set<string>();
  for (const node of snapshot.nodes) {
    if (nodeIds.has(node.id)) {
      issues.push({ code: "duplicate_node_id", message: `Duplicate code node id: ${node.id}` });
    }
    nodeIds.add(node.id);
    if (node.location) {
      validateLocation(node.location, `Node ${node.id}`, issues);
    }
    if (node.lexicalExtent) {
      validateLocation(node.lexicalExtent, `Node ${node.id} lexicalExtent`, issues);
      if (node.location && node.location.path !== node.lexicalExtent.path) {
        issues.push({ code: "invalid_native_evidence", message: `Node ${node.id} lexicalExtent path differs from declaration` });
      }
    }
    validateProvenance(node.provenance, `Node ${node.id}`, issues);
  }

  const runProviders = new Set<string>();
  for (const run of snapshot.providerRuns ?? []) {
    if (!run.providerId.trim() || runProviders.has(run.providerId)
      || !/^[a-f0-9]{64}$/.test(run.nativeArtifactSha256)
      || !/^[a-f0-9]{64}$/.test(run.fingerprint)
      || Number.isNaN(Date.parse(run.indexedAt))) {
      issues.push({ code: "invalid_native_evidence", message: `Invalid provider run ${run.providerId}` });
    }
    runProviders.add(run.providerId);
    const keys = new Set<string>();
    for (const count of run.nativeReferences) {
      if (!count.canonicalIdentity || keys.has(count.canonicalIdentity)
        || !Number.isSafeInteger(count.referenceOccurrenceCount) || count.referenceOccurrenceCount < 0) {
        issues.push({ code: "invalid_native_evidence", message: `Invalid native reference summary for ${run.providerId}` });
      }
      keys.add(count.canonicalIdentity);
    }
  }
  const relationIds = new Set<string>();
  for (const relation of snapshot.relations) {
    if (relationIds.has(relation.id)) {
      issues.push({ code: "duplicate_relation_id", message: `Duplicate code relation id: ${relation.id}` });
    }
    relationIds.add(relation.id);

    if (!nodeIds.has(relation.from) || !nodeIds.has(relation.to)) {
      issues.push({
        code: "dangling_relation",
        message: `Relation ${relation.id} references missing node(s): ${relation.from} -> ${relation.to}`,
      });
    }
    if (!Number.isFinite(relation.confidence) || relation.confidence < 0 || relation.confidence > 1) {
      issues.push({
        code: "invalid_confidence",
        message: `Relation ${relation.id} has invalid confidence: ${relation.confidence}`,
      });
    }
    for (const evidence of relation.evidence ?? []) {
      validateLocation(evidence.location, `Relation ${relation.id} evidence`, issues);
    }
    validateProvenance(relation.provenance, `Relation ${relation.id}`, issues);
  }

  return issues;
}

export function assertValidCodeGraphSnapshot(snapshot: CodeGraphSnapshot): void {
  const issues = validateCodeGraphSnapshot(snapshot);
  if (issues.length > 0) {
    throw new Error(`Invalid code graph snapshot: ${issues.map((issue) => issue.message).join("; ")}`);
  }
}
