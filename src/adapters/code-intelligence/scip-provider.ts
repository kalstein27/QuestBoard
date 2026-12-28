import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  CodeGraphSnapshot,
  CodeIndexRequest,
  CodeIntelligenceCapabilities,
  CodeIntelligenceProvider,
  PhpNativeSelectionMode,
} from "../../application/code-intelligence.js";
import { inferCodeLanguageFromPath } from "../../application/code-map-hierarchy.js";
import { isCodeMapPathExcluded } from "../../application/code-map-path-scope.js";
import { measureCodeMapIndexStage, observeCodeMapIndexer, recordCodeMapIndexArtifact } from "../../application/code-map-index-observability.js";
import {
  PHP_DECLARATION_CACHE_SCHEMA_VERSION,
  extractPhpLexicalScopes,
  phpFileStaticReturnContext,
  phpFileStaticReturnContextFromDeclarationCache,
  type PhpDeclarationCacheOptions,
  type PhpParseFailure,
} from "./php-lexical-scopes.js";
import { FileSystemCodeFileInventory } from "./file-inventory.js";
import {
  normalizeScipGraph,
  parseScipJsonIndex,
  phpBaselineClassIndex,
  type ScipBaselineContext,
  type ScipJsonIndex,
} from "./scip-normalizer.js";
import { SqliteCodeMapBucketStore } from "./code-map-sqlite-store.js";

export interface ScipProcessRunOptions {
  cwd: string;
}

export interface ScipProcessRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ScipProcessRunner {
  run(executable: string, args: readonly string[], options: ScipProcessRunOptions): Promise<ScipProcessRunResult>;
}

export interface ExecFileScipProcessRunnerOptions {
  maxBufferBytes?: number;
}

export class ExecFileScipProcessRunner implements ScipProcessRunner {
  readonly #maxBufferBytes: number;

  constructor(options: ExecFileScipProcessRunnerOptions = {}) {
    // Only diagnostic stdout/stderr is buffered. The actual SCIP index is a
    // file, so allowing 128MiB of log output needlessly amplifies memory peaks.
    this.#maxBufferBytes = options.maxBufferBytes ?? 8 * 1024 * 1024;
  }

  async run(executable: string, args: readonly string[], options: ScipProcessRunOptions): Promise<ScipProcessRunResult> {
    return await new Promise<ScipProcessRunResult>((resolve, reject) => {
      execFile(
        executable,
        [...args],
        {
          cwd: options.cwd,
          env: process.env,
          maxBuffer: this.#maxBufferBytes,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const result: ScipProcessRunResult = {
            stdout: String(stdout),
            stderr: String(stderr),
            exitCode: typeof error?.code === "number" ? error.code : error ? 1 : 0,
          };
          if (error) {
            reject(new ScipProcessError(executable, args, result, error));
            return;
          }
          resolve(result);
        },
      );
    });
  }
}

export class ScipProcessError extends Error {
  readonly executable: string;
  readonly args: readonly string[];
  readonly result: ScipProcessRunResult;

  constructor(executable: string, args: readonly string[], result: ScipProcessRunResult, cause?: unknown) {
    super(`SCIP command failed (${result.exitCode}): ${executable} ${args.join(" ")}`, { cause });
    this.name = "ScipProcessError";
    this.executable = executable;
    this.args = [...args];
    this.result = result;
  }
}

export interface ScipTypeScriptProviderOptions {
  storageRoot: string;
  indexerExecutable?: string;
  indexReader?: ScipIndexReader;
  graphLoader?: ScipGraphLoader;
  now?: () => string;
}

export interface ScipIndexReader {
  read(indexPath: string): Promise<ScipJsonIndex>;
}

