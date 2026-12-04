import { createHash } from "node:crypto";
import {
  CODE_NODE_KINDS,
  CODE_RELATION_KINDS,
  PHP_AST_CLOSURE_OWNER_EVIDENCE,
  PHP_AST_DIRECT_IMPLEMENTATION_EVIDENCE,
  PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE,
  normalizeCodeLanguage,
  type CodeGraphSnapshot,
  type CodeFactProvenance,
  type CodeNode,
  type CodeNodeKind,
  type CodeRelation,
  type CodeRelationKind,
  type PhpNativeSelectionMode,
} from "./code-intelligence.js";
import { classifyCodeFileType, inferCodeLanguageFromPath } from "./code-map-hierarchy.js";

export const CODE_MAP_QUERY_OPERATIONS = [
  "list_files",
  "find_nodes",
  "get_node",
  "hierarchy",
  "relations",
  "neighborhood",
  "call_trace",
] as const;
export type CodeMapQueryOperation = (typeof CODE_MAP_QUERY_OPERATIONS)[number];

export const CODE_MAP_QUERY_DIRECTIONS = ["incoming", "outgoing", "both"] as const;
export type CodeMapQueryDirection = (typeof CODE_MAP_QUERY_DIRECTIONS)[number];

export const CODE_MAP_HIERARCHY_DIRECTIONS = ["parents", "children", "both"] as const;
export type CodeMapHierarchyDirection = (typeof CODE_MAP_HIERARCHY_DIRECTIONS)[number];

export const CODE_MAP_RELATION_SEMANTICS = ["callers", "callees", "references", "referenced_by"] as const;
export type CodeMapRelationSemantic = (typeof CODE_MAP_RELATION_SEMANTICS)[number];

export const CODE_MAP_QUERY_DEFAULT_LIMIT = 20;
export const CODE_MAP_QUERY_MAX_LIMIT = 100;
export const CODE_MAP_QUERY_DEFAULT_DEPTH = 1;
export const CODE_MAP_QUERY_MAX_DEPTH = 4;
export const CODE_MAP_QUERY_MAX_SEEDS = 10;

const REFERENCE_RELATION_KINDS = new Set<CodeRelationKind>([
  "implements",
  "overrides",
  "extends",
  "references_type",
  "instantiates",
  "imports",
  "reads",
  "writes",
]);

// `depends_on` is the conservative fallback for provider references that do
// not carry a more specific role. Keep those raw facts queryable through
// relationKinds, but do not mix them into the higher-signal semantic
// references shortcut by default.

export type CodeMapQueryErrorCode =
  | "code_map_not_indexed"
  | "code_node_not_found"
  | "code_node_ambiguous"
  | "code_map_subsystem_snapshot_stale"
  | "code_map_snapshot_changed"
  | "code_map_query_invalid";

export class CodeMapQueryError extends Error {
  constructor(
    readonly code: CodeMapQueryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CodeMapQueryError";
  }
}

export interface CodeMapQueryInput {
  /** Snapshot-pinned offset for list_files, relations or call_trace. */
  offset?: number;
  /** Return short relations, neighborhood or call_trace facts. */
  compact?: boolean;
  /** call_trace and relations callers/callees: separate possible-dispatch paths. */
  includeImplementations?: boolean;
  /** Independent continuation for the possible-dispatch path page, not raw calls. */
  dispatchOffset?: number;
  expectedDispatchSetId?: string;
  /** call_trace only: opt into a complete reachable-edge count and paged traversal. */
  includeTotalCount?: boolean;
  /** Relations/call_trace continuation pin including filters and mutable manual edge membership. */
  expectedRelationSetId?: string;
  expectedSourceIndexedAt?: string;
  operation: CodeMapQueryOperation;
  /** Optional exact snapshot pin. Service rejects stale/missing identity before querying. */
  expectedSnapshotId?: string;
  query?: string;
  path?: string;
  kinds?: readonly CodeNodeKind[];
  language?: string;
  nodeId?: string;
  canonicalIdentity?: string;
  direction?: CodeMapQueryDirection | CodeMapHierarchyDirection;
  relationKinds?: readonly CodeRelationKind[];
  /** Neighborhoods hide broad external SCIP depends_on edges unless explicitly requested. */
  includeExternalDependencies?: boolean;
  semantic?: CodeMapRelationSemantic;
  /** Filter confirmed caller sites by AST-proven receiving class, not declaring class. */
  receiverClass?: string;
  nodeIds?: readonly string[];
  depth?: number;
  limit?: number;
}

export interface CodeMapQueryEnvelope {
  projectId: string;
  snapshotId?: string;
  indexedAt: string;
  /** Provider that produced the semantic snapshot. Per-fact provenance is added separately from this query contract. */
  providerId: string;
  operation: CodeMapQueryOperation;
  limit: number;
  truncated: boolean;
}

export interface CodeMapRelationEntry {
  relation: CodeRelation;
  node: CodeNode;
}

interface CompactFactQuality {
  /** Missing provider metadata remains unknown, never implicitly fresh. */
  provenance?: readonly CodeFactProvenance[];
}

interface CompactCodeNode extends CompactFactQuality {
  id: string;
  name: string;
  kind: CodeNodeKind;
  path?: string;
  line?: number;
  lexicalOwner?: CodeNode["lexicalOwner"];
}

interface CompactCodeRelation extends CompactFactQuality {
  id: string;
  kind: CodeRelationKind;
  from: string;
  to: string;
  confidence: number;
  evidenceCount: number;
  evidenceTruncated: boolean;
  evidence: readonly { path: string; line?: number; receiverClass?: string }[];
}

interface CompactGraphFacts {
  compact?: true;
  compactNodes?: readonly CompactCodeNode[];
  compactRelations?: readonly CompactCodeRelation[];
}

interface DispatchNavigation {
  interpretation: "possible_dispatch_not_confirmed_calls";
  candidates: readonly {
    anchorNodeId: string;
    relatedNode: CompactCodeNode;
    direction: "implementation" | "declaration";
    relationshipIds: readonly string[];
    /** Inherited implementation is proven only for these receiver classes. */
    receiverContexts?: readonly string[];
    receiverContextsTruncated?: boolean;
    /** Original calls at the related method; endpoints are never rewritten. */
    relatedCalls: readonly CompactCodeRelation[];
    relatedCallsTruncated: boolean;
  }[];
  truncated: boolean;
}

type DispatchStep =
  | { kind: "call"; relation: CompactCodeRelation }
  | { kind: "possible_dispatch"; from: string; to: string; relationshipIds: readonly string[];
      receiverContexts?: readonly string[]; receiverContextsTruncated?: boolean };

interface DispatchTrace {
  interpretation: "possible_dispatch_not_confirmed_calls";
  dispatchSetId: string;
  offset: number;
  returnedCount: number;
  hasMore: boolean;
  nextOffset?: number;
  paths: readonly {
    direction: "incoming" | "outgoing";
    callDepth: number;
    relatedNode: CompactCodeNode;
    steps: readonly DispatchStep[];
  }[];
  reasons: readonly ("hierarchy_depth_cap" | "work_cap" | "offset_cap")[];
  truncated: boolean;
}

export interface CodeMapHierarchyEntry {
  node: CodeNode;
  depth: number;
  relation: CodeRelation;
}

