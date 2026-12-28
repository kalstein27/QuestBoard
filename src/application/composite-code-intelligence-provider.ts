import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  currentCodeMapIncrementalDecision,
  measureCodeMapIndexStage,
  recordCodeMapIncrementalDecision,
} from "./code-map-index-observability.js";
import { projectCodeMapExclusionPrefixes, isConfiguredCodeMapExcluded } from "./code-map-exclusions.js";
import { normalizeCodeMapExcludedPaths, scopedCodeMapFiles, scopedCodeMapGraph } from "./code-map-path-scope.js";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  CODE_FIDELITY_LEVELS,
  CodeMapSemanticIndexFailureError,
  assertValidCodeGraphSnapshot,
  type CodeFactProvenance,
  type CodeFidelityLevel,
  type CodeGraphCoverage,
  type CodeGraphSnapshot,
  type CodeIndexRequest,
  type CodeIntelligenceCapabilities,
  type CodeIntelligenceProvider,
  type CodeLanguageCoverage,
  type CodeNode,
  type CodeProviderCoverage,
  type CodeRelation,
} from "./code-intelligence.js";
import {
  inferCodeLanguageFromPath,
  materializeCodeFileHierarchy,
  type CodeFileInventory,
} from "./code-map-hierarchy.js";
import { addConservativeSourceDeclarations } from "./code-map-lexical-declarations.js";

export interface CompositeCodeIntelligenceProviderOptions {
  now?: () => string;
  /** Inject only for synthetic inventory/provider fixtures. */
  rootIdentity?: (rootPath: string) => string;
  /** Optional upper file-size bound for conservative lexical declarations. */
  maxLexicalSourceBytes?: number;
}

interface ProviderContribution {
  provider: CodeIntelligenceProvider;
  providerId: string;
  status: "fresh" | "stale";
  graph: CodeGraphSnapshot;
}

const FIDELITY_RANK = new Map<CodeFidelityLevel, number>(
  CODE_FIDELITY_LEVELS.map((value, index) => [value, index]),
);