export interface ScipGraphLoadInput {
  indexPath: string;
  request: CodeIndexRequest;
  indexedAt: string;
  providerId: string;
  indexArtifactSha256?: string | undefined;
  /** For scip-php: first-party PHP paths within Composer semantic scope. */
  eligiblePhpPaths?: readonly string[];
  /** All first-party PHP-shaped files, including out-of-scope templates and scripts. */
  discoveredPhpPaths?: readonly string[];
  /** How the native PHP executable was actually invoked. */
  phpNativeSelectionMode?: PhpNativeSelectionMode;
  /** Optional untouched baseline context for incremental SCIP normalization. */
  baselineContext?: ScipBaselineContext;
  /** Optional SQLite bucket store lookup for O(changed files) incremental baseline resolution. */
  sqliteBucketBaseline?: {
    storageRoot: string;
    projectId: string;
    dropPaths: readonly string[];
  };
  /** Optional PHP declaration summary sidecar cache for full/incremental parity. */
  phpDeclarationCache?: PhpDeclarationCacheOptions;
}

export interface ScipGraphLoader {
  load(input: ScipGraphLoadInput): Promise<CodeGraphSnapshot>;
}

interface BundledScipDecoder {
  Index: {
    deserializeBinary(bytes: Uint8Array): { toObject(): unknown };
  };
}

const require = createRequire(import.meta.url);

interface GoogleProtobufBinaryReader {
  readPackedInt32?: () => number[];
  readPackedEnum?: () => number[];
  readPackableInt32Into?: (values: number[]) => void;
  readPackableEnumInto?: (values: number[]) => void;
}

interface GoogleProtobufRuntime {
  BinaryReader?: { prototype?: GoogleProtobufBinaryReader };
}

function installGoogleProtobufV4Compatibility(): void {
  const runtime = require("google-protobuf") as GoogleProtobufRuntime;
  const prototype = runtime.BinaryReader?.prototype;
  if (!prototype) throw new Error("google-protobuf BinaryReader is unavailable");

  if (typeof prototype.readPackedInt32 !== "function") {
    if (typeof prototype.readPackableInt32Into !== "function") {
      throw new Error("google-protobuf runtime does not support packed int32 decoding");
    }
    prototype.readPackedInt32 = function readPackedInt32Compat(this: GoogleProtobufBinaryReader): number[] {
      const values: number[] = [];
      this.readPackableInt32Into!(values);
      return values;
    };
  }

  if (typeof prototype.readPackedEnum !== "function") {
    if (typeof prototype.readPackableEnumInto !== "function") {
      throw new Error("google-protobuf runtime does not support packed enum decoding");
    }
    prototype.readPackedEnum = function readPackedEnumCompat(this: GoogleProtobufBinaryReader): number[] {
      const values: number[] = [];
      this.readPackableEnumInto!(values);
      return values;
    };
  }
}

let bundledScipDecoderPromise: Promise<BundledScipDecoder> | undefined;

async function bundledScipDecoder(): Promise<BundledScipDecoder> {
  bundledScipDecoderPromise ??= (async () => {
    installGoogleProtobufV4Compatibility();
    const decoderPath = require.resolve("@sourcegraph/scip-typescript/dist/src/scip.js");
    const module = await import(pathToFileURL(decoderPath).href) as {
      scip?: BundledScipDecoder;
      default?: { scip?: BundledScipDecoder };
    };
    const decoder = module.scip ?? module.default?.scip;
    if (!decoder?.Index?.deserializeBinary) {
      throw new Error("Bundled scip-typescript decoder is unavailable");
    }
    return decoder;
  })();
  return await bundledScipDecoderPromise;
}

export class BundledScipIndexReader implements ScipIndexReader {
  async read(indexPath: string): Promise<ScipJsonIndex> {
    const decoder = await bundledScipDecoder();
    const raw = decoder.Index.deserializeBinary(readFileSync(indexPath)).toObject();
    return parseScipJsonIndex(raw);
  }
}