export type CodeMapQueryResult =
  | (CodeMapQueryEnvelope & {
      operation: "list_files";
      files: readonly {
        path: string;
        language: string;
        fileType: string;
        classificationReason: string;
        analysisLevel: "semantic" | "structural" | "file-only";
        analysisState: "included" | "excluded" | "failed";
        providerIds: readonly string[];
        reason: string;
        diagnostic?: { line?: number; message?: string; nativeSelectionMode?: PhpNativeSelectionMode };
      }[];
      matchedCount: number;
      offset: number;
      nextOffset?: number;
      counts: { semantic: number; structural: number; fileOnly: number; excluded: number; failed: number };
    })
  | (CodeMapQueryEnvelope & {
      operation: "find_nodes";
      nodes: readonly CodeNode[];
      matchedCount: number;
    })
  | (CodeMapQueryEnvelope & {
      operation: "get_node";
      node: CodeNode;
    })
  | (CodeMapQueryEnvelope & {
      operation: "hierarchy";
      node: CodeNode;
      direction: CodeMapHierarchyDirection;
      depth: number;
      entries: readonly CodeMapHierarchyEntry[];
    })
  | (CodeMapQueryEnvelope & {
      operation: "relations";
      dispatchTrace?: DispatchTrace;
      node?: CodeNode;
      seedNodeId: string;
      direction: CodeMapQueryDirection;
      semantic?: CodeMapRelationSemantic;
      entries: readonly CodeMapRelationEntry[];
      totalCount: number;
      offset: number;
      returnedCount: number;
      hasMore: boolean;
      nextOffset?: number;
      relationSetId: string;
      /** Count of same-name syntactic object calls whose receiver could not be proved, NOT confirmed calls to this node. */
      unresolvedSameNameCallSiteCount?: number;
      /** True if PHP caller lookup cannot establish completeness. Never interpret empty entries as zero usages. */
      callersMayBeIncomplete?: boolean;
    } & CompactGraphFacts)
  | (CodeMapQueryEnvelope & {
      operation: "neighborhood";
      seedNodeIds: readonly string[];
      direction: CodeMapQueryDirection;
      depth: number;
      nodes: readonly CodeNode[];
      relations: readonly CodeRelation[];
    } & CompactGraphFacts)
  | (CodeMapQueryEnvelope & {
      operation: "call_trace";
      seedNodeId: string;
      direction: CodeMapQueryDirection;
      depth: number;
      projectLocalOnly: true;
      dispatchNavigation?: DispatchNavigation;
      dispatchTrace?: DispatchTrace;
      nodes: readonly CodeNode[];
      relations: readonly CodeRelation[];
      externalFilteredNodeCount: number;
      externalFilteredRelationCount: number;
      reasons: readonly ("node_cap" | "relation_cap")[];
      /** Exact unique reachable calls, or null if bounded traversal stopped early. */
      totalCount: number | null;
      /** Number of unique reachable project-local call edges actually observed. */
      totalCountLowerBound: number;
      relationSetId?: string;
      offset?: number;
      returnedCount?: number;
      hasMore?: boolean;
      nextOffset?: number;
      compact?: true;
      compactNodes?: readonly ({ id: string; name: string; path: string; line?: number; lexicalOwner?: CodeNode["lexicalOwner"] } & CompactFactQuality)[];
      compactRelations?: readonly ({
        id: string; kind: CodeRelationKind; confidence: number;
        from: string; to: string;
        evidenceCount: number;
        evidenceTruncated: boolean;
        evidence: readonly { path: string; line?: number; receiverClass?: string }[];
      } & CompactFactQuality)[];
    });

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return CODE_MAP_QUERY_DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1) {
    throw new CodeMapQueryError("code_map_query_invalid", "limit must be a positive integer");
  }
  return Math.min(value, CODE_MAP_QUERY_MAX_LIMIT);
}

function normalizeDepth(value: number | undefined): number {
  if (value === undefined) return CODE_MAP_QUERY_DEFAULT_DEPTH;
  if (!Number.isInteger(value) || value < 1) {
    throw new CodeMapQueryError("code_map_query_invalid", "depth must be a positive integer");
  }
  return Math.min(value, CODE_MAP_QUERY_MAX_DEPTH);
}

function normalizeText(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function normalizedNodeLanguage(node: CodeNode): string {
  return normalizeCodeLanguage(node.language);
}

function queryMatchRank(node: CodeNode, query: string): number {
  const name = node.name.toLocaleLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}

function queryKindRank(node: CodeNode): number {
  switch (node.kind) {
    case "class":
    case "interface":
    case "function":
    case "method":
    case "constructor":
    case "type":
    case "enum":
    case "module":
      return 0;
    case "file":
    case "namespace":
    case "package":
      return 1;
    case "property":
      return 2;
    case "variable":
      return 3;
    case "unknown":
      return 4;
  }
}

function queryFidelityRank(node: CodeNode): number {
  let best = 4;
  for (const provenance of node.provenance ?? []) {
    const rank = provenance.fidelity === "semantic-call"
      ? 0
      : provenance.fidelity === "semantic-reference"
        ? 1
        : provenance.fidelity === "syntax"
          ? 2
          : provenance.fidelity === "file-only"
            ? 3
            : 4;
    best = Math.min(best, rank);
  }
  return best;
}

function requireKnownNodeKind(value: string): asserts value is CodeNodeKind {
  if (!(CODE_NODE_KINDS as readonly string[]).includes(value)) {
    throw new CodeMapQueryError("code_map_query_invalid", `Unknown code node kind: ${value}`);
  }
}

function requireKnownRelationKind(value: string): asserts value is CodeRelationKind {
  if (!(CODE_RELATION_KINDS as readonly string[]).includes(value)) {
    throw new CodeMapQueryError("code_map_query_invalid", `Unknown code relation kind: ${value}`);
  }
}

function nodeSort(left: CodeNode, right: CodeNode): number {
  return (left.location?.path ?? "").localeCompare(right.location?.path ?? "")
    || (left.location?.startLine ?? 0) - (right.location?.startLine ?? 0)
    || left.kind.localeCompare(right.kind)
    || left.name.localeCompare(right.name)
    || left.canonicalIdentity.localeCompare(right.canonicalIdentity)
    || left.id.localeCompare(right.id);
}

function relationSort(left: CodeRelation, right: CodeRelation): number {
  return left.kind.localeCompare(right.kind)
    || left.from.localeCompare(right.from)
    || left.to.localeCompare(right.to)
    || left.id.localeCompare(right.id);
}

function adjacentNodeSort(
  nodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
  left: CodeRelation,
  right: CodeRelation,
): number {
  const leftNode = nodeById.get(otherNodeId(left, nodeId));
  const rightNode = nodeById.get(otherNodeId(right, nodeId));
  return (leftNode && rightNode ? nodeSort(leftNode, rightNode) : 0)
    || relationSort(left, right);
}

const NAVIGATION_RELATION_PRIORITY: Record<CodeRelationKind, number> = {
  calls: 0,
  contains: 0,
  implements: 1,
  overrides: 1,
  extends: 1,
  instantiates: 1,
  imports: 2,
  references_type: 2,
  reads: 3,
  writes: 3,
  depends_on: 4,
  unknown: 5,
};

function adjacentRelationSort(
  nodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
  left: CodeRelation,
  right: CodeRelation,
): number {
  const leftNode = nodeById.get(otherNodeId(left, nodeId));
  const rightNode = nodeById.get(otherNodeId(right, nodeId));
  return NAVIGATION_RELATION_PRIORITY[left.kind] - NAVIGATION_RELATION_PRIORITY[right.kind]
    || Number(isExternalDependencyNeighbor(left, nodeId, nodeById))
      - Number(isExternalDependencyNeighbor(right, nodeId, nodeById))
    || (leftNode && rightNode ? nodeSort(leftNode, rightNode) : 0)
    || relationSort(left, right);
}

function requireNodeById(graph: CodeGraphSnapshot, nodeId: string | undefined): CodeNode {
  const normalized = normalizeText(nodeId);
  if (!normalized) {
    throw new CodeMapQueryError("code_map_query_invalid", "nodeId is required for this query operation");
  }
  const node = graph.nodes.find((candidate) => candidate.id === normalized);
  if (!node) throw new CodeMapQueryError("code_node_not_found", `Code node not found: ${normalized}`);
  return node;
}

function getExactNode(graph: CodeGraphSnapshot, input: CodeMapQueryInput): CodeNode {
  const nodeId = normalizeText(input.nodeId);
  const canonicalIdentity = normalizeText(input.canonicalIdentity);
  if (Boolean(nodeId) === Boolean(canonicalIdentity)) {
    throw new CodeMapQueryError(
      "code_map_query_invalid",
      "get_node requires exactly one of nodeId or canonicalIdentity",
    );
  }
  if (nodeId) return requireNodeById(graph, nodeId);

  const matches = graph.nodes.filter((node) => node.canonicalIdentity === canonicalIdentity);
  if (matches.length === 0) {
    throw new CodeMapQueryError("code_node_not_found", `Code node not found: ${canonicalIdentity}`);
  }
  if (matches.length > 1) {
    throw new CodeMapQueryError(
      "code_node_ambiguous",
      `Canonical identity matched ${matches.length} code nodes: ${canonicalIdentity}`,
    );
  }
  return matches[0]!;
}

function directionAllows(
  relation: CodeRelation,
  nodeId: string,
  direction: CodeMapQueryDirection,
): boolean {
  return direction === "both"
    || (direction === "outgoing" && relation.from === nodeId)
    || (direction === "incoming" && relation.to === nodeId);
}

function otherNodeId(relation: CodeRelation, nodeId: string): string {
  return relation.from === nodeId ? relation.to : relation.from;
}

function isProjectLocalTraceNode(node: CodeNode): boolean {
  const path = node.location?.path.replaceAll("\\", "/");
  if (!path || path.startsWith("/") || /^[A-Za-z]:\//.test(path)) return false;
  if (path.split("/").some((part) => part === "..")) return false;
  return !node.canonicalIdentity.startsWith("scip-external:");
}

function isExternalDependencyNeighbor(
  relation: CodeRelation,
  nodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
): boolean {
  return relation.kind === "depends_on"
    && (nodeById.get(otherNodeId(relation, nodeId))?.canonicalIdentity.startsWith("scip-external:") ?? false);
}

function semanticRelationFilter(
  semantic: CodeMapRelationSemantic | undefined,
): { direction: CodeMapQueryDirection; kinds?: ReadonlySet<CodeRelationKind> } | undefined {
  switch (semantic) {
    case undefined:
      return undefined;
    case "callers":
      return { direction: "incoming", kinds: new Set(["calls"]) };
    case "callees":
      return { direction: "outgoing", kinds: new Set(["calls"]) };
    case "references":
      return { direction: "outgoing", kinds: REFERENCE_RELATION_KINDS };
    case "referenced_by":
      return { direction: "incoming", kinds: REFERENCE_RELATION_KINDS };
  }
}

function compactEvidence(relation: CodeRelation) {
  const evidence = relation.evidence ?? [];
  return {
    evidenceCount: evidence.length,
    evidenceTruncated: evidence.length > 8,
    evidence: evidence.slice(0, 8).map(item => ({
      path: item.location.path,
      ...(item.location.startLine === undefined ? {} : { line: item.location.startLine }),
      ...(item.receiverClass ? { receiverClass: item.receiverClass } : {}),
    })),
  };
}

function compactQuality(fact: { provenance?: readonly CodeFactProvenance[] }): CompactFactQuality {
  return fact.provenance === undefined ? {} : { provenance: fact.provenance };
}

/** Per-traversal adjacency, never retained across mutable manual overlays. */
function traversalAdjacency(relations: readonly CodeRelation[], direction: CodeMapQueryDirection, kind?: CodeRelationKind, manualEdges?: CodeRelation[]) {
  const adjacency = new Map<string, CodeRelation[]>();
  const append = (id: string, relation: CodeRelation) => {
    const bucket = adjacency.get(id);
    if (bucket) bucket.push(relation);
    else adjacency.set(id, [relation]);
  };
  for (const relation of relations) {
    if (kind !== undefined && relation.kind !== kind) continue;
    if (manualEdges && relation.id.startsWith("manual:")) manualEdges.push(relation);
    if (direction !== "incoming") append(relation.from, relation);
    if (direction !== "outgoing" && (direction === "incoming" || relation.to !== relation.from)) append(relation.to, relation);
  }
  return adjacency;
}

function compactGraphFacts(nodes: readonly CodeNode[], relations: readonly CodeRelation[]): CompactGraphFacts {
  return {
    compact: true,
    compactNodes: [...new Map(nodes.map(node => [node.id, node])).values()].map(node => ({
      id: node.id, name: node.name, kind: node.kind,
      ...compactQuality(node),
      ...(node.lexicalOwner ? { lexicalOwner: node.lexicalOwner } : {}),
      ...(node.location ? { path: node.location.path } : {}),
      ...(node.location?.startLine === undefined ? {} : { line: node.location.startLine }),
    })),
    compactRelations: relations.map(relation => ({
      id: relation.id, kind: relation.kind, from: relation.from, to: relation.to,
      confidence: relation.confidence, ...compactQuality(relation),
      ...compactEvidence(relation),
    })),
  };
}

type DispatchCandidate = DispatchNavigation["candidates"][number];
type DispatchDirection = "incoming" | "outgoing";
type DispatchMode = DispatchCandidate["direction"];

function usableDispatchFact(relation: CodeRelation): boolean {
  return !relation.id.startsWith("manual:") && relation.confidence > 0
    && (!relation.provenance?.length || relation.provenance.some(p =>
      p.providerId !== "manual" && p.freshness !== "stale"));
}

function appendDispatchEdge(map: Map<string, CodeRelation[]>, id: string, relation: CodeRelation) {
  const list = map.get(id);
  if (list) list.push(relation);
  else map.set(id, [relation]);
}

function dispatchNode(node: CodeNode): CompactCodeNode {
  return { id: node.id, name: node.name, kind: node.kind, path: node.location!.path,
    ...compactQuality(node),
    ...(node.location!.startLine === undefined ? {} : { line: node.location!.startLine }) };
}

function dispatchCall(relation: CodeRelation): CompactCodeRelation {
  return { id: relation.id, kind: relation.kind, from: relation.from, to: relation.to,
    confidence: relation.confidence, ...compactQuality(relation), ...compactEvidence(relation) };
}

/** Shared method-level navigation; contextual bindings never become transitive overrides. */
function dispatchHierarchy(graph: CodeGraphSnapshot, nodeById: ReadonlyMap<string, CodeNode>, direction: CodeMapQueryDirection) {
  const implementations = new Map<string, CodeRelation[]>();
  const declarations = new Map<string, CodeRelation[]>();
  const localMethod = (id: string) => {
    const node = nodeById.get(id);
    return node?.kind === "method" && isProjectLocalTraceNode(node);
  };
  for (const relation of graph.relations) {
    if ((relation.kind === "implements" || relation.kind === "overrides")
      && usableDispatchFact(relation) && localMethod(relation.from) && localMethod(relation.to)) {
      if (direction !== "incoming") appendDispatchEdge(implementations, relation.to, relation);
      if (direction !== "outgoing") appendDispatchEdge(declarations, relation.from, relation);
    }
  }
  const sorted = new Set<CodeRelation[]>();
  function* candidates(anchorId: string, mode: DispatchMode, onDepthCap: () => void,
    allowVisit: () => boolean = () => true): Generator<DispatchCandidate> {
    if (!localMethod(anchorId)) return;
    const down = mode === "implementation";
    const adjacency = down ? implementations : declarations;
    const visited = new Set([anchorId]);
    const queue: Array<{ id: string; relationshipIds: string[] }> = [{ id: anchorId, relationshipIds: [] }];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor]!;
      const edges = adjacency.get(current.id) ?? [];
      if (edges.length && !sorted.has(edges)) {
        edges.sort(relationSort);
        sorted.add(edges);
      }
      for (const edge of edges) {
        if (!allowVisit()) return;
        const id = down ? edge.from : edge.to;
        if (visited.has(id)) continue;
        const direct = edge.evidence?.some(e =>
          e.label?.split(" | ").includes(PHP_AST_DIRECT_IMPLEMENTATION_EVIDENCE));
        const contextualEvidence = direct ? [] : edge.evidence?.filter(e =>
          e.label?.split(" | ").includes(PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE)) ?? [];
        if (contextualEvidence.length && current.relationshipIds.length) continue;
        const contexts = [...new Set(contextualEvidence.flatMap(e => e.receiverClass ? [e.receiverClass] : []))].sort();
        if (contextualEvidence.length && !contexts.length) continue;
        if (current.relationshipIds.length >= CODE_MAP_QUERY_MAX_DEPTH) {
          onDepthCap();
          continue;
        }
        visited.add(id);
        const relationshipIds = [...current.relationshipIds, edge.id];
        yield {
          anchorNodeId: anchorId, relatedNode: dispatchNode(nodeById.get(id)!),
          direction: mode, relationshipIds,
          ...(contexts.length ? { receiverContexts: contexts.slice(0, 8), receiverContextsTruncated: contexts.length > 8 } : {}),
          relatedCalls: [], relatedCallsTruncated: false,
        };
        if (!contextualEvidence.length) queue.push({ id, relationshipIds });
      }
    }
  }
  return { candidates, hasEdges: implementations.size > 0 || declarations.size > 0 };
}

type DispatchHierarchy = ReturnType<typeof dispatchHierarchy>;

/** Keep the original page-local candidate surface for existing clients. */
function dispatchNavigation(
  graph: CodeGraphSnapshot, nodeById: ReadonlyMap<string, CodeNode>,
  anchors: readonly CodeNode[], direction: CodeMapQueryDirection, limit: number, hierarchy: DispatchHierarchy,
): DispatchNavigation {
  const candidates: DispatchCandidate[] = [];
  let truncated = false;
  const modes = direction === "both" ? ["implementation", "declaration"] as const
    : direction === "outgoing" ? ["implementation"] as const : ["declaration"] as const;
  scan: for (const anchor of anchors) {
    for (const mode of modes) {
      for (const candidate of hierarchy.candidates(anchor.id, mode, () => { truncated = true; })) {
        if (candidates.length >= limit) {
          truncated = true;
          break scan;
        }
        candidates.push(candidate);
      }
    }
  }
  // Resolve hierarchy first. Most queries have no candidates; do not build two
  // graph-wide call indexes for them. Collect only relevant candidate calls.
  if (!candidates.length) return { interpretation: "possible_dispatch_not_confirmed_calls", candidates, truncated };
  const incoming = new Map<string, CodeRelation[]>();
  const outgoing = new Map<string, CodeRelation[]>();
  const incomingIds = new Set(candidates.filter(c => c.direction === "declaration").map(c => c.relatedNode.id));
  const outgoingIds = new Set(candidates.filter(c => c.direction === "implementation").map(c => c.relatedNode.id));
  for (const relation of graph.relations) {
    if (relation.kind !== "calls") continue;
    const wantIncoming = incomingIds.has(relation.to);
    const wantOutgoing = outgoingIds.has(relation.from);
    if ((!wantIncoming && !wantOutgoing) || !usableDispatchFact(relation)) continue;
    const from = nodeById.get(relation.from), to = nodeById.get(relation.to);
    if (!from || !to || !isProjectLocalTraceNode(from) || !isProjectLocalTraceNode(to)) continue;
    if (wantIncoming) appendDispatchEdge(incoming, relation.to, relation);
    if (wantOutgoing) appendDispatchEdge(outgoing, relation.from, relation);
  }
  let remainingCalls = limit;
  const sorted = new Set<CodeRelation[]>();
  for (const candidate of candidates) {
    const calls = (candidate.direction === "implementation" ? outgoing : incoming).get(candidate.relatedNode.id) ?? [];
    if (remainingCalls && calls.length && !sorted.has(calls)) {
      calls.sort(relationSort);
      sorted.add(calls);
    }
    const selected = calls.slice(0, remainingCalls);
    remainingCalls -= selected.length;
    candidate.relatedCalls = selected.map(relation => ({
      id: relation.id, kind: relation.kind, from: relation.from, to: relation.to,
      confidence: relation.confidence, ...compactQuality(relation), ...compactEvidence(relation),
    }));
    candidate.relatedCallsTruncated = selected.length < calls.length;
  }
  return { interpretation: "possible_dispatch_not_confirmed_calls", candidates, truncated };
}

const DISPATCH_MAX_OFFSET = 20_000;
const DISPATCH_MAX_VISITS = 50_000;

/** Independent bounded traversal of representative paths containing a dispatch bridge. */
function dispatchTrace(
  graph: CodeGraphSnapshot, nodeById: ReadonlyMap<string, CodeNode>, seed: CodeNode,
  direction: CodeMapQueryDirection, depth: number, limit: number, input: CodeMapQueryInput,
  hierarchy: DispatchHierarchy, rawAdjacency?: Map<string, CodeRelation[]>,
): DispatchTrace {
  const offset = input.dispatchOffset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > DISPATCH_MAX_OFFSET) {
    throw new CodeMapQueryError("code_map_query_invalid", "dispatchOffset must be 0..20000");
  }
  if (offset > 0 && (!input.expectedSnapshotId || !input.expectedSourceIndexedAt || !input.expectedDispatchSetId)) {
    throw new CodeMapQueryError("code_map_query_invalid",
      "dispatch continuation requires expectedSnapshotId, expectedSourceIndexedAt and expectedDispatchSetId");
  }
  if (input.expectedSourceIndexedAt && input.expectedSourceIndexedAt !== graph.indexedAt) {
    throw new CodeMapQueryError("code_map_snapshot_changed", "dispatch source indexedAt changed");
  }
  // Manual edges never enter this traversal, so its set is independent of raw overlays.
  const dispatchSetId = createHash("sha256").update(JSON.stringify([
    "dispatch_trace_v1", graph.projectId, graph.indexedAt, seed.id, input.operation, direction, depth,
  ])).digest("hex");
  if (input.expectedDispatchSetId && input.expectedDispatchSetId !== dispatchSetId) {
    throw new CodeMapQueryError("code_map_snapshot_changed", "dispatch result set changed; restart from dispatchOffset 0");
  }
  const paths: DispatchTrace["paths"][number][] = [];
  const reasons = new Set<DispatchTrace["reasons"][number]>();
  let observed = 0;
  let visits = 0;
  const budget = () => {
    if (++visits <= DISPATCH_MAX_VISITS) return true;
    reasons.add("work_cap");
    return false;
  };
  if (hierarchy.hasEdges && isProjectLocalTraceNode(seed)) {
    const adjacency = rawAdjacency ?? traversalAdjacency(graph.relations, direction, "calls");
    const sortedCalls = new Map<string, CodeRelation[]>();
    const directions: readonly DispatchDirection[] = direction === "both" ? ["outgoing", "incoming"] : [direction];
    // Separate direction walks prevent incoming interface -> sibling fan-out.
    walk: for (const travel of directions) {
      type Step = Exclude<DispatchStep, { kind: "call" }> | { kind: "call"; relation: CodeRelation };
      type State = { id: string; callDepth: number; bridged: boolean; via: boolean; steps: Step[] };
      const layers: State[][] = Array.from({ length: depth + 1 }, () => []);
      const best = new Map<string, number>();
      const emitted = new Set<string>([seed.id]);
      const key = (s: State) => JSON.stringify([s.id, s.via, s.bridged]);
      const enqueue = (state: State): boolean => {
        const k = key(state);
        if ((best.get(k) ?? Infinity) <= state.callDepth) return true;
        best.set(k, state.callDepth);
        layers[state.callDepth]!.push(state);
        // Emit on discovery so very large fan-out can stop at the page lookahead.
        if (state.via && !emitted.has(state.id)) {
          emitted.add(state.id);
          if (observed >= offset && observed < offset + limit) {
            paths.push({ direction: travel, callDepth: state.callDepth, relatedNode: dispatchNode(nodeById.get(state.id)!),
              steps: state.steps.map(step => step.kind === "call" ? { kind: "call", relation: dispatchCall(step.relation) } : step) });
          }
          observed++;
        }
        return observed <= offset + limit;
      };
      enqueue({ id: seed.id, callDepth: 0, bridged: false, via: false, steps: [] });
      for (let callDepth = 0; callDepth <= depth; callDepth++) {
        const layer = layers[callDepth]!;
        for (let head = 0; head < layer.length; head++) {
          const current = layer[head]!;
          if (best.get(key(current)) !== callDepth) continue;
          // A bridge costs zero call hops; another bridge requires a real call.
          if (!current.bridged) {
            const mode = travel === "outgoing" ? "implementation" : "declaration";
            for (const candidate of hierarchy.candidates(current.id, mode, () => reasons.add("hierarchy_depth_cap"), budget)) {
              if (!enqueue({ id: candidate.relatedNode.id, callDepth, bridged: true, via: true,
                steps: [...current.steps, { kind: "possible_dispatch", from: current.id, to: candidate.relatedNode.id,
                  relationshipIds: candidate.relationshipIds,
                  ...(candidate.receiverContexts ? { receiverContexts: candidate.receiverContexts,
                    receiverContextsTruncated: candidate.receiverContextsTruncated === true } : {}) }] })) break walk;
            }
            if (reasons.has("work_cap")) break walk;
          }
          if (callDepth >= depth) continue;
          let edges = sortedCalls.get(current.id);
          if (!edges) {
            // The independent dispatch set must not consume its budget on
            // mutable manual overlays, even when sharing raw adjacency.
            edges = (adjacency.get(current.id) ?? []).filter(usableDispatchFact).sort(relationSort);
            if (edges.length) sortedCalls.set(current.id, edges);
          }
          for (const relation of edges) {
            if (!budget()) break walk;
            if (!directionAllows(relation, current.id, travel)) continue;
            const next = otherNodeId(relation, current.id);
            const node = nodeById.get(next);
            if (!node || !isProjectLocalTraceNode(node)) continue;
            if (!enqueue({ id: next, callDepth: callDepth + 1, bridged: false, via: current.via,
              steps: [...current.steps, { kind: "call", relation }] })) break walk;
          }
        }
      }
    }
  }
  let hasMore = observed > offset + paths.length;
  if (hasMore && offset + paths.length > DISPATCH_MAX_OFFSET) {
    reasons.add("offset_cap");
    hasMore = false;
  }
  return { interpretation: "possible_dispatch_not_confirmed_calls", dispatchSetId, offset,
    returnedCount: paths.length, hasMore, ...(hasMore ? { nextOffset: offset + paths.length } : {}),
    paths, reasons: [...reasons], truncated: hasMore || reasons.size > 0 };
}

export function queryCodeGraph(
  graph: CodeGraphSnapshot,
  providerId: string,
  input: CodeMapQueryInput,
): CodeMapQueryResult {
  if (input.includeImplementations !== undefined && (typeof input.includeImplementations !== "boolean"
    || (input.operation !== "call_trace" && !(input.operation === "relations"
      && (input.semantic === "callers" || input.semantic === "callees"))))) {
    throw new CodeMapQueryError("code_map_query_invalid", "includeImplementations is a boolean supported only for call_trace or relations callers/callees");
  }
  if ((input.dispatchOffset !== undefined || input.expectedDispatchSetId !== undefined) && input.includeImplementations !== true) {
    throw new CodeMapQueryError("code_map_query_invalid", "dispatch paging requires includeImplementations: true");
  }
  if (input.includeImplementations === true && input.receiverClass !== undefined) {
    throw new CodeMapQueryError("code_map_query_invalid", "receiverClass filters confirmed callers only; query possible dispatch separately");
  }
  if (input.includeTotalCount !== undefined && (input.operation !== "call_trace" || typeof input.includeTotalCount !== "boolean")) {
    throw new CodeMapQueryError("code_map_query_invalid", "includeTotalCount is a boolean supported only for call_trace");
  }
  const limit = normalizeLimit(input.limit);
  const envelope = {
    projectId: graph.projectId,
    indexedAt: graph.indexedAt,
    providerId,
    operation: input.operation,
    limit,
  } as const;
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const expandDispatch = (seed: CodeNode, anchors: readonly CodeNode[], direction: CodeMapQueryDirection,
    depth: number, rawAdjacency?: Map<string, CodeRelation[]>) => {
    const hierarchy = dispatchHierarchy(graph, nodeById, direction);
    return {
      ...(input.operation === "call_trace" ? { dispatchNavigation:
        dispatchNavigation(graph, nodeById, anchors, direction, limit, hierarchy) } : {}),
      dispatchTrace: dispatchTrace(graph, nodeById, seed, direction, depth, limit, input, hierarchy, rawAdjacency),
    };
  };
  // Resolve only when a returned node is an AST closure. Reuse the existing
  // containment fact so composite ID remapping/scope filtering stay canonical.
  let closureOwnerEdges: Map<string, CodeRelation | null> | undefined;
  const withLexicalOwner = (node: CodeNode): CodeNode => {
    if (node.kind !== "function" || !(node.canonicalIdentity.startsWith("php-anonymous:")
      || (node.canonicalIdentity.startsWith("php-syntax:") && node.name.startsWith("closure@")))) return node;
    if (!closureOwnerEdges) {
      closureOwnerEdges = new Map();
      for (const edge of graph.relations) {
        if (edge.kind !== "contains" || edge.from === edge.to
          || !edge.provenance?.some(source => source.providerId === "questboard-php-ast" && source.fidelity === "syntax")
          || !edge.evidence?.some(evidence => evidence.label === PHP_AST_CLOSURE_OWNER_EVIDENCE)) continue;
        const previous = closureOwnerEdges.get(edge.to);
        closureOwnerEdges.set(edge.to, previous === undefined || previous?.from === edge.from ? edge : null);
      }
    }
    const edge = closureOwnerEdges.get(node.id);
    const parent = edge && nodeById.get(edge.from);
    if (!edge || !parent?.location || parent.location.path !== node.location?.path
      || !["method", "constructor", "function"].includes(parent.kind)) return node;
    return { ...node, lexicalOwner: { id: parent.id, name: parent.name, kind: parent.kind,
      path: parent.location.path, ...(parent.location.startLine !== undefined ? { line: parent.location.startLine } : {}),
      relationId: edge.id, provenance: edge.provenance! } };
  };

  switch (input.operation) {
    case "list_files": {
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new CodeMapQueryError("code_map_query_invalid", "list_files offset must be a non-negative integer");
      }
      if (offset > 0 && (!input.expectedSnapshotId || input.expectedSourceIndexedAt !== graph.indexedAt)) {
        throw new CodeMapQueryError("code_map_snapshot_changed", "list_files continuation requires the exact snapshot ID and indexedAt");
      }
      const symbolsByPath = new Map<string, CodeNode[]>();
      for (const node of graph.nodes) {
        if (!node.location?.path) continue;
        const existing = symbolsByPath.get(node.location.path) ?? [];
        existing.push(node);
        symbolsByPath.set(node.location.path, existing);
      }
      const files = graph.nodes.filter((node) => node.kind === "file" && node.location?.path);
      const byLanguage = new Map(graph.coverage?.languages.map((item) => [item.language, item] as const) ?? []);
      const semanticDiagnostics = new Map(graph.coverage?.languages.flatMap(item =>
        (item.semanticFileDiagnostics ?? []).map(entry => [entry.path, entry] as const)) ?? []);
      const nativePaths = new Set(graph.nodes.filter((node) => node.location?.path
        && node.provenance?.some((item) => item.providerId.startsWith("scip-") && item.freshness !== "stale"))
        .map((node) => node.location!.path));
      const nativeCountByLanguage = new Map<string, number>();
      const discoveredCountByLanguage = new Map<string, number>();
      for (const file of files) {
        const path = file.location!.path;
        const language = normalizedNodeLanguage(file) === "unknown"
          ? inferCodeLanguageFromPath(path) ?? "unknown" : normalizedNodeLanguage(file);
        discoveredCountByLanguage.set(language, (discoveredCountByLanguage.get(language) ?? 0) + 1);
        if (nativePaths.has(path)) nativeCountByLanguage.set(language, (nativeCountByLanguage.get(language) ?? 0) + 1);
      }
      const fileInfo: Extract<CodeMapQueryResult, {operation: "list_files"}>["files"][number][] = files.map((file) => {
        const path = file.location!.path;
        const language = normalizedNodeLanguage(file) === "unknown"
          ? inferCodeLanguageFromPath(path) ?? "unknown" : normalizedNodeLanguage(file);
        const allFacts = symbolsByPath.get(path) ?? [file];
        const provenance = allFacts.flatMap((node) => node.provenance ?? []);
        const structural = allFacts.some((node) => node.kind !== "file"
          && (node.provenance ?? []).some((item) => item.fidelity === "syntax"));
        const analysisLevel = nativePaths.has(path) ? "semantic" as const
          : structural ? "structural" as const : "file-only" as const;
        const providerIds = [...new Set(provenance.map((item) => item.providerId))].sort();
        const coverage = byLanguage.get(language);
        const detail = semanticDiagnostics.get(path);
        const diagnostic = detail?.reason;
        const parseFailed = diagnostic === "scip_php_parse_failed";
        const excludedByScope = analysisLevel !== "semantic"
          && (diagnostic === "scip_php_outside_composer_scope" || diagnostic === "scip_php_template_excluded"
          || (coverage?.semanticFileDiagnostics === undefined
          && coverage?.semanticExclusionReason === "provider_project_scope"
          && coverage.semanticEligibleFileCount === coverage.semanticIndexedFileCount
          // The language aggregate cannot identify excluded paths unless all
          // indexed paths have exact native SCIP evidence and counts reconcile.
          && (nativeCountByLanguage.get(language) ?? 0) === coverage.semanticIndexedFileCount
          && discoveredCountByLanguage.get(language) === coverage.fileCount));
        const providerFailed = analysisLevel !== "semantic" && graph.coverage?.providers.some((provider) =>
          provider.status === "failed" && (provider.languages === undefined || provider.languages.includes(language)));
        const analysisState = parseFailed ? "failed" as const : excludedByScope ? "excluded" as const
          : providerFailed ? "failed" as const : "included" as const;
        const fileType = classifyCodeFileType(path);
        return { path, language, fileType: fileType.type, classificationReason: fileType.reason,
          analysisLevel, analysisState, providerIds,
          ...(parseFailed ? { diagnostic: { ...(detail?.line !== undefined ? { line: detail.line } : {}),
            ...(detail?.message !== undefined ? { message: detail.message } : {}) } }
            : diagnostic === "scip_php_document_missing" && analysisLevel !== "semantic" && detail?.nativeSelectionMode
              ? { diagnostic: {
                nativeSelectionMode: detail.nativeSelectionMode,
                message: detail.nativeSelectionMode === "external_indexer"
                  ? "Native SCIP document missing; QuestBoard invoked the external indexer without an explicit file list. Inspect the wrapper's effective file selection and Composer PSR-4/classmap rules. Namespace absence alone does not explain the omission."
                  : "Native SCIP document missing after explicit project file selection. Inspect Composer exclusions and source eligibility. The exact exclusion reason was not recorded.",
              } } : {}),
          reason: parseFailed ? "scip_php_parse_failed" : excludedByScope ? diagnostic ?? "provider_project_scope"
            : providerFailed ? "provider_failed_language_scope"
              : analysisLevel === "semantic" ? "native_scip_evidence"
                : diagnostic ?? (analysisLevel === "structural" ? "ast_or_syntax_evidence"
                  : language === "unknown" ? fileType.reason : "no_verified_structural_or_semantic_evidence"),
        };
      });
      // A failed dependency may not be part of the first-party inventory.
      // Expose its actual failed path without inventing semantic/file graph nodes.
      if (semanticDiagnostics.size) {
        let known: Set<string> | undefined;
        for (const detail of semanticDiagnostics.values()) {
          if (detail.reason !== "scip_php_parse_failed") continue;
          known ??= new Set(fileInfo.map(file => file.path));
          if (known.has(detail.path)) continue;
          const fileType = classifyCodeFileType(detail.path);
          fileInfo.push({ path: detail.path, language: "php", fileType: fileType.type,
            classificationReason: fileType.reason, analysisLevel: "file-only", analysisState: "failed",
            providerIds: ["scip-php"], reason: detail.reason,
            diagnostic: { ...(detail.line !== undefined ? { line: detail.line } : {}),
              ...(detail.message !== undefined ? { message: detail.message } : {}) } });
        }
      }
      const filterPath = normalizeText(input.path)?.replaceAll("\\", "/")
        .replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
      const filterLanguage = normalizeText(input.language)?.toLowerCase();
      const matched = fileInfo.filter((file) => {
        const path = file.path.replaceAll("\\", "/").toLowerCase();
        return !filterPath || path === filterPath || path.startsWith(filterPath + "/");
      })
        .filter((file) => !filterLanguage || file.language === filterLanguage)
        .sort((left, right) => left.path.localeCompare(right.path));
      const page = matched.slice(offset, offset + limit);
      return { ...envelope, operation: "list_files", files: page, matchedCount: matched.length,
        offset, ...(offset + page.length < matched.length ? { nextOffset: offset + page.length } : {}),
        counts: {
          semantic: matched.filter((file) => file.analysisLevel === "semantic").length,
          structural: matched.filter((file) => file.analysisLevel === "structural").length,
          fileOnly: matched.filter((file) => file.analysisLevel === "file-only").length,
          excluded: matched.filter((file) => file.analysisState === "excluded").length,
          failed: matched.filter((file) => file.analysisState === "failed").length,
        },
        truncated: offset + page.length < matched.length };
    }
    case "find_nodes": {
      const query = normalizeText(input.query)?.toLocaleLowerCase();
      const phpQuery = query?.replaceAll("->", "#").replaceAll("::", "#");
      const path = normalizeText(input.path)?.toLocaleLowerCase();
      const language = normalizeText(input.language)?.toLocaleLowerCase();
      const kinds = input.kinds?.map((kind) => {
        requireKnownNodeKind(kind);
        return kind;
      });
      const kindSet = kinds ? new Set(kinds) : undefined;
      const matches = graph.nodes
        .filter((node) => !query
          || node.name.toLocaleLowerCase().includes(query)
          || node.canonicalIdentity.toLocaleLowerCase().includes(query)
          || (phpQuery !== query && Boolean(phpQuery)
            && node.canonicalIdentity.toLocaleLowerCase().includes(phpQuery!)))
        .filter((node) => !path || node.location?.path.toLocaleLowerCase().includes(path))
        .filter((node) => !language || normalizedNodeLanguage(node) === language)
        .filter((node) => !kindSet || kindSet.has(node.kind))
        .sort((left, right) => (query
          ? queryMatchRank(left, query) - queryMatchRank(right, query)
            || queryKindRank(left) - queryKindRank(right)
            || queryFidelityRank(left) - queryFidelityRank(right)
          : 0) || nodeSort(left, right));
      return {
        ...envelope,
        operation: "find_nodes",
        nodes: matches.slice(0, limit).map(withLexicalOwner),
        matchedCount: matches.length,
        truncated: matches.length > limit,
      };
    }
    case "get_node": {
      const node = getExactNode(graph, input);
      return { ...envelope, operation: "get_node", node: withLexicalOwner(node), truncated: false };
    }
    case "hierarchy": {
      const node = requireNodeById(graph, input.nodeId);
      const direction = input.direction === undefined ? "both" : input.direction;
      if (!(CODE_MAP_HIERARCHY_DIRECTIONS as readonly string[]).includes(direction)) {
        throw new CodeMapQueryError("code_map_query_invalid", `Invalid hierarchy direction: ${direction}`);
      }
      const hierarchyDirection = direction as CodeMapHierarchyDirection;
      const depth = normalizeDepth(input.depth);
      const entries: CodeMapHierarchyEntry[] = [];
      const visited = new Set([node.id]);
      const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: node.id, depth: 0 }];
      let truncated = false;

      while (queue.length > 0 && entries.length < limit) {
        const current = queue.shift()!;
        if (current.depth >= depth) continue;
        const relations = graph.relations
          .filter((relation) => relation.kind === "contains")
          .filter((relation) => hierarchyDirection === "both"
            ? relation.from === current.nodeId || relation.to === current.nodeId
            : hierarchyDirection === "parents"
              ? relation.to === current.nodeId
              : relation.from === current.nodeId)
          .sort((left, right) => adjacentRelationSort(current.nodeId, nodeById, left, right));
        for (const relation of relations) {
          const nextId = otherNodeId(relation, current.nodeId);
          if (visited.has(nextId)) continue;
          const next = nodeById.get(nextId);
          if (!next) continue;
          if (entries.length >= limit) {
            truncated = true;
            break;
          }
          visited.add(nextId);
          const nextDepth = current.depth + 1;
          entries.push({ node: withLexicalOwner(next), depth: nextDepth, relation });
          if (nextDepth < depth) queue.push({ nodeId: nextId, depth: nextDepth });
        }
      }
      if (queue.length > 0) truncated = true;
      return {
        ...envelope,
        operation: "hierarchy",
        node: withLexicalOwner(node),
        direction: hierarchyDirection,
        depth,
        entries,
        truncated,
      };
    }
    case "relations": {
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new CodeMapQueryError("code_map_query_invalid", "relations offset must be a non-negative safe integer");
      }
      if (offset > 0 && (!input.expectedSnapshotId || !input.expectedSourceIndexedAt || !input.expectedRelationSetId)) {
        throw new CodeMapQueryError("code_map_query_invalid",
          "relations continuation requires expectedSnapshotId, expectedSourceIndexedAt and expectedRelationSetId");
      }
      if (input.expectedSourceIndexedAt && input.expectedSourceIndexedAt !== graph.indexedAt) {
        throw new CodeMapQueryError("code_map_snapshot_changed", "relations source indexedAt changed");
      }
      const node = requireNodeById(graph, input.nodeId);
      if (input.semantic !== undefined
        && !(CODE_MAP_RELATION_SEMANTICS as readonly string[]).includes(input.semantic)) {
        throw new CodeMapQueryError("code_map_query_invalid", `Invalid relation semantic: ${input.semantic}`);
      }
      const semantic = input.semantic;
      if (input.receiverClass !== undefined && (semantic !== "callers" || !input.receiverClass.trim())) {
        throw new CodeMapQueryError("code_map_query_invalid",
          "receiverClass is supported only for semantic callers and must be non-empty");
      }
      const receiverClass = input.receiverClass?.trim().replace(/^\\+/, "").toLowerCase();
      const semanticFilter = semanticRelationFilter(semantic);
      const requestedDirection = input.direction === undefined ? "both" : input.direction;
      if (!(CODE_MAP_QUERY_DIRECTIONS as readonly string[]).includes(requestedDirection)) {
        throw new CodeMapQueryError("code_map_query_invalid", `Invalid relation direction: ${requestedDirection}`);
      }
      if (semanticFilter && (input.direction !== undefined || input.relationKinds !== undefined)) {
        throw new CodeMapQueryError(
          "code_map_query_invalid",
          "semantic relation queries cannot also specify direction or relationKinds",
        );
      }
      const direction = semanticFilter?.direction ?? requestedDirection as CodeMapQueryDirection;
      const relationKinds = input.relationKinds?.map((kind) => {
        requireKnownRelationKind(kind);
        return kind;
      });
      const kindSet = semanticFilter?.kinds ?? (relationKinds ? new Set(relationKinds) : undefined);
      const sourceOrderedDependencies = !semanticFilter
        && relationKinds?.length === 1
        && relationKinds[0] === "depends_on";
      const matching = graph.relations
        .filter((relation) => relation.from === node.id || relation.to === node.id)
        .filter((relation) => directionAllows(relation, node.id, direction))
        .filter((relation) => !kindSet || kindSet.has(relation.kind))
        .filter((relation) => !receiverClass || relation.evidence?.some((entry) => {
          const candidate = entry.receiverClass?.replace(/^\\+/, "").toLowerCase();
          return candidate === receiverClass || candidate?.endsWith("\\" + receiverClass);
        }))
        .sort((left, right) => sourceOrderedDependencies
          ? adjacentNodeSort(node.id, nodeById, left, right)
          : relationSort(left, right));
      // The native snapshot pin does not cover mutable manual edges. Pin the
      // exact ordered relation membership and normalized filters as well.
      const relationSetId = createHash("sha256")
        .update(JSON.stringify([node.id, semantic ?? null, direction,
          kindSet ? [...kindSet].sort() : null, receiverClass ?? null,
          sourceOrderedDependencies, matching.map(relation => [relation.id, relation.kind, relation.from, relation.to,
            ...(relation.id.startsWith("manual:") ? [relation.confidence, relation.evidence, relation.provenance] : [])])]))
        .digest("hex");
      if (input.expectedRelationSetId && input.expectedRelationSetId !== relationSetId) {
        throw new CodeMapQueryError("code_map_snapshot_changed", "relations result set changed");
      }
      const entries = matching
        .slice(offset, offset + limit)
        .map((relation) => ({
          relation: receiverClass ? {
            ...relation,
            ...(relation.evidence ? { evidence: relation.evidence.filter((entry) => {
              const candidate = entry.receiverClass?.replace(/^\\+/, "").toLowerCase();
              return candidate === receiverClass || candidate?.endsWith("\\" + receiverClass);
            }) } : {}),
          } : relation,
          node: withLexicalOwner(nodeById.get(otherNodeId(relation, node.id))!),
        }));
      const hasMore = offset + entries.length < matching.length;
      return {
        ...envelope,
        operation: "relations",
        seedNodeId: node.id,
        ...(input.includeImplementations === true ? expandDispatch(node, [node], direction, 1) : {}),
        ...(input.compact === true ? compactGraphFacts([withLexicalOwner(node), ...entries.map(entry => entry.node)],
          entries.map(entry => entry.relation)) : { node: withLexicalOwner(node) }),
        direction,
        ...(semantic ? { semantic } : {}),
        entries: input.compact === true ? [] : entries,
        totalCount: matching.length,
        offset, returnedCount: entries.length, hasMore,
        ...(hasMore ? { nextOffset: offset + entries.length } : {}),
        relationSetId,
        truncated: hasMore,
        ...(semantic === "callers" && node.kind === "method" && node.language?.toLowerCase() === "php" ? {
          unresolvedSameNameCallSiteCount:
            graph.unresolvedPhpMethodCalls?.find((item) => item.name === node.name.toLowerCase())?.count ?? 0,
          callersMayBeIncomplete: true,
        } : {}),
      };
    }
    case "neighborhood": {
      const requestedSeeds = input.nodeIds ?? (input.nodeId ? [input.nodeId] : []);
      if (requestedSeeds.length < 1) {
        throw new CodeMapQueryError("code_map_query_invalid", "neighborhood requires nodeIds or nodeId");
      }
      if (requestedSeeds.length > CODE_MAP_QUERY_MAX_SEEDS) {
        throw new CodeMapQueryError(
          "code_map_query_invalid",
          `neighborhood accepts at most ${CODE_MAP_QUERY_MAX_SEEDS} seed nodes`,
        );
      }
      const seedNodeIds = [...new Set(requestedSeeds.map((value) => value.trim()).filter(Boolean))];
      if (seedNodeIds.length < 1) {
        throw new CodeMapQueryError("code_map_query_invalid", "neighborhood seed ids must not be empty");
      }
      for (const seedId of seedNodeIds) requireNodeById(graph, seedId);
      const requestedDirection = input.direction === undefined ? "both" : input.direction;
      if (!(CODE_MAP_QUERY_DIRECTIONS as readonly string[]).includes(requestedDirection)) {
        throw new CodeMapQueryError("code_map_query_invalid", `Invalid neighborhood direction: ${requestedDirection}`);
      }
      const direction = requestedDirection as CodeMapQueryDirection;
      const relationKinds = input.relationKinds?.map((kind) => {
        requireKnownRelationKind(kind);
        return kind;
      });
      const kindSet = relationKinds ? new Set(relationKinds) : undefined;
      const depth = normalizeDepth(input.depth);
      const includeExternalDependencies = input.includeExternalDependencies === true
        || (kindSet?.has("depends_on") ?? false);
      const visited = new Set(seedNodeIds);
      const orderedNodeIds = [...seedNodeIds];
      const selectedRelations = new Map<string, CodeRelation>();
      const queue: Array<{ nodeId: string; depth: number }> = seedNodeIds.map((nodeId) => ({ nodeId, depth: 0 }));
      let truncated = seedNodeIds.length > limit;

      if (orderedNodeIds.length > limit) orderedNodeIds.length = limit;
      while (queue.length > 0 && orderedNodeIds.length < limit && selectedRelations.size < limit) {
        const current = queue.shift()!;
        if (current.depth >= depth) continue;
        const adjacent = graph.relations
          .filter((relation) => relation.from === current.nodeId || relation.to === current.nodeId)
          .filter((relation) => directionAllows(relation, current.nodeId, direction))
          .filter((relation) => !kindSet || kindSet.has(relation.kind))
          .filter((relation) => includeExternalDependencies
            || !isExternalDependencyNeighbor(relation, current.nodeId, nodeById))
          .sort((left, right) => adjacentRelationSort(current.nodeId, nodeById, left, right));
        for (const relation of adjacent) {
          if (selectedRelations.size >= limit || orderedNodeIds.length >= limit) {
            truncated = true;
            break;
          }
          selectedRelations.set(relation.id, relation);
          const nextId = otherNodeId(relation, current.nodeId);
          if (visited.has(nextId)) continue;
          const next = nodeById.get(nextId);
          if (!next) continue;
          visited.add(nextId);
          orderedNodeIds.push(nextId);
          if (current.depth + 1 < depth) queue.push({ nodeId: nextId, depth: current.depth + 1 });
        }
      }
      if (queue.length > 0) truncated = true;
      const nodes = orderedNodeIds.map((nodeId) => nodeById.get(nodeId)!).filter(Boolean).map(withLexicalOwner);
      const relations = [...selectedRelations.values()];
      return {
        ...envelope,
        operation: "neighborhood",
        seedNodeIds,
        direction,
        depth,
        nodes: input.compact === true ? [] : nodes,
        relations: input.compact === true ? [] : relations,
        ...(input.compact === true ? compactGraphFacts(nodes, relations) : {}),
        truncated,
      };
    }
    case "call_trace": {
      const seed = requireNodeById(graph, input.nodeId);
      if (!isProjectLocalTraceNode(seed)) {
        throw new CodeMapQueryError(
          "code_map_query_invalid",
          "call_trace seed must be a project-local node with a project-relative source location",
        );
      }
      if (
        input.query !== undefined
        || input.path !== undefined
        || input.kinds !== undefined
        || input.language !== undefined
        || input.canonicalIdentity !== undefined
        || input.semantic !== undefined
        || input.relationKinds !== undefined
        || input.nodeIds !== undefined
        || input.includeExternalDependencies !== undefined
        || input.receiverClass !== undefined
      ) {
        throw new CodeMapQueryError(
          "code_map_query_invalid",
          "call_trace accepts nodeId/direction/depth/limit and compact/snapshot-pinned offset controls",
        );
      }
      const requestedDirection = input.direction === undefined ? "both" : input.direction;
      if (!(CODE_MAP_QUERY_DIRECTIONS as readonly string[]).includes(requestedDirection)) {
        throw new CodeMapQueryError("code_map_query_invalid", `Invalid call_trace direction: ${requestedDirection}`);
      }
      const direction = requestedDirection as CodeMapQueryDirection;
      const depth = normalizeDepth(input.depth);
      if (input.offset !== undefined || input.compact === true || input.includeTotalCount === true || input.expectedRelationSetId !== undefined) {
        const offset = input.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 20_000) {
          throw new CodeMapQueryError("code_map_query_invalid", "call_trace offset must be 0..20000");
        }
        if (offset > 0 && (!input.expectedSnapshotId || !input.expectedSourceIndexedAt || !input.expectedRelationSetId)) {
          throw new CodeMapQueryError("code_map_query_invalid",
            "call_trace continuation requires expectedSnapshotId, expectedSourceIndexedAt and expectedRelationSetId; restart from offset 0");
        }
        if (input.expectedSourceIndexedAt && input.expectedSourceIndexedAt !== graph.indexedAt) {
          throw new CodeMapQueryError("code_map_snapshot_changed", "call_trace source indexedAt changed");
        }
        const manualEdges: CodeRelation[] = [];
        const adjacency = traversalAdjacency(graph.relations, direction, "calls", manualEdges);
        // Native facts are pinned by the service's immutable snapshot identity.
        // Collect only mutable calls during the existing adjacency pass; no
        // reachable-graph walk is needed to pin a bounded page.
        const relationSetId = createHash("sha256").update(JSON.stringify([
          "call_trace", graph.projectId, seed.id, direction, depth,
          manualEdges.sort(relationSort).map(edge => [
            edge.id, edge.from, edge.to, edge.confidence, edge.evidence, edge.provenance,
          ]),
        ])).digest("hex");
        if (input.expectedRelationSetId && input.expectedRelationSetId !== relationSetId) {
          throw new CodeMapQueryError("code_map_snapshot_changed", "call_trace result set changed; restart from offset 0");
        }
        const visited = new Set([seed.id]);
        const scanned = new Set<string>();
        const filteredNodeIds = new Set<string>();
        const filteredRelationIds = new Set<string>();
        const page: CodeRelation[] = [];
        let reachableCount = 0;
        let exhausted = true;
        const exactCount = input.includeTotalCount === true;
        const queue: Array<{ id: string; depth: number }> = [{ id: seed.id, depth: 0 }];
        const scanCap = offset + limit + 1;
        walk: for (let head = 0; head < queue.length; head += 1) {
          const current = queue[head]!;
          if (current.depth >= depth) continue;
          for (const relation of [...(adjacency.get(current.id) ?? [])]
            .filter((item) => directionAllows(item, current.id, direction))
            .sort((a, b) => adjacentNodeSort(current.id, nodeById, a, b))) {
            if (scanned.has(relation.id)) continue;
            scanned.add(relation.id);
            const nextId = otherNodeId(relation, current.id);
            const next = nodeById.get(nextId);
            if (!next || !isProjectLocalTraceNode(next)) {
              filteredRelationIds.add(relation.id);
              if (next) filteredNodeIds.add(next.id);
              continue;
            }
            if (reachableCount >= offset && reachableCount < offset + limit) page.push(relation);
            reachableCount += 1;
            if (!visited.has(nextId)) {
              visited.add(nextId);
              if (current.depth + 1 < depth) queue.push({ id: nextId, depth: current.depth + 1 });
            }
            if (!exactCount && reachableCount >= scanCap) {
              exhausted = false;
              break walk;
            }
          }
        }
        const hasMore = reachableCount > offset + page.length;
        const pageNodeIds = new Set<string>(offset === 0 ? [seed.id] : []);
        for (const relation of page) {
          pageNodeIds.add(relation.from);
          pageNodeIds.add(relation.to);
        }
        const pageNodes = [...pageNodeIds].map((id) => nodeById.get(id)!).filter(Boolean).map(withLexicalOwner);
        return {
          ...envelope,
          operation: "call_trace", seedNodeId: seed.id, direction, depth,
          projectLocalOnly: true,
          ...(input.includeImplementations === true ? expandDispatch(seed, pageNodes, direction, depth, adjacency) : {}),
          nodes: input.compact === true ? [] : pageNodes,
          relations: input.compact === true ? [] : page,
          ...(input.compact === true ? {
            compact: true as const,
            compactNodes: pageNodes.map((node) => ({
              id: node.id, name: node.name, path: node.location!.path,
              ...compactQuality(node),
              ...(node.lexicalOwner ? { lexicalOwner: node.lexicalOwner } : {}),
              ...(node.location!.startLine === undefined ? {} : { line: node.location!.startLine }),
            })),
            compactRelations: page.map((relation) => ({
              id: relation.id, kind: relation.kind, from: relation.from, to: relation.to,
              confidence: relation.confidence, ...compactQuality(relation),
              ...compactEvidence(relation),
            })),
          } : {}),
          offset, returnedCount: page.length, hasMore,
          totalCount: exhausted ? reachableCount : null,
          totalCountLowerBound: reachableCount,
          relationSetId,
          ...(hasMore ? { nextOffset: offset + page.length } : {}),
          externalFilteredNodeCount: filteredNodeIds.size,
          externalFilteredRelationCount: filteredRelationIds.size,
          reasons: hasMore ? ["relation_cap"] : [],
          truncated: hasMore,
        };
      }
      const visited = new Set([seed.id]);
      const orderedNodeIds = [seed.id];
      const selectedRelations = new Map<string, CodeRelation>();
      const filteredNodeIds = new Set<string>();
      const filteredRelationIds = new Set<string>();
      const reasons: Array<"node_cap" | "relation_cap"> = [];
      const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: seed.id, depth: 0 }];
      let adjacency: Map<string, CodeRelation[]> | undefined;
      let totalCountLowerBound = 0;

      traversal: while (queue.length > 0) {
        const current = queue.shift()!;
        if (current.depth >= depth) continue;
        // A single-hop/capped trace needs no full adjacency allocation.
        // Build it only when a second node actually needs expansion.
        if (current.nodeId !== seed.id && !adjacency && queue.length > 0) {
          adjacency = traversalAdjacency(graph.relations, direction, "calls");
        }
        const adjacent = (adjacency ? [...(adjacency.get(current.nodeId) ?? [])] : graph.relations
          .filter((relation) => relation.kind === "calls"
            && directionAllows(relation, current.nodeId, direction)
            && (relation.from === current.nodeId || relation.to === current.nodeId)))
          .sort((left, right) => adjacentNodeSort(current.nodeId, nodeById, left, right));

        for (const relation of adjacent) {
          const nextId = otherNodeId(relation, current.nodeId);
          const next = nodeById.get(nextId);
          if (!next || !isProjectLocalTraceNode(next)) {
            filteredRelationIds.add(relation.id);
            if (next) filteredNodeIds.add(next.id);
            continue;
          }

          if (!selectedRelations.has(relation.id)) {
            totalCountLowerBound += 1;
            const wouldAddNode = !visited.has(nextId);
            const nodeCapped = wouldAddNode && orderedNodeIds.length >= limit;
            const relationCapped = selectedRelations.size >= limit;
            if (nodeCapped || relationCapped) {
              if (nodeCapped) reasons.push("node_cap");
              if (relationCapped) reasons.push("relation_cap");
              break traversal;
            }
            selectedRelations.set(relation.id, relation);
          }

          if (visited.has(nextId)) continue;
          visited.add(nextId);
          orderedNodeIds.push(nextId);
          if (current.depth + 1 < depth) {
            queue.push({ nodeId: nextId, depth: current.depth + 1 });
          }
        }
      }

      return {
        ...envelope,
        operation: "call_trace",
        seedNodeId: seed.id,
        direction,
        depth,
        projectLocalOnly: true,
        ...(input.includeImplementations === true ? expandDispatch(seed, orderedNodeIds.map(id => nodeById.get(id)!).filter(Boolean), direction, depth, adjacency) : {}),
        nodes: orderedNodeIds.map((nodeId) => nodeById.get(nodeId)!).filter(Boolean).map(withLexicalOwner),
        relations: [...selectedRelations.values()],
        externalFilteredNodeCount: filteredNodeIds.size,
        externalFilteredRelationCount: filteredRelationIds.size,
        reasons,
        totalCount: reasons.length === 0 ? selectedRelations.size : null,
        totalCountLowerBound,
        truncated: reasons.length > 0,
      };
    }
  }
}
