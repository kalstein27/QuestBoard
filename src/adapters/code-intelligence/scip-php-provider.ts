import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CodeGraphSnapshot,
  CodeIndexRequest,
  CodeIntelligenceCapabilities,
  CodeIntelligenceProvider,
  PhpNativeSelectionMode,
} from "../../application/code-intelligence.js";
import { CodeMapSemanticIndexFailureError } from "../../application/code-intelligence.js";
import { inferCodeLanguageFromPath } from "../../application/code-map-hierarchy.js";
import {
  measureCodeMapIndexStage,
  observeCodeMapIndexer,
  recordCodeMapIncrementalDecision,
  recordCodeMapIndexArtifact,
} from "../../application/code-map-index-observability.js";
import { isCodeMapPathExcluded } from "../../application/code-map-path-scope.js";
import { FileSystemCodeFileInventory } from "./file-inventory.js";
import { inspectPhpDeclarationCache, prunePhpDeclarationCache } from "./php-lexical-scopes.js";
import { buildScipBaselineContext, normalizeScipGraph } from "./scip-normalizer.js";
import {
  BundledScipIndexReader,
  WorkerScipGraphLoader,
  indexDirectory,
  normalizePhpScipDocumentPaths,
  readIndexedSourceText,
  scipArtifactSha256,
  type ScipGraphLoader,
  type ScipIndexReader,
  type ScipProcessRunner,
} from "./scip-provider.js";

export const DEFAULT_SCIP_PHP_INCREMENTAL_MAX_FILES = 50;
export const MIN_SCIP_PHP_INCREMENTAL_MAX_FILES = 1;
export const MAX_SCIP_PHP_INCREMENTAL_MAX_FILES = 2_000;

export interface ScipPhpProviderOptions {
  storageRoot: string;
  indexerExecutable?: string;
  /** Opt-in: pass `<files.json>` (`{ paths, indexOnly }`) to an external PHP wrapper during incremental refresh. */
  externalExecutableAcceptsSelection?: boolean;
  /** Bounded maximum reparse file count (changed + 1-hop callers) before falling back to full index. */
  incrementalMaxFiles?: number;
  indexReader?: ScipIndexReader;
  graphLoader?: ScipGraphLoader;
  now?: () => string;
}

function projectLocalExecutable(rootPath: string): string {
  return join(rootPath, "vendor", "bin", process.platform === "win32" ? "scip-php.bat" : "scip-php");
}

function phpDeclarationCachePath(outputDirectory: string): string {
  return join(outputDirectory, "php-declarations.json");
}

/** Standard project-local scip-php supports explicit native file selection. */
export function scipPhpNativeInvocation(rootPath: string, executable: string, platform = process.platform):
  { executable: string; args: string[] } {
  {
    const key = (path: string) => {
      const absolute = resolve(path).replaceAll("\\", "/");
      return platform === "win32" ? absolute.toLowerCase() : absolute;
    };
    const packageRoot = join(rootPath, "vendor", "davidrjenni", "scip-php");
    const entry = join(packageRoot, "bin", "scip-php");
    const local = [join(rootPath, "vendor", "bin", "scip-php.bat"),
      join(rootPath, "vendor", "bin", "scip-php"), entry];
    if (local.some(path => key(path) === key(executable))
      && existsSync(entry) && existsSync(join(packageRoot, "src", "Composer", "Composer.php"))) {
      const bridge = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../scripts/questboard-php-scip-native.php");
      if (!existsSync(bridge)) throw new Error("SCIP PHP explicit native file selection bridge is unavailable");
      return { executable: process.env.QUESTBOARD_PHP_EXECUTABLE?.trim() || "php", args: [bridge] };
    }
  }
  return { executable, args: [] };
}