function normalizedPath(value: string | undefined): string {
  return (value ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function locationKey(location: CodeNode["location"]): string {
  if (!location) return "";
  return [
    normalizedPath(location.path),
    location.startLine ?? "",
    location.startColumn ?? "",
    location.endLine ?? "",
    location.endColumn ?? "",
  ].join(":");
}

function nodeMergeKey(node: CodeNode): string {
  return [
    node.canonicalIdentity,
    node.kind,
    node.language?.toLowerCase() ?? "",
    locationKey(node.location),
  ].join("\u0000");
}

function stableRelationId(value: string): string {
  return `code:relation:${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

function relationMergeKey(relation: Pick<CodeRelation, "from" | "to" | "kind">): string {
  return `${relation.from}\u0000${relation.kind}\u0000${relation.to}`;
}

function provenanceKey(provenance: CodeFactProvenance): string {
  return provenance.providerId;
}

function mergeProvenance(
  existing: readonly CodeFactProvenance[] | undefined,
  additions: readonly CodeFactProvenance[],
): CodeFactProvenance[] {
  const byProvider = new Map<string, CodeFactProvenance>();
  for (const entry of existing ?? []) byProvider.set(provenanceKey(entry), entry);
  for (const entry of additions) byProvider.set(provenanceKey(entry), entry);
  return [...byProvider.values()].sort((left, right) => left.providerId.localeCompare(right.providerId));
}

function providerProvenance(
  provider: CodeIntelligenceProvider,
  providerId: string,
  freshness: "fresh" | "stale",
): CodeFactProvenance {
  return {
    providerId,
    ...(provider.fidelity ? { fidelity: provider.fidelity } : {}),
    freshness,
  };
}

function hasExactSortedProvenance(
  existing: readonly CodeFactProvenance[] | undefined,
  addition: CodeFactProvenance,
): boolean {
  if (!existing || existing.length === 0) return false;
  let found = false;
  for (let i = 0; i < existing.length; i++) {
    const entry = existing[i]!;
    if (i > 0 && existing[i - 1]!.providerId.localeCompare(entry.providerId) >= 0) return false;
    if (entry.providerId === addition.providerId) {
      if (entry.fidelity !== addition.fidelity || entry.freshness !== addition.freshness) return false;
      found = true;
    }
  }
  return found;
}

function annotateContribution(contribution: ProviderContribution): CodeGraphSnapshot {
  const provenance = providerProvenance(
    contribution.provider,
    contribution.providerId,
    contribution.status,
  );
  // Preserve untouched node and relation object references whenever provenance
  // already matches so downstream incremental diffs skip unchanged facts in O(1).
  let nodesChanged = false;
  const nodes = contribution.graph.nodes.map((node) => {
    if (hasExactSortedProvenance(node.provenance, provenance)) return node;
    nodesChanged = true;
    return { ...node, provenance: mergeProvenance(node.provenance, [provenance]) };
  });
  let relationsChanged = false;
  const relations = contribution.graph.relations.map((relation) => {
    if (hasExactSortedProvenance(relation.provenance, provenance)) return relation;
    relationsChanged = true;
    return { ...relation, provenance: mergeProvenance(relation.provenance, [provenance]) };
  });
  if (!nodesChanged && !relationsChanged) return contribution.graph;
  return {
    ...contribution.graph,
    nodes: nodesChanged ? nodes : contribution.graph.nodes,
    relations: relationsChanged ? relations : contribution.graph.relations,
  };
}

function mergeEvidence(
  existing: CodeRelation["evidence"],
  additions: CodeRelation["evidence"],
): CodeRelation["evidence"] {
  const byKey = new Map<string, NonNullable<CodeRelation["evidence"]>[number]>();
  for (const evidence of [...(existing ?? []), ...(additions ?? [])]) {
    byKey.set(JSON.stringify({ location: evidence.location, label: evidence.label }), evidence);
  }
  const values = [...byKey.values()];
  return values.length > 0 ? values : undefined;
}

function mergeProviderGraphs(
  request: CodeIndexRequest,
  contributions: readonly ProviderContribution[],
): CodeGraphSnapshot {
  const annotatedContributions = contributions.map((contribution) => ({
    providerId: contribution.providerId,
    graph: annotateContribution(contribution),
  }));
  // Single-provider fast-path: when node merge keys and relation merge keys are
  // already unique (the common SCIP PHP/TS/Swift case), avoid re-allocating and
  // re-hashing hundreds of thousands of nodes and relations while keeping exact
  // object references intact for O(1) incremental diffing.
  if (annotatedContributions.length === 1) {
    const only = annotatedContributions[0]!.graph;
    const seenNodeKeys = new Set<string>();
    const seenNodeIds = new Set<string>();
    let hasDuplicate = false;
    for (const node of only.nodes) {
      const key = nodeMergeKey(node);
      if (seenNodeKeys.has(key) || seenNodeIds.has(node.id)) {
        hasDuplicate = true;
        break;
      }
      seenNodeKeys.add(key);
      seenNodeIds.add(node.id);
    }
    if (!hasDuplicate) {
      const seenRelKeys = new Set<string>();
      const seenRelIds = new Set<string>();
      for (const relation of only.relations) {
        const key = relationMergeKey(relation);
        if (seenRelKeys.has(key) || seenRelIds.has(relation.id)) {
          hasDuplicate = true;
          break;
        }
        seenRelKeys.add(key);
        seenRelIds.add(relation.id);
      }
    }
    if (!hasDuplicate) {
      return {
        schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        projectId: request.projectId,
        rootPath: request.rootPath,
        indexedAt: only.indexedAt,
        nodes: only.nodes,
        relations: only.relations,
        ...(only.unresolvedPhpMethodCalls !== undefined ? {
          unresolvedPhpMethodCalls: [...only.unresolvedPhpMethodCalls]
            .sort((a, b) => a.name.localeCompare(b.name)),
        } : {}),
        ...(only.providerRuns?.length ? {
          providerRuns: [...only.providerRuns].sort((a, b) => a.providerId.localeCompare(b.providerId)),
        } : {}),
      };
    }
  }
  const nodes: CodeNode[] = [];
  const relations: CodeRelation[] = [];
  const nodeByMergeKey = new Map<string, CodeNode>();
  const nodeIndexById = new Map<string, number>();
  const disputedLexicalExtent = new Set<string>();
  const nodeIdByProviderId = new Map<string, Map<string, string>>();
  const usedNodeIds = new Set<string>();
  const relationByMergeKey = new Map<string, CodeRelation>();
  const relationIndexById = new Map<string, number>();
  const usedRelationIds = new Set<string>();

  for (const { providerId, graph } of annotatedContributions) {
    const idMap = new Map<string, string>();
    nodeIdByProviderId.set(providerId, idMap);

    for (const node of graph.nodes) {
      const key = nodeMergeKey(node);
      const existing = nodeByMergeKey.get(key);
      if (existing) {
        idMap.set(node.id, existing.id);
        const merged: CodeNode = {
          ...existing,
          ...(existing.language === undefined && node.language !== undefined ? { language: node.language } : {}),
          ...(existing.location === undefined && node.location !== undefined ? { location: node.location } : {}),
          ...(disputedLexicalExtent.has(key)
            || (existing.lexicalExtent && node.lexicalExtent
              && locationKey(existing.lexicalExtent) !== locationKey(node.lexicalExtent))
            ? { lexicalExtent: undefined }
            : existing.lexicalExtent === undefined && node.lexicalExtent !== undefined
              ? { lexicalExtent: node.lexicalExtent } : {}),
          ...(existing.signature === undefined && node.signature !== undefined ? { signature: node.signature } : {}),
          ...(existing.exported === undefined && node.exported !== undefined ? { exported: node.exported } : {}),
          provenance: mergeProvenance(existing.provenance, node.provenance ?? []),
        };
        const index = nodeIndexById.get(existing.id)!;
        if (existing.lexicalExtent && node.lexicalExtent
          && locationKey(existing.lexicalExtent) !== locationKey(node.lexicalExtent)) disputedLexicalExtent.add(key);
        nodes[index] = merged;
        nodeByMergeKey.set(key, merged);
        continue;
      }

      let id = node.id;
      if (usedNodeIds.has(id)) {
        id = `code:node:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
      }
      const added = id === node.id ? node : { ...node, id };
      nodeIndexById.set(id, nodes.length);
      nodes.push(added);
      usedNodeIds.add(id);
      nodeByMergeKey.set(key, added);
      idMap.set(node.id, id);
    }
  }

  for (const { providerId, graph } of annotatedContributions) {
    const idMap = nodeIdByProviderId.get(providerId)!;
    for (const relation of graph.relations) {
      const remapped: CodeRelation = {
        ...relation,
        from: idMap.get(relation.from) ?? relation.from,
        to: idMap.get(relation.to) ?? relation.to,
      };
      const key = relationMergeKey(remapped);
      const existing = relationByMergeKey.get(key);
      if (existing) {
        const evidence = mergeEvidence(existing.evidence, remapped.evidence);
        const merged: CodeRelation = {
          ...existing,
          confidence: Math.max(existing.confidence, remapped.confidence),
          ...(evidence ? { evidence } : {}),
          provenance: mergeProvenance(existing.provenance, remapped.provenance ?? []),
        };
        const index = relationIndexById.get(existing.id)!;
        relations[index] = merged;
        relationByMergeKey.set(key, merged);
        continue;
      }

      let id = remapped.id;
      if (usedRelationIds.has(id)) id = stableRelationId(key);
      const added = id === remapped.id ? remapped : { ...remapped, id };
      relationIndexById.set(id, relations.length);
      relations.push(added);
      usedRelationIds.add(id);
      relationByMergeKey.set(key, added);
    }
  }

  return {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
    projectId: request.projectId,
    rootPath: request.rootPath,
    indexedAt: contributions
      .map((entry) => entry.graph.indexedAt)
      .sort()
      .at(-1) ?? new Date(0).toISOString(),
    nodes,
    relations,
    ...(contributions.some((contribution) => contribution.graph.unresolvedPhpMethodCalls !== undefined) ? {
      unresolvedPhpMethodCalls: [...contributions
        .flatMap((contribution) => contribution.graph.unresolvedPhpMethodCalls ?? [])
        .reduce((counts, entry) => counts.set(entry.name, (counts.get(entry.name) ?? 0) + entry.count),
          new Map<string, number>())].sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => ({ name, count })),
    } : {}),
    ...(contributions.some((contribution) => contribution.graph.providerRuns?.length) ? {
      providerRuns: contributions.flatMap((contribution) => contribution.graph.providerRuns ?? [])
        .sort((a, b) => a.providerId.localeCompare(b.providerId)),
    } : {}),
  };
}

function maxFidelity(values: readonly (CodeFidelityLevel | undefined)[]): CodeFidelityLevel {
  let selected: CodeFidelityLevel = "file-only";
  for (const value of values) {
    if (value && (FIDELITY_RANK.get(value) ?? 0) > (FIDELITY_RANK.get(selected) ?? 0)) selected = value;
  }
  return selected;
}

function languageCoverage(
  graph: CodeGraphSnapshot,
  providers: readonly CodeProviderCoverage[],
  contributions: readonly ProviderContribution[],
  excludedLanguages: ReadonlySet<string>,
): CodeLanguageCoverage[] {
  const fileNodes = graph.nodes.filter((node) => node.kind === "file" && node.location?.path);
  const filesByLanguage = new Map<string, CodeNode[]>();
  for (const file of fileNodes) {
    const language = file.language ?? inferCodeLanguageFromPath(file.location!.path) ?? "unknown";
    const bucket = filesByLanguage.get(language) ?? [];
    bucket.push(file);
    filesByLanguage.set(language, bucket);
  }

  return [...filesByLanguage.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([language, files]) => {
      const paths = new Set(files.map((file) => normalizedPath(file.location?.path)));
      const facts = graph.nodes.filter((node) => node.location?.path && paths.has(normalizedPath(node.location.path)));
      const provenance = facts.flatMap((node) => node.provenance ?? []);
      const providerIds = [...new Set(provenance.map((entry) => entry.providerId))].sort();
      const fidelity = maxFidelity(provenance.map((entry) => entry.fidelity));
      const affectedByProviderFailure = providers.some((provider) =>
        provider.status !== "fresh"
        && (provider.languages === undefined || provider.languages.includes(language)),
      );
      const semanticScopes = contributions
        .map((contribution) => contribution.graph.coverage?.languages.find((entry) => entry.language === language))
        .filter((entry): entry is CodeLanguageCoverage => Boolean(entry?.semanticEligibleFileCount !== undefined));
      // No semantic provider was needed for a fully excluded language. Retain its
      // inventory and explicitly record zero eligible files instead of a failure.
      const outsideScope = excludedLanguages.has(language)
        && !providers.some((provider) => !provider.languages || provider.languages.includes(language));
      const semanticEligibleFileCount = outsideScope ? 0 : semanticScopes.length > 0
        ? Math.max(...semanticScopes.map((entry) => entry.semanticEligibleFileCount ?? 0))
        : undefined;
      const semanticIndexedFileCount = outsideScope ? 0 : semanticScopes.length > 0
        ? Math.max(...semanticScopes.map((entry) => entry.semanticIndexedFileCount ?? entry.semanticEligibleFileCount ?? 0))
        : undefined;
      const semanticExcludedFileCount = semanticEligibleFileCount === undefined
        ? undefined
        : Math.max(0, files.length - semanticEligibleFileCount);
      return {
        language,
        fileCount: files.length,
        ...(semanticEligibleFileCount !== undefined ? { semanticEligibleFileCount } : {}),
        ...(semanticIndexedFileCount !== undefined ? { semanticIndexedFileCount } : {}),
        ...(semanticExcludedFileCount !== undefined ? { semanticExcludedFileCount } : {}),
        ...(semanticExcludedFileCount ? { semanticExclusionReason: "provider_project_scope" as const } : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticFileGapReasons
          ? { semanticFileGapReasons: semanticScopes[0].semanticFileGapReasons } : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticFileDiagnostics
          ? { semanticFileDiagnostics: semanticScopes[0].semanticFileDiagnostics.filter(entry =>
            entry.reason === "scip_php_parse_failed" || paths.has(normalizedPath(entry.path))) }
          : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticFunctionDiagnostics
          ? { semanticFunctionDiagnostics: semanticScopes[0].semanticFunctionDiagnostics } : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticUnindexedFileReasons
          ? { semanticUnindexedFileReasons: semanticScopes[0].semanticUnindexedFileReasons } : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticSymbolFingerprints
          ? { semanticSymbolFingerprints: semanticScopes[0].semanticSymbolFingerprints } : {}),
        ...(semanticScopes.length === 1 && semanticScopes[0]?.semanticFileFunctionCounts
          ? { semanticFileFunctionCounts: semanticScopes[0].semanticFileFunctionCounts } : {}),
        fidelity,
        providerIds,
        degraded: affectedByProviderFailure || semanticScopes.some(scope => scope.degraded),
      };
    });
}

function makeCoverage(
  graph: CodeGraphSnapshot,
  providers: readonly CodeProviderCoverage[],
  contributions: readonly ProviderContribution[],
  excludedLanguages: ReadonlySet<string>,
): CodeGraphCoverage {
  const languages = languageCoverage(graph, providers, contributions, excludedLanguages);
  return {
    degraded: providers.some((provider) => provider.status !== "fresh") || languages.some(language => language.degraded),
    providers,
    languages,
  };
}

/**
 * Provider-neutral fan-in for mixed-language Code Map indexing.
 *
 * Provider order is significant only for stable identity preservation: the first
 * contribution that describes an exact logical node/relation keeps its stable id.
 * Later providers merge provenance/evidence into that fact instead of replacing it.
 */
function hasMissingSwiftBuildServerCause(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor; depth++) {
    if (cursor instanceof Error) {
      if (cursor.message.includes("requires a project-local Xcode BSP buildServer.json")) return true;
      cursor = cursor.cause;
    } else {
      break;
    }
  }
  return false;
}

function isProviderGlobalConfigChange(
  providerId: string,
  changes: readonly { path: string }[],
): boolean {
  return changes.some(({ path }) => {
    const base = path.split("/").pop()?.toLowerCase() ?? "";
    if (base === "questboard-code-map.json") return true;
    if (providerId === "sourcekit-lsp") {
      // SourceKit-LSP consumes buildServer.json and the compiled Xcode index store,
      // not .xcodeproj/.xcscheme metadata directly. Excluding .xcodeproj/.xcworkspace
      // prevents routine build-number bumps (e.g. xcodegen/TestFlight) from forcing
      // full Swift re-indexing; actual .swift additions/edits are already tracked in changes.
      return base === "buildserver.json"
        || base === "package.swift"
        || base === "package.resolved";
    }
    if (providerId === "scip-typescript") {
      return base === "package.json"
        || base === "package-lock.json"
        || /^tsconfig(?:\..+)?\.json$/.test(base)
        || /^jsconfig(?:\..+)?\.json$/.test(base);
    }
    if (providerId === "scip-php") {
      return base === "composer.json" || base === "composer.lock";
    }
    return false;
  });
}

function extractFreshProviderSubgraph(
  baseline: CodeGraphSnapshot,
  providerId: string,
  languages: readonly string[] | undefined,
): CodeGraphSnapshot | undefined {
  const providerEntry = baseline.coverage?.providers.find((entry) => entry.providerId === providerId);
  if (!providerEntry || providerEntry.status !== "fresh") return undefined;
  const nodes = baseline.nodes.filter((node) =>
    node.provenance?.some((entry) => entry.providerId === providerId),
  );
  const nodeIds = new Set(nodes.map((node) => node.id));
  const relations = baseline.relations.filter((relation) =>
    relation.provenance?.some((entry) => entry.providerId === providerId)
    && nodeIds.has(relation.from)
    && nodeIds.has(relation.to),
  );
  const languageEntries = (baseline.coverage?.languages ?? []).filter((entry) =>
    !languages || languages.includes(entry.language),
  );
  const providerRuns = baseline.providerRuns?.filter((run) => run.providerId === providerId);
  return {
    schemaVersion: baseline.schemaVersion,
    projectId: baseline.projectId,
    rootPath: baseline.rootPath,
    indexedAt: baseline.indexedAt,
    nodes,
    relations,
    ...(providerId === "scip-php" && baseline.unresolvedPhpMethodCalls
      ? { unresolvedPhpMethodCalls: baseline.unresolvedPhpMethodCalls } : {}),
    ...(providerRuns?.length ? { providerRuns } : {}),
    coverage: {
      degraded: languageEntries.some((entry) => entry.degraded),
      providers: [providerEntry],
      languages: languageEntries,
    },
  };
}

export class CompositeCodeIntelligenceProvider implements CodeIntelligenceProvider {
  readonly providerId: string;
  readonly capabilities: CodeIntelligenceCapabilities;
  readonly #providers: readonly CodeIntelligenceProvider[];
  readonly #fileInventory: CodeFileInventory;
  readonly #now: () => string;
  readonly #rootIdentity: (rootPath: string) => string;
  readonly #maxLexicalSourceBytes: number | undefined;
  readonly #lastGood = new Map<string, Map<string, { scope: string; graph: CodeGraphSnapshot }>>();

  constructor(
    providers: readonly CodeIntelligenceProvider[],
    fileInventory: CodeFileInventory,
    options: CompositeCodeIntelligenceProviderOptions = {},
  ) {
    const ids = providers.map((provider, index) => provider.providerId?.trim() || `provider-${index + 1}`);
    if (new Set(ids).size !== ids.length) throw new TypeError("Composite Code Map provider ids must be unique");
    this.#providers = providers;
    this.#fileInventory = fileInventory;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#rootIdentity = options.rootIdentity ?? (rootPath => realpathSync.native(rootPath));
    this.#maxLexicalSourceBytes = options.maxLexicalSourceBytes;
    this.providerId = providers.length === 0
      ? "file-inventory"
      : providers.length === 1
        ? ids[0]!
        : "composite";
    this.capabilities = {
      incrementalIndexing: providers.length > 0 && providers.every((provider) => provider.capabilities.incrementalIndexing),
      impactAnalysis: providers.some((provider) => provider.capabilities.impactAnalysis),
      callTrace: providers.some((provider) => provider.capabilities.callTrace),
    };
  }

  #resolveRoot(rootPath: string): string | undefined {
    try { return this.#rootIdentity(rootPath); } catch { return undefined; }
  }

  async indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    const rootIdentity = this.#resolveRoot(request.rootPath);
    const listedFiles = request.inventoryFiles
      ?? await measureCodeMapIndexStage("file_inventory",
        () => this.#fileInventory.listFiles(request.rootPath));
    const allFiles = request.baselinePaths
      ? Object.assign(
          listedFiles.filter((entry) => request.baselinePaths!.has(entry.path)),
          { truncated: listedFiles.truncated },
        )
      : listedFiles;
    const inventory = scopedCodeMapFiles(allFiles, request);
    const prefixes = allFiles.truncated ? [] : projectCodeMapExclusionPrefixes(request.rootPath);
    const scope = JSON.stringify([rootIdentity, request.rootPath, normalizeCodeMapExcludedPaths(request.excludedPaths ?? []), [...prefixes].sort()]);
    const excludedLanguages = new Set<string>();
    const includedLanguages = new Set<string>();
    if (!allFiles.truncated) {
      for (const file of allFiles) {
        const language = (file.language ?? inferCodeLanguageFromPath(file.path))?.toLowerCase();
        if (language) excludedLanguages.add(language);
      }
    }
    for (const file of inventory) {
      const language = (file.language ?? inferCodeLanguageFromPath(file.path))?.toLowerCase();
      if (!language) continue;
      (isConfiguredCodeMapExcluded(file.path, prefixes) ? excludedLanguages : includedLanguages).add(language);
    }
    for (const language of includedLanguages) excludedLanguages.delete(language);
    const contributions: ProviderContribution[] = [];
    const providerCoverage: CodeProviderCoverage[] = [];
    const baseline = !allFiles.truncated ? request.incrementalBaseline : undefined;
    const { incrementalBaseline: _ignoredBaseline, onIncrementalApplied: _ignoredCallback, ...baseChildRequest } = request;
    const childRequest: CodeIndexRequest = {
      ...baseChildRequest,
      inventoryFiles: allFiles,
    };
    const projectExclusionChanged = Boolean(baseline?.changes.some(({ path }) =>
      path.split("/").pop()?.toLowerCase() === "questboard-code-map.json"));
    if (!baseline) {
      recordCodeMapIncrementalDecision({ attempted: false, applied: false, reason: "no_baseline" });
    } else if (projectExclusionChanged) {
      recordCodeMapIncrementalDecision({
        attempted: true, applied: false, reason: "project_exclusion_changed",
        changedFileCount: baseline.changes.length,
      });
    }
    let activeProviderCount = 0;
    let reusedProviderCount = 0;
    let incrementalProviderCount = 0;
    let unchangedFailedProviderCount = 0;

    for (const [index, provider] of this.#providers.entries()) {
      const providerId = provider.providerId?.trim() || `provider-${index + 1}`;
      const matching = provider.languages?.filter((language) =>
        includedLanguages.has(language) || excludedLanguages.has(language));
      if (matching?.length && matching.every((language) => excludedLanguages.has(language))) continue;
      activeProviderCount++;
      try {
        let graph: CodeGraphSnapshot | undefined;
        if (baseline && !projectExclusionChanged) {
          const globalConfigChanged = isProviderGlobalConfigChange(providerId, baseline.changes);
          const providerChanges = baseline.changes.filter((change) => {
            const lang = inferCodeLanguageFromPath(change.path)?.toLowerCase();
            return !provider.languages || (lang !== undefined && provider.languages.includes(lang));
          });
          if (globalConfigChanged) {
            recordCodeMapIncrementalDecision({
              providerId, attempted: true, applied: false, reason: "global_config_changed",
              changedFileCount: baseline.changes.length,
            });
          } else {
            const prevSubgraph = extractFreshProviderSubgraph(baseline.graph, providerId, provider.languages);
            if (prevSubgraph && providerChanges.length === 0) {
              graph = scopedCodeMapGraph(prevSubgraph, request);
              reusedProviderCount++;
            } else if (!prevSubgraph) {
              recordCodeMapIncrementalDecision({
                providerId, attempted: true, applied: false, reason: "no_baseline",
                changedFileCount: providerChanges.length,
              });
            } else if (providerChanges.length > 0 && provider.indexIncremental) {
              const beforeDecision = currentCodeMapIncrementalDecision();
              const delta = await provider.indexIncremental(childRequest, prevSubgraph, providerChanges);
              if (delta !== null) {
                graph = scopedCodeMapGraph(delta, request);
                incrementalProviderCount++;
                if (currentCodeMapIncrementalDecision() === beforeDecision) {
                  recordCodeMapIncrementalDecision({
                    providerId, attempted: true, applied: true, reason: "applied",
                    changedFileCount: providerChanges.length,
                  });
                }
              } else if (currentCodeMapIncrementalDecision() === beforeDecision) {
                recordCodeMapIncrementalDecision({
                  providerId, attempted: true, applied: false, reason: "provider_not_supported",
                  changedFileCount: providerChanges.length,
                });
              }
            } else if (providerChanges.length > 0) {
              recordCodeMapIncrementalDecision({
                providerId, attempted: true, applied: false, reason: "provider_not_supported",
                changedFileCount: providerChanges.length,
              });
            }
          }
        }
        if (!graph) {
          graph = scopedCodeMapGraph(await provider.indexProject(childRequest), request);
        }
        if (graph.projectId !== request.projectId) {
          throw new Error(`Code intelligence provider ${providerId} returned project ${graph.projectId} for ${request.projectId}`);
        }
        if (graph.rootPath !== request.rootPath) {
          throw new Error(`Code intelligence provider ${providerId} returned root ${graph.rootPath} for ${request.rootPath}`);
        }
        assertValidCodeGraphSnapshot(graph);
        const byProject = this.#lastGood.get(providerId) ?? new Map<string, { scope: string; graph: CodeGraphSnapshot }>();
        if (rootIdentity !== undefined && this.#resolveRoot(request.rootPath) === rootIdentity) {
          byProject.set(request.projectId, { scope, graph });
        }
        this.#lastGood.set(providerId, byProject);
        contributions.push({ provider, providerId, status: "fresh", graph });
        providerCoverage.push({
          providerId,
          status: "fresh",
          ...(provider.fidelity ? { fidelity: provider.fidelity } : {}),
          ...(provider.languages ? { languages: [...provider.languages] } : {}),
          nodeCount: graph.nodes.length,
          relationCount: graph.relations.length,
        });
      } catch (error) {
        // A failed semantic pass must never turn into a successfully
        // persisted file-only graph. The last durable snapshot remains intact.
        // Exception: in a mixed-language project where another configured
        // provider covers repository languages and Swift never configured
        // Xcode BSP (no buildServer.json and no prior Swift semantic graph),
        // degrade only sourcekit-lsp so other semantic graphs still publish.
        const isSemanticFailure = error instanceof CodeMapSemanticIndexFailureError
          || (error as { code?: string } | null)?.code === "code_map_semantic_index_failed";
        const previous = this.#lastGood.get(providerId)?.get(request.projectId);
        const hadBaselineSubgraph = Boolean(
          baseline && extractFreshProviderSubgraph(baseline.graph, providerId, provider.languages),
        );
        const hasOtherConfiguredProviderLanguage = this.#providers.some(
          (other) => other !== provider
            && (!other.languages || other.languages.some((lang) => includedLanguages.has(lang))),
        );
        const isUnconfiguredMixedSwiftBsp = isSemanticFailure
          && providerId === "sourcekit-lsp"
          && hasOtherConfiguredProviderLanguage
          && !previous
          && !hadBaselineSubgraph
          && hasMissingSwiftBuildServerCause(error);
        if (isSemanticFailure && !isUnconfiguredMixedSwiftBsp) throw error;
        const stale = rootIdentity !== undefined && this.#resolveRoot(request.rootPath) === rootIdentity
          && previous?.scope === scope ? previous.graph : undefined;
        if (stale) {
          contributions.push({ provider, providerId, status: "stale", graph: stale });
          providerCoverage.push({
            providerId,
            status: "stale",
            ...(provider.fidelity ? { fidelity: provider.fidelity } : {}),
            ...(provider.languages ? { languages: [...provider.languages] } : {}),
            nodeCount: stale.nodes.length,
            relationCount: stale.relations.length,
          });
        } else {
          const baselineProvider = baseline?.graph.coverage?.providers.find((entry) => entry.providerId === providerId);
          if (baseline && !projectExclusionChanged && baseline.changes.length === 0
            && baselineProvider?.status === "failed" && baselineProvider.nodeCount === 0) {
            unchangedFailedProviderCount++;
          }
          providerCoverage.push({
            providerId,
            status: "failed",
            ...(provider.fidelity ? { fidelity: provider.fidelity } : {}),
            ...(provider.languages ? { languages: [...provider.languages] } : {}),
            nodeCount: 0,
            relationCount: 0,
          });
        }
      }
    }

