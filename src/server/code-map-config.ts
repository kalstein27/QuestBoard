import { accessSync, constants } from "node:fs";
import { stageCodeMapSnapshot } from "../adapters/code-intelligence/code-map-persistence.js";
import { stageCodeMapBucketDelta } from "../adapters/code-intelligence/code-map-sqlite-store.js";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { CodeFidelityLevel, CodeGraphSnapshot, CodeIntelligenceProvider } from "../application/code-intelligence.js";
import { CodeMapProviderRegistry, codeProviderExecutableLabel, type CodeProviderDefinition } from "../application/code-map-provider-registry.js";
import { CompositeCodeIntelligenceProvider } from "../application/composite-code-intelligence-provider.js";
import { CodeMapService } from "../application/code-map-service.js";
import type { CodeMapManualRelationReader } from "../application/code-map-augmentation.js";
import type { CodeMapSourceStateProvider } from "../application/code-map-persistence.js";
import { FileSystemCodeFileInventory } from "../adapters/code-intelligence/file-inventory.js";
import {
  DEFAULT_SCIP_PHP_INCREMENTAL_MAX_FILES,
  MAX_SCIP_PHP_INCREMENTAL_MAX_FILES,
  MIN_SCIP_PHP_INCREMENTAL_MAX_FILES,
  ScipPhpProvider,
} from "../adapters/code-intelligence/scip-php-provider.js";
import {
  DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
  DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
  DEFAULT_SOURCEKIT_MAX_FILES,
  DEFAULT_SOURCEKIT_MAX_FILE_KIB,
  DEFAULT_SOURCEKIT_MAX_FUNCTIONS,
  MAX_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
  MAX_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
  MAX_SOURCEKIT_MAX_FILES,
  MAX_SOURCEKIT_MAX_FILE_KIB,
  MAX_SOURCEKIT_MAX_FUNCTIONS,
  MIN_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
  MIN_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
  MIN_SOURCEKIT_MAX_FILES,
  MIN_SOURCEKIT_MAX_FILE_KIB,
  MIN_SOURCEKIT_MAX_FUNCTIONS,
  SourceKitLspProvider,
  type SourceKitLspProviderOptions,
} from "../adapters/code-intelligence/sourcekit-lsp-provider.js";
import {
  ExecFileScipProcessRunner,
  loadScipGraphInProcess,
  ScipTypeScriptCodeIntelligenceProvider,
} from "../adapters/code-intelligence/scip-provider.js";
import { createHash } from "node:crypto";
import type { CodeMapPersistenceConfig } from "../application/code-map-persistence.js";
import type { QuestBoardRepository } from "../application/quest-board-repository.js";
import {
  FileSystemCodeMapPersistedSnapshotStore,
  FileSystemCodeMapSourceStateProvider,
} from "../adapters/code-intelligence/code-map-persistence.js";
import { assertCodeMapStorageRootOutsideProject } from "../adapters/code-intelligence/code-map-persistence.js";

export type QuestBoardCodeMapProvider = "scip-php" | "scip-typescript" | "sourcekit-lsp";

export interface QuestBoardCodeMapConfig {
  /** First configured provider retained for legacy diagnostics/config consumers. */
  provider: QuestBoardCodeMapProvider;
  executable: string;
  /** Present when the plural provider env is used. Provider order defines stable merge precedence. */
  providers?: readonly QuestBoardCodeMapProvider[];
  storageRoot: string;
}

export type QuestBoardCodeMapUnavailableReason = "disabled" | "missing_executable";

export interface QuestBoardCodeMapAvailability {
  enabled: boolean;
  available: boolean;
  provider?: QuestBoardCodeMapProvider;
  reason?: QuestBoardCodeMapUnavailableReason;
  message?: string;
  missingExecutables?: readonly string[];
}

export interface QuestBoardCodeMapRuntime {
  service?: CodeMapService;
  availability: QuestBoardCodeMapAvailability;
}

function withProviderMetadata(
  provider: CodeIntelligenceProvider,
  metadata: { languages?: readonly string[]; fidelity: CodeFidelityLevel },
  storageRoot?: string,
): CodeIntelligenceProvider {
  return {
    ...(provider.providerId ? { providerId: provider.providerId } : {}),
    ...(metadata.languages ? { languages: metadata.languages } : {}),
    fidelity: metadata.fidelity,
    capabilities: provider.capabilities,
    indexProject: (request) => {
      if (storageRoot) assertCodeMapStorageRootOutsideProject(storageRoot, request.rootPath);
      return provider.indexProject(request);
    },
    ...(provider.indexIncremental ? {
      indexIncremental: (request, baseline, changes) => {
        if (storageRoot) assertCodeMapStorageRootOutsideProject(storageRoot, request.rootPath);
        return provider.indexIncremental!(request, baseline, changes);
      },
    } : {}),
    ...(provider.indexIncrementalBucketDelta ? {
      indexIncrementalBucketDelta: (request, baseline, changes) => {
        if (storageRoot) assertCodeMapStorageRootOutsideProject(storageRoot, request.rootPath);
        return provider.indexIncrementalBucketDelta!(request, baseline, changes);
      },
    } : {}),
    ...(provider.describeIncrementalReadiness ? {
      describeIncrementalReadiness: (rootPath) => provider.describeIncrementalReadiness!(rootPath),
    } : {}),
  };
}

function createCompositeService(
  providers: readonly CodeIntelligenceProvider[],
  providerRegistry?: CodeMapProviderRegistry,
  manualRelations?: CodeMapManualRelationReader,
  persistence?: CodeMapPersistenceConfig,
  maxLexicalSourceBytes?: number,
): CodeMapService {
  const inventory = new FileSystemCodeFileInventory();
  return new CodeMapService(
    new CompositeCodeIntelligenceProvider(
      providers,
      inventory,
      maxLexicalSourceBytes !== undefined ? { maxLexicalSourceBytes } : {},
    ),
    undefined,
    providerRegistry,
    manualRelations,
    persistence,
    inventory,
  );
}

function providerMetadata(provider: QuestBoardCodeMapProvider): { languages?: readonly string[]; fidelity: CodeFidelityLevel } {
  return provider === "scip-typescript"
    ? { languages: ["typescript", "javascript"], fidelity: "semantic-call" }
    : provider === "sourcekit-lsp"
      ? { languages: ["swift"], fidelity: "semantic-call" }
      : { languages: ["php"], fidelity: "semantic-call" };
}

export function semanticFactsProvider(
  service: CodeMapService,
  providerId: QuestBoardCodeMapProvider,
): CodeIntelligenceProvider {
  const filterGraph = (graph: CodeGraphSnapshot): CodeGraphSnapshot => {
    const nodes = graph.nodes.filter((node) =>
      node.provenance?.some((entry) => entry.providerId === providerId),
    );
    const nodeIds = new Set(nodes.map((node) => node.id));
    const relations = graph.relations.filter((relation) =>
      relation.provenance?.some((entry) => entry.providerId === providerId)
      && nodeIds.has(relation.from)
      && nodeIds.has(relation.to),
    );
    const providerRuns = graph.providerRuns?.filter((run) => run.providerId === providerId);
    return {
      schemaVersion: graph.schemaVersion,
      projectId: graph.projectId,
      rootPath: graph.rootPath,
      indexedAt: graph.indexedAt,
      nodes,
      relations,
      ...(providerId === "scip-php" && graph.unresolvedPhpMethodCalls
        ? { unresolvedPhpMethodCalls: graph.unresolvedPhpMethodCalls } : {}),
      ...(providerRuns?.length ? { providerRuns } : {}),
      ...(graph.coverage ? { coverage: graph.coverage } : {}),
    };
  };
  return withProviderMetadata(
    {
      providerId,
      capabilities: service.capabilities,
      async indexProject(request) {
        const graph = (await service.refresh(request)).graph;
        // The outer composite owns last-good fallback; a child failure must
        // not become a fresh, empty semantic contribution in that composite.
        if (graph.coverage && graph.coverage.providers.find((entry) => entry.providerId === providerId)?.status !== "fresh") {
          throw new Error(`Semantic provider ${providerId} did not produce a fresh contribution`);
        }
        return filterGraph(graph);
      },
      async indexIncremental(request, baseline, changes) {
        const delta = await service.indexIncremental(request, baseline, changes);
        return delta ? filterGraph(delta) : null;
      },
    },
    providerMetadata(providerId),
  );
}

function parseProvider(value: string): QuestBoardCodeMapProvider {
  const normalized = value.trim().toLowerCase();
  if (normalized !== "scip-php" && normalized !== "scip-typescript" && normalized !== "sourcekit-lsp") {
    throw new TypeError(`Unsupported Code Map provider: ${normalized || value}`);
  }
  return normalized;
}

function configuredProviderNames(env: NodeJS.ProcessEnv): { providers: QuestBoardCodeMapProvider[]; plural: boolean } {
  const pluralValue = env.QUESTBOARD_CODE_MAP_PROVIDERS?.trim();
  const singleValue = env.QUESTBOARD_CODE_MAP_PROVIDER?.trim();
  const rawProviders = pluralValue
    ? pluralValue.split(",").map((value) => value.trim()).filter(Boolean)
    : singleValue
      ? [singleValue]
      : ["scip-typescript", "scip-php"];
  if (rawProviders.length < 1) throw new TypeError("QUESTBOARD_CODE_MAP_PROVIDERS must include at least one provider");
  const providers = rawProviders.map(parseProvider);
  if (new Set(providers).size !== providers.length) {
    throw new TypeError("QUESTBOARD_CODE_MAP_PROVIDERS must not contain duplicate providers");
  }
  return { providers, plural: Boolean(pluralValue) || !singleValue };
}

/** Only the trusted daemon environment can grant a larger supplemental file budget. */
function sourceKitSupplementalFileLimits(
  value: string | undefined,
): SourceKitLspProviderOptions["supplementalFileLimits"] {
  if (!value) return undefined;
  const invalid = () => new TypeError("Invalid QUESTBOARD_SOURCEKIT_MAX_FILES_BY_PROJECT");
  if (Buffer.byteLength(value) > 4096) throw invalid();
  if (!value.trim()) return undefined;
  let config: unknown;
  try { config = JSON.parse(value); } catch { throw invalid(); }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw invalid();
  const entries = Object.entries(config);
  if (entries.length > 16) throw invalid();
  const limits = new Map<string, { rootPath: string; maxFiles: number }>();
  for (const [projectId, setting] of entries) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(projectId)
      || !setting || typeof setting !== "object" || Array.isArray(setting)
      || Object.keys(setting).length !== 2) throw invalid();
    const { rootPath, maxFiles } = setting as { rootPath?: unknown; maxFiles?: unknown };
    if (typeof rootPath !== "string" || rootPath.length > 1024 || /[\u0000-\u001f]/.test(rootPath)
      || !isAbsolute(rootPath) || resolve(rootPath) !== rootPath || dirname(rootPath) === rootPath
      || typeof maxFiles !== "number" || !Number.isSafeInteger(maxFiles)
      || maxFiles < 150 || maxFiles > 256) throw invalid();
    limits.set(projectId, { rootPath, maxFiles });
  }
  return limits.size > 0 ? limits : undefined;
}

function resolveBoundedIntegerEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function resolveSourceKitMaxFiles(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SOURCEKIT_MAX_FILES",
    DEFAULT_SOURCEKIT_MAX_FILES,
    MIN_SOURCEKIT_MAX_FILES,
    MAX_SOURCEKIT_MAX_FILES,
  );
}

export function resolveSourceKitMaxFunctions(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS",
    DEFAULT_SOURCEKIT_MAX_FUNCTIONS,
    MIN_SOURCEKIT_MAX_FUNCTIONS,
    MAX_SOURCEKIT_MAX_FUNCTIONS,
  );
}

export function resolveSourceKitMaxFileKiB(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SOURCEKIT_MAX_FILE_KIB",
    DEFAULT_SOURCEKIT_MAX_FILE_KIB,
    MIN_SOURCEKIT_MAX_FILE_KIB,
    MAX_SOURCEKIT_MAX_FILE_KIB,
  );
}

export function resolveSourceKitLocalDefMaxRequests(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS",
    DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
    MIN_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
    MAX_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
  );
}

export function resolveSourceKitLocalDefTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS",
    DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
    MIN_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
    MAX_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
  );
}

export function resolveScipPhpExternalAcceptsSelection(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION?.trim();
  if (!raw || raw === "0") return false;
  if (raw === "1") return true;
  throw new RangeError("QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION must be 0 or 1");
}

export function resolveScipPhpIncrementalMaxFiles(env: NodeJS.ProcessEnv = process.env): number {
  return resolveBoundedIntegerEnv(
    env,
    "QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES",
    DEFAULT_SCIP_PHP_INCREMENTAL_MAX_FILES,
    MIN_SCIP_PHP_INCREMENTAL_MAX_FILES,
    MAX_SCIP_PHP_INCREMENTAL_MAX_FILES,
  );
}

function providerExecutable(
  provider: QuestBoardCodeMapProvider,
  env: NodeJS.ProcessEnv,
  cwd: string,
  rootPath?: string,
): string {
  return provider === "sourcekit-lsp"
    ? env.QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE?.trim() || "/usr/bin/xcrun"
    : provider === "scip-typescript"
    ? env.QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE?.trim()
      || join(cwd, "node_modules", ".bin", process.platform === "win32" ? "scip-typescript.cmd" : "scip-typescript")
    : env.QUESTBOARD_SCIP_PHP_EXECUTABLE?.trim()
      || (rootPath
        ? join(rootPath, "vendor", "bin", process.platform === "win32" ? "scip-php.bat" : "scip-php")
        : "vendor/bin/scip-php");
}

const CODE_MAP_PROVIDER_DEFINITIONS: readonly CodeProviderDefinition[] = [
  {
    providerId: "sourcekit-lsp",
    languages: ["swift"],
    fidelity: "semantic-call",
    version: null,
  },
  {
    providerId: "scip-typescript",
    languages: ["typescript", "javascript"],
    fidelity: "semantic-call",
    version: "0.4.0",
    installOption: {
      providerId: "scip-typescript",
      sourceType: "npm",
      source: "@sourcegraph/scip-typescript",
      version: "0.4.0",
      executable: "scip-typescript",
      trust: "project-pinned",
      requiresApproval: true,
      executionBoundary: "external-host",
      permissions: ["network", "project-dependency-install"],
      reindexMode: "full",
    },
  },
  {
    providerId: "scip-php",
    languages: ["php"],
    fidelity: "semantic-call",
    version: "dev-main#71a5b117ec4c5dd2af302e363410e604e5df309e",
    installOption: {
      providerId: "scip-php",
      sourceType: "composer",
      source: "davidrjenni/scip-php",
      version: "dev-main#71a5b117ec4c5dd2af302e363410e604e5df309e",
      executable: "vendor/bin/scip-php",
      trust: "project-pinned",
      requiresApproval: true,
      executionBoundary: "external-host",
      permissions: ["network", "project-dependency-install"],
      reindexMode: "full",
    },
  },
];

function codeMapProviderContractFingerprint(config: QuestBoardCodeMapConfig): string {
  const configured = config.providers ?? [config.provider];
  const contract = configured.map((providerId) => {
    const definition = CODE_MAP_PROVIDER_DEFINITIONS.find((entry) => entry.providerId === providerId);
    if (!definition) throw new Error(`Missing Code Map provider definition for ${providerId}`);
    return {
      providerId: definition.providerId,
      languages: [...definition.languages],
      fidelity: definition.fidelity,
      version: definition.version,
    };
  });
  return createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}

function configuredCodeMapPersistence(
  config: QuestBoardCodeMapConfig,
  projectReader?: CodeMapManualRelationReader,
): CodeMapPersistenceConfig {
  const candidate = projectReader as (CodeMapManualRelationReader & Partial<Pick<QuestBoardRepository, "getProject">>) | undefined;
  const getProject = candidate?.getProject;
  return {
    store: new FileSystemCodeMapPersistedSnapshotStore(config.storageRoot),
    sourceState: new FileSystemCodeMapSourceStateProvider(),
    providerConfigFingerprint: codeMapProviderContractFingerprint(config),
    validateStorageRootForProject: (rootPath: string) => assertCodeMapStorageRootOutsideProject(config.storageRoot, rootPath),
    ...(getProject
      ? { rootPathForProject: (projectId: string) => getProject.call(candidate, projectId)?.rootPath,
          excludedPathsForProject: (projectId: string) => getProject.call(candidate, projectId)?.codeMapExcludedPaths }
      : {}),
  };
}

/** Read-only inputs for the opt-in auto-index inventory worker, matching the indexer's scope. */
export function codeMapAutoRefreshPersistence(config: QuestBoardCodeMapConfig): CodeMapPersistenceConfig {
  return configuredCodeMapPersistence(config);
}

export function createQuestBoardCodeMapProviderRegistry(
  config: QuestBoardCodeMapConfig,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): CodeMapProviderRegistry {
  const configured = new Set(config.providers ?? [config.provider]);
  return new CodeMapProviderRegistry(CODE_MAP_PROVIDER_DEFINITIONS, (definition, rootPath) => {
    const provider = definition.providerId as QuestBoardCodeMapProvider;
    const requestedExecutable = providerExecutable(provider, env, cwd, rootPath);
    const executable = findQuestBoardCodeMapExecutable(requestedExecutable, env);
    return {
      configured: configured.has(provider),
      installed: Boolean(executable),
      available: Boolean(executable),
      executable: executable ?? requestedExecutable,
      health: executable ? "ready" : "missing_executable",
      diagnostics: executable ? [] : [`Executable not found: ${requestedExecutable}`],
    };
  });
}



export function withManagedServiceCodeMapDefault(
  env: NodeJS.ProcessEnv = process.env,
  managedServiceMode = false,
): NodeJS.ProcessEnv {
  if (!managedServiceMode || env.QUESTBOARD_CODE_MAP?.trim()) return env;
  return { ...env, QUESTBOARD_CODE_MAP: "1" };
}

export function resolveQuestBoardCodeMapConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): QuestBoardCodeMapConfig | null {
  const enabled = env.QUESTBOARD_CODE_MAP?.trim().toLowerCase();
  if (enabled !== "1" && enabled !== "true") return null;

  const configured = configuredProviderNames(env);
  const provider = configured.providers[0]!;
  const executable = providerExecutable(provider, env, cwd);
  const configuredStorageRoot = env.QUESTBOARD_CODE_MAP_STORAGE_ROOT?.trim();
  const dataHome = env.XDG_DATA_HOME?.trim()
    ? resolve(env.XDG_DATA_HOME.trim())
    : join(homedir(), ".local", "share");
  const storageRoot = configuredStorageRoot
    ? resolve(configuredStorageRoot)
    : join(dataHome, "questboard", "code-map");

  return {
    provider,
    executable,
    ...(configured.plural ? { providers: configured.providers } : {}),
    storageRoot,
  };
}

function createConfiguredSemanticProvider(
  providerId: QuestBoardCodeMapProvider,
  storageRoot: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): CodeIntelligenceProvider {
  const executable = providerExecutable(providerId, env, cwd);
  if (providerId === "scip-typescript") {
    const provider = new ScipTypeScriptCodeIntelligenceProvider(
      new ExecFileScipProcessRunner(),
      {
        storageRoot,
        indexerExecutable: executable,
        // The complete index pipeline already lives in a disposable process.
        // Avoid a second worker's full-graph structured clone inside it.
        ...(env.QUESTBOARD_CODE_MAP_ISOLATED_CHILD === "1"
          ? { graphLoader: { load: loadScipGraphInProcess } } : {}),
      },
    );
    return withProviderMetadata(provider, providerMetadata(providerId), storageRoot);
  }

  if (providerId === "sourcekit-lsp") {
    const supplementalFileLimits = sourceKitSupplementalFileLimits(env.QUESTBOARD_SOURCEKIT_MAX_FILES_BY_PROJECT);
    const maxFiles = resolveSourceKitMaxFiles(env);
    const maxFunctions = resolveSourceKitMaxFunctions(env);
    const maxFileBytes = resolveSourceKitMaxFileKiB(env) * 1024;
    const localDefinitionMaxRequests = resolveSourceKitLocalDefMaxRequests(env);
    const localDefinitionTimeoutMs = resolveSourceKitLocalDefTimeoutMs(env);
    const extraValue = env.QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS?.trim();
    let supplementalBuilds: SourceKitLspProviderOptions["supplementalBuilds"];
    if (extraValue) {
      const parsed: unknown = JSON.parse(extraValue);
      if (!Array.isArray(parsed) || parsed.length > 4 || parsed.some(value =>
        !value || typeof value !== "object"
        || !Array.isArray(value.sourcePrefixes)
        || !value.sourcePrefixes.length || value.sourcePrefixes.length > 8
        || value.sourcePrefixes.some((prefix: unknown) => typeof prefix !== "string" || !prefix.length)
        || typeof value.logsPath !== "string" || !value.logsPath.length
        || (value.indexStorePath !== undefined
          && (typeof value.indexStorePath !== "string" || !value.indexStorePath.length)))) {
        throw new Error("Invalid QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS");
      }
      supplementalBuilds = parsed as NonNullable<SourceKitLspProviderOptions["supplementalBuilds"]>;
    }
    return withProviderMetadata(new SourceKitLspProvider({
      executable,
      maxFiles,
      maxFunctions,
      maxFileBytes,
      localDefinitionMaxRequests,
      localDefinitionTimeoutMs,
      ...(supplementalBuilds ? { supplementalBuilds } : {}),
      ...(supplementalFileLimits ? { supplementalFileLimits } : {}),
      ...(env.QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE?.trim()
        ? { buildServerExecutable: env.QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE.trim() } : {}),
    }), providerMetadata(providerId), storageRoot);
  }

  const provider = new ScipPhpProvider(new ExecFileScipProcessRunner(), {
    storageRoot,
    externalExecutableAcceptsSelection: resolveScipPhpExternalAcceptsSelection(env),
    incrementalMaxFiles: resolveScipPhpIncrementalMaxFiles(env),
    ...(env.QUESTBOARD_CODE_MAP_ISOLATED_CHILD === "1"
      ? { graphLoader: { load: loadScipGraphInProcess } } : {}),
    ...(env.QUESTBOARD_SCIP_PHP_EXECUTABLE?.trim()
      ? { indexerExecutable: env.QUESTBOARD_SCIP_PHP_EXECUTABLE.trim() }
      : {}),
    ...(env.QUESTBOARD_SCIP_PHP_DAEMON_URL?.trim()
      ? { daemonUrl: env.QUESTBOARD_SCIP_PHP_DAEMON_URL.trim() }
      : {}),
    ...(env.QUESTBOARD_SCIP_PHP_DAEMON_TOKEN?.trim()
      ? { daemonToken: env.QUESTBOARD_SCIP_PHP_DAEMON_TOKEN.trim() }
      : {}),
  });
  return withProviderMetadata(provider, providerMetadata(providerId), storageRoot);
}

export function createConfiguredCodeMapService(
  env: NodeJS.ProcessEnv = process.env,
  providerRegistryOverride?: CodeMapProviderRegistry,
  manualRelations?: CodeMapManualRelationReader,
  persistence?: CodeMapPersistenceConfig,
): CodeMapService | undefined {
  const config = resolveQuestBoardCodeMapConfig(env);
  if (!config) return undefined;
  const providerRegistry = providerRegistryOverride ?? createQuestBoardCodeMapProviderRegistry(config, env);
  const configuredProviders = config.providers ?? [config.provider];
  const cwd = process.cwd();
  const providers = configuredProviders.map((providerId) =>
    createConfiguredSemanticProvider(providerId, config.storageRoot, env, cwd));
  const maxLexicalSourceBytes = resolveSourceKitMaxFileKiB(env) * 1024;
  return createCompositeService(providers, providerRegistry, manualRelations, persistence, maxLexicalSourceBytes);
}

function executableCandidates(executable: string, env: NodeJS.ProcessEnv): string[] {
  if (isAbsolute(executable) || executable.includes("/") || executable.includes("\\")) {
    return [resolve(executable)];
  }
  const pathValue = env.PATH?.trim();
  if (!pathValue) return [];
  const extensions = process.platform === "win32"
    ? (env.PATHEXT?.trim() || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  return pathValue
    .split(delimiter)
    .filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => join(directory, `${executable}${extension}`)));
}

export function findQuestBoardCodeMapExecutable(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const candidate of executableCandidates(executable, env)) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH; missing tools make only Code Map unavailable.
    }
  }
  return undefined;
}

export function createConfiguredCodeMapRuntime(
  env: NodeJS.ProcessEnv = process.env,
  manualRelations?: CodeMapManualRelationReader,
  publicationToken?: string | (() => string),
  options?: { sourceStateOverride?: CodeMapSourceStateProvider },
): QuestBoardCodeMapRuntime {
  const config = resolveQuestBoardCodeMapConfig(env);
  if (!config) {
    return {
      availability: {
        enabled: false,
        available: false,
        reason: "disabled",
        message: "Code Map is not enabled for this QuestBoard runtime.",
      },
    };
  }

  const persistence = configuredCodeMapPersistence(config, manualRelations);
  if (options?.sourceStateOverride) {
    persistence.sourceState = options.sourceStateOverride;
  }
  if (publicationToken !== undefined) {
    const resolveToken = typeof publicationToken === "function" ? publicationToken : () => publicationToken;
    const baseStore = persistence.store;
    persistence.store = {
      storageRoot: config.storageRoot,
      load: projectId => baseStore.load(projectId),
      ...(baseStore.loadMetadata ? { loadMetadata: projectId => baseStore.loadMetadata!(projectId) } : {}),
      ...(baseStore.revisionToken ? { revisionToken: projectId => baseStore.revisionToken!(projectId) } : {}),
      ...(baseStore.readBucketMeta ? { readBucketMeta: projectId => baseStore.readBucketMeta!(projectId) } : {}),
      ...(baseStore.findReverseCallerPaths
        ? { findReverseCallerPaths: (projectId, targets) => baseStore.findReverseCallerPaths!(projectId, targets) } : {}),
      ...(baseStore.listUntouchedNativePhpPaths
        ? { listUntouchedNativePhpPaths: (projectId, drop) => baseStore.listUntouchedNativePhpPaths!(projectId, drop) } : {}),
      commitBucketDelta: (projectId, delta) => stageCodeMapBucketDelta(config.storageRoot, projectId, resolveToken(), delta),
      save: (projectId, snapshot) => stageCodeMapSnapshot(config.storageRoot, projectId, resolveToken(), snapshot),
    };
  }

  const configuredProviders = config.providers ?? [config.provider];
  const providerRegistry = createQuestBoardCodeMapProviderRegistry(config, env);
  const resolvedProviders = configuredProviders.map((provider) => {
    const requestedExecutable = providerExecutable(provider, env, process.cwd());
    const executable = findQuestBoardCodeMapExecutable(requestedExecutable, env);
    const projectLocal = provider === "scip-php"
      && (!env.QUESTBOARD_SCIP_PHP_EXECUTABLE?.trim() || Boolean(env.QUESTBOARD_SCIP_PHP_DAEMON_URL?.trim()));
    return { provider, requestedExecutable, executable, projectLocal };
  });
  const missingExecutables = resolvedProviders
    .filter((entry) => !entry.executable && !entry.projectLocal)
    .map((entry) => codeProviderExecutableLabel(entry.requestedExecutable) ?? "configured executable");
  const activeProviders = resolvedProviders.filter((entry) => Boolean(entry.executable) || entry.projectLocal);

  let service: CodeMapService;
  if (activeProviders.length === 0) {
    service = createCompositeService([], providerRegistry, manualRelations, persistence);
  } else {
    const resolvedEnv: NodeJS.ProcessEnv = {
      ...env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: config.storageRoot,
    };
    if (activeProviders.length > 1) {
      resolvedEnv.QUESTBOARD_CODE_MAP_PROVIDERS = activeProviders.map((entry) => entry.provider).join(",");
      delete resolvedEnv.QUESTBOARD_CODE_MAP_PROVIDER;
    } else {
      delete resolvedEnv.QUESTBOARD_CODE_MAP_PROVIDERS;
      resolvedEnv.QUESTBOARD_CODE_MAP_PROVIDER = activeProviders[0]!.provider;
    }
    for (const entry of activeProviders) {
      if (entry.provider === "scip-typescript" && entry.executable) {
        resolvedEnv.QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE = entry.executable;
      } else if (entry.provider === "scip-php") {
        resolvedEnv.QUESTBOARD_SCIP_PHP_EXECUTABLE = entry.executable ?? entry.requestedExecutable;
      } else if (entry.provider === "sourcekit-lsp" && entry.executable) {
        resolvedEnv.QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE = entry.executable;
      }
    }
    const configuredService = createConfiguredCodeMapService(resolvedEnv, providerRegistry, manualRelations, persistence);
    if (!configuredService) throw new Error("Code Map runtime unexpectedly resolved without a service");
    service = configuredService;
  }

  return {
    service,
    availability: {
      enabled: true,
      available: true,
      provider: config.provider,
      ...(missingExecutables.length > 0
        ? {
            reason: "missing_executable" as const,
            message: `Some configured semantic indexing executables were not found: ${missingExecutables.join(", ")}. Code Map remains available at ${activeProviders.length > 0 ? "semantic fidelity from the remaining providers plus " : ""}file-only fidelity from repository inventory.`,
            missingExecutables,
          }
        : {}),
    },
  };
}