/** Composer's declared first-party source roots, not every PHP-shaped repository file. */
function composerPhpSourceRoots(rootPath: string): string[] | undefined {
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(rootPath, "composer.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    manifest = parsed as Record<string, unknown>;
  } catch {
    return undefined; // Never silently narrow coverage on an unreadable manifest.
  }
  const paths: string[] = [];
  let uncertain = false;
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      const path = value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
      // An unsupported path pattern must not hide an unindexed source file.
      if (/[*?\[\]{}]/.test(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path)
        || path.split("/").some(part => part === ".." || (part === "." && path !== "."))) {
        uncertain = true;
        return;
      }
      if (path === "." || path === "" || (!path.startsWith("/") && !path.split("/").includes(".."))) {
        paths.push(path === "." ? "" : path);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item);
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) collect(item);
    }
  };
  // Native scip-php also indexes Composer's explicitly declared executables.
  collect(manifest.bin);
  for (const key of ["autoload", "autoload-dev"]) {
    const section = manifest[key];
    if (!section || typeof section !== "object" || Array.isArray(section)) continue;
    for (const field of ["psr-4", "psr-0", "classmap", "files"]) {
      collect((section as Record<string, unknown>)[field]);
    }
  }
  return !uncertain && paths.length ? [...new Set(paths)] : undefined;
}

async function assertReadable(path: string, description: string): Promise<void> {
  try {
    await access(path, constants.R_OK);
  } catch {
    throw new Error(`SCIP PHP requires ${description}: ${path}`);
  }
}

async function assertExecutable(path: string): Promise<void> {
  try {
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  } catch {
    throw new Error(`SCIP PHP executable is unavailable: ${path}`);
  }
}

// The container/indexer process can exit before its bind-mounted artifact is
// visible to the daemon. The common already-present path never polls.
const SCIP_ARTIFACT_VISIBILITY_WAIT_MS = 400;
const SCIP_ARTIFACT_POLL_MS = 25;
type PhpScipArtifactVisibility = "immediate" | "delayed" | "missing" | "empty" | "unstable";
async function awaitPhpScipArtifact(path: string): Promise<{
  visibility: PhpScipArtifactVisibility;
  waitMs: number;
  bytes?: number;
}> {
  const started = performance.now();
  // A synchronous indexer has already completed writing when it exits.
  if (existsSync(path)) {
    const bytes = statSync(path).size;
    if (bytes > 0) return { visibility: "immediate", waitMs: 0, bytes };
  }
  let lastSize = -1;
  let stableReads = 0;
  let seen = false;
  let bytes = 0;
  do {
    await delay(SCIP_ARTIFACT_POLL_MS);
    if (!existsSync(path)) {
      lastSize = -1;
      stableReads = 0;
      continue;
    }
    bytes = statSync(path).size;
    seen = true;
    stableReads = bytes > 0 && bytes === lastSize ? stableReads + 1 : 0;
    lastSize = bytes;
    if (stableReads >= 1) {
      return { visibility: "delayed", waitMs: Math.round(performance.now() - started), bytes };
    }
  } while (performance.now() - started < SCIP_ARTIFACT_VISIBILITY_WAIT_MS);
  return {
    visibility: !seen ? "missing" : bytes === 0 ? "empty" : "unstable",
    waitMs: Math.round(performance.now() - started),
    ...(seen ? { bytes } : {}),
  };
}

export class ScipPhpProvider implements CodeIntelligenceProvider {
  readonly providerId = "scip-php";
  readonly languages = ["php"] as const;
  readonly fidelity = "semantic-call" as const;
  readonly capabilities: CodeIntelligenceCapabilities = {
    incrementalIndexing: false,
    impactAnalysis: false,
    callTrace: true,
  };

  readonly #runner: ScipProcessRunner;
  readonly #storageRoot: string;
  readonly #indexerExecutable: string | undefined;
  readonly #externalExecutableAcceptsSelection: boolean;
  readonly #incrementalMaxFiles: number;
  readonly #indexReader: ScipIndexReader;
  readonly #graphLoader: ScipGraphLoader | undefined;
  readonly #now: () => string;