    if (rootIdentity !== undefined && this.#resolveRoot(request.rootPath) !== rootIdentity) {
      throw new Error("Code Map project root changed during provider indexing");
    }
    if (baseline && !projectExclusionChanged && baseline.changes.length === 0
      && reusedProviderCount + unchangedFailedProviderCount === activeProviderCount) {
      recordCodeMapIncrementalDecision({
        attempted: true, applied: true, reason: "cache_hit", changedFileCount: 0,
      });
      request.onIncrementalApplied?.("cache-hit");
      return baseline.graph;
    }
    const merged = measureCodeMapIndexStage("scip_normalization", () => mergeProviderGraphs(request, contributions));
    const withFiles = measureCodeMapIndexStage("scip_normalization", () => materializeCodeFileHierarchy(
      { ...merged, indexedAt: this.#now() },
      inventory,
    ));
    const withStructure = await addConservativeSourceDeclarations(
      withFiles,
      inventory,
      request.rootPath,
      this.#maxLexicalSourceBytes,
    );
    const coverage = makeCoverage(withStructure, providerCoverage, contributions, excludedLanguages);
    const snapshot: CodeGraphSnapshot = { ...withStructure, coverage };
    if (withStructure !== withFiles) assertValidCodeGraphSnapshot(snapshot);
    if (baseline && !projectExclusionChanged) {
      if (activeProviderCount === 0 && baseline.changes.length === 0) {
        request.onIncrementalApplied?.("cache-hit");
      } else if (reusedProviderCount === activeProviderCount && activeProviderCount > 0 && baseline.changes.length === 0) {
        request.onIncrementalApplied?.("cache-hit");
      } else if (reusedProviderCount + incrementalProviderCount > 0) {
        request.onIncrementalApplied?.("incremental");
      }
    }
    return snapshot;
  }

  describeIncrementalReadiness(rootPath: string): { ready: boolean; reason: string } {
    if (this.#providers.length === 0) {
      return { ready: true, reason: "file_inventory_only" };
    }
    if (this.#providers.length === 1) {
      const only = this.#providers[0]!;
      return only.describeIncrementalReadiness?.(rootPath)
        ?? { ready: Boolean(only.indexIncremental), reason: only.indexIncremental ? "provider_supported" : "provider_not_supported" };
    }
    const results = this.#providers.map((provider, index) => {
      const id = provider.providerId?.trim() || `provider-${index + 1}`;
      const status = provider.describeIncrementalReadiness?.(rootPath)
        ?? { ready: Boolean(provider.indexIncremental), reason: provider.indexIncremental ? "provider_supported" : "provider_not_supported" };
      return { id, ...status };
    });
    const unready = results.filter((entry) => !entry.ready);
    if (unready.length === 0) {
      return { ready: true, reason: "all_configured_providers_ready" };
    }
    if (unready.length < results.length) {
      return {
        ready: true,
        reason: `partial (${unready.map((entry) => `${entry.id}:${entry.reason}`).join(", ")})`,
      };
    }
    return {
      ready: false,
      reason: unready.map((entry) => `${entry.id}:${entry.reason}`).join(", "),
    };
  }

  async indexIncremental(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly import("./code-intelligence.js").CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null> {
    if (this.#providers.length !== 1 || !this.#providers[0]?.indexIncremental) return null;
    return this.#providers[0].indexIncremental(request, baseline, changes);
  }

  async indexIncrementalBucketDelta(
    request: CodeIndexRequest,
    baseline: import("./code-intelligence.js").CodeMapBucketIncrementalBaseline,
    changes: readonly import("./code-intelligence.js").CodeFileChange[],
  ): Promise<import("./code-intelligence.js").CodeMapBucketIncrementalResult | null> {
    if (changes.length === 0) return null;
    if (changes.some(({ path }) => path.split("/").pop()?.toLowerCase() === "questboard-code-map.json")) {
      return null;
    }
    // Find the single provider whose language owns every changed file and implements bucket-delta.
    const changedLanguages = new Set(changes.map((c) => inferCodeLanguageFromPath(c.path)?.toLowerCase() ?? "unknown"));
    if (changedLanguages.size !== 1) return null;
    const onlyLanguage = [...changedLanguages][0]!;
    const matchingProviders = this.#providers.filter((p) => p.languages?.includes(onlyLanguage));
    if (matchingProviders.length !== 1) return null;
    const provider = matchingProviders[0]!;
    const providerId = provider.providerId?.trim() || "";
    if (!provider.indexIncrementalBucketDelta || isProviderGlobalConfigChange(providerId, changes)) {
      return null;
    }
    const prevProv = baseline.coverage?.providers.find((entry) => entry.providerId === providerId);
    if (!prevProv || prevProv.status !== "fresh") return null;
    return provider.indexIncrementalBucketDelta(request, baseline, changes);
  }
}