/** scip-php can emit Windows absolute/backslash paths despite SCIP's relative-path contract. */
export function normalizePhpScipDocumentPaths(
  index: ScipJsonIndex, rootPath: string, discoveredPaths: readonly string[] = [],
): ScipJsonIndex {
  const windowsRoot = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(rootPath);
  if (!windowsRoot) return index;
  const inventory = new Map<string, string | null>();
  for (const path of discoveredPaths) {
    const key = path.toLowerCase();
    inventory.set(key, inventory.has(key) && inventory.get(key) !== path ? null : path);
  }
  const documents = index.documents.map(document => {
    const raw = document.relativePath;
    const relativePath = (win32.isAbsolute(raw) ? win32.relative(rootPath, raw) : raw)
      .replaceAll("\\", "/").replace(/^\.\//, "");
    if (!relativePath || /^[A-Za-z]:/.test(relativePath) || relativePath.startsWith("/")
      || relativePath.split("/").some(part => !part || part === "." || part === "..")
      || /[\u0000-\u001f]/.test(relativePath)) {
      throw new Error("SCIP PHP document path is not safely relative to the project root");
    }
    const path = inventory.get(relativePath.toLowerCase()) ?? relativePath;
    return path === raw ? document : { ...document, relativePath: path };
  });
  return { ...index, documents };
}

export async function loadScipGraphInProcess(input: ScipGraphLoadInput): Promise<CodeGraphSnapshot> {
  const nativeIndex = await measureCodeMapIndexStage("scip_normalization",
    () => new BundledScipIndexReader().read(input.indexPath));
  let index = input.providerId === "scip-php"
    ? normalizePhpScipDocumentPaths(nativeIndex, input.request.rootPath, input.discoveredPhpPaths)
    : nativeIndex;
  const nativePaths = index.documents.map((document) => document.relativePath);
  const failures: PhpParseFailure[] = [];
  const strictSetting = process.env.QUESTBOARD_CODE_MAP_PHP_STRICT?.trim();
  if (input.providerId === "scip-php" && strictSetting && strictSetting !== "0" && strictSetting !== "1")
    throw new Error("QUESTBOARD_CODE_MAP_PHP_STRICT must be 0 or 1");
  const lexicalOptions = { strict: strictSetting === "1",
    onFailures: (items: readonly PhpParseFailure[]) => { for (const item of items) failures.push(item); } };
  const phpLexicalScopes = input.providerId === "scip-php"
    ? await measureCodeMapIndexStage("php_lexical_ast",
        () => extractPhpLexicalScopes(input.request.rootPath, nativePaths, {
          ...lexicalOptions,
          ...(input.phpDeclarationCache ? { declarationCache: input.phpDeclarationCache } : {}),
        }))
    : undefined;
  if (input.providerId === "scip-php" && nativePaths.length === 0
    && input.phpDeclarationCache?.writePath && !input.phpDeclarationCache.readPath) {
    writeFileSync(
      input.phpDeclarationCache.writePath,
      JSON.stringify({ schemaVersion: PHP_DECLARATION_CACHE_SCHEMA_VERSION, files: {} }),
      { mode: 0o600 },
    );
  }
  const nativeSet = new Set(nativePaths);
  const syntaxOnlyPaths = input.providerId === "scip-php"
    ? (input.discoveredPhpPaths ?? input.eligiblePhpPaths ?? []).filter((path) =>
        path.toLowerCase().endsWith(".php") && !path.toLowerCase().endsWith(".blade.php")
        && !nativeSet.has(path) && !isCodeMapPathExcluded(path, input.request.excludedPaths))
    : [];
  // Reuse native factory signatures, never reparse the entire native set.
  const fileStaticReturns = syntaxOnlyPaths.length
    ? ((input.phpDeclarationCache?.writePath && existsSync(input.phpDeclarationCache.writePath)
        ? phpFileStaticReturnContextFromDeclarationCache(input.phpDeclarationCache.writePath)
        : input.phpDeclarationCache?.readPath && existsSync(input.phpDeclarationCache.readPath)
          ? phpFileStaticReturnContextFromDeclarationCache(
              input.phpDeclarationCache.readPath,
              input.phpDeclarationCache.dropPaths ? new Set(input.phpDeclarationCache.dropPaths) : undefined,
            )
          : undefined)
      ?? (phpLexicalScopes ? phpFileStaticReturnContext(phpLexicalScopes) : undefined))
    : undefined;
  const phpSyntaxOnlyScopes = syntaxOnlyPaths.length
    ? await measureCodeMapIndexStage("php_lexical_ast", () => extractPhpLexicalScopes(input.request.rootPath, syntaxOnlyPaths, {
        ...lexicalOptions, ...(fileStaticReturns ? { fileStaticReturns } : {}),
      }))
    : undefined;
  let resolvedBaselineContext = input.baselineContext;
  if (!resolvedBaselineContext && input.sqliteBucketBaseline) {
    const referencedSymbols = new Set<string>();
    for (const doc of index.documents) {
      for (const occ of doc.occurrences) {
        if (occ.symbol) referencedSymbols.add(occ.symbol);
      }
      for (const sym of doc.symbols) {
        if (sym.symbol) referencedSymbols.add(sym.symbol);
        if (sym.enclosingSymbol) referencedSymbols.add(sym.enclosingSymbol);
        for (const rel of sym.relationships) {
          if (rel.symbol) referencedSymbols.add(rel.symbol);
        }
      }
    }
    for (const ext of index.externalSymbols) {
      if (ext.symbol) referencedSymbols.add(ext.symbol);
    }
    for (const map of [phpLexicalScopes, phpSyntaxOnlyScopes]) {
      for (const scopes of map?.values() ?? []) {
        for (const scope of scopes) {
          if (scope.className) referencedSymbols.add(scope.className.replace(/^\\+/, ""));
          for (const anc of scope.ancestors ?? []) {
            if (anc.className) referencedSymbols.add(anc.className.replace(/^\\+/, ""));
          }
          for (const call of scope.calls ?? []) {
            if (call.className) referencedSymbols.add(call.className.replace(/^\\+/, ""));
          }
        }
      }
    }
    if (referencedSymbols.size > 0) {
      const store = new SqliteCodeMapBucketStore(input.sqliteBucketBaseline.storageRoot);
      resolvedBaselineContext = store.loadBaselineContextForDelta(
        input.sqliteBucketBaseline.projectId,
        [...referencedSymbols],
        new Set(input.sqliteBucketBaseline.dropPaths),
      );
    }
  }
  let phpBaselineAncestorScopes: Awaited<ReturnType<typeof extractPhpLexicalScopes>> | undefined;
  if (input.providerId === "scip-php" && resolvedBaselineContext && (phpLexicalScopes || phpSyntaxOnlyScopes)) {
    const { classPathByKey, ancestorsByClassKey, virtualDocClassKeys } = phpBaselineClassIndex(resolvedBaselineContext);
    const visitedClasses = new Set<string>();
    const ancestorPaths = new Set<string>();
    let frontier: string[] = [];
    for (const scopes of phpLexicalScopes?.values() ?? []) {
      for (const scope of scopes) {
        for (const ancestor of scope.ancestors ?? []) {
          frontier.push(ancestor.className.toLowerCase());
        }
        if (virtualDocClassKeys.size > 0) {
          for (const call of scope.calls ?? []) {
            const key = call.className.replace(/^\\+/, "").toLowerCase();
            if (virtualDocClassKeys.has(key)) frontier.push(key);
          }
        }
      }
    }
    for (const scopes of phpSyntaxOnlyScopes?.values() ?? []) {
      for (const scope of scopes) {
        if (scope.type !== "file") continue;
        for (const call of scope.calls ?? []) {
          const key = call.className.replace(/^\\+/, "").toLowerCase();
          if (classPathByKey.has(key)) frontier.push(key);
        }
      }
    }
    for (let depth = 0; depth < 24 && frontier.length && ancestorPaths.size < 64; depth++) {
      const next: string[] = [];
      for (const classKey of frontier) {
        if (visitedClasses.has(classKey)) continue;
        visitedClasses.add(classKey);
        const path = classPathByKey.get(classKey);
        if (path && !nativeSet.has(path) && !isCodeMapPathExcluded(path, input.request.excludedPaths)) {
          ancestorPaths.add(path);
          if (ancestorPaths.size >= 64) break;
        }
        for (const parentKey of ancestorsByClassKey.get(classKey) ?? []) {
          if (!visitedClasses.has(parentKey)) next.push(parentKey);
        }
      }
      frontier = next;
    }
    if (ancestorPaths.size > 0) {
      phpBaselineAncestorScopes = await measureCodeMapIndexStage("php_lexical_ast",
        () => extractPhpLexicalScopes(input.request.rootPath, [...ancestorPaths].sort(), { strict: false }));
    }
  }
  if (failures.length) {
    const failed = new Set(failures.map(item => item.path));
    // Do not publish definitions or call evidence originating in failed documents.
    index = { ...index, documents: index.documents.filter(document => !failed.has(document.relativePath)) };
    const firstParty = new Set(input.discoveredPhpPaths ?? input.eligiblePhpPaths ?? [...nativePaths, ...syntaxOnlyPaths]);
    const included = (path: string) => firstParty.has(path) && !isCodeMapPathExcluded(path, input.request.excludedPaths);
    const attempted = [...nativePaths, ...syntaxOnlyPaths].filter(included);
    const nativeFirstParty = nativePaths.filter(included);
    // A partial pass must retain some first-party evidence. Dependency
    // documents cannot disguise a complete loss of project PHP evidence.
    if ((attempted.length && attempted.every(path => failed.has(path)))
      || (nativeFirstParty.length && nativeFirstParty.every(path => failed.has(path)))) {
      const first = failures.find(item => included(item.path))!;
      throw new Error("All first-party PHP documents in the affected pass failed: "
        + first.path + ":" + first.line + ": " + first.message);
    }
  }
  return await measureCodeMapIndexStage("scip_normalization", () => normalizeScipGraph({
    projectId: input.request.projectId,
    rootPath: input.request.rootPath,
    indexedAt: input.indexedAt,
    index,
    sourceTextByPath: readIndexedSourceText(input.request.rootPath, index),
    ...(input.request.excludedPaths ? { excludedPaths: input.request.excludedPaths } : {}),
    ...(input.eligiblePhpPaths ? { phpEligibleFilePaths: input.eligiblePhpPaths } : {}),
    ...(input.discoveredPhpPaths ? { phpDiscoveredFilePaths: input.discoveredPhpPaths } : {}),
    ...(input.phpNativeSelectionMode ? { phpNativeSelectionMode: input.phpNativeSelectionMode } : {}),
    ...(phpLexicalScopes ? { phpLexicalScopes } : {}),
    ...(phpBaselineAncestorScopes ? { phpBaselineAncestorScopes } : {}),
    ...(phpSyntaxOnlyScopes ? { phpSyntaxOnlyScopes } : {}),
    ...(failures.length ? { phpParseFailures: failures } : {}),
    ...(resolvedBaselineContext ? { baselineContext: resolvedBaselineContext } : {}),
    providerId: input.providerId,
    indexArtifactSha256: input.indexArtifactSha256,
  }));
}

/** Only the actual provider output bytes qualify as a native artifact digest. */
export function scipArtifactSha256(indexPath: string): string | undefined {
  if (!existsSync(indexPath)) return undefined;
  // Streaming the hash in fixed chunks avoids a second entire SCIP binary
  // buffer at the exact moment the indexer/decoder may already use peak RSS.
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const descriptor = openSync(indexPath, "r");
  try {
    let bytesRead: number;
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) digest.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
    return digest.digest("hex");
  } finally {
    closeSync(descriptor);
  }
}

export class WorkerScipGraphLoader implements ScipGraphLoader {
  async load(input: ScipGraphLoadInput): Promise<CodeGraphSnapshot> {
    const cloneableRequest: CodeIndexRequest = {
      projectId: input.request.projectId,
      rootPath: input.request.rootPath,
      ...(input.request.excludedPaths ? { excludedPaths: [...input.request.excludedPaths] } : {}),
    };
    return await new Promise<CodeGraphSnapshot>((resolvePromise, reject) => {
      const worker = new Worker(new URL("./scip-normalizer-worker.js", import.meta.url), {
        workerData: { ...input, request: cloneableRequest },
      });
      let settled = false;
      worker.once("message", (message: { ok: true; graph: CodeGraphSnapshot } | { ok: false; error: string }) => {
        settled = true;
        if (message.ok) resolvePromise(message.graph);
        else reject(new Error(message.error));
      });
      worker.once("error", (error) => {
        settled = true;
        reject(error);
      });
      worker.once("exit", (code) => {
        if (!settled) reject(new Error(`SCIP normalization worker exited before returning a result (code ${code})`));
      });
    });
  }
}

export function indexDirectory(storageRoot: string, request: CodeIndexRequest): string {
  const digest = createHash("sha256")
    .update(`${request.projectId}\0${request.rootPath}`)
    .digest("hex")
    .slice(0, 20);
  return join(storageRoot, `${request.projectId.replace(/[^A-Za-z0-9._-]/g, "_")}-${digest}`);
}

async function writeJavaScriptOverlayProject(
  outputDirectory: string,
  request: CodeIndexRequest,
): Promise<string | undefined> {
  if (!existsSync(request.rootPath)) return undefined;
  const inventory = request.inventoryFiles
    ?? await new FileSystemCodeFileInventory().listFiles(request.rootPath);
  const files = inventory
    .filter((entry) => (!request.baselinePaths || request.baselinePaths.has(entry.path))
      && inferCodeLanguageFromPath(entry.path) === "javascript")
    .map((entry) => resolve(request.rootPath, entry.path));
  if (files.length === 0) return undefined;

  const configPath = join(outputDirectory, "javascript-overlay.tsconfig.json");
  writeFileSync(
    configPath,
    `${JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: false,
        noEmit: true,
        skipLibCheck: true,
      },
      files,
    }, null, 2)}\n`,
    "utf8",
  );
  return configPath;
}


export function readIndexedSourceText(rootPath: string, index: ScipJsonIndex): ReadonlyMap<string, string> {
  const root = resolve(rootPath);
  const sources = new Map<string, string>();
  for (const document of index.documents) {
    const sourcePath = resolve(root, document.relativePath);
    const relativeToRoot = relative(root, sourcePath);
    if (relativeToRoot === ".." || relativeToRoot.startsWith(`..${sep}`) || isAbsolute(relativeToRoot)) continue;
    try {
      sources.set(document.relativePath, readFileSync(sourcePath, "utf8"));
    } catch {
      // Source enrichment is supplemental. SCIP graph normalization remains usable when a file disappears mid-index.
    }
  }
  return sources;
}

export class ScipTypeScriptCodeIntelligenceProvider implements CodeIntelligenceProvider {
  readonly providerId = "scip-typescript";
  readonly capabilities: CodeIntelligenceCapabilities = {
    incrementalIndexing: false,
    impactAnalysis: false,
    callTrace: true,
  };

  readonly #runner: ScipProcessRunner;
  readonly #storageRoot: string;
  readonly #indexerExecutable: string;
  readonly #indexReader: ScipIndexReader;
  readonly #graphLoader: ScipGraphLoader | undefined;
  readonly #now: () => string;

  constructor(runner: ScipProcessRunner, options: ScipTypeScriptProviderOptions) {
    if (!options.storageRoot.trim()) throw new Error("SCIP storageRoot must not be empty");
    this.#runner = runner;
    this.#storageRoot = options.storageRoot;
    this.#indexerExecutable = options.indexerExecutable?.trim() || "scip-typescript";
    this.#indexReader = options.indexReader ?? new BundledScipIndexReader();
    this.#graphLoader = options.graphLoader ?? (options.indexReader ? undefined : new WorkerScipGraphLoader());
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  describeIncrementalReadiness(): { ready: boolean; reason: string } {
    return { ready: true, reason: "artifact_sha256_short_circuit" };
  }

  async indexIncremental(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly import("../../application/code-intelligence.js").CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null> {
    const baselineRun = baseline.providerRuns?.find((run) => run.providerId === this.providerId);
    if (!baselineRun?.nativeArtifactSha256) return null;
    if (!request.rootPath.trim()) throw new Error("SCIP rootPath must not be empty");
    const outputDirectory = indexDirectory(this.#storageRoot, request);
    const indexPath = join(outputDirectory, "index.scip");
    mkdirSync(dirname(indexPath), { recursive: true });
    const previousArtifactSha256 = scipArtifactSha256(indexPath);
    const javascriptOverlayProject = await measureCodeMapIndexStage("file_inventory",
      () => writeJavaScriptOverlayProject(outputDirectory, request));
    const projectArgs = javascriptOverlayProject ? [".", javascriptOverlayProject] : [];

    await measureCodeMapIndexStage("external_indexer", () => observeCodeMapIndexer({
      providerId: this.providerId,
      configuredExecutable: this.#indexerExecutable,
      invokedExecutable: this.#indexerExecutable,
      source: process.env.QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE?.trim() ? "environment" : "bundled",
    }, () => this.#runner.run(this.#indexerExecutable,
      ["index", "--output", indexPath, ...projectArgs], { cwd: request.rootPath })));
    const indexedAt = this.#now();
    const indexArtifactSha256 = scipArtifactSha256(indexPath);
    recordCodeMapIndexArtifact(this.providerId, {
      ...(indexArtifactSha256 ? { artifactBytes: statSync(indexPath).size } : {}),
      ...(indexArtifactSha256 ? { artifactSha256: indexArtifactSha256 } : {}),
      ...(previousArtifactSha256 && indexArtifactSha256
        ? { artifactUnchanged: previousArtifactSha256 === indexArtifactSha256 } : {}),
    });
    // When scip-typescript emits the exact same index.scip artifact bytes as the
    // baseline run and none of the changed paths are indexed baseline files (e.g.,
    // edits outside tsconfig scope), skip protobuf decoding and graph normalization.
    if (indexArtifactSha256 && indexArtifactSha256 === baselineRun.nativeArtifactSha256) {
      const baselinePaths = new Set(
        baseline.nodes.map((node) => node.location?.path).filter((path): path is string => Boolean(path)),
      );
      if (!changes.some((change) => baselinePaths.has(change.path))) {
        return baseline;
      }
    }
    if (this.#graphLoader) {
      return await this.#graphLoader.load({ indexPath, request, indexedAt, providerId: this.providerId, indexArtifactSha256 });
    }
    const index = await this.#indexReader.read(indexPath);
    return normalizeScipGraph({
      projectId: request.projectId,
      rootPath: request.rootPath,
      indexedAt,
      index,
      sourceTextByPath: readIndexedSourceText(request.rootPath, index),
      ...(request.excludedPaths ? { excludedPaths: request.excludedPaths } : {}),
      providerId: this.providerId,
      indexArtifactSha256,
    });
  }

  async indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    if (!request.rootPath.trim()) throw new Error("SCIP rootPath must not be empty");
    const outputDirectory = indexDirectory(this.#storageRoot, request);
    const indexPath = join(outputDirectory, "index.scip");
    mkdirSync(dirname(indexPath), { recursive: true });
    const previousArtifactSha256 = scipArtifactSha256(indexPath);
    const javascriptOverlayProject = await measureCodeMapIndexStage("file_inventory",
      () => writeJavaScriptOverlayProject(outputDirectory, request));
    const projectArgs = javascriptOverlayProject ? [".", javascriptOverlayProject] : [];

    await measureCodeMapIndexStage("external_indexer", () => observeCodeMapIndexer({
      providerId: this.providerId,
      configuredExecutable: this.#indexerExecutable,
      invokedExecutable: this.#indexerExecutable,
      source: process.env.QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE?.trim() ? "environment" : "bundled",
    }, () => this.#runner.run(this.#indexerExecutable,
      ["index", "--output", indexPath, ...projectArgs], { cwd: request.rootPath })));
    const indexedAt = this.#now();
    const indexArtifactSha256 = scipArtifactSha256(indexPath);
    recordCodeMapIndexArtifact(this.providerId, {
      ...(indexArtifactSha256 ? { artifactBytes: statSync(indexPath).size } : {}),
      ...(indexArtifactSha256 ? { artifactSha256: indexArtifactSha256 } : {}),
      ...(previousArtifactSha256 && indexArtifactSha256
        ? { artifactUnchanged: previousArtifactSha256 === indexArtifactSha256 } : {}),
    });
    if (this.#graphLoader) {
      return await this.#graphLoader.load({ indexPath, request, indexedAt, providerId: this.providerId, indexArtifactSha256 });
    }
    const index = await this.#indexReader.read(indexPath);
    return normalizeScipGraph({
      projectId: request.projectId,
      rootPath: request.rootPath,
      indexedAt,
      index,
      sourceTextByPath: readIndexedSourceText(request.rootPath, index),
      ...(request.excludedPaths ? { excludedPaths: request.excludedPaths } : {}),
      providerId: this.providerId,
      indexArtifactSha256,
    });
  }
}