  constructor(runner: ScipProcessRunner, options: ScipPhpProviderOptions) {
    if (!options.storageRoot.trim()) throw new Error("SCIP PHP storageRoot must not be empty");
    this.#runner = runner;
    this.#storageRoot = options.storageRoot;
    this.#indexerExecutable = options.indexerExecutable?.trim() || undefined;
    this.#externalExecutableAcceptsSelection = options.externalExecutableAcceptsSelection === true;
    this.#incrementalMaxFiles = options.incrementalMaxFiles ?? DEFAULT_SCIP_PHP_INCREMENTAL_MAX_FILES;
    this.#indexReader = options.indexReader ?? new BundledScipIndexReader();
    this.#graphLoader = options.graphLoader ?? (options.indexReader ? undefined : new WorkerScipGraphLoader());
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  describeIncrementalReadiness(rootPath: string): { ready: boolean; reason: string } {
    const configuredExecutable = this.#indexerExecutable;
    const executable = configuredExecutable
      ? (isAbsolute(configuredExecutable) ? configuredExecutable : resolve(rootPath, configuredExecutable))
      : projectLocalExecutable(rootPath);
    const invocation = scipPhpNativeInvocation(rootPath, executable);
    if (invocation.args.length > 0) {
      return { ready: true, reason: "project_local_native_bridge" };
    }
    if (configuredExecutable) {
      return this.#externalExecutableAcceptsSelection
        ? { ready: true, reason: "external_executable_selection_enabled" }
        : { ready: false, reason: "external_executable_without_selection" };
    }
    return { ready: false, reason: "project_local_scip_php_missing" };
  }

  async indexIncremental(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly import("../../application/code-intelligence.js").CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null> {
    const phpChanges = changes.filter((change) => inferCodeLanguageFromPath(change.path) === "php");
    if (phpChanges.length === 0) return baseline;
    const prevPhp = baseline.coverage?.languages.find((lang) => lang.language === "php");
    if (!prevPhp) {
      recordCodeMapIncrementalDecision({
        providerId: this.providerId,
        attempted: true,
        applied: false,
        reason: "no_baseline",
        changedFileCount: phpChanges.length,
      });
      return null;
    }
    const hasOnlyKnownParseFailureDegradation = Boolean(
      prevPhp.semanticFileDiagnostics?.some((diag) => diag.reason === "scip_php_parse_failed"),
    );
    const baselineUnusable = (prevPhp.semanticIndexedFileCount === 0 && (prevPhp.semanticEligibleFileCount ?? 0) > 0)
      || ((prevPhp.degraded || baseline.coverage?.degraded) && !hasOnlyKnownParseFailureDegradation);
    if (baselineUnusable) {
      recordCodeMapIncrementalDecision({
        providerId: this.providerId,
        attempted: true,
        applied: false,
        reason: "baseline_degraded",
        changedFileCount: phpChanges.length,
      });
      return null;
    }
    if (!request.rootPath.trim()) throw new Error("SCIP PHP rootPath must not be empty");

    const inventory = request.inventoryFiles
      ?? await measureCodeMapIndexStage("file_inventory",
        () => new FileSystemCodeFileInventory().listFiles(request.rootPath));
    const phpFiles = inventory.filter((entry) =>
      (!request.baselinePaths || request.baselinePaths.has(entry.path))
      && inferCodeLanguageFromPath(entry.path) === "php");
    if (phpFiles.length === 0) {
      recordCodeMapIncrementalDecision({
        providerId: this.providerId,
        attempted: true,
        applied: false,
        reason: "no_baseline",
        changedFileCount: phpChanges.length,
      });
      return null;
    }

    const allPhpSet = new Set(phpFiles.map((entry) => entry.path));
    const deletedPaths = new Set(phpChanges.filter((c) => c.kind === "deleted").map((c) => c.path));
    const modifiedPaths = new Set(phpChanges.filter((c) => c.kind === "modified").map((c) => c.path));
    const addedPaths = new Set(phpChanges.filter((c) => c.kind === "added").map((c) => c.path));
    const changedTargets = new Set([...deletedPaths, ...modifiedPaths]);

    // 1-hop reverse caller / implementer / type-user expansion so cross-file edges stay exact.
    const nodePath = new Map<string, string>();
    for (const node of baseline.nodes) {
      if (node.location?.path) nodePath.set(node.id, node.location.path);
    }
    const reparsePaths = new Set<string>(
      [...addedPaths, ...modifiedPaths].filter((path) =>
        allPhpSet.has(path) && !path.endsWith(".blade.php") && !isCodeMapPathExcluded(path, request.excludedPaths)),
    );
    for (const relation of baseline.relations) {
      const toPath = nodePath.get(relation.to);
      if (!toPath || !changedTargets.has(toPath)) continue;
      const fromPath = nodePath.get(relation.from);
      if (fromPath && allPhpSet.has(fromPath) && !fromPath.endsWith(".blade.php")
        && !isCodeMapPathExcluded(fromPath, request.excludedPaths)) {
        reparsePaths.add(fromPath);
      }
    }

    const configuredExecutable = this.#indexerExecutable;
    const executable = configuredExecutable
      ? (isAbsolute(configuredExecutable) ? configuredExecutable : resolve(request.rootPath, configuredExecutable))
      : projectLocalExecutable(request.rootPath);
    const invocation = scipPhpNativeInvocation(request.rootPath, executable);
    const useNativeBridge = invocation.args.length > 0;
    const useExternalSelection = !useNativeBridge && Boolean(configuredExecutable) && this.#externalExecutableAcceptsSelection;
    if (!useNativeBridge && !useExternalSelection) {
      recordCodeMapIncrementalDecision({
        providerId: this.providerId,
        attempted: true,
        applied: false,
        reason: "external_executable_without_selection",
        changedFileCount: phpChanges.length,
        reparseFileCount: reparsePaths.size,
        maxReparseFiles: this.#incrementalMaxFiles,
      });
      return null;
    }

    if (reparsePaths.size > this.#incrementalMaxFiles
      || (phpFiles.length > 10 && reparsePaths.size * 2 >= phpFiles.length)) {
      recordCodeMapIncrementalDecision({
        providerId: this.providerId,
        attempted: true,
        applied: false,
        reason: "reparse_limit_exceeded",
        changedFileCount: phpChanges.length,
        reparseFileCount: reparsePaths.size,
        maxReparseFiles: this.#incrementalMaxFiles,
      });
      return null;
    }

    const dropPaths = new Set([...deletedPaths, ...reparsePaths]);
    const outputDirectory = indexDirectory(this.#storageRoot, request);
    const cachePath = phpDeclarationCachePath(outputDirectory);
    let cacheDropPaths: string[] | undefined;
    if (this.#graphLoader && reparsePaths.size > 0) {
      const untouchedBaselineNativePaths = new Set<string>();
      for (const node of baseline.nodes) {
        const path = node.location?.path;
        if (!path || dropPaths.has(path)) continue;
        if (!path.toLowerCase().endsWith(".php")) continue;
        if (!node.canonicalIdentity.startsWith("scip:")) continue;
        untouchedBaselineNativePaths.add(path);
      }
      const validUntouchedPaths = new Set<string>();
      for (const path of allPhpSet) {
        if (!dropPaths.has(path)) validUntouchedPaths.add(path);
      }
      for (const path of untouchedBaselineNativePaths) {
        validUntouchedPaths.add(path);
      }
      const inspection = inspectPhpDeclarationCache(cachePath, untouchedBaselineNativePaths, validUntouchedPaths);
      if (!inspection.ok) {
        recordCodeMapIncrementalDecision({
          providerId: this.providerId,
          attempted: true,
          applied: false,
          reason: "declaration_cache_missing",
          changedFileCount: phpChanges.length,
          reparseFileCount: reparsePaths.size,
          maxReparseFiles: this.#incrementalMaxFiles,
        });
        return null;
      }
      cacheDropPaths = [...new Set([...dropPaths, ...inspection.stalePaths])].sort();
    }

    await assertReadable(join(request.rootPath, "composer.json"), "composer.json");
    await assertReadable(join(request.rootPath, "composer.lock"), "composer.lock");
    await assertReadable(join(request.rootPath, "vendor", "autoload.php"), "vendor/autoload.php");
    await assertExecutable(executable);

    const baselineContext = reparsePaths.size > 0
      ? buildScipBaselineContext(baseline, dropPaths)
      : undefined;

    let deltaGraph: CodeGraphSnapshot | undefined;
    let stagedCachePath: string | undefined;
    if (reparsePaths.size > 0) {
      const generatedIndexPath = join(request.rootPath, "index.scip");
      if (existsSync(generatedIndexPath)) {
        throw new CodeMapSemanticIndexFailureError(
          this.providerId,
          new Error("SCIP PHP refuses to overwrite an existing project index.scip"),
        );
      }
      const indexPath = join(outputDirectory, "index.incremental.scip");
      mkdirSync(dirname(indexPath), { recursive: true });
      let selectionDirectory: string | undefined;
      let externalSelectionFailed = false;
      try {
        selectionDirectory = mkdtempSync(join(outputDirectory, "selection-"));
        const selectionPath = join(selectionDirectory, "files.json");
        writeFileSync(selectionPath, JSON.stringify({
          paths: phpFiles.map((entry) => entry.path).filter((path) => !isCodeMapPathExcluded(path, request.excludedPaths)),
          indexOnly: [...reparsePaths].sort(),
        }), { flag: "wx", mode: 0o600 });
        const runExecutable = useNativeBridge ? invocation.executable : executable;
        const runArgs = useNativeBridge ? [...invocation.args, selectionPath] : [selectionPath];
        await measureCodeMapIndexStage("external_indexer", () => observeCodeMapIndexer({
          providerId: this.providerId,
          configuredExecutable: executable,
          invokedExecutable: runExecutable,
          source: configuredExecutable ? "environment" : "project_local",
          invocationMode: useNativeBridge ? "explicit_project_files" : "external_indexer",
        }, () => this.#runner.run(runExecutable, runArgs, { cwd: request.rootPath })));
        const artifact = await awaitPhpScipArtifact(generatedIndexPath);
        if (artifact.visibility !== "immediate" && artifact.visibility !== "delayed") {
          throw new Error(`SCIP PHP completed without a stable index.scip (artifact=${artifact.visibility}, waitedMs=${artifact.waitMs})`);
        }
        copyFileSync(generatedIndexPath, indexPath);
      } catch (error) {
        if (useExternalSelection) {
          // External selection wrapper failed or produced no index.scip: fall back cleanly to full index.
          externalSelectionFailed = true;
          recordCodeMapIncrementalDecision({
            providerId: this.providerId,
            attempted: true,
            applied: false,
            reason: "incremental_indexer_failed",
            changedFileCount: phpChanges.length,
            reparseFileCount: reparsePaths.size,
            maxReparseFiles: this.#incrementalMaxFiles,
          });
        } else {
          throw new CodeMapSemanticIndexFailureError(this.providerId, error);
        }
      } finally {
        rmSync(generatedIndexPath, { force: true });
        if (selectionDirectory) rmSync(selectionDirectory, { recursive: true, force: true });
      }
      if (externalSelectionFailed) {
        rmSync(indexPath, { force: true });
        return null;
      }

      try {
        const indexedAt = this.#now();
        const indexArtifactSha256 = scipArtifactSha256(indexPath);
        const deltaDiscovered = [...reparsePaths].sort();
        const declaredRoots = composerPhpSourceRoots(request.rootPath);
        const deltaEligible = deltaDiscovered.filter((path) => !path.endsWith(".blade.php")
          && (!declaredRoots || declaredRoots.some((root) =>
            root === "" || path === root || path.startsWith(root + "/"))));
        const selectionMode: PhpNativeSelectionMode = useNativeBridge ? "explicit_project_files" : "external_indexer";
        if (this.#graphLoader) {
          stagedCachePath = join(outputDirectory, `php-declarations.${process.pid}.${randomUUID()}.tmp`);
          deltaGraph = await this.#graphLoader.load({
            indexPath, request, indexedAt, providerId: this.providerId, indexArtifactSha256,
            eligiblePhpPaths: deltaEligible, discoveredPhpPaths: deltaDiscovered,
            phpNativeSelectionMode: selectionMode,
            ...(baselineContext ? { baselineContext } : {}),
            phpDeclarationCache: {
              readPath: cachePath,
              writePath: stagedCachePath,
              ...(cacheDropPaths?.length ? { dropPaths: cacheDropPaths } : {}),
            },
          });
          if (existsSync(stagedCachePath)) {
            renameSync(stagedCachePath, cachePath);
          } else if (cacheDropPaths?.length) {
            prunePhpDeclarationCache(cachePath, new Set(cacheDropPaths));
          }
        } else {
          const deltaIndex = normalizePhpScipDocumentPaths(
            await this.#indexReader.read(indexPath), request.rootPath, deltaDiscovered);
          deltaGraph = normalizeScipGraph({
            projectId: request.projectId,
            rootPath: request.rootPath,
            indexedAt,
            index: deltaIndex,
            sourceTextByPath: readIndexedSourceText(request.rootPath, deltaIndex),
            providerId: this.providerId,
            indexArtifactSha256,
            phpEligibleFilePaths: deltaEligible,
            phpDiscoveredFilePaths: deltaDiscovered,
            phpNativeSelectionMode: selectionMode,
            ...(baselineContext ? { baselineContext } : {}),
            ...(request.excludedPaths ? { excludedPaths: request.excludedPaths } : {}),
          });
        }
      } catch (error) {
        throw new CodeMapSemanticIndexFailureError(this.providerId, error);
      } finally {
        rmSync(indexPath, { force: true });
        if (stagedCachePath) rmSync(stagedCachePath, { force: true });
      }
    } else if (this.#graphLoader && deletedPaths.size > 0) {
      prunePhpDeclarationCache(cachePath, deletedPaths);
    }

    const mergedNodes = new Map<string, CodeGraphSnapshot["nodes"][number]>();
    for (const node of baseline.nodes) {
      const path = node.location?.path;
      if (path && dropPaths.has(path)) continue;
      mergedNodes.set(node.id, node);
    }
    for (const node of deltaGraph?.nodes ?? []) {
      const path = node.location?.path;
      if (path && !dropPaths.has(path) && mergedNodes.has(node.id)) continue;
      mergedNodes.set(node.id, node);
    }
    const mergedRelations = new Map<string, CodeGraphSnapshot["relations"][number]>();
    for (const relation of baseline.relations) {
      const fromPath = nodePath.get(relation.from);
      if (fromPath && dropPaths.has(fromPath)) continue;
      if (!mergedNodes.has(relation.from) || !mergedNodes.has(relation.to)) continue;
      mergedRelations.set(relation.id, relation);
    }
    for (const relation of deltaGraph?.relations ?? []) {
      if (!mergedNodes.has(relation.from) || !mergedNodes.has(relation.to)) continue;
      mergedRelations.set(relation.id, relation);
    }

    const discoveredPhpPaths = phpFiles.map((entry) => entry.path);
    const declaredRoots = composerPhpSourceRoots(request.rootPath);
    const eligiblePhpPaths = discoveredPhpPaths.filter((path) => !path.endsWith(".blade.php")
      && (!declaredRoots || declaredRoots.some((root) =>
        root === "" || path === root || path.startsWith(root + "/"))));
    const deltaPhp = deltaGraph?.coverage?.languages.find((lang) => lang.language === "php");
    const survivingDiags = (prevPhp.semanticFileDiagnostics ?? []).filter(
      (diag) => !dropPaths.has(diag.path) && allPhpSet.has(diag.path),
    );
    const mergedDiags = [...survivingDiags, ...(deltaPhp?.semanticFileDiagnostics ?? [])];
    const missingOrFailed = new Set(
      mergedDiags
        .filter((diag) => diag.reason === "scip_php_document_missing" || diag.reason === "scip_php_parse_failed")
        .map((diag) => diag.path),
    );
    const indexedCount = eligiblePhpPaths.filter((path) => !missingOrFailed.has(path)).length;
    const excludedCount = Math.max(0, discoveredPhpPaths.length - eligiblePhpPaths.length);
    const degraded = mergedDiags.some((diag) => diag.reason === "scip_php_parse_failed");
    recordCodeMapIncrementalDecision({
      providerId: this.providerId,
      attempted: true,
      applied: true,
      reason: "applied",
      changedFileCount: phpChanges.length,
      reparseFileCount: reparsePaths.size,
      maxReparseFiles: this.#incrementalMaxFiles,
    });
    return {
      schemaVersion: baseline.schemaVersion,
      projectId: request.projectId,
      rootPath: request.rootPath,
      indexedAt: this.#now(),
      nodes: [...mergedNodes.values()],
      relations: [...mergedRelations.values()],
      ...(deltaGraph?.providerRuns?.length ? { providerRuns: deltaGraph.providerRuns }
        : baseline.providerRuns?.length ? { providerRuns: baseline.providerRuns } : {}),
      coverage: {
        degraded,
        providers: [{
          providerId: this.providerId,
          status: "fresh",
          fidelity: "semantic-call",
          languages: ["php"],
          nodeCount: mergedNodes.size,
          relationCount: mergedRelations.size,
        }],
        languages: [{
          language: "php",
          fileCount: discoveredPhpPaths.length,
          semanticEligibleFileCount: eligiblePhpPaths.length,
          semanticIndexedFileCount: indexedCount,
          semanticExcludedFileCount: excludedCount,
          ...(excludedCount ? { semanticExclusionReason: "provider_project_scope" as const } : {}),
          semanticFileDiagnostics: mergedDiags,
          fidelity: "semantic-call",
          providerIds: [this.providerId],
          degraded,
        }],
      },
    };
  }

  async indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    if (!request.rootPath.trim()) throw new Error("SCIP PHP rootPath must not be empty");
    const inventory = request.inventoryFiles
      ?? await measureCodeMapIndexStage("file_inventory",
        () => new FileSystemCodeFileInventory().listFiles(request.rootPath));
    const phpFiles = inventory.filter((entry) =>
      (!request.baselinePaths || request.baselinePaths.has(entry.path))
      && inferCodeLanguageFromPath(entry.path) === "php");
    if (phpFiles.length === 0) {
      rmSync(phpDeclarationCachePath(indexDirectory(this.#storageRoot, request)), { force: true });
      return normalizeScipGraph({
        projectId: request.projectId,
        rootPath: request.rootPath,
        indexedAt: this.#now(),
        index: { documents: [], externalSymbols: [] },
        providerId: this.providerId,
      });
    }

    await assertReadable(join(request.rootPath, "composer.json"), "composer.json");
    await assertReadable(join(request.rootPath, "composer.lock"), "composer.lock");
    await assertReadable(join(request.rootPath, "vendor", "autoload.php"), "vendor/autoload.php");
    const configuredExecutable = this.#indexerExecutable;
    const executable = configuredExecutable
      ? (isAbsolute(configuredExecutable) ? configuredExecutable : resolve(request.rootPath, configuredExecutable))
      : projectLocalExecutable(request.rootPath);
    await assertExecutable(executable);

    const generatedIndexPath = join(request.rootPath, "index.scip");
    if (existsSync(generatedIndexPath)) {
      throw new Error("SCIP PHP refuses to overwrite an existing project index.scip");
    }

    const outputDirectory = indexDirectory(this.#storageRoot, request);
    const indexPath = join(outputDirectory, "index.scip");
    mkdirSync(dirname(indexPath), { recursive: true });
    const previousArtifactSha256 = scipArtifactSha256(indexPath);

    let selectionDirectory: string | undefined;
    let phpNativeSelectionMode: PhpNativeSelectionMode = "external_indexer";
    try {
      const invocation = scipPhpNativeInvocation(request.rootPath, executable);
      if (invocation.args.length) {
        selectionDirectory = mkdtempSync(join(outputDirectory, "selection-"));
        const selectionPath = join(selectionDirectory, "files.json");
        writeFileSync(selectionPath, JSON.stringify(phpFiles
          .map(entry => entry.path)
          .filter(path => !isCodeMapPathExcluded(path, request.excludedPaths))), { flag: "wx", mode: 0o600 });
        invocation.args.push(selectionPath);
        phpNativeSelectionMode = "explicit_project_files";
      }
      await measureCodeMapIndexStage("external_indexer", () => observeCodeMapIndexer({
        providerId: this.providerId,
        configuredExecutable: executable,
        invokedExecutable: invocation.executable,
        source: configuredExecutable ? "environment" : "project_local",
        invocationMode: phpNativeSelectionMode,
      }, () => this.#runner.run(invocation.executable, invocation.args, { cwd: request.rootPath })));
      const artifact = await awaitPhpScipArtifact(generatedIndexPath);
      recordCodeMapIndexArtifact(this.providerId, {
        artifactVisibility: artifact.visibility, artifactWaitMs: artifact.waitMs,
        ...(artifact.bytes !== undefined ? { artifactBytes: artifact.bytes } : {}),
      });
      if (artifact.visibility !== "immediate" && artifact.visibility !== "delayed") {
        throw new Error(`SCIP PHP completed without a stable index.scip (artifact=${artifact.visibility}, waitedMs=${artifact.waitMs})`);
      }
      copyFileSync(generatedIndexPath, indexPath);
    } catch (error) {
      throw new CodeMapSemanticIndexFailureError(this.providerId, error);
    } finally {
      // Upstream scip-php writes index.scip into the project root. QuestBoard
      // owns only files that did not exist before this run and removes that
      // generated artifact immediately after copying it to external storage.
      rmSync(generatedIndexPath, { force: true });
      if (selectionDirectory) rmSync(selectionDirectory, { recursive: true, force: true });
    }

    try {
      const indexedAt = this.#now();
      const indexArtifactSha256 = scipArtifactSha256(indexPath);
      recordCodeMapIndexArtifact(this.providerId, {
        artifactBytes: statSync(indexPath).size,
        ...(indexArtifactSha256 ? { artifactSha256: indexArtifactSha256 } : {}),
        ...(previousArtifactSha256 && indexArtifactSha256
          ? { artifactUnchanged: previousArtifactSha256 === indexArtifactSha256 } : {}),
      });
      const discoveredPhpPaths = phpFiles.map((entry) => entry.path);
      const declaredRoots = composerPhpSourceRoots(request.rootPath);
      // A Blade view is a template, not a PHP translation unit. Native SCIP
      // documents outside declared Composer roots remain eligible downstream.
      const eligiblePhpPaths = discoveredPhpPaths.filter((path) => !path.endsWith(".blade.php")
        && (!declaredRoots || declaredRoots.some((root) =>
          root === "" || path === root || path.startsWith(root + "/"))));
      if (this.#graphLoader) {
        const cachePath = phpDeclarationCachePath(outputDirectory);
        const stagedCachePath = join(outputDirectory, `php-declarations.${process.pid}.${randomUUID()}.tmp`);
        try {
          const graph = await this.#graphLoader.load({
            indexPath, request, indexedAt, providerId: this.providerId, indexArtifactSha256,
            eligiblePhpPaths, discoveredPhpPaths, phpNativeSelectionMode,
            phpDeclarationCache: { writePath: stagedCachePath },
          });
          if (existsSync(stagedCachePath)) {
            renameSync(stagedCachePath, cachePath);
          } else {
            rmSync(cachePath, { force: true });
          }
          return graph;
        } finally {
          rmSync(stagedCachePath, { force: true });
        }
      }
      const index = normalizePhpScipDocumentPaths(
        await this.#indexReader.read(indexPath), request.rootPath, discoveredPhpPaths);
      return normalizeScipGraph({
        projectId: request.projectId,
        rootPath: request.rootPath,
        indexedAt,
        index,
        sourceTextByPath: readIndexedSourceText(request.rootPath, index),
        providerId: this.providerId,
        indexArtifactSha256,
        phpEligibleFilePaths: eligiblePhpPaths,
        phpDiscoveredFilePaths: discoveredPhpPaths,
        phpNativeSelectionMode,
        ...(request.excludedPaths ? { excludedPaths: request.excludedPaths } : {}),
      });
    } catch (error) {
      throw new CodeMapSemanticIndexFailureError(this.providerId, error);
    }
  }
}