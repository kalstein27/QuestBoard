import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  CodeMapSemanticIndexFailureError,
  type CodeGraphSnapshot,
  type CodeIntelligenceProvider,
} from "../src/application/code-intelligence.js";
import { CompositeCodeIntelligenceProvider } from "../src/application/composite-code-intelligence-provider.js";
import { CodeMapService } from "../src/application/code-map-service.js";
import { FileSystemCodeFileInventory } from "../src/adapters/code-intelligence/file-inventory.js";
import {
  FileSystemCodeMapPersistedSnapshotStore,
  FileSystemCodeMapSourceStateProvider,
  discardStagedCodeMapSnapshot,
  publishStagedCodeMapSnapshot,
  stageCodeMapSnapshot,
} from "../src/adapters/code-intelligence/code-map-persistence.js";
import {
  SqliteCodeMapBucketStore,
  projectSnapshotSqlitePath,
  stageCodeMapBucketDelta,
} from "../src/adapters/code-intelligence/code-map-sqlite-store.js";
import { SourceKitLspProvider } from "../src/adapters/code-intelligence/sourcekit-lsp-provider.js";
import { ScipTypeScriptCodeIntelligenceProvider, indexDirectory, type ScipGraphLoadInput } from "../src/adapters/code-intelligence/scip-provider.js";
import { ScipPhpProvider, validateLoopbackScipPhpDaemonUrl } from "../src/adapters/code-intelligence/scip-php-provider.js";
import {
  PHP_DECLARATION_CACHE_SCHEMA_VERSION,
  extractPhpLexicalScopes,
  inspectPhpDeclarationCache,
  phpFileStaticReturnContextFromDeclarationCache,
  prunePhpDeclarationCache,
  stopPhpLexicalScopeDaemons,
} from "../src/adapters/code-intelligence/php-lexical-scopes.js";
import { createCodeMapIndexObserver } from "../src/application/code-map-index-observability.js";
import {
  buildScipBaselineContext,
  normalizeScipGraph,
  type ScipJsonIndex,
  type ScipPhpLexicalScope,
} from "../src/adapters/code-intelligence/scip-normalizer.js";
import {
  createConfiguredCodeMapRuntime,
  resolveScipPhpExternalAcceptsSelection,
  resolveScipPhpIncrementalMaxFiles,
} from "../src/server/code-map-config.js";
import { writeCodeMapRefreshLog } from "../src/server/code-map-refresh-log.js";
import { createIsolatedCodeMapRefreshExecutor } from "../src/server/code-map-isolated-refresh.js";

async function createCountingSwiftLspFixture(root: string, logPath: string): Promise<string> {
  const executable = join(root, "counting-swift-lsp");
  await writeFile(join(root, "buildServer.json"), "{}");
  await writeFile(executable, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const logPath = ${JSON.stringify(logPath)};
const rootDir = process.cwd();
let buf = Buffer.alloc(0);

function parseFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/);
  const decls = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^func\s+([A-Za-z_]\w*)\s*\(\)/.exec(lines[i]);
    if (m) decls.push({ name: m[1], line: i, col: 5, text: lines[i] });
  }
  return { lines, decls };
}

function allSwiftDecls() {
  const map = new Map();
  for (const name of fs.readdirSync(rootDir)) {
    if (!name.endsWith(".swift")) continue;
    const full = path.join(rootDir, name);
    const { decls } = parseFile(full);
    for (const d of decls) map.set(d.name, { file: full, uri: pathToFileURL(full).href, ...d });
  }
  return map;
}

process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString())[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString());
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result = null;
    if (msg.method === "initialize") {
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    } else if (msg.method === "textDocument/documentSymbol") {
      const file = fileURLToPath(msg.params.textDocument.uri);
      fs.appendFileSync(logPath, "doc:" + path.basename(file) + "\n");
      const { decls } = parseFile(file);
      result = decls.map(d => {
        const range = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        return { name: d.name + "()", kind: 12, range, selectionRange: range };
      });
    } else if (msg.method === "textDocument/prepareCallHierarchy") {
      const file = fileURLToPath(msg.params.textDocument.uri);
      const { decls } = parseFile(file);
      const d = decls.find(x => x.line === msg.params.position.line);
      if (d) {
        const range = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        result = [{ name: d.name + "()", kind: 12, range, selectionRange: range, uri: msg.params.textDocument.uri }];
      } else {
        result = [];
      }
    } else if (msg.method === "callHierarchy/outgoingCalls") {
      const file = fileURLToPath(msg.params.item.uri);
      const { decls } = parseFile(file);
      const d = decls.find(x => x.line === msg.params.item.selectionRange.start.line);
      const all = allSwiftDecls();
      const outgoing = [];
      if (d) {
        for (const m of d.text.matchAll(/\{\s*([A-Za-z_]\w*)\(\)/g)) {
          const target = all.get(m[1]);
          if (!target) continue;
          const col = d.text.indexOf(m[1] + "()", d.col + d.name.length);
          const toRange = { start: { line: target.line, character: target.col }, end: { line: target.line, character: target.col + target.name.length } };
          outgoing.push({
            to: { name: target.name + "()", kind: 12, uri: target.uri, range: toRange, selectionRange: toRange },
            fromRanges: [{ start: { line: d.line, character: col }, end: { line: d.line, character: col + target.name.length } }],
          });
        }
      }
      result = outgoing;
    }
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o700 });
  return executable;
}

function normalizedFacts(graph: CodeGraphSnapshot) {
  const nodes = graph.nodes
    .map(n => ({ id: n.id, kind: n.kind, name: n.name, path: n.location?.path, line: n.location?.startLine }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const relations = graph.relations
    .map(r => ({ id: r.id, from: r.from, to: r.to, kind: r.kind }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { nodes, relations };
}

test("mid-index added files and non-source edits publish honestly against pre-index baseline without failing", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-mid-index-add-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "README.md"), "# initial\n");
    await writeFile(join(root, "A.ts"), "export function alpha() {}\n");

    let injectDuringIndex: (() => Promise<void>) | undefined;
    let indexCalls = 0;
    const tsProvider: CodeIntelligenceProvider = {
      providerId: "fixture-ts",
      languages: ["typescript"],
      fidelity: "semantic-call",
      capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: true },
      async indexProject(request) {
        indexCalls++;
        if (injectDuringIndex) {
          const fn = injectDuringIndex;
          injectDuringIndex = undefined;
          await fn();
        }
        return {
          schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
          projectId: request.projectId,
          rootPath: request.rootPath,
          indexedAt: new Date().toISOString(),
          nodes: [],
          relations: [],
        };
      },
    };

    const inventory = new FileSystemCodeFileInventory();
    const service = new CodeMapService(
      new CompositeCodeIntelligenceProvider([tsProvider], inventory),
      undefined,
      undefined,
      undefined,
      {
        store: new FileSystemCodeMapPersistedSnapshotStore(storeDir),
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-mid-index",
        rootPathForProject: () => root,
      },
      inventory,
    );

    // During first index: add a new source file AND edit a markdown doc.
    injectDuringIndex = async () => {
      await writeFile(join(root, "AddedMidIndex.ts"), "export function late() {}\n");
      await writeFile(join(root, "README.md"), "# edited during index\n");
    };
    const first = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(first.mode, "full");
    // AddedMidIndex.ts was added after start so it must NOT leak into the pre-index snapshot.
    assert.equal(first.graph.nodes.some(n => n.location?.path === "AddedMidIndex.ts"), false);
    assert.equal(first.graph.nodes.some(n => n.location?.path === "A.ts"), true);
    // Freshness must honestly report stale with the mid-index additions/doc edit.
    const status = service.snapshotLifecycleState("p1");
    assert.equal(status?.freshness, "stale");
    assert.ok(status?.changedPaths?.some(c => c.path === "AddedMidIndex.ts" && c.change === "added"));
    assert.ok(status?.changedPaths?.some(c => c.path === "README.md" && c.change === "modified"));

    // Next refresh picks up AddedMidIndex.ts cleanly and becomes current.
    const second = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(second.graph.nodes.some(n => n.location?.path === "AddedMidIndex.ts"), true);
    assert.equal(service.snapshotLifecycleState("p1")?.freshness, "current");
    assert.equal(indexCalls, 2);

    // Modifying an existing indexed source file mid-index preserves the
    // completed work honestly against beforeManifest (stale, midIndexSourceChanged),
    // and the follow-up refresh converges cleanly to current.
    await writeFile(join(root, "A.ts"), "export function alphaV2() { return 1; }\n");
    injectDuringIndex = async () => {
      await writeFile(join(root, "A.ts"), "export function alphaChangedMidIndex() { return 2; }\n");
    };
    const midEdit = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(midEdit.midIndexSourceChanged, true);
    const staleAfterEdit = service.snapshotLifecycleState("p1");
    assert.equal(staleAfterEdit?.freshness, "stale");
    assert.ok(staleAfterEdit?.changedPaths?.some(c => c.path === "A.ts" && c.change === "modified"));

    const caughtUp = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(caughtUp.midIndexSourceChanged, undefined);
    assert.equal(service.snapshotLifecycleState("p1")?.freshness, "current");
    assert.equal(indexCalls, 4);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("startRefresh preserves mid-index edits, strips mutated fingerprints, and runs bounded automatic catch-up", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-mid-index-catchup-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "Keep.swift"), "func keep() {}\n");
    await writeFile(join(root, "Edit.swift"), "func editV1() {}\n");

    let runs = 0;
    let hook: ((runIndex: number) => Promise<void>) | undefined;
    const provider: CodeIntelligenceProvider = {
      providerId: "sourcekit-lsp",
      languages: ["swift"],
      fidelity: "semantic-call",
      capabilities: { incrementalIndexing: true, impactAnalysis: true, callTrace: true },
      async indexProject(request) {
        runs++;
        if (hook) await hook(runs);
        const editText = await readFile(join(root, "Edit.swift"), "utf8");
        const editName = /func\s+(\w+)/.exec(editText)?.[1] ?? "editUnknown";
        return {
          schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
          projectId: request.projectId,
          rootPath: request.rootPath,
          indexedAt: new Date().toISOString(),
          nodes: [
            {
              id: "code:node:keep",
              kind: "function",
              name: "keep",
              canonicalIdentity: "swift:Keep.swift:keep",
              language: "swift",
              location: { path: "Keep.swift", startLine: 1, startColumn: 6 },
            },
            {
              id: "code:node:edit",
              kind: "function",
              name: editName,
              canonicalIdentity: "swift:Edit.swift:" + editName,
              language: "swift",
              location: { path: "Edit.swift", startLine: 1, startColumn: 6 },
            },
          ],
          relations: [],
          coverage: {
            degraded: false,
            providers: [{
              providerId: "sourcekit-lsp", status: "fresh", fidelity: "semantic-call",
              languages: ["swift"], nodeCount: 2, relationCount: 0,
            }],
            languages: [{
              language: "swift", fileCount: 2,
              semanticEligibleFileCount: 2, semanticIndexedFileCount: 2,
              semanticSymbolFingerprints: {
                "code:node:keep": "fp-keep",
                "code:node:edit": "fp-edit-torn",
              },
              fidelity: "semantic-call", providerIds: ["sourcekit-lsp"], degraded: false,
            }],
          },
        };
      },
    };
    const inventory = new FileSystemCodeFileInventory();
    const service = new CodeMapService(
      new CompositeCodeIntelligenceProvider([provider], inventory),
      undefined,
      undefined,
      undefined,
      {
        store: new FileSystemCodeMapPersistedSnapshotStore(storeDir),
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-catchup",
        rootPathForProject: () => root,
      },
      inventory,
    );

    // 1. Direct refresh strips semanticSymbolFingerprints for the mid-index mutated file only.
    hook = async (run) => {
      if (run === 1) await writeFile(join(root, "Edit.swift"), "func editV2() {}\n");
    };
    const direct = await service.refresh({ projectId: "p-catchup", rootPath: root });
    assert.equal(direct.midIndexSourceChanged, true);
    const swiftCov = direct.graph.coverage?.languages.find((l) => l.language === "swift");
    assert.equal(swiftCov?.semanticSymbolFingerprints?.["code:node:keep"], "fp-keep");
    assert.equal(swiftCov?.semanticSymbolFingerprints?.["code:node:edit"], undefined,
      "mutated file body fingerprint must be stripped so catch-up re-queries cleanly");

    // 2. startRefresh automatically runs catch-up pass and converges to current.
    const waitJob = async () => {
      for (let i = 0; i < 200; i++) {
        const job = service.refreshJob("p-catchup");
        if (job && job.state !== "running") return job;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Refresh job did not finish");
    };
    runs = 0;
    hook = async (run) => {
      if (run === 1) await writeFile(join(root, "Edit.swift"), "func editV3() {}\n");
    };
    service.startRefresh({ projectId: "p-catchup", rootPath: root });
    const job1 = await waitJob();
    assert.equal(job1.state, "succeeded", JSON.stringify(job1.error));
    assert.equal(runs, 2, "must run initial pass + 1 automatic catch-up pass");
    assert.equal(service.snapshotLifecycleState("p-catchup")?.freshness, "current");
    assert.ok(service.getCached("p-catchup")?.graph.nodes.some((n) => n.name === "editV3"));

    // 3. Continuous mid-index edits are bounded (1 initial + 2 catch-ups max) and terminate cleanly.
    runs = 0;
    let editSeq = 10;
    hook = async () => {
      await writeFile(join(root, "Edit.swift"), `func editSeq${++editSeq}() {}\n`);
    };
    await writeFile(join(root, "Edit.swift"), "func editStartContinuous() {}\n");
    service.startRefresh({ projectId: "p-catchup", rootPath: root });
    const job2 = await waitJob();
    assert.equal(job2.state, "succeeded", JSON.stringify(job2.error));
    assert.equal(runs, 3, "must cap at 1 initial + 2 catch-up passes");
    assert.equal(service.snapshotLifecycleState("p-catchup")?.freshness, "stale");

    // 4. Catch-up failure never discards the already-persisted baseline pass.
    runs = 0;
    hook = async (run) => {
      if (run === 1) await writeFile(join(root, "Edit.swift"), "func editBrokenSyntax( {}\n");
      if (run === 2) {
        throw new CodeMapSemanticIndexFailureError("sourcekit-lsp", new Error("Simulated syntax error during catch-up"));
      }
    };
    await writeFile(join(root, "Edit.swift"), "func editGoodBaseline() {}\n");
    service.startRefresh({ projectId: "p-catchup", rootPath: root });
    const job3 = await waitJob();
    assert.equal(job3.state, "succeeded", "baseline pass must remain succeeded even if catch-up fails");
    assert.equal(runs, 2);
    assert.equal(service.snapshotLifecycleState("p-catchup")?.freshness, "stale");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("mixed-language refresh reuses unchanged providers when only docs or another language change", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-lang-reuse-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "README.md"), "v1\n");
    await writeFile(join(root, "app.ts"), "export const a = 1;\n");
    await writeFile(join(root, "App.swift"), "func run() {}\n");

    let tsCalls = 0;
    let swiftCalls = 0;
    const makeProvider = (id: string, lang: string, counter: () => void): CodeIntelligenceProvider => ({
      providerId: id,
      languages: [lang],
      fidelity: "semantic-call",
      capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: true },
      async indexProject(request) {
        counter();
        return {
          schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
          projectId: request.projectId,
          rootPath: request.rootPath,
          indexedAt: new Date().toISOString(),
          nodes: [{
            id: `code:node:${id}-fn`,
            kind: "function",
            name: `${id}Fn`,
            canonicalIdentity: `${id}:fn`,
            language: lang,
            location: { path: lang === "swift" ? "App.swift" : "app.ts", startLine: 1, startColumn: 1 },
          }],
          relations: [],
        };
      },
    });

    const inventory = new FileSystemCodeFileInventory();
    const service = new CodeMapService(
      new CompositeCodeIntelligenceProvider([
        makeProvider("ts-p", "typescript", () => { tsCalls++; }),
        makeProvider("swift-p", "swift", () => { swiftCalls++; }),
      ], inventory),
      undefined,
      undefined,
      undefined,
      {
        store: new FileSystemCodeMapPersistedSnapshotStore(storeDir),
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-reuse",
      },
      inventory,
    );

    const r1 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r1.mode, "full");
    assert.equal(tsCalls, 1);
    assert.equal(swiftCalls, 1);

    // No changes -> cache-hit, 0 provider executions.
    const r2 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r2.mode, "cache-hit");
    assert.equal(tsCalls, 1);
    assert.equal(swiftCalls, 1);

    // Only markdown changed -> incremental, 0 provider executions.
    await writeFile(join(root, "README.md"), "v2 - updated docs\n");
    const r3 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r3.mode, "incremental");
    assert.equal(tsCalls, 1);
    assert.equal(swiftCalls, 1);
    assert.ok(r3.graph.nodes.some(n => n.id === "code:node:swift-p-fn"));

    // Only TypeScript changed -> TS runs, Swift is reused (0 Swift executions).
    await writeFile(join(root, "app.ts"), "export const a = 2;\n");
    const r4 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r4.mode, "incremental");
    assert.equal(tsCalls, 2);
    assert.equal(swiftCalls, 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift file-level incremental indexing expands 1-hop callers, matches full equivalence, and runs inside isolated worker", {
  skip: process.platform === "win32" ? "SourceKit-LSP Xcode fixture requires POSIX" : false, timeout: 25_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-inc-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    const fullStoreDir = join(temp, "full-storage");
    const logPath = join(temp, "lsp.log");
    await mkdir(root, { recursive: true });
    const executable = await createCountingSwiftLspFixture(root, logPath);

    await writeFile(join(root, "A.swift"), "func caller() { mid() }\n");
    await writeFile(join(root, "B.swift"), "func mid() { leaf() }\n");
    await writeFile(join(root, "C.swift"), "func leaf() {}\n");
    await writeFile(join(root, "D.swift"), "func unrelated() {}\n");

    const env = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storeDir,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
    };
    const request = { projectId: "dd606810-bbbb-464b-97d2-7da61880552e", rootPath: root };
    const executor = createIsolatedCodeMapRefreshExecutor(env, { timeoutMs: 20_000 });

    // 1. Initial full refresh in isolated worker
    const first = await executor(request);
    assert.equal(first.mode, "full");
    const log1 = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.deepEqual(log1.sort(), ["doc:A.swift", "doc:B.swift", "doc:C.swift", "doc:D.swift"]);

    // 2. Modify C.swift (leaf -> leafV2) and B.swift calls leafV2; A.swift and D.swift untouched
    await writeFile(logPath, "");
    await writeFile(join(root, "C.swift"), "func leafV2() {}\n");
    const second = await executor(request);
    assert.equal(second.mode, "incremental");
    // C.swift changed and B.swift called C.swift -> only B.swift and C.swift should be queried!
    const log2 = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.deepEqual(log2.sort(), ["doc:B.swift", "doc:C.swift"]);

    // 3. Delete D.swift (no callers) -> incremental with ZERO LSP document queries!
    await writeFile(logPath, "");
    await unlink(join(root, "D.swift"));
    const third = await executor(request);
    assert.equal(third.mode, "incremental");
    const log3 = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.deepEqual(log3, []);

    // 4. Verify exact equivalence between incremental snapshot and fresh full snapshot!
    const rootReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === request.projectId ? { id, rootPath: root, codeMapExcludedPaths: [] } : undefined,
    } as never;
    const incRuntime = createConfiguredCodeMapRuntime(env, rootReader);
    const incGraph = incRuntime.service!.getCached(request.projectId)!.graph;
    const fullRuntime = createConfiguredCodeMapRuntime({
      ...env, QUESTBOARD_CODE_MAP_STORAGE_ROOT: fullStoreDir,
    }, rootReader);
    const fullGraph = (await fullRuntime.service!.refresh(request)).graph;
    assert.deepEqual(normalizedFacts(incGraph), normalizedFacts(fullGraph));
    const incSwift = incGraph.coverage?.languages.find(l => l.language === "swift");
    const fullSwift = fullGraph.coverage?.languages.find(l => l.language === "swift");
    assert.equal(incSwift?.semanticEligibleFileCount, fullSwift?.semanticEligibleFileCount);
    assert.equal(incSwift?.semanticIndexedFileCount, fullSwift?.semanticIndexedFileCount);
    assert.deepEqual(incSwift?.semanticFileGapReasons, fullSwift?.semanticFileGapReasons);

    // 5. Updating .xcodeproj/project.pbxproj or *.xcscheme alone stays incremental (0 Swift LSP queries)!
    await writeFile(logPath, "");
    await mkdir(join(root, "App.xcodeproj", "xcshareddata", "xcschemes"), { recursive: true });
    await writeFile(join(root, "App.xcodeproj", "project.pbxproj"), "// build 752\n");
    await writeFile(join(root, "App.xcodeproj", "xcshareddata", "xcschemes", "App.xcscheme"), "<Scheme/>\n");
    const pbxprojOnly = await executor(request);
    assert.equal(pbxprojOnly.mode, "incremental");
    const logPbx = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.deepEqual(logPbx, []);

    // 6. Modifying buildServer.json still forces a safe full fallback!
    await writeFile(logPath, "");
    await writeFile(join(root, "buildServer.json"), '{"updated":true}');
    const fourth = await executor(request);
    assert.equal(fourth.mode, "full");
    const log4 = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.deepEqual(log4.sort(), ["doc:A.swift", "doc:B.swift", "doc:C.swift"]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift incremental indexing synchronizes index and uses anchor probe to distinguish unbuilt edits from broken index", {
  skip: process.platform === "win32" ? "SourceKit-LSP Xcode fixture requires POSIX" : false, timeout: 25_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-anchor-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    const stateFile = join(temp, "lsp-state.json");
    const syncLog = join(temp, "sync.log");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "buildServer.json"), "{}");
    await writeFile(stateFile, JSON.stringify({ emptyFiles: [] }));
    await writeFile(syncLog, "");
    const executable = join(root, "anchor-swift-lsp");
    await writeFile(executable, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const stateFile = ${JSON.stringify(stateFile)};
const syncLog = ${JSON.stringify(syncLog)};
let buf = Buffer.alloc(0);
function parseFile(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const decls = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^func\s+([A-Za-z_]\w*)\s*\(\)/.exec(lines[i]);
    if (m) decls.push({ name: m[1], line: i, col: 5 });
  }
  return decls;
}
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString())[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString());
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result = null;
    if (msg.method === "initialize") {
      result = {
        capabilities: {
          callHierarchyProvider: true,
          documentSymbolProvider: true,
          experimental: { "workspace/triggerReindex": { version: 1 } },
        },
      };
    } else if (msg.method === "workspace/synchronize") {
      fs.appendFileSync(syncLog, JSON.stringify(msg.params) + "\n");
      result = {};
    } else if (msg.method === "textDocument/documentSymbol") {
      const decls = parseFile(fileURLToPath(msg.params.textDocument.uri));
      result = decls.map(d => {
        const r = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        return { name: d.name + "()", kind: 12, range: r, selectionRange: r };
      });
    } else if (msg.method === "textDocument/prepareCallHierarchy") {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const file = fileURLToPath(msg.params.textDocument.uri);
      const base = path.basename(file);
      if (state.emptyFiles.includes("*") || state.emptyFiles.includes(base)) {
        result = [];
      } else {
        const d = parseFile(file).find(x => x.line === msg.params.position.line);
        const r = d ? { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } } : null;
        result = d ? [{ name: d.name + "()", kind: 12, range: r, selectionRange: r, uri: msg.params.textDocument.uri }] : [];
      }
    } else if (msg.method === "callHierarchy/outgoingCalls") {
      result = [];
    }
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o755 });

    await writeFile(join(root, "Anchor.swift"), "func keepAlive() {}\n");
    await writeFile(join(root, "Edited.swift"), "func oldFn() {}\n");

    const env = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storeDir,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
    };
    const rootReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === "p1" ? { id, rootPath: root, codeMapExcludedPaths: [] } : undefined,
    } as never;
    const service = createConfiguredCodeMapRuntime(env, rootReader).service!;

    // Initial full refresh succeeds and sends workspace/synchronize { index: true }.
    const r1 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r1.mode, "full");
    const syncs = (await readFile(syncLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.ok(syncs.some((line) => JSON.parse(line).index === true), "must synchronize SourceKit index on startup");

    // Edited.swift returns 0 owners (not rebuilt yet), while Anchor.swift is still healthy -> succeeds incrementally!
    await writeFile(stateFile, JSON.stringify({ emptyFiles: ["Edited.swift"] }));
    await writeFile(join(root, "Edited.swift"), "func newUnbuiltFn() {}\n");
    const r2 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r2.mode, "incremental");
    const swift2 = r2.graph.coverage?.languages.find((l) => l.language === "swift");
    assert.equal(swift2?.semanticIndexedFileCount, 1);
    assert.equal(swift2?.semanticUnindexedFileReasons?.["Edited.swift"], "call_hierarchy_unavailable");
    assert.ok(r2.graph.nodes.some((n) => n.name === "keepAlive"));

    // Now simulate a genuinely wiped build index (all files return 0 owners) -> fails closed!
    await writeFile(stateFile, JSON.stringify({ emptyFiles: ["*"] }));
    await writeFile(join(root, "Anchor.swift"), "func keepAliveV2() {}\n");
    await assert.rejects(
      () => service.refresh({ projectId: "p1", rootPath: root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(String(error.cause ?? error.message), /SourceKit-LSP returned no call hierarchy owners/);
        return true;
      },
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift intra-file body-hash reuse skips unchanged shifted functions, matches full index, and recovers SwiftUI var body calls", {
  skip: process.platform === "win32" ? "SourceKit-LSP Xcode fixture requires POSIX" : false, timeout: 25_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-intra-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    const fullStoreDir = join(temp, "full-storage");
    const prepLog = join(temp, "prep.log");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "buildServer.json"), "{}");
    await writeFile(prepLog, "");
    const executable = join(root, "intra-swift-lsp");
    await writeFile(executable, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const prepLog = ${JSON.stringify(prepLog)};
const rootDir = process.cwd();
let buf = Buffer.alloc(0);

function parseFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/);
  const decls = [];
  for (let i = 0; i < lines.length; i++) {
    const fn = /^(\s*)func\s+([A-Za-z_]\w*)\s*\(\)/.exec(lines[i]);
    if (fn) {
      const col = lines[i].indexOf(fn[2], fn[1].length + 4);
      decls.push({ name: fn[2], sig: fn[2] + "()", kind: 12, line: i, col, text: lines[i] });
      continue;
    }
    const body = /^(\s*)var\s+(body)\s*:\s*some\s+View\s*\{/.exec(lines[i]);
    if (body) {
      const col = lines[i].indexOf("body", body[1].length + 3);
      decls.push({ name: "body", sig: "DemoView.body", kind: 7, line: i, col, text: lines[i] });
      continue;
    }
    const stored = /^(\s*)var\s+(count)\s*:\s*Int\s*=/.exec(lines[i]);
    if (stored) {
      const col = lines[i].indexOf("count", stored[1].length + 3);
      decls.push({ name: "count", sig: "DemoView.count", kind: 7, line: i, col, text: lines[i], stored: true });
    }
  }
  return { lines, decls };
}

function allTargets() {
  const map = new Map();
  for (const name of fs.readdirSync(rootDir)) {
    if (!name.endsWith(".swift")) continue;
    const full = path.join(rootDir, name);
    for (const d of parseFile(full).decls) {
      if (d.kind === 12) map.set(d.name, { file: full, uri: pathToFileURL(full).href, ...d });
    }
  }
  return map;
}

process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString())[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString());
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result = null;
    if (msg.method === "initialize") {
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    } else if (msg.method === "textDocument/documentSymbol") {
      const file = fileURLToPath(msg.params.textDocument.uri);
      const { decls } = parseFile(file);
      const structRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } };
      const bodyChildren = decls.filter(d => d.kind === 7).map(d => {
        const r = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        return { name: d.name, kind: 7, range: r, selectionRange: r };
      });
      const fnSyms = decls.filter(d => d.kind === 12).map(d => {
        const r = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        return { name: d.name + "()", kind: 12, range: r, selectionRange: r };
      });
      result = bodyChildren.length
        ? [{ name: "DemoView", kind: 23, range: structRange, selectionRange: structRange, children: [...bodyChildren, ...fnSyms] }]
        : fnSyms;
    } else if (msg.method === "textDocument/prepareCallHierarchy") {
      const file = fileURLToPath(msg.params.textDocument.uri);
      const d = parseFile(file).decls.find(x => x.line === msg.params.position.line);
      if (d) {
        fs.appendFileSync(prepLog, "prep:" + d.name + "\n");
        const r = { start: { line: d.line, character: d.col }, end: { line: d.line, character: d.col + d.name.length } };
        result = [{ name: d.sig, kind: d.kind, range: r, selectionRange: r, uri: msg.params.textDocument.uri }];
      } else {
        result = [];
      }
    } else if (msg.method === "callHierarchy/outgoingCalls") {
      const file = fileURLToPath(msg.params.item.uri);
      const d = parseFile(file).decls.find(x => x.line === msg.params.item.selectionRange.start.line);
      const all = allTargets();
      const outgoing = [];
      if (d) {
        for (const m of d.text.matchAll(/\{\s*([A-Za-z_]\w*)\(\)/g)) {
          const target = all.get(m[1]);
          if (!target) continue;
          const col = d.text.indexOf(m[1] + "()", d.col + d.name.length);
          const toRange = { start: { line: target.line, character: target.col }, end: { line: target.line, character: target.col + target.name.length } };
          outgoing.push({
            to: { name: target.sig, kind: 12, uri: target.uri, range: toRange, selectionRange: toRange },
            fromRanges: [{ start: { line: d.line, character: col }, end: { line: d.line, character: col + target.name.length } }],
          });
        }
      }
      result = outgoing;
    }
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o755 });

    await writeFile(join(root, "Large.swift"), [
      "func alpha() {}",
      "func edited() {}",
      "func beta() { gamma() }",
      "func gamma() {}",
      "func unrelated() { alpha() }",
      "",
    ].join("\n"));
    await writeFile(join(root, "DemoView.swift"), [
      "struct DemoView {",
      "  var count: Int = 0",
      "  var body: some View { renderChild() }",
      "  func renderChild() {}",
      "}",
      "",
    ].join("\n"));

    const env = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storeDir,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
    };
    const rootReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === "p1" ? { id, rootPath: root, codeMapExcludedPaths: [] } : undefined,
    } as never;
    const service = createConfiguredCodeMapRuntime(env, rootReader).service!;

    // 1. Full refresh: recovers SwiftUI var body -> renderChild() and ignores stored var count!
    const r1 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r1.mode, "full");
    const preps1 = (await readFile(prepLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.ok(preps1.includes("prep:body"), "SwiftUI var body must be queried");
    assert.ok(!preps1.includes("prep:count"), "stored var count must not be queried");
    const bodyNode = r1.graph.nodes.find((n) => n.name === "body" && n.location?.path === "DemoView.swift");
    const childNode = r1.graph.nodes.find((n) => n.name === "renderChild");
    assert.ok(bodyNode && childNode);
    assert.ok(r1.graph.relations.some((r) => r.kind === "calls" && r.from === bodyNode.id && r.to === childNode.id));

    // 2. Edit ONLY `edited()` in Large.swift AND insert 3 blank lines above beta/gamma/unrelated!
    await writeFile(prepLog, "");
    await writeFile(join(root, "Large.swift"), [
      "func alpha() {}",
      "func edited() { alpha() }",
      "",
      "",
      "",
      "func beta() { gamma() }",
      "func gamma() {}",
      "func unrelated() { alpha() }",
      "",
    ].join("\n"));
    const r2 = await service.refresh({ projectId: "p1", rootPath: root });
    assert.equal(r2.mode, "incremental");
    const preps2 = (await readFile(prepLog, "utf8")).trim().split("\n").filter(Boolean);
    // Only `edited` changed; alpha, beta, gamma, unrelated must all be reused with 0 prepareCallHierarchy RPCs!
    assert.deepEqual(preps2, ["prep:edited"]);

    // 3. Exact equivalence against a fresh full index (including shifted line numbers and shifted evidence)!
    const fullService = createConfiguredCodeMapRuntime({
      ...env, QUESTBOARD_CODE_MAP_STORAGE_ROOT: fullStoreDir,
    }, rootReader).service!;
    const full = await fullService.refresh({ projectId: "p1", rootPath: root });
    assert.deepEqual(normalizedFacts(r2.graph), normalizedFacts(full.graph));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("SCIP TypeScript incremental short-circuits normalization when artifact SHA-256 is unchanged", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-scip-ts-sha-")));
  try {
    const root = join(temp, "project");
    const storageRoot = join(temp, "storage");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "app.ts"), "export function run() {}\n");
    let artifactBytes = Buffer.from("fake-scip-v1");
    let readCalls = 0;
    const provider = new ScipTypeScriptCodeIntelligenceProvider(
      {
        async run(_exe, args) {
          const outIdx = args.indexOf("--output");
          await writeFile(args[outIdx + 1]!, artifactBytes);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        storageRoot,
        indexReader: {
          async read() {
            readCalls++;
            return {
              documents: [{
                relativePath: "src/app.ts",
                language: "typescript",
                symbols: [{ symbol: "scip-ts npm . . `src/app.ts`/run().", displayName: "run", documentation: [], relationships: [] }],
                occurrences: [{
                  symbol: "scip-ts npm . . `src/app.ts`/run().",
                  symbolRoles: 1,
                  range: { startLine: 0, startCharacter: 16, endLine: 0, endCharacter: 19 },
                  enclosingRange: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 24 },
                }],
              }],
              externalSymbols: [],
            };
          },
        },
        now: () => "2026-12-26T00:00:00.000Z",
      },
    );
    const request = { projectId: "p-ts", rootPath: root };
    const first = await provider.indexProject(request);
    assert.equal(readCalls, 1);

    // Unindexed TS file changed, artifact SHA-256 unchanged -> 0 deserialization/normalization calls!
    const reused = await provider.indexIncremental(request, first, [{ path: "scratch/ignored.ts", kind: "added" }]);
    assert.equal(reused, first);
    assert.equal(readCalls, 1);

    // Artifact SHA-256 changes -> re-reads and normalizes!
    artifactBytes = Buffer.from("fake-scip-v2");
    const updated = await provider.indexIncremental(request, first, [{ path: "src/app.ts", kind: "modified" }]);
    assert.ok(updated && updated !== first);
    assert.equal(readCalls, 2);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("SCIP PHP incremental selects only changed files and 1-hop callers via native bridge indexOnly", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-scip-php-inc-")));
  try {
    const root = join(temp, "project");
    const storageRoot = join(temp, "storage");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor", "bin"), { recursive: true });
    await mkdir(join(root, "vendor", "davidrjenni", "scip-php", "bin"), { recursive: true });
    await mkdir(join(root, "vendor", "davidrjenni", "scip-php", "src", "Composer"), { recursive: true });
    await writeFile(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(join(root, "composer.lock"), "{}");
    await writeFile(join(root, "vendor", "autoload.php"), "<?php\n");
    const localBinName = process.platform === "win32" ? "scip-php.bat" : "scip-php";
    await writeFile(join(root, "vendor", "bin", localBinName),
      process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "vendor", "davidrjenni", "scip-php", "bin", "scip-php"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "vendor", "davidrjenni", "scip-php", "src", "Composer", "Composer.php"), "<?php\n");
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() {}\n");
    await writeFile(join(root, "src", "Caller.php"), "<?php function callLeaf() { leaf(); }\n");
    await writeFile(join(root, "src", "Unrelated.php"), "<?php function other() {}\n");

    const allDocs = {
      "src/Callee.php": {
        relativePath: "src/Callee.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . leaf().", displayName: "leaf", documentation: [], relationships: [] }],
        occurrences: [{
          symbol: "scip-php composer . . leaf().",
          symbolRoles: 1,
          range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 19 },
          enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 24 },
        }],
      },
      "src/Caller.php": {
        relativePath: "src/Caller.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . callLeaf().", displayName: "callLeaf", documentation: [], relationships: [] }],
        occurrences: [
          {
            symbol: "scip-php composer . . callLeaf().",
            symbolRoles: 1,
            range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 23 },
            enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 37 },
          },
          {
            symbol: "scip-php composer . . leaf().",
            symbolRoles: 0,
            range: { startLine: 0, startCharacter: 28, endLine: 0, endCharacter: 32 },
          },
        ],
      },
      "src/Unrelated.php": {
        relativePath: "src/Unrelated.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . other().", displayName: "other", documentation: [], relationships: [] }],
        occurrences: [{
          symbol: "scip-php composer . . other().",
          symbolRoles: 1,
          range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 20 },
          enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 25 },
        }],
      },
    };
    let observedSelection: unknown;
    let nextDocs: (typeof allDocs)[keyof typeof allDocs][] = Object.values(allDocs);
    const provider = new ScipPhpProvider(
      {
        async run(_exe, args) {
          const selectionFile = args[args.length - 1]!;
          observedSelection = JSON.parse(await readFile(selectionFile, "utf8"));
          await writeFile(join(root, "index.scip"), "mock-php-scip");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        storageRoot,
        indexReader: {
          async read() {
            return { documents: nextDocs, externalSymbols: [] };
          },
        },
        now: () => "2026-12-26T00:00:00.000Z",
      },
    );

    const request = { projectId: "p-php", rootPath: root };
    const full = await provider.indexProject(request);
    assert.ok(Array.isArray(observedSelection));
    assert.equal(full.nodes.filter((n) => n.kind === "function" || n.kind === "method").length, 3);

    // Modify Callee.php -> incremental bridge receives indexOnly: ["src/Callee.php", "src/Caller.php"] (NOT Unrelated.php)!
    nextDocs = [allDocs["src/Callee.php"], allDocs["src/Caller.php"]];
    const inc = await provider.indexIncremental(request, full, [{ path: "src/Callee.php", kind: "modified" }]);
    assert.ok(inc);
    assert.deepEqual(observedSelection, {
      paths: ["src/Callee.php", "src/Caller.php", "src/Unrelated.php"],
      indexOnly: ["src/Callee.php", "src/Caller.php"],
    });
    assert.deepEqual(normalizedFacts(inc), normalizedFacts(full));
    const phpCov = inc.coverage?.languages.find((l) => l.language === "php");
    assert.equal(phpCov?.semanticEligibleFileCount, 3);
    assert.equal(phpCov?.semanticIndexedFileCount, 3);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift classifies not_in_build_index vs compiler_index_stale and merges multi-log supplemental compile commands", {
  skip: process.platform === "win32" ? "SourceKit-LSP Xcode fixture requires POSIX" : false, timeout: 25_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-p3-")));
  try {
    const root = join(temp, "project");
    const derived = join(temp, "DerivedData");
    const unitsDir = join(derived, "Index.noindex", "DataStore", "v5", "units");
    const macLogs = join(temp, "MacDerived", "Logs", "Build");
    const macIndex = join(temp, "MacDerived", "Index.noindex", "DataStore");
    const capturedCompilePath = join(temp, "captured-compile.json");
    await mkdir(join(root, "MacHost"), { recursive: true });
    await mkdir(unitsDir, { recursive: true });
    await mkdir(macLogs, { recursive: true });
    await mkdir(macIndex, { recursive: true });

    await writeFile(join(root, "buildServer.json"), JSON.stringify({ build_root: derived }));
    await writeFile(join(root, "Fresh.swift"), "func ok() {}\n");
    await writeFile(join(root, "Stale.swift"), "func staleFn() {}\n");
    await writeFile(join(root, "Unbuilt.swift"), "func unbuiltFn() {}\n");
    await writeFile(join(root, "MacHost", "A.swift"), "func macA() {}\n");
    await writeFile(join(root, "MacHost", "B.swift"), "func macB() {}\n");

    // Set unit mtimes: Fresh unit is newer than Fresh.swift; Stale unit is 60s older than Stale.swift; Unbuilt has no unit.
    const now = new Date();
    const older = new Date(now.getTime() - 60_000);
    const newer = new Date(now.getTime() + 10_000);
    await writeFile(join(unitsDir, "Fresh.o-111AAA"), "u");
    await utimes(join(unitsDir, "Fresh.o-111AAA"), newer, newer);
    await writeFile(join(unitsDir, "Stale.o-222BBB"), "u");
    await utimes(join(unitsDir, "Stale.o-222BBB"), older, older);

    // Two supplemental logs: newer incremental log only has A.swift (-DNEW), older full log has A.swift (-DOLD) and B.swift (-DB).
    const oldLog = join(macLogs, "old.xcactivitylog");
    const newLog = join(macLogs, "new.xcactivitylog");
    await writeFile(oldLog, "old");
    await utimes(oldLog, older, older);
    await writeFile(newLog, "new");
    await utimes(newLog, now, now);

    const parser = join(temp, "mock-xcode-build-server");
    const macA = join(root, "MacHost", "A.swift");
    const macB = join(root, "MacHost", "B.swift");
    await writeFile(parser, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const logFile = path.basename(args[args.indexOf("-l") + 1]);
const outFile = args[args.indexOf("-o") + 1];
const macA = ${JSON.stringify(macA)};
const macB = ${JSON.stringify(macB)};
if (logFile === "new.xcactivitylog") {
  fs.writeFileSync(outFile, JSON.stringify([{ file: macA, flag: "-DNEW" }]));
} else {
  fs.writeFileSync(outFile, JSON.stringify([{ file: macA, flag: "-DOLD" }, { file: macB, flag: "-DB" }]));
}
`, { mode: 0o755 });

    const lsp = join(temp, "p3-swift-lsp");
    await writeFile(lsp, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const capture = ${JSON.stringify(capturedCompilePath)};
if (fs.existsSync(path.join(process.cwd(), ".compile"))) {
  fs.copyFileSync(path.join(process.cwd(), ".compile"), capture);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString())[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString());
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result = null;
    if (msg.method === "initialize") {
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    } else if (msg.method === "textDocument/documentSymbol") {
      const text = fs.readFileSync(fileURLToPath(msg.params.textDocument.uri), "utf8");
      const m = /^func\s+([A-Za-z_]\w*)\(\)/.exec(text);
      const r = m ? { start: { line: 0, character: 5 }, end: { line: 0, character: 5 + m[1].length } } : null;
      result = m ? [{ name: m[1] + "()", kind: 12, range: r, selectionRange: r }] : [];
    } else if (msg.method === "textDocument/prepareCallHierarchy") {
      const file = fileURLToPath(msg.params.textDocument.uri);
      const base = path.basename(file);
      if (base === "Stale.swift" || base === "Unbuilt.swift") {
        result = [];
      } else {
        const text = fs.readFileSync(file, "utf8");
        const m = /^func\s+([A-Za-z_]\w*)\(\)/.exec(text);
        const r = { start: { line: 0, character: 5 }, end: { line: 0, character: 5 + m[1].length } };
        result = [{ name: m[1] + "()", kind: 12, range: r, selectionRange: r, uri: msg.params.textDocument.uri }];
      }
    } else if (msg.method === "callHierarchy/outgoingCalls") {
      result = [];
    }
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o755 });

    const provider = new SourceKitLspProvider({
      executable: lsp,
      buildServerExecutable: parser,
      supplementalBuilds: [{ sourcePrefixes: ["MacHost/"], logsPath: macLogs, indexStorePath: macIndex }],
      inventory: {
        listFiles: async () => [
          { path: "Fresh.swift" },
          { path: "Stale.swift" },
          { path: "Unbuilt.swift" },
          { path: "MacHost/A.swift" },
          { path: "MacHost/B.swift" },
        ],
      },
    });
    const graph = await provider.indexProject({ projectId: "p3-test", rootPath: root });
    const swift = graph.coverage?.languages.find((l) => l.language === "swift");
    assert.equal(swift?.semanticUnindexedFileReasons?.["Stale.swift"], "compiler_index_stale");
    assert.equal(swift?.semanticUnindexedFileReasons?.["Unbuilt.swift"], "not_in_build_index");
    assert.equal(swift?.semanticUnindexedFileReasons?.["Fresh.swift"], undefined);

    const mergedCompile = JSON.parse(await readFile(capturedCompilePath, "utf8")) as Array<{ file: string; flag: string }>;
    assert.equal(mergedCompile.length, 2);
    assert.equal(mergedCompile.find((e) => e.file === macA)?.flag, "-DNEW", "newest log flags must win");
    assert.equal(mergedCompile.find((e) => e.file === macB)?.flag, "-DB", "older log must backfill missing files");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("mixed-language repo without Swift buildServer.json degrades only sourcekit-lsp while Swift-only fails closed", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-mixed-swift-nobsp-")));
  try {
    const mixedRoot = join(temp, "mixed");
    const swiftOnlyRoot = join(temp, "swift-only");
    const storeDir = join(temp, "storage");
    await mkdir(mixedRoot, { recursive: true });
    await mkdir(swiftOnlyRoot, { recursive: true });
    await writeFile(join(mixedRoot, "app.ts"), "export function greet() { return 1; }\n");
    await writeFile(join(mixedRoot, "helper.swift"), "func helper() {}\n");
    await writeFile(join(swiftOnlyRoot, "only.swift"), "func only() {}\n");

    let tsRuns = 0;
    const fakeTs: CodeIntelligenceProvider = {
      providerId: "scip-typescript",
      fidelity: "semantic-call",
      languages: ["typescript", "javascript"],
      capabilities: { incrementalIndexing: true, impactAnalysis: true, callTrace: true },
      async indexProject(request) {
        tsRuns++;
        return {
          schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
          projectId: request.projectId,
          rootPath: request.rootPath,
          indexedAt: new Date().toISOString(),
          nodes: [{
            id: "code:node:ts-greet",
            kind: "function",
            name: "greet",
            canonicalIdentity: "scip-ts:greet",
            language: "typescript",
            location: { path: "app.ts", startLine: 1, startColumn: 1 },
          }],
          relations: [],
        };
      },
    };
    const inventory = new FileSystemCodeFileInventory();
    const composite = new CompositeCodeIntelligenceProvider(
      [fakeTs, new SourceKitLspProvider({ inventory })],
      inventory,
    );
    const store = new FileSystemCodeMapPersistedSnapshotStore(storeDir);
    const service = new CodeMapService(
      composite,
      undefined,
      undefined,
      undefined,
      {
        store,
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-mixed-nobsp",
      },
      inventory,
    );

    const r1 = await service.refresh({ projectId: "mixed", rootPath: mixedRoot });
    assert.equal(r1.mode, "full");
    assert.equal(tsRuns, 1);
    assert.ok(r1.graph.nodes.some((n) => n.name === "greet"), "TS semantic node must be preserved");
    assert.equal(r1.graph.coverage?.providers.find((p) => p.providerId === "scip-typescript")?.status, "fresh");
    assert.equal(r1.graph.coverage?.providers.find((p) => p.providerId === "sourcekit-lsp")?.status, "failed");
    assert.equal(r1.graph.coverage?.degraded, true);

    const revBefore = store.revisionToken("mixed");
    const r2 = await service.refresh({ projectId: "mixed", rootPath: mixedRoot });
    assert.equal(r2.mode, "cache-hit");
    assert.equal(tsRuns, 1, "TS provider must not re-run on unchanged mixed repo");
    assert.equal(store.revisionToken("mixed"), revBefore, "0-write cache-hit must not rewrite snapshot");

    await assert.rejects(
      () => service.refresh({ projectId: "swift-only", rootPath: swiftOnlyRoot }),
      /semantic indexing failed/i,
      "Swift-only repo missing buildServer.json must still fail closed",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift incremental refresh preserves project-wide semanticFunctionDiagnostics totals across untouched files", {
  skip: process.platform === "win32" ? "SourceKit-LSP Xcode fixture requires POSIX" : false, timeout: 25_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-diag-totals-")));
  try {
    const root = join(temp, "project");
    const logPath = join(temp, "lsp.log");
    await mkdir(root, { recursive: true });
    const executable = await createCountingSwiftLspFixture(root, logPath);
    await writeFile(join(root, "A.swift"), "func a1() {}\nfunc a2() {}\n");
    await writeFile(join(root, "B.swift"), "func b1() {}\nfunc b2() {}\nfunc b3() {}\n");
    await writeFile(join(root, "C.swift"), "func c1() {}\n");

    const provider = new SourceKitLspProvider({ executable });
    const full = await provider.indexProject({ projectId: "swift-totals", rootPath: root });
    const fullDiag = full.coverage?.languages.find((l) => l.language === "swift")?.semanticFunctionDiagnostics;
    assert.equal(fullDiag?.attemptedCount, 6);
    assert.equal(fullDiag?.preparedCount, 6);
    assert.equal(fullDiag?.resolvedCount, 6);

    // Modify only C.swift to add one function -> project total becomes 7, not 2.
    await writeFile(join(root, "C.swift"), "func c1() {}\nfunc c2() {}\n");
    const inc = await provider.indexIncremental(
      { projectId: "swift-totals", rootPath: root },
      full,
      [{ path: "C.swift", kind: "modified" }],
    );
    assert.ok(inc, "incremental update must succeed");
    const incDiag = inc.coverage?.languages.find((l) => l.language === "swift")?.semanticFunctionDiagnostics;
    assert.equal(incDiag?.attemptedCount, 7, "attemptedCount must include untouched A.swift and B.swift");
    assert.equal(incDiag?.preparedCount, 7, "preparedCount must include untouched A.swift and B.swift");
    assert.equal(incDiag?.resolvedCount, 7, "resolvedCount must include untouched A.swift and B.swift");

    // Delete A.swift (2 functions) -> project total drops cleanly from 7 to 5.
    await rm(join(root, "A.swift"));
    const afterDelete = await provider.indexIncremental(
      { projectId: "swift-totals", rootPath: root },
      inc,
      [{ path: "A.swift", kind: "deleted" }],
    );
    assert.ok(afterDelete, "incremental delete must succeed");
    const delDiag = afterDelete.coverage?.languages.find((l) => l.language === "swift")?.semanticFunctionDiagnostics;
    assert.equal(delDiag?.attemptedCount, 5);
    assert.equal(delDiag?.preparedCount, 5);
    assert.equal(delDiag?.resolvedCount, 5);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("SCIP PHP external selection wrapper (I1), untouched parse failure (I2), decision observability (I3), and max-files cap (I4)", async () => {
  // Env resolver validation (I1 & I4)
  assert.equal(resolveScipPhpExternalAcceptsSelection({}), false);
  assert.equal(resolveScipPhpExternalAcceptsSelection({ QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION: "0" }), false);
  assert.equal(resolveScipPhpExternalAcceptsSelection({ QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION: "1" }), true);
  assert.throws(() => resolveScipPhpExternalAcceptsSelection({ QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION: "yes" }), RangeError);
  assert.equal(resolveScipPhpIncrementalMaxFiles({}), 50);
  assert.equal(resolveScipPhpIncrementalMaxFiles({ QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES: "250" }), 250);
  assert.throws(() => resolveScipPhpIncrementalMaxFiles({ QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES: "0" }), RangeError);
  assert.throws(() => resolveScipPhpIncrementalMaxFiles({ QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES: "2001" }), RangeError);

  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-php-ext-inc-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    const externalBin = join(temp, process.platform === "win32" ? "scip-php-docker.exe" : "scip-php-docker");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor"), { recursive: true });
    await writeFile(externalBin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(join(root, "composer.lock"), "{}");
    await writeFile(join(root, "vendor", "autoload.php"), "<?php\n");
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() {}\n");
    await writeFile(join(root, "src", "Caller.php"), "<?php function callLeaf() { leaf(); }\n");
    await writeFile(join(root, "src", "Unrelated.php"), "<?php function other() {}\n");
    await writeFile(join(root, "src", "LegacyBroken.php"), "<?php $s = 'a'; echo $s{0};\n");

    const allDocs = {
      "src/Callee.php": {
        relativePath: "src/Callee.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . leaf().", displayName: "leaf", documentation: [], relationships: [] }],
        occurrences: [{
          symbol: "scip-php composer . . leaf().",
          symbolRoles: 1,
          range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 19 },
          enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 24 },
        }],
      },
      "src/Caller.php": {
        relativePath: "src/Caller.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . callLeaf().", displayName: "callLeaf", documentation: [], relationships: [] }],
        occurrences: [
          {
            symbol: "scip-php composer . . callLeaf().",
            symbolRoles: 1,
            range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 23 },
            enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 37 },
          },
          {
            symbol: "scip-php composer . . leaf().",
            symbolRoles: 0,
            range: { startLine: 0, startCharacter: 28, endLine: 0, endCharacter: 32 },
          },
        ],
      },
      "src/Unrelated.php": {
        relativePath: "src/Unrelated.php",
        language: "php",
        symbols: [{ symbol: "scip-php composer . . other().", displayName: "other", documentation: [], relationships: [] }],
        occurrences: [{
          symbol: "scip-php composer . . other().",
          symbolRoles: 1,
          range: { startLine: 0, startCharacter: 15, endLine: 0, endCharacter: 20 },
          enclosingRange: { startLine: 0, startCharacter: 6, endLine: 0, endCharacter: 25 },
        }],
      },
    };

    const calls: Array<{ exe: string; args: readonly string[]; selection?: unknown }> = [];
    let failExternalSelection = false;
    let nextDocs: (typeof allDocs)[keyof typeof allDocs][] = Object.values(allDocs);

    const makeService = (acceptsSelection: boolean, maxFiles = 50) => {
      const provider = new ScipPhpProvider(
        {
          async run(exe, args) {
            let selection: unknown;
            if (args.length === 1) {
              selection = JSON.parse(await readFile(args[0]!, "utf8"));
            }
            calls.push({ exe, args: [...args], selection });
            if (args.length === 1 && failExternalSelection) {
              throw new Error("external wrapper exited with code 1");
            }
            await writeFile(join(root, "index.scip"), "mock-external-php-scip");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        {
          storageRoot: storeDir,
          indexerExecutable: externalBin,
          externalExecutableAcceptsSelection: acceptsSelection,
          incrementalMaxFiles: maxFiles,
          indexReader: {
            async read() {
              return { documents: nextDocs, externalSymbols: [] };
            },
          },
          now: () => "2026-12-27T00:00:00.000Z",
        },
      );
      const inventory = new FileSystemCodeFileInventory();
      return new CodeMapService(
        new CompositeCodeIntelligenceProvider([provider], inventory),
        undefined,
        undefined,
        undefined,
        {
          store: new FileSystemCodeMapPersistedSnapshotStore(storeDir),
          sourceState: new FileSystemCodeMapSourceStateProvider(),
          providerConfigFingerprint: "fp-php-ext-inc",
          rootPathForProject: () => root,
        },
        inventory,
      );
    };

    const runJob = async (svc: CodeMapService, projectId: string) => {
      const logs: string[] = [];
      svc.setRefreshLogSink((event) => writeCodeMapRefreshLog(event, {
        log: (line) => logs.push(line),
        error: (line) => logs.push(line),
      }));
      svc.startRefresh({ projectId, rootPath: root });
      for (let i = 0; i < 200; i++) {
        const job = svc.refreshJob(projectId);
        if (job && job.state !== "running") return { job, logs: logs.map((l) => JSON.parse(l) as Record<string, unknown>) };
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Job did not complete");
    };

    // 1. Without opt-in: status reports external_executable_without_selection; edit declines with reparseFileCount.
    const svcNoOptIn = makeService(false);
    assert.deepEqual(svcNoOptIn.incrementalIndexingStatus("p-ext", root), {
      ready: false,
      reason: "external_executable_without_selection",
    });
    const full1 = await runJob(svcNoOptIn, "p-ext");
    assert.equal(full1.job.state, "succeeded");
    assert.equal(full1.job.mode, "full");
    assert.equal(full1.job.incremental?.reason, "no_baseline");
    assert.equal(calls.at(-1)?.args.length, 0, "full refresh must invoke external wrapper with no arguments");

    // Inject a known untouched scip_php_parse_failed diagnostic into the persisted baseline to verify I2 as well.
    const cached1 = svcNoOptIn.getCached("p-ext");
    assert.ok(cached1);
    const phpLang1 = cached1.graph.coverage?.languages.find((l) => l.language === "php");
    assert.ok(phpLang1);
    phpLang1.degraded = true;
    phpLang1.semanticFileDiagnostics = [
      ...(phpLang1.semanticFileDiagnostics ?? []),
      { path: "src/LegacyBroken.php", reason: "scip_php_parse_failed", line: 1, message: "Legacy brace syntax" },
    ];
    cached1.graph.coverage!.degraded = true;

    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() { return 1; }\n");
    const declined = await svcNoOptIn.refresh({ projectId: "p-ext", rootPath: root });
    assert.equal(declined.mode, "full");
    assert.equal(calls.at(-1)?.args.length, 0);

    // Run via startRefresh on a fresh service instance with opt-in disabled to inspect receipt + JSONL log.
    const svcNoOptIn2 = makeService(false);
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() { return 2; }\n");
    const decJob = await runJob(svcNoOptIn2, "p-ext");
    assert.equal(decJob.job.mode, "full");
    assert.equal(decJob.job.incremental?.reason, "external_executable_without_selection");
    assert.equal(decJob.job.incremental?.changedFileCount, 1);
    assert.equal(decJob.job.incremental?.reparseFileCount, 2);
    assert.equal(decJob.logs.at(-1)?.incremental && (decJob.logs.at(-1)!.incremental as { reason: string }).reason,
      "external_executable_without_selection");

    // 2. With opt-in enabled (I1) AND untouched scip_php_parse_failed (I2): runs incremental!
    const svcOptIn = makeService(true, 50);
    assert.deepEqual(svcOptIn.incrementalIndexingStatus("p-ext", root), {
      ready: true,
      reason: "external_executable_selection_enabled",
    });
    // Mark LegacyBroken.php as scip_php_parse_failed in the cached baseline before editing Callee.php.
    const cachedBeforeInc = svcOptIn.getCached("p-ext");
    assert.ok(cachedBeforeInc);
    const phpBeforeInc = cachedBeforeInc.graph.coverage?.languages.find((l) => l.language === "php")!;
    phpBeforeInc.degraded = true;
    phpBeforeInc.semanticFileDiagnostics = [
      { path: "src/LegacyBroken.php", reason: "scip_php_parse_failed", line: 1, message: "Legacy brace syntax" },
    ];
    cachedBeforeInc.graph.coverage!.degraded = true;

    nextDocs = [allDocs["src/Callee.php"], allDocs["src/Caller.php"]];
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() { return 3; }\n");
    const incRun = await runJob(svcOptIn, "p-ext");
    assert.equal(incRun.job.state, "succeeded");
    assert.equal(incRun.job.mode, "incremental", "external selection wrapper must apply incremental even with untouched parse failure");
    assert.equal(incRun.job.incremental?.applied, true);
    assert.equal(incRun.job.incremental?.reason, "applied");
    assert.equal(incRun.job.incremental?.changedFileCount, 1);
    assert.equal(incRun.job.incremental?.reparseFileCount, 2);
    assert.equal(calls.at(-1)?.args.length, 1, "incremental must pass <files.json> absolute path");
    assert.deepEqual(calls.at(-1)?.selection, {
      paths: ["src/Callee.php", "src/Caller.php", "src/LegacyBroken.php", "src/Unrelated.php"],
      indexOnly: ["src/Callee.php", "src/Caller.php"],
    });
    const phpAfterInc = svcOptIn.getCached("p-ext")?.graph.coverage?.languages.find((l) => l.language === "php");
    assert.equal(phpAfterInc?.degraded, true, "untouched parse failure must remain recorded");
    assert.ok(phpAfterInc?.semanticFileDiagnostics?.some((d) => d.path === "src/LegacyBroken.php" && d.reason === "scip_php_parse_failed"));

    // 3. Reparse cap exceeded (I4): reports reparse_limit_exceeded with exact reparseFileCount & maxReparseFiles.
    const svcLowCap = makeService(true, 1);
    nextDocs = Object.values(allDocs);
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() { return 4; }\n");
    const capJob = await runJob(svcLowCap, "p-ext");
    assert.equal(capJob.job.state, "succeeded");
    assert.equal(capJob.job.mode, "full");
    assert.equal(capJob.job.incremental?.reason, "reparse_limit_exceeded");
    assert.equal(capJob.job.incremental?.reparseFileCount, 2);
    assert.equal(capJob.job.incremental?.maxReparseFiles, 1);

    // 4. External selection failure falls back cleanly to full refresh (I1 fallback guarantee).
    const svcFallback = makeService(true, 50);
    failExternalSelection = true;
    nextDocs = Object.values(allDocs);
    await writeFile(join(root, "src", "Callee.php"), "<?php function leaf() { return 5; }\n");
    const fbJob = await runJob(svcFallback, "p-ext");
    assert.equal(fbJob.job.state, "succeeded", "external wrapper incremental failure must fall back to full index");
    assert.equal(fbJob.job.mode, "full");
    assert.equal(fbJob.job.incremental?.reason, "incremental_indexer_failed");
    assert.equal(fbJob.job.incremental?.reparseFileCount, 2);
    assert.equal(calls.at(-2)?.args.length, 1, "first attempted incremental with selection file");
    assert.equal(calls.at(-1)?.args.length, 0, "then fell back to full index with no arguments");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("J1: PHP incremental resolves untouched project symbols without externalizing them (external wrapper, native bridge, and PHP AST parity)", async () => {
  const pkg = "scip-php composer acme/app deadbeef ";
  const symContract = pkg + "App/Contract#";
  const symContractRun = pkg + "App/Contract#run().";
  const symBase = pkg + "App/BaseService#";
  const symBaseRun = pkg + "App/BaseService#run().";
  const symClassB = pkg + "App/ServiceB#";
  const symHelperB = pkg + "App/ServiceB#helper().";
  const symConstB = pkg + "App/ServiceB#STATUS.";
  const symClassA = pkg + "App/ServiceA#";
  const symRunA = pkg + "App/ServiceA#run().";
  const symVendorExt = "scip-php composer vendor/pkg 1.2.3 Vendor/Lib#extCall().";

  const srcContract = "<?php\nnamespace App;\ninterface Contract {\n  public function run(): void;\n}\n";
  const srcBase = "<?php\nnamespace App;\nclass BaseService {\n  public function run(): void {}\n}\n";
  const srcB = "<?php\nnamespace App;\nclass ServiceB {\n  public const STATUS = 'ok';\n  public function helper(): void {}\n}\n";
  const srcA = "<?php\nnamespace App;\nclass ServiceA extends BaseService implements Contract {\n  public function run(): void {\n    $b = new ServiceB();\n    $b->helper();\n    $s = ServiceB::STATUS;\n    \\Vendor\\Lib::extCall();\n  }\n}\n";

  const docContract = {
    relativePath: "src/Contract.php",
    language: "php",
    symbols: [
      { symbol: symContract, kind: "Interface", displayName: "Contract", documentation: [], relationships: [] },
      { symbol: symContractRun, kind: "Method", displayName: "run", enclosingSymbol: symContract, documentation: [], relationships: [] },
    ],
    occurrences: [
      { symbol: symContract, symbolRoles: 1, range: { startLine: 2, startCharacter: 10, endLine: 2, endCharacter: 18 } },
      { symbol: symContractRun, symbolRoles: 1, range: { startLine: 3, startCharacter: 18, endLine: 3, endCharacter: 21 } },
    ],
  };
  const docBase = {
    relativePath: "src/BaseService.php",
    language: "php",
    symbols: [
      { symbol: symBase, kind: "Class", displayName: "BaseService", documentation: [], relationships: [] },
      { symbol: symBaseRun, kind: "Method", displayName: "run", enclosingSymbol: symBase, documentation: [], relationships: [] },
    ],
    occurrences: [
      { symbol: symBase, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 17 } },
      { symbol: symBaseRun, symbolRoles: 1, range: { startLine: 3, startCharacter: 18, endLine: 3, endCharacter: 21 } },
    ],
  };
  const docB = {
    relativePath: "src/ServiceB.php",
    language: "php",
    symbols: [
      { symbol: symClassB, kind: "Class", displayName: "ServiceB", documentation: [], relationships: [] },
      { symbol: symConstB, kind: "Constant", displayName: "STATUS", enclosingSymbol: symClassB, documentation: [], relationships: [] },
      { symbol: symHelperB, kind: "Method", displayName: "helper", enclosingSymbol: symClassB, documentation: [], relationships: [] },
    ],
    occurrences: [
      { symbol: symClassB, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 14 } },
      { symbol: symConstB, symbolRoles: 1, range: { startLine: 3, startCharacter: 15, endLine: 3, endCharacter: 21 } },
      { symbol: symHelperB, symbolRoles: 1, range: { startLine: 4, startCharacter: 18, endLine: 4, endCharacter: 24 } },
    ],
  };
  const docA = {
    relativePath: "src/ServiceA.php",
    language: "php",
    symbols: [
      {
        symbol: symClassA, kind: "Class", displayName: "ServiceA", documentation: [],
        relationships: [{ symbol: symContract, isReference: true, isImplementation: true, isTypeDefinition: false, isDefinition: false }],
      },
      {
        symbol: symRunA, kind: "Method", displayName: "run", enclosingSymbol: symClassA, documentation: [],
        relationships: [{ symbol: symContractRun, isReference: true, isImplementation: true, isTypeDefinition: false, isDefinition: false }],
      },
    ],
    occurrences: [
      { symbol: symClassA, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 14 } },
      { symbol: symBase, symbolRoles: 0, range: { startLine: 2, startCharacter: 23, endLine: 2, endCharacter: 34 } },
      { symbol: symContract, symbolRoles: 0, range: { startLine: 2, startCharacter: 46, endLine: 2, endCharacter: 54 } },
      {
        symbol: symRunA, symbolRoles: 1,
        range: { startLine: 3, startCharacter: 18, endLine: 3, endCharacter: 21 },
        enclosingRange: { startLine: 3, startCharacter: 2, endLine: 8, endCharacter: 3 },
      },
      { symbol: symClassB, symbolRoles: 0, range: { startLine: 4, startCharacter: 13, endLine: 4, endCharacter: 21 } },
      { symbol: symHelperB, symbolRoles: 0, range: { startLine: 5, startCharacter: 8, endLine: 5, endCharacter: 14 } },
      { symbol: symConstB, symbolRoles: 0, range: { startLine: 6, startCharacter: 19, endLine: 6, endCharacter: 25 } },
      { symbol: symVendorExt, symbolRoles: 0, range: { startLine: 7, startCharacter: 17, endLine: 7, endCharacter: 24 } },
    ],
  };

  // Part 1: Direct normalizeScipGraph parity with PHP AST scopes (extends, implements, overrides, constant reads, calls, external).
  const scopesByFile = new Map<string, readonly ScipPhpLexicalScope[]>([
    ["src/Contract.php", [
      { type: "class", className: "App\\Contract", classKind: "interface", range: [2, 0, 4, 1], nameRange: [2, 10, 2, 18] },
      { type: "method", className: "App\\Contract", name: "run", visibility: "public", isStatic: false, isConcretePublic: false, range: [3, 2, 3, 30], nameRange: [3, 18, 3, 21] },
    ]],
    ["src/BaseService.php", [
      { type: "class", className: "App\\BaseService", classKind: "class", range: [2, 0, 4, 1], nameRange: [2, 6, 2, 17] },
      { type: "method", className: "App\\BaseService", name: "run", visibility: "public", isStatic: false, isConcretePublic: true, range: [3, 2, 3, 32], nameRange: [3, 18, 3, 21] },
    ]],
    ["src/ServiceB.php", [
      {
        type: "class", className: "App\\ServiceB", classKind: "class", range: [2, 0, 5, 1], nameRange: [2, 6, 2, 14],
        constantDefinitions: [{ name: "STATUS", nameRange: [3, 15, 3, 21], kind: "constant" }],
      },
      { type: "method", className: "App\\ServiceB", name: "helper", visibility: "public", isStatic: false, isConcretePublic: true, range: [4, 2, 4, 35], nameRange: [4, 18, 4, 24] },
    ]],
    ["src/ServiceA.php", [
      {
        type: "class", className: "App\\ServiceA", classKind: "class", range: [2, 0, 9, 1], nameRange: [2, 6, 2, 14],
        ancestors: [
          { className: "App\\BaseService", relation: "extends" },
          { className: "App\\Contract", relation: "implements" },
        ],
      },
      {
        type: "method", className: "App\\ServiceA", name: "run", visibility: "public", isStatic: false, isConcretePublic: true,
        range: [3, 2, 8, 3], nameRange: [3, 18, 3, 21],
        calls: [{ className: "App\\ServiceB", name: "helper", nameRange: [5, 8, 5, 14], callStyle: "object", evidenceSource: "native" }],
      },
    ]],
  ]);
  const fullSources = new Map([
    ["src/Contract.php", srcContract], ["src/BaseService.php", srcBase],
    ["src/ServiceB.php", srcB], ["src/ServiceA.php", srcA],
  ]);
  const fullNormalized = normalizeScipGraph({
    projectId: "p-j1", rootPath: "/repo", indexedAt: "2026-12-27T00:00:00.000Z",
    index: { documents: [docContract, docBase, docB, docA], externalSymbols: [] },
    sourceTextByPath: fullSources,
    phpLexicalScopes: scopesByFile,
    providerId: "scip-php",
  });
  const dropA = new Set(["src/ServiceA.php"]);
  const baselineCtx = buildScipBaselineContext(fullNormalized, dropA);
  const deltaNormalized = normalizeScipGraph({
    projectId: "p-j1", rootPath: "/repo", indexedAt: "2026-12-27T00:00:00.000Z",
    index: { documents: [docA], externalSymbols: [] },
    sourceTextByPath: new Map([["src/ServiceA.php", srcA]]),
    phpLexicalScopes: new Map([["src/ServiceA.php", scopesByFile.get("src/ServiceA.php")!]]),
    phpBaselineAncestorScopes: new Map([
      ["src/BaseService.php", scopesByFile.get("src/BaseService.php")!],
      ["src/Contract.php", scopesByFile.get("src/Contract.php")!],
    ]),
    baselineContext: baselineCtx,
    providerId: "scip-php",
  });
  const mergedNodeMap = new Map(fullNormalized.nodes.filter((n) => n.location?.path !== "src/ServiceA.php").map((n) => [n.id, n]));
  for (const n of deltaNormalized.nodes) {
    if (n.location?.path && n.location.path !== "src/ServiceA.php" && mergedNodeMap.has(n.id)) continue;
    mergedNodeMap.set(n.id, n);
  }
  const fullNodePath = new Map(fullNormalized.nodes.filter((n) => n.location?.path).map((n) => [n.id, n.location!.path]));
  const mergedRelMap = new Map(fullNormalized.relations.filter((r) => fullNodePath.get(r.from) !== "src/ServiceA.php").map((r) => [r.id, r]));
  for (const r of deltaNormalized.relations) mergedRelMap.set(r.id, r);

  assert.deepEqual([...mergedNodeMap.keys()].sort(), fullNormalized.nodes.map((n) => n.id).sort(),
    "AST+SCIP incremental node IDs must match full index identically");
  assert.deepEqual([...mergedRelMap.keys()].sort(), fullNormalized.relations.map((r) => r.id).sort(),
    "AST+SCIP incremental relation IDs must match full index identically");
  assert.ok(!deltaNormalized.nodes.some((n) => n.canonicalIdentity.startsWith("scip-external:") && n.canonicalIdentity.includes("ServiceB")),
    "project-defined ServiceB must never become scip-external");
  assert.ok(deltaNormalized.nodes.some((n) => n.canonicalIdentity === `scip-external:${symVendorExt}`),
    "truly external vendor symbol must stay scip-external");
  const helperBNode = fullNormalized.nodes.find((n) => n.name === "helper" && n.location?.path === "src/ServiceB.php")!;
  const runANode = fullNormalized.nodes.find((n) => n.name === "run" && n.location?.path === "src/ServiceA.php")!;
  const constBNode = fullNormalized.nodes.find((n) => n.name === "STATUS" && n.location?.path === "src/ServiceB.php")!;
  const baseRunNode = fullNormalized.nodes.find((n) => n.name === "run" && n.location?.path === "src/BaseService.php")!;
  assert.ok([...mergedRelMap.values()].some((r) => r.from === runANode.id && r.to === helperBNode.id && r.kind === "calls"));
  assert.ok([...mergedRelMap.values()].some((r) => r.from === runANode.id && r.to === constBNode.id && r.kind === "reads"));
  assert.ok([...mergedRelMap.values()].some((r) => r.from === runANode.id && r.to === baseRunNode.id && r.kind === "overrides"));

  // Part 2: End-to-end ScipPhpProvider parity on BOTH external wrapper and project-local native bridge paths!
  for (const mode of ["external", "native"] as const) {
    const temp = await realpath(await mkdtemp(join(tmpdir(), `qb-j1-${mode}-`)));
    try {
      const root = join(temp, "project");
      const storageRoot = join(temp, "storage");
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, "vendor", "bin"), { recursive: true });
      await writeFile(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
      await writeFile(join(root, "composer.lock"), "{}");
      await writeFile(join(root, "vendor", "autoload.php"), "<?php\n");
      await writeFile(join(root, "src", "Contract.php"), srcContract);
      await writeFile(join(root, "src", "BaseService.php"), srcBase);
      await writeFile(join(root, "src", "ServiceB.php"), srcB);
      await writeFile(join(root, "src", "ServiceA.php"), srcA);

      let externalBin: string | undefined;
      if (mode === "external") {
        externalBin = join(temp, process.platform === "win32" ? "scip-php-docker.exe" : "scip-php-docker");
        await writeFile(externalBin, "#!/bin/sh\n", { mode: 0o755 });
      } else {
        await mkdir(join(root, "vendor", "davidrjenni", "scip-php", "bin"), { recursive: true });
        await mkdir(join(root, "vendor", "davidrjenni", "scip-php", "src", "Composer"), { recursive: true });
        const localBinName = process.platform === "win32" ? "scip-php.bat" : "scip-php";
        await writeFile(join(root, "vendor", "bin", localBinName),
          process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(root, "vendor", "davidrjenni", "scip-php", "bin", "scip-php"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(root, "vendor", "davidrjenni", "scip-php", "src", "Composer", "Composer.php"), "<?php\n");
      }

      const docsByPath: Record<string, (typeof docA)> = {
        "src/Contract.php": docContract,
        "src/BaseService.php": docBase,
        "src/ServiceB.php": docB,
        "src/ServiceA.php": docA,
      };
      let emittedIndex: ScipJsonIndex = { documents: Object.values(docsByPath), externalSymbols: [] };
      const provider = new ScipPhpProvider(
        {
          async run(_exe, args) {
            const lastArg = args[args.length - 1];
            if (lastArg && lastArg.endsWith("files.json")) {
              const parsed = JSON.parse(await readFile(lastArg, "utf8")) as { indexOnly?: string[] } | string[];
              const only = Array.isArray(parsed) ? null : (parsed.indexOnly ?? null);
              emittedIndex = {
                documents: only ? only.map((p) => docsByPath[p]!).filter(Boolean) : Object.values(docsByPath),
                externalSymbols: [],
              };
            } else {
              emittedIndex = { documents: Object.values(docsByPath), externalSymbols: [] };
            }
            await writeFile(join(root, "index.scip"), "mock-j1-scip");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        {
          storageRoot,
          ...(externalBin ? { indexerExecutable: externalBin, externalExecutableAcceptsSelection: true } : {}),
          indexReader: { async read() { return emittedIndex; } },
          now: () => "2026-12-27T00:00:00.000Z",
        },
      );

      const req = { projectId: `j1-${mode}`, rootPath: root };
      const full = await provider.indexProject(req);
      // Touch ONLY ServiceA.php (nothing calls ServiceA -> indexOnly === ["src/ServiceA.php"]).
      const inc = await provider.indexIncremental(req, full, [{ path: "src/ServiceA.php", kind: "modified" }]);
      assert.ok(inc, `${mode}: incremental must succeed`);
      assert.equal(inc.nodes.length, full.nodes.length, `${mode}: node count must match full`);
      assert.equal(inc.relations.length, full.relations.length, `${mode}: relation count must match full`);
      assert.deepEqual(inc.nodes.map((n) => n.id).sort(), full.nodes.map((n) => n.id).sort(),
        `${mode}: node ID set must match full`);
      assert.deepEqual(inc.relations.map((r) => r.id).sort(), full.relations.map((r) => r.id).sort(),
        `${mode}: relation ID set must match full`);
      assert.ok(!inc.nodes.some((n) => n.canonicalIdentity.startsWith("scip-external:") && n.canonicalIdentity.includes("ServiceB")),
        `${mode}: ServiceB must not be externalized`);
      assert.ok(inc.nodes.some((n) => n.canonicalIdentity === `scip-external:${symVendorExt}`),
        `${mode}: Vendor external symbol must remain scip-external`);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
});

test("J2: PHP declaration cache validation, pruning, static factory extraction, and ScipPhpProvider fail-closed fallback", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-j2-cache-")));
  try {
    const cachePath = join(temp, "php-declarations.json");
    assert.deepEqual(
      inspectPhpDeclarationCache(cachePath, new Set(["src/B.php"]), new Set(["src/B.php"])),
      { ok: false, reason: "missing_or_invalid" },
    );

    await writeFile(cachePath, "{not-valid-json");
    assert.deepEqual(
      inspectPhpDeclarationCache(cachePath, new Set(["src/B.php"]), new Set(["src/B.php"])),
      { ok: false, reason: "missing_or_invalid" },
    );

    await writeFile(cachePath, JSON.stringify({ schemaVersion: 99, files: {} }));
    assert.deepEqual(
      inspectPhpDeclarationCache(cachePath, new Set(["src/B.php"]), new Set(["src/B.php"])),
      { ok: false, reason: "missing_or_invalid" },
    );

    await writeFile(cachePath, JSON.stringify({
      schemaVersion: PHP_DECLARATION_CACHE_SCHEMA_VERSION,
      files: {
        "src/B.php": {
          c: [{
            k: "app\\serviceb",
            m: [
              ["make", "App\\Row", 0, 0, "App\\Row"],
              ["dup", "App\\Row", 0, 0, "App\\Row"],
              ["dup", "App\\Row", 0, 0, "App\\Row"],
            ],
          }],
        },
        "src/Phantom.php": {},
      },
    }));
    assert.deepEqual(
      inspectPhpDeclarationCache(cachePath, new Set(["src/B.php", "src/Missing.php"]), new Set(["src/B.php", "src/Missing.php"])),
      { ok: false, reason: "incomplete" },
    );
    assert.deepEqual(
      inspectPhpDeclarationCache(cachePath, new Set(["src/B.php"]), new Set(["src/B.php"])),
      { ok: true, stalePaths: ["src/Phantom.php"] },
    );
    assert.deepEqual(
      phpFileStaticReturnContextFromDeclarationCache(cachePath),
      { "app\\serviceb::make": "App\\Row" },
    );
    assert.deepEqual(
      phpFileStaticReturnContextFromDeclarationCache(cachePath, new Set(["src/B.php"])),
      {},
    );

    prunePhpDeclarationCache(cachePath, new Set(["src/Phantom.php"]));
    const pruned = JSON.parse(await readFile(cachePath, "utf8")) as { files: Record<string, unknown> };
    assert.deepEqual(Object.keys(pruned.files), ["src/B.php"]);

    // Verify ScipPhpProvider with graphLoader fails closed BEFORE running external indexer when cache is missing,
    // and passes readPath/writePath/dropPaths + commits staged cache once present.
    const root = join(temp, "project");
    const storageRoot = join(temp, "storage");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor", "bin"), { recursive: true });
    await writeFile(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(join(root, "composer.lock"), "{}");
    await writeFile(join(root, "vendor", "autoload.php"), "<?php\n");
    await writeFile(join(root, "src", "A.php"), "<?php namespace App; class A {}\n");
    await writeFile(join(root, "src", "B.php"), "<?php namespace App; class B {}\n");
    await writeFile(join(root, "src", "Unused.php"), "<?php namespace App; class Unused {}\n");
    const externalBin = join(temp, process.platform === "win32" ? "scip-php-wrapper.exe" : "scip-php-wrapper");
    await writeFile(externalBin, "#!/bin/sh\n", { mode: 0o755 });

    let runnerCalls = 0;
    const loaderCalls: ScipGraphLoadInput[] = [];
    const makeGraph = (paths: readonly string[]): CodeGraphSnapshot => ({
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      projectId: "j2-provider",
      rootPath: root,
      indexedAt: "2026-12-27T00:00:00.000Z",
      nodes: paths.map((p) => {
        const cls = p.slice(4, -4);
        return {
          id: `code:node:${cls}`,
          kind: "class",
          name: cls,
          canonicalIdentity: `scip:php-project:${p}:scip-php composer acme/app App/${cls}#`,
          language: "php",
          location: { path: p, startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
        };
      }),
      relations: [],
      coverage: {
        degraded: false,
        providers: [{
          providerId: "scip-php", status: "fresh", fidelity: "semantic-call",
          languages: ["php"], nodeCount: paths.length, relationCount: 0,
        }],
        languages: [{
          language: "php", fileCount: paths.length,
          semanticEligibleFileCount: paths.length, semanticIndexedFileCount: paths.length,
          fidelity: "semantic-call", providerIds: ["scip-php"], degraded: false,
        }],
      },
    });

    const provider = new ScipPhpProvider(
      {
        async run() {
          runnerCalls++;
          await writeFile(join(root, "index.scip"), "mock-scip");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        storageRoot,
        indexerExecutable: externalBin,
        externalExecutableAcceptsSelection: true,
        graphLoader: {
          async load(input) {
            loaderCalls.push(input);
            const cache = input.phpDeclarationCache;
            if (cache?.writePath) {
              const existing = cache.readPath && existsSync(cache.readPath)
                ? (JSON.parse(await readFile(cache.readPath, "utf8")) as { files: Record<string, unknown> }).files
                : {};
              for (const drop of cache.dropPaths ?? []) delete existing[drop];
              for (const p of input.discoveredPhpPaths ?? []) existing[p] = {};
              await writeFile(cache.writePath, JSON.stringify({
                schemaVersion: PHP_DECLARATION_CACHE_SCHEMA_VERSION,
                files: existing,
              }));
            }
            return makeGraph(input.discoveredPhpPaths ?? []);
          },
        },
        now: () => "2026-12-27T00:00:00.000Z",
      },
    );

    const req = { projectId: "j2-provider", rootPath: root };
    const baseline = await provider.indexProject(req);
    const outDir = indexDirectory(storageRoot, req);
    const persistedCache = join(outDir, "php-declarations.json");
    assert.equal(existsSync(persistedCache), true, "full index must commit php-declarations.json");
    assert.equal(loaderCalls.length, 1);
    assert.ok(loaderCalls[0]!.phpDeclarationCache?.writePath?.endsWith(".tmp"));
    assert.equal(existsSync(loaderCalls[0]!.phpDeclarationCache!.writePath!), false, "staged cache temp file must be moved/cleaned");

    // Simulate upgrade from 04ab1d4 where php-declarations.json does not exist yet:
    await unlink(persistedCache);
    runnerCalls = 0;
    const observerMissing = createCodeMapIndexObserver();
    const declined = await observerMissing.run(() =>
      provider.indexIncremental(req, baseline, [{ path: "src/A.php", kind: "modified" }]));
    assert.equal(declined, null, "missing declaration cache must decline incremental and trigger full rebuild");
    assert.equal(runnerCalls, 0, "must decline BEFORE invoking the external SCIP PHP indexer");
    assert.equal(observerMissing.snapshot().incremental?.reason, "declaration_cache_missing");

    // Re-run full index to restore cache, then run incremental on src/A.php:
    const rebuilt = await provider.indexProject(req);
    runnerCalls = 0;
    const inc = await provider.indexIncremental(req, rebuilt, [{ path: "src/A.php", kind: "modified" }]);
    assert.ok(inc, "incremental must succeed when php-declarations.json covers untouched baseline files");
    assert.equal(runnerCalls, 1);
    const incLoaderCall = loaderCalls.at(-1)!;
    assert.equal(incLoaderCall.phpDeclarationCache?.readPath, persistedCache);
    assert.ok(incLoaderCall.phpDeclarationCache?.writePath?.endsWith(".tmp"));
    assert.deepEqual(incLoaderCall.phpDeclarationCache?.dropPaths, ["src/A.php"]);
    assert.equal(existsSync(incLoaderCall.phpDeclarationCache!.writePath!), false);

    // Pure deletion of an unused file prunes php-declarations.json without invoking the indexer:
    await unlink(join(root, "src", "Unused.php"));
    runnerCalls = 0;
    const afterDelete = await provider.indexIncremental(req, inc, [{ path: "src/Unused.php", kind: "deleted" }]);
    assert.ok(afterDelete);
    assert.equal(runnerCalls, 0);
    const cacheAfterDelete = JSON.parse(await readFile(persistedCache, "utf8")) as { files: Record<string, unknown> };
    assert.equal(Object.hasOwn(cacheAfterDelete.files, "src/Unused.php"), false);
    assert.equal(Object.hasOwn(cacheAfterDelete.files, "src/B.php"), true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("J2: PHP AST script declaration cache preserves all 5 cross-file return-type patterns identically to full index (PHP CLI)", async (t) => {
  const phpExecutable = process.env.QUESTBOARD_PHP_EXECUTABLE?.trim() || "php";
  if (spawnSync(phpExecutable, ["-v"], { stdio: "ignore" }).status !== 0) {
    t.skip("php CLI is not available in PATH");
    return;
  }
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-j2-php-cli-")));
  try {
    const root = join(temp, "project");
    const cachePath = join(temp, "php-declarations.json");
    const stagedPath = join(temp, "php-declarations.inc.tmp");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor"), { recursive: true });

    const srcRow = [
      "<?php",
      "namespace App;",
      "class Row {",
      "  public string $label = '';",
      "}",
      "",
    ].join("\n");
    const srcBuilder = [
      "<?php",
      "namespace App;",
      "class Builder {",
      "  public function setA(int $x): static { return $this; }",
      "  public function setB(int $y): static { return $this; }",
      "  public function setC(int $z): static { return $this; }",
      "}",
      "",
    ].join("\n");
    const srcServiceB = [
      "<?php",
      "namespace App;",
      "class ServiceB {",
      "  public static function fetchRow(): Row { return new Row(); }",
      "  /** @return Row[] */",
      "  public static function fetchRows(): array { return []; }",
      "  public static function getInstance(): self { return new self(); }",
      "  public function ping(): void {}",
      "}",
      "",
    ].join("\n");
    const srcServiceA = [
      "<?php",
      "namespace App;",
      "class ServiceA {",
      "  public function handle(): void {",
      "    $a = ServiceB::fetchRow();",
      "    $x = $a->label;",
      "    $r = ServiceB::fetchRow();",
      "    $r->label = 'v';",
      "    foreach (ServiceB::fetchRows() as $row) {",
      "      $y = $row->label;",
      "    }",
      "    $obj = new Builder();",
      "    $obj->setA(1)->setB(2)->setC(3);",
      "    ServiceB::getInstance()->ping();",
      "  }",
      "}",
      "",
    ].join("\n");

    await writeFile(join(root, "src", "Row.php"), srcRow);
    await writeFile(join(root, "src", "Builder.php"), srcBuilder);
    await writeFile(join(root, "src", "ServiceB.php"), srcServiceB);
    await writeFile(join(root, "src", "ServiceA.php"), srcServiceA);

    // Lightweight PhpParser 5 AST stub for this 4-file fixture so scripts/questboard-php-scip-lexical-scopes.php
    // executes its real Pass 1 declaration cache + Pass 2 type inference under real PHP in CI without Composer.
    const stubAutoload = String.raw`<?php
namespace PhpParser {
    class Error extends \RuntimeException {
        public function getStartLine(): int { return 1; }
        public function getRawMessage(): string { return $this->getMessage(); }
    }
    class Comment {
        public function __construct(private string $text, private int $startPos = 0) {}
        public function getText(): string { return $this->text; }
        public function getStartFilePos(): int { return $this->startPos; }
    }
    class Node {
        public array $attrs = [];
        public ?Comment $doc = null;
        public function __construct(int $startPos = 0, int $endPos = 0, int $startLine = 1, int $endLine = 1, ?Comment $doc = null) {
            $this->attrs = ['startFilePos' => $startPos, 'endFilePos' => $endPos, 'startLine' => $startLine, 'endLine' => $endLine];
            $this->doc = $doc;
        }
        public function getStartFilePos(): int { return $this->attrs['startFilePos']; }
        public function getEndFilePos(): int { return $this->attrs['endFilePos']; }
        public function getStartLine(): int { return $this->attrs['startLine']; }
        public function getEndLine(): int { return $this->attrs['endLine']; }
        public function getDocComment(): ?Comment { return $this->doc; }
        public function getComments(): array { return $this->doc ? [$this->doc] : []; }
        public function getAttribute(string $k, mixed $d = null): mixed { return $this->attrs[$k] ?? $d; }
        public function getSubNodeNames(): array { return []; }
    }
    interface FunctionLike {
        public function getParams(): array;
        public function getStmts(): ?array;
    }
    class NodeTraverser {
        private array $visitors = [];
        public function addVisitor(object $v): void { $this->visitors[] = $v; }
        public function traverse(array $nodes): array {
            foreach ($this->visitors as $v) $this->walk($nodes, $v);
            return $nodes;
        }
        private function walk(mixed $node, object $v): void {
            if (is_array($node)) { foreach ($node as $n) $this->walk($n, $v); return; }
            if (!$node instanceof Node) return;
            if (method_exists($v, 'enterNode')) $v->enterNode($node);
            foreach ($node->getSubNodeNames() as $name) $this->walk($node->$name, $v);
            if (method_exists($v, 'leaveNode')) $v->leaveNode($node);
        }
    }
    class NodeFinder {
        public function find(array $nodes, callable $pred): array {
            $out = [];
            $walk = function(mixed $n) use (&$walk, &$out, $pred): void {
                if (is_array($n)) { foreach ($n as $x) $walk($x); return; }
                if (!$n instanceof Node) return;
                if ($pred($n)) $out[] = $n;
                foreach ($n->getSubNodeNames() as $f) $walk($n->$f);
            };
            $walk($nodes);
            return $out;
        }
        public function findFirst(array $nodes, callable $pred): ?Node {
            $all = $this->find($nodes, $pred);
            return $all[0] ?? null;
        }
    }
    class NodeVisitorAbstract {
        public function enterNode(Node $node): ?int { return null; }
        public function leaveNode(Node $node): ?int { return null; }
    }
    interface Parser { public function parse(string $code): ?array; }
    class ParserFactory {
        public function createForNewestSupportedVersion(): Parser {
            return new FixtureParser();
        }
    }
}
namespace PhpParser\NodeVisitor {
    class NameResolver extends \PhpParser\NodeVisitorAbstract {}
}
namespace PhpParser\Node {
    use PhpParser\Node;
    class Identifier extends Node {
        public function __construct(public string $name, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
        public function toString(): string { return $this->name; }
    }
    class Name extends Node {
        public function __construct(public string $name, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
        public function toString(): string { return $this->name; }
        public function getLast(): string { $p = explode('\\', $this->name); return end($p); }
    }
    class NullableType extends Node {
        public function __construct(public Node $type) { parent::__construct(); }
    }
    class UnionType extends Node { public array $types = []; }
    class Param extends Node {
        public function __construct(public Expr\Variable $var, public ?Node $type = null, public bool $byRef = false) { parent::__construct(); }
    }
    class Arg extends Node {
        public ?Identifier $name = null;
        public function __construct(public Node $value) { parent::__construct(); }
        public function getSubNodeNames(): array { return ['value']; }
    }
    class ClosureUse extends Node { public bool $byRef = false; public Expr\Variable $var; }
    class Expr extends Node {}
    class Stmt extends Node {}
    class Scalar extends Expr {}
    class PropertyItem extends Node {
        public ?Expr $default = null;
        public function __construct(public Identifier $name) { parent::__construct(); }
    }
}
namespace PhpParser\Node\Name {
    class FullyQualified extends \PhpParser\Node\Name {}
}
namespace PhpParser\Node\Scalar {
    class Int_ extends \PhpParser\Node\Scalar {}
    class String_ extends \PhpParser\Node\Scalar {}
}
namespace PhpParser\Node\Expr {
    use PhpParser\Node;
    use PhpParser\Node\Expr;
    use PhpParser\Node\Identifier;
    class CallLike extends Expr {
        public array $args = [];
        public function isFirstClassCallable(): bool { return false; }
    }
    class Variable extends Expr {
        public function __construct(public string $name) { parent::__construct(); }
    }
    class New_ extends CallLike {
        public function __construct(public Node $class, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
    }
    class Clone_ extends Expr { public Expr $expr; }
    class Assign extends Expr {
        public function __construct(public Expr $var, public Expr $expr) { parent::__construct(); }
        public function getSubNodeNames(): array { return ['var', 'expr']; }
    }
    class AssignOp extends Expr { public Expr $var; public Expr $expr; }
    class AssignRef extends Expr { public Expr $var; public Expr $expr; }
    class Array_ extends Expr { public array $items = []; }
    class ArrayDimFetch extends Expr { public Expr $var; public ?Expr $dim = null; }
    class PropertyFetch extends Expr {
        public function __construct(public Expr $var, public Identifier $name, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
        public function getSubNodeNames(): array { return ['var', 'name']; }
    }
    class NullsafePropertyFetch extends PropertyFetch {}
    class StaticCall extends CallLike {
        public function __construct(public Node $class, public Identifier $name, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
        public function getSubNodeNames(): array { return ['class', 'name']; }
    }
    class MethodCall extends CallLike {
        public function __construct(public Expr $var, public Identifier $name, int $sp = 0, int $ep = 0, int $sl = 1, int $el = 1) {
            parent::__construct($sp, $ep, $sl, $el);
        }
        public function getSubNodeNames(): array { return ['var', 'name']; }
    }
    class NullsafeMethodCall extends MethodCall {}
    class FuncCall extends CallLike { public Node $name; }
    class ClassConstFetch extends Expr { public Node $class; public Identifier $name; }
    class ConstFetch extends Expr { public Node $name; }
    class BooleanNot extends Expr { public Expr $expr; }
    class Instanceof_ extends Expr { public Expr $expr; public Node $class; }
    class Ternary extends Expr { public Expr $cond; public ?Expr $if = null; public Expr $else; }
    class Throw_ extends Expr {}
    class Exit_ extends Expr {}
    class Include_ extends Expr {}
    class Eval_ extends Expr {}
    class Closure extends Expr implements \PhpParser\FunctionLike {
        public array $uses = [];
        public function getParams(): array { return []; }
        public function getStmts(): ?array { return []; }
    }
    class ArrowFunction extends Expr implements \PhpParser\FunctionLike {
        public Expr $expr;
        public function getParams(): array { return []; }
        public function getStmts(): ?array { return null; }
    }
}
namespace PhpParser\Node\Expr\BinaryOp {
    class Coalesce extends \PhpParser\Node\Expr { public \PhpParser\Node\Expr $left; public \PhpParser\Node\Expr $right; }
    class Identical extends \PhpParser\Node\Expr { public \PhpParser\Node\Expr $left; public \PhpParser\Node\Expr $right; }
}
namespace PhpParser\Node\Stmt {
    use PhpParser\Comment;
    use PhpParser\Node;
    use PhpParser\Node\Expr;
    use PhpParser\Node\Identifier;
    use PhpParser\Node\Name;
    use PhpParser\Node\Stmt;
    class Namespace_ extends Stmt {
        public function __construct(public ?Name $name, public array $stmts) { parent::__construct(); }
        public function getSubNodeNames(): array { return ['stmts']; }
    }
    class Use_ extends Stmt { const TYPE_NORMAL = 1; public int $type = 1; public array $uses = []; }
    class GroupUse extends Stmt {}
    class Const_ extends Stmt {}
    class ClassLike extends Stmt {
        public ?Name $namespacedName = null;
        public array $stmts = [];
        public ?Identifier $name = null;
        public function getMethods(): array {
            return array_values(array_filter($this->stmts, static fn($s) => $s instanceof ClassMethod));
        }
        public function getSubNodeNames(): array { return ['stmts']; }
    }
    class Class_ extends ClassLike {
        public ?Name $extends = null;
        public array $implements = [];
        public function __construct(Identifier $name, Name $fqn, array $stmts, int $sp, int $ep, int $sl, int $el) {
            parent::__construct($sp, $ep, $sl, $el);
            $this->name = $name; $this->namespacedName = $fqn; $this->stmts = $stmts;
        }
    }
    class Interface_ extends ClassLike { public array $extends = []; }
    class Trait_ extends ClassLike {}
    class Enum_ extends ClassLike { public array $implements = []; }
    class TraitUse extends Stmt { public array $traits = []; }
    class Property extends Stmt {
        public function __construct(public array $props, public ?Node $type = null, private bool $static = false, ?Comment $doc = null) {
            parent::__construct(0, 0, 1, 1, $doc);
        }
        public function isStatic(): bool { return $this->static; }
    }
    class ClassConst extends Stmt { public array $consts = []; }
    class EnumCase extends Stmt { public Identifier $name; public ?Expr $expr = null; }
    class ClassMethod extends Stmt implements \PhpParser\FunctionLike {
        public function __construct(
            public Identifier $name,
            public ?Node $returnType,
            public array $stmts,
            private bool $static,
            int $sp, int $ep, int $sl, int $el,
            ?Comment $doc = null,
        ) {
            parent::__construct($sp, $ep, $sl, $el, $doc);
        }
        public function getParams(): array { return []; }
        public function getStmts(): ?array { return $this->stmts; }
        public function isStatic(): bool { return $this->static; }
        public function isPublic(): bool { return true; }
        public function isPrivate(): bool { return false; }
        public function isProtected(): bool { return false; }
        public function isAbstract(): bool { return false; }
    }
    class Function_ extends Stmt implements \PhpParser\FunctionLike {
        public ?Name $namespacedName = null;
        public Identifier $name;
        public function getParams(): array { return []; }
        public function getStmts(): ?array { return []; }
    }
    class Expression extends Stmt {
        public function __construct(public Expr $expr) { parent::__construct(); }
        public function getSubNodeNames(): array { return ['expr']; }
    }
    class Foreach_ extends Stmt {
        public bool $byRef = false;
        public ?Expr $keyVar = null;
        public function __construct(public Expr $expr, public Expr $valueVar, public array $stmts) { parent::__construct(); }
        public function getSubNodeNames(): array { return ['expr', 'valueVar', 'stmts']; }
    }
    class If_ extends Stmt { public Expr $cond; public array $stmts = []; public array $elseifs = []; public ?Stmt $else = null; }
    class For_ extends Stmt {}
    class While_ extends Stmt {}
    class Do_ extends Stmt {}
    class Switch_ extends Stmt { public Expr $cond; public array $cases = []; }
    class TryCatch extends Stmt { public array $stmts = []; public array $catches = []; public ?Stmt $finally = null; }
    class Return_ extends Stmt {}
    class Continue_ extends Stmt { public ?Node $num = null; }
    class Break_ extends Stmt { public ?Node $num = null; }
    class Unset_ extends Stmt { public array $vars = []; }
    class Global_ extends Stmt {}
    class Nop extends Stmt {}
}
namespace PhpParser {
    use PhpParser\Node\Expr;
    use PhpParser\Node\Identifier;
    use PhpParser\Node\Name;
    use PhpParser\Node\PropertyItem;
    use PhpParser\Node\Stmt;

    class FixtureParser implements Parser {
        private function tok(string $code, string $needle, int $occurrence = 1): array {
            $pos = -1;
            for ($i = 0; $i < $occurrence; $i++) {
                $pos = strpos($code, $needle, $pos + 1);
                if ($pos === false) throw new \RuntimeException("Token not found: $needle #$occurrence");
            }
            $line = substr_count(substr($code, 0, $pos), "\n") + 1;
            $endPos = $pos + strlen($needle) - 1;
            $endLine = substr_count(substr($code, 0, $endPos), "\n") + 1;
            return [$pos, $endPos, $line, $endLine];
        }
        private function id(string $code, string $name, int $occ = 1): Identifier {
            [$sp, $ep, $sl, $el] = $this->tok($code, $name, $occ);
            return new Identifier($name, $sp, $ep, $sl, $el);
        }
        public function parse(string $code): ?array {
            $len = strlen($code);
            $lastLine = substr_count($code, "\n") + 1;
            if (str_contains($code, 'class Row')) {
                [$csp, , $csl] = $this->tok($code, 'class Row');
                $propId = $this->id($code, 'label');
                $cls = new Stmt\Class_($this->id($code, 'Row'), new Name('App\\Row'), [
                    new Stmt\Property([new PropertyItem($propId)], new Identifier('string')),
                ], $csp, $len - 2, $csl, $lastLine - 1);
                return [new Stmt\Namespace_(new Name('App'), [$cls])];
            }
            if (str_contains($code, 'class Builder')) {
                [$csp, , $csl] = $this->tok($code, 'class Builder');
                $methods = [];
                foreach (['setA', 'setB', 'setC'] as $m) {
                    [$msp, , $msl] = $this->tok($code, "public function $m");
                    [$mep, , $mel] = $this->tok($code, "return \$this; }", count($methods) + 1);
                    $methods[] = new Stmt\ClassMethod(
                        $this->id($code, $m), new Name('static'), [], false,
                        $msp, $mep + strlen('return $this; }') - 1, $msl, $mel,
                    );
                }
                $cls = new Stmt\Class_($this->id($code, 'Builder'), new Name('App\\Builder'), $methods, $csp, $len - 2, $csl, $lastLine - 1);
                return [new Stmt\Namespace_(new Name('App'), [$cls])];
            }
            if (str_contains($code, 'class ServiceB')) {
                [$csp, , $csl] = $this->tok($code, 'class ServiceB');
                [$m1sp, , $m1sl] = $this->tok($code, 'public static function fetchRow');
                [$m1ep, , $m1el] = $this->tok($code, 'return new Row(); }');
                [$m2sp, , $m2sl] = $this->tok($code, 'public static function fetchRows');
                [$m2ep, , $m2el] = $this->tok($code, 'return []; }');
                [$m3sp, , $m3sl] = $this->tok($code, 'public static function getInstance');
                [$m3ep, , $m3el] = $this->tok($code, 'return new self(); }');
                [$m4sp, , $m4sl] = $this->tok($code, 'public function ping');
                [$m4ep, , $m4el] = $this->tok($code, 'ping(): void {}');
                $m1 = new Stmt\ClassMethod($this->id($code, 'fetchRow'), new Name('App\\Row'), [], true, $m1sp, $m1ep + 18, $m1sl, $m1el);
                $m2 = new Stmt\ClassMethod($this->id($code, 'fetchRows'), new Identifier('array'), [], true, $m2sp, $m2ep + 11, $m2sl, $m2el, new Comment('/** @return Row[] */'));
                $m3 = new Stmt\ClassMethod($this->id($code, 'getInstance'), new Name('self'), [], true, $m3sp, $m3ep + 19, $m3sl, $m3el);
                $m4 = new Stmt\ClassMethod($this->id($code, 'ping'), new Identifier('void'), [], false, $m4sp, $m4ep + 14, $m4sl, $m4el);
                $cls = new Stmt\Class_($this->id($code, 'ServiceB'), new Name('App\\ServiceB'), [$m1, $m2, $m3, $m4], $csp, $len - 2, $csl, $lastLine - 1);
                return [new Stmt\Namespace_(new Name('App'), [$cls])];
            }
            if (str_contains($code, 'class ServiceA')) {
                [$csp, , $csl] = $this->tok($code, 'class ServiceA');
                [$msp, , $msl] = $this->tok($code, 'public function handle');
                $closing = strrpos($code, "  }");
                $mel = substr_count(substr($code, 0, $closing), "\n") + 1;
                $s1 = new Stmt\Expression(new Expr\Assign(
                    new Expr\Variable('a'),
                    new Expr\StaticCall(new Name('App\\ServiceB'), $this->id($code, 'fetchRow', 1)),
                ));
                $s2 = new Stmt\Expression(new Expr\Assign(
                    new Expr\Variable('x'),
                    new Expr\PropertyFetch(new Expr\Variable('a'), $this->id($code, 'label', 1)),
                ));
                $s3 = new Stmt\Expression(new Expr\Assign(
                    new Expr\Variable('r'),
                    new Expr\StaticCall(new Name('App\\ServiceB'), $this->id($code, 'fetchRow', 2)),
                ));
                $s4 = new Stmt\Expression(new Expr\Assign(
                    new Expr\PropertyFetch(new Expr\Variable('r'), $this->id($code, 'label', 2)),
                    new Node\Scalar\String_(),
                ));
                $s5 = new Stmt\Foreach_(
                    new Expr\StaticCall(new Name('App\\ServiceB'), $this->id($code, 'fetchRows', 1)),
                    new Expr\Variable('row'),
                    [new Stmt\Expression(new Expr\Assign(
                        new Expr\Variable('y'),
                        new Expr\PropertyFetch(new Expr\Variable('row'), $this->id($code, 'label', 3)),
                    ))],
                );
                $s6 = new Stmt\Expression(new Expr\Assign(
                    new Expr\Variable('obj'),
                    new Expr\New_(new Name('App\\Builder')),
                ));
                $callA = new Expr\MethodCall(new Expr\Variable('obj'), $this->id($code, 'setA'));
                $callB = new Expr\MethodCall($callA, $this->id($code, 'setB'));
                $callC = new Expr\MethodCall($callB, $this->id($code, 'setC'));
                $s7 = new Stmt\Expression($callC);
                $s8 = new Stmt\Expression(new Expr\MethodCall(
                    new Expr\StaticCall(new Name('App\\ServiceB'), $this->id($code, 'getInstance')),
                    $this->id($code, 'ping'),
                ));
                $handle = new Stmt\ClassMethod(
                    $this->id($code, 'handle'), new Identifier('void'),
                    [$s1, $s2, $s3, $s4, $s5, $s6, $s7, $s8],
                    false, $msp, $closing + 2, $msl, $mel,
                );
                $cls = new Stmt\Class_($this->id($code, 'ServiceA'), new Name('App\\ServiceA'), [$handle], $csp, $len - 2, $csl, $lastLine - 1);
                return [new Stmt\Namespace_(new Name('App'), [$cls])];
            }
            return [];
        }
    }
}
`;
    await writeFile(join(root, "vendor", "autoload.php"), stubAutoload);

    const allPaths = ["src/Row.php", "src/Builder.php", "src/ServiceB.php", "src/ServiceA.php"];
    const fullScopes = await extractPhpLexicalScopes(root, allPaths, {
      phpExecutable,
      declarationCache: { writePath: cachePath },
    });
    assert.equal(existsSync(cachePath), true, "PHP script must write declaration cache on full pass");

    // Control assertion: without declarationCache, reparsing only ServiceA loses cross-file return-type inference.
    const withoutCache = await extractPhpLexicalScopes(root, ["src/ServiceA.php"], { phpExecutable });
    const handleWithoutCache = withoutCache.get("src/ServiceA.php")!.find((s) => s.type === "method" && s.name === "handle")!;
    assert.equal((handleWithoutCache.propertyAccesses ?? []).length, 0,
      "control: without declaration cache, cross-file static/docblock return property accesses are lost");
    assert.ok(!(handleWithoutCache.calls ?? []).some((c) => c.name === "setB" || c.name === "setC" || c.name === "ping"),
      "control: without declaration cache, chained calls on cross-file return types are lost");

    // Incremental pass 1: reparse ONLY ServiceA.php, reading untouched declarations from php-declarations.json!
    const incScopes = await extractPhpLexicalScopes(root, ["src/ServiceA.php"], {
      phpExecutable,
      declarationCache: {
        readPath: cachePath,
        writePath: stagedPath,
        dropPaths: ["src/ServiceA.php"],
      },
    });
    assert.equal(existsSync(stagedPath), true, "PHP script must write updated declaration cache on incremental pass");
    assert.deepEqual(
      incScopes.get("src/ServiceA.php"),
      fullScopes.get("src/ServiceA.php"),
      "Incremental PHP AST scopes for ServiceA must be 100% identical to full index scopes",
    );

    // Incremental pass 2 (multi-file): reparse ServiceB + caller ServiceA while Row & Builder stay cached!
    const stagedMultiPath = join(temp, "php-declarations.multi.tmp");
    const incMultiScopes = await extractPhpLexicalScopes(root, ["src/ServiceA.php", "src/ServiceB.php"], {
      phpExecutable,
      declarationCache: {
        readPath: stagedPath,
        writePath: stagedMultiPath,
        dropPaths: ["src/ServiceA.php", "src/ServiceB.php"],
      },
    });
    assert.equal(existsSync(stagedMultiPath), true);
    assert.deepEqual(incMultiScopes.get("src/ServiceA.php"), fullScopes.get("src/ServiceA.php"),
      "Multi-file incremental PHP AST scopes for ServiceA must match full index identically");
    assert.deepEqual(incMultiScopes.get("src/ServiceB.php"), fullScopes.get("src/ServiceB.php"),
      "Multi-file incremental PHP AST scopes for ServiceB must match full index identically");

    // Build SCIP documents for all 4 files and verify normalizeScipGraph full vs incremental parity!
    const pkg = "scip-php composer acme/app deadbeef ";
    const makeDoc = (relativePath: string, scopes: readonly ScipPhpLexicalScope[]) => ({
      relativePath,
      language: "php",
      symbols: [
        ...scopes.filter((s) => (s.type === "class" || s.type === "method") && s.nameRange).map((s) => ({
          symbol: pkg + (s.className!.replaceAll("\\", "/")) + "#" + (s.type === "method" ? s.name + "()." : ""),
          kind: s.type === "class" ? "Class" : "Method",
          displayName: s.type === "class" ? s.className!.split("\\").at(-1)! : s.name!,
          documentation: [] as string[],
          relationships: [] as [],
        })),
        ...scopes.filter((s) => s.type === "class").flatMap((s) =>
          (s.propertyDefinitions ?? []).map((p) => ({
            symbol: pkg + (s.className!.replaceAll("\\", "/")) + "#$" + p.name + ".",
            kind: "Property",
            displayName: "$" + p.name,
            documentation: [] as string[],
            relationships: [] as [],
          })),
        ),
      ],
      occurrences: [
        ...scopes.filter((s) => (s.type === "class" || s.type === "method") && s.nameRange).map((s) => ({
          symbol: pkg + (s.className!.replaceAll("\\", "/")) + "#" + (s.type === "method" ? s.name + "()." : ""),
          symbolRoles: 1,
          range: {
            startLine: s.nameRange![0], startCharacter: s.nameRange![1],
            endLine: s.nameRange![2], endCharacter: s.nameRange![3],
          },
        })),
        ...scopes.filter((s) => s.type === "class").flatMap((s) =>
          (s.propertyDefinitions ?? []).map((p) => ({
            symbol: pkg + (s.className!.replaceAll("\\", "/")) + "#$" + p.name + ".",
            symbolRoles: 1,
            range: {
              startLine: p.nameRange[0], startCharacter: p.nameRange[1],
              endLine: p.nameRange[2], endCharacter: p.nameRange[3],
            },
          })),
        ),
      ],
    });
    const docs = allPaths.map((p) => makeDoc(p, fullScopes.get(p)!));
    const fullGraph = normalizeScipGraph({
      projectId: "j2-cli",
      rootPath: root,
      indexedAt: "2026-12-27T00:00:00.000Z",
      index: { documents: docs, externalSymbols: [] },
      phpLexicalScopes: fullScopes,
      providerId: "scip-php",
    });

    const dropA = new Set(["src/ServiceA.php"]);
    const deltaGraph = normalizeScipGraph({
      projectId: "j2-cli",
      rootPath: root,
      indexedAt: "2026-12-27T00:00:00.000Z",
      index: { documents: [docs[3]!], externalSymbols: [] },
      phpLexicalScopes: incScopes,
      baselineContext: buildScipBaselineContext(fullGraph, dropA),
      providerId: "scip-php",
    });

    const mergedNodes = new Map(fullGraph.nodes.filter((n) => n.location?.path !== "src/ServiceA.php").map((n) => [n.id, n]));
    for (const n of deltaGraph.nodes) {
      if (n.location?.path && n.location.path !== "src/ServiceA.php" && mergedNodes.has(n.id)) continue;
      mergedNodes.set(n.id, n);
    }
    const fullNodePath = new Map(fullGraph.nodes.filter((n) => n.location?.path).map((n) => [n.id, n.location!.path]));
    const mergedRels = new Map(fullGraph.relations.filter((r) => fullNodePath.get(r.from) !== "src/ServiceA.php").map((r) => [r.id, r]));
    for (const r of deltaGraph.relations) mergedRels.set(r.id, r);

    assert.deepEqual([...mergedNodes.keys()].sort(), fullGraph.nodes.map((n) => n.id).sort(),
      "J2 node IDs must match full index identically");
    assert.deepEqual([...mergedRels.keys()].sort(), fullGraph.relations.map((r) => r.id).sort(),
      "J2 relation IDs must match full index identically");

    // Explicitly assert all 5 J2 cross-file return-type relations are present on ServiceA::handle!
    const handleNode = fullGraph.nodes.find((n) => n.name === "handle" && n.location?.path === "src/ServiceA.php")!;
    const labelProp = fullGraph.nodes.find((n) => n.name === "$label" && n.location?.path === "src/Row.php")!;
    const setANode = fullGraph.nodes.find((n) => n.name === "setA")!;
    const setBNode = fullGraph.nodes.find((n) => n.name === "setB")!;
    const setCNode = fullGraph.nodes.find((n) => n.name === "setC")!;
    const pingNode = fullGraph.nodes.find((n) => n.name === "ping")!;
    const outgoing = [...mergedRels.values()].filter((r) => r.from === handleNode.id);
    const labelRead = outgoing.find((r) => r.to === labelProp.id && r.kind === "reads");
    assert.ok(labelRead, "static return & foreach docblock property reads must survive incremental");
    assert.ok(labelRead.evidence?.some((e) => e.label === "PHP AST type-proven property access"),
      "Pattern 1: $a = ServiceB::fetchRow(); $a->label");
    assert.ok(labelRead.evidence?.some((e) => e.label === "PHP AST docblock-derived property access"),
      "Pattern 3: foreach (ServiceB::fetchRows() as $row) $row->label");
    assert.ok(outgoing.some((r) => r.to === labelProp.id && r.kind === "writes"),
      "Pattern 2: $r = ServiceB::fetchRow(); $r->label = 'v'");
    for (const chained of [setANode, setBNode, setCNode]) {
      assert.ok(outgoing.some((r) => r.to === chained.id && r.kind === "calls"),
        `Pattern 4: fluent static chain must preserve ${chained.name}`);
    }
    assert.ok(outgoing.some((r) => r.to === pingNode.id && r.kind === "calls"),
      "Pattern 5: ServiceB::getInstance()->ping()");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("J2 (real PHP Parser 5): full vs 1-file and multi-file incremental parity for all 5 cross-file return-type patterns", async (t) => {
  const autoload = process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if (!autoload) {
    t.skip("Set QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD to a trusted installed PHP Parser 5 autoload.php");
    return;
  }
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-j2-real-php-")));
  try {
    const root = join(temp, "project");
    const cachePath = join(temp, "php-declarations.json");
    const stagedA = join(temp, "php-declarations.a.tmp");
    const stagedAB = join(temp, "php-declarations.ab.tmp");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor"), { recursive: true });
    await writeFile(join(root, "vendor", "autoload.php"), "<?php require " + JSON.stringify(autoload) + ";\n");

    const sources: Record<string, string> = {
      "src/Row.php": "<?php\nnamespace App;\nclass Row {\n  public string $label = '';\n}\n",
      "src/Builder.php": [
        "<?php",
        "namespace App;",
        "class Builder {",
        "  public function setA(int $x): static { return $this; }",
        "  public function setB(int $y): static { return $this; }",
        "  public function setC(int $z): static { return $this; }",
        "}",
        "",
      ].join("\n"),
      "src/ServiceB.php": [
        "<?php",
        "namespace App;",
        "class ServiceB {",
        "  public static function fetchRow(): Row { return new Row(); }",
        "  /** @return Row[] */",
        "  public static function fetchRows(): array { return []; }",
        "  public static function getInstance(): self { return new self(); }",
        "  public function ping(): void {}",
        "}",
        "",
      ].join("\n"),
      "src/ServiceA.php": [
        "<?php",
        "namespace App;",
        "class ServiceA {",
        "  public function handle(): void {",
        "    $a = ServiceB::fetchRow();",
        "    $x = $a->label;",
        "    $r = ServiceB::fetchRow();",
        "    $r->label = 'v';",
        "    foreach (ServiceB::fetchRows() as $row) {",
        "      $y = $row->label;",
        "    }",
        "    $obj = new Builder();",
        "    $obj->setA(1)->setB(2)->setC(3);",
        "    ServiceB::getInstance()->ping();",
        "  }",
        "}",
        "",
      ].join("\n"),
    };
    for (const [rel, code] of Object.entries(sources)) await writeFile(join(root, rel), code);
    const allPaths = Object.keys(sources);

    const fullScopes = await extractPhpLexicalScopes(root, allPaths, {
      declarationCache: { writePath: cachePath },
    });
    // 1-file incremental (ServiceA only):
    const incA = await extractPhpLexicalScopes(root, ["src/ServiceA.php"], {
      declarationCache: { readPath: cachePath, writePath: stagedA, dropPaths: ["src/ServiceA.php"] },
    });
    assert.deepEqual(incA.get("src/ServiceA.php"), fullScopes.get("src/ServiceA.php"),
      "real PHP Parser 5: 1-file incremental scopes must match full index identically");

    // Multi-file incremental (ServiceB + caller ServiceA, while Row & Builder stay cached):
    const incAB = await extractPhpLexicalScopes(root, ["src/ServiceA.php", "src/ServiceB.php"], {
      declarationCache: { readPath: stagedA, writePath: stagedAB, dropPaths: ["src/ServiceA.php", "src/ServiceB.php"] },
    });
    assert.deepEqual(incAB.get("src/ServiceA.php"), fullScopes.get("src/ServiceA.php"),
      "real PHP Parser 5: multi-file incremental scopes for ServiceA must match full index identically");
    assert.deepEqual(incAB.get("src/ServiceB.php"), fullScopes.get("src/ServiceB.php"),
      "real PHP Parser 5: multi-file incremental scopes for ServiceB must match full index identically");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Track 1 performance: zero-load metadata cache-hit skips snapshot.json parse and invalidates on revisionToken change", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-track1-meta-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "A.ts"), "export function alpha() { return 1; }\n");

    const tsProvider: CodeIntelligenceProvider = {
      providerId: "fixture-ts",
      languages: ["typescript"],
      fidelity: "semantic-call",
      capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: true },
      async indexProject(request) {
        return {
          schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
          projectId: request.projectId,
          rootPath: request.rootPath,
          indexedAt: "2026-12-27T00:00:00.000Z",
          nodes: [{
            id: "code:node:alpha",
            kind: "function",
            name: "alpha",
            canonicalIdentity: "scip:src/A.ts:alpha().",
            language: "typescript",
            location: { path: "src/A.ts", startLine: 1, startColumn: 17, endLine: 1, endColumn: 22 },
          }],
          relations: [],
        };
      },
    };

    const inventory = new FileSystemCodeFileInventory();
    const realStore = new FileSystemCodeMapPersistedSnapshotStore(storeDir);
    const makeService = (store: typeof realStore) => new CodeMapService(
      new CompositeCodeIntelligenceProvider([tsProvider], inventory),
      undefined,
      undefined,
      undefined,
      {
        store,
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-track1",
        rootPathForProject: () => root,
      },
      inventory,
    );

    // 1. Initial full refresh creates both snapshot.json and snapshot-meta/<hash>.json.
    const svc1 = makeService(realStore);
    const first = await svc1.refreshForIsolatedReceipt({ projectId: "p-meta", rootPath: root });
    assert.equal(first.receipt.mode, "full");
    assert.equal(first.reusedExistingSnapshot, false);
    const meta = realStore.loadMetadata("p-meta");
    assert.ok(meta, "metadata sidecar must be persisted alongside snapshot.json");
    assert.equal(meta.snapshotId, first.receipt.snapshotId);
    assert.equal(meta.nodeCount, first.receipt.nodeCount);

    // 2. Fresh service (like isolated child) with unchanged files must hit cache-hit with ZERO store.load() calls!
    let loadCalls = 0;
    const spyingStore = {
      storageRoot: realStore.storageRoot,
      load(projectId: string) {
        loadCalls++;
        return realStore.load(projectId);
      },
      loadMetadata(projectId: string) {
        return realStore.loadMetadata(projectId);
      },
      revisionToken(projectId: string) {
        return realStore.revisionToken(projectId);
      },
      save(projectId: string, snapshot: Parameters<typeof realStore.save>[1]) {
        return realStore.save(projectId, snapshot);
      },
    } as unknown as FileSystemCodeMapPersistedSnapshotStore;

    const svc2 = makeService(spyingStore);
    const hit = await svc2.refreshForIsolatedReceipt({ projectId: "p-meta", rootPath: root });
    assert.equal(hit.receipt.mode, "cache-hit");
    assert.equal(hit.reusedExistingSnapshot, true);
    assert.equal(hit.receipt.snapshotId, first.receipt.snapshotId);
    assert.equal(loadCalls, 0, "zero-load cache-hit must never deserialize snapshot.json");

    // 3. Out-of-band modification of snapshot.json changes its revisionToken -> loadMetadata fails closed!
    const snapPath = join(storeDir, "snapshots",
      (await import("node:crypto")).createHash("sha256").update("p-meta").digest("hex"), "snapshot.json");
    const future = new Date(Date.now() + 60_000);
    await utimes(snapPath, future, future);
    assert.equal(realStore.loadMetadata("p-meta"), undefined, "metadata must invalidate when snapshot.json revisionToken changes");
    const svc3 = makeService(spyingStore);
    const fallbackHit = await svc3.refreshForIsolatedReceipt({ projectId: "p-meta", rootPath: root });
    assert.equal(fallbackHit.receipt.mode, "cache-hit");
    assert.equal(loadCalls, 1, "when metadata is stale, must fall back cleanly to loading snapshot.json");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Phase A: SQLite file-bucket incremental PHP refresh achieves zero snapshot.json I/O, 100% node/relation parity, and Merkle tamper rejection", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-phase-a-buckets-")));
  try {
    const root = join(temp, "project");
    const storeDir = join(temp, "storage");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor"), { recursive: true });
    await writeFile(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(join(root, "composer.lock"), JSON.stringify({ packages: [] }));
    await writeFile(join(root, "vendor", "autoload.php"), "<?php\n");
    await writeFile(join(root, "src", "Callee.php"), "<?php\nnamespace App;\nclass Callee { public function work(): int { return 1; } }\n");
    await writeFile(join(root, "src", "Caller.php"), "<?php\nnamespace App;\nclass Caller { public function run(Callee $c): int { return $c->work(); } }\n");
    await writeFile(join(root, "src", "Unrelated.php"), "<?php\nnamespace App;\nclass Unrelated { public function idle(): int { return 0; } }\n");
    const fakeIndexer = join(temp, "fake-scip-php.sh");
    await writeFile(fakeIndexer, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const pkg = "scip-php composer acme/app 1.0.0 ";
    const buildDocsFor = (paths: readonly string[]): ScipJsonIndex => {
      const set = new Set(paths);
      const documents: ScipJsonIndex["documents"] = [];
      if (set.has("src/Callee.php")) {
        documents.push({
          relativePath: "src/Callee.php",
          language: "php",
          symbols: [
            { symbol: `${pkg}App/Callee#`, kind: "Class", displayName: "Callee", documentation: [], relationships: [] },
            { symbol: `${pkg}App/Callee#work().`, kind: "Method", displayName: "work", enclosingSymbol: `${pkg}App/Callee#`, documentation: [], relationships: [] },
          ],
          occurrences: [
            { symbol: `${pkg}App/Callee#`, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 12 } },
            { symbol: `${pkg}App/Callee#work().`, symbolRoles: 1, range: { startLine: 2, startCharacter: 31, endLine: 2, endCharacter: 35 } },
          ],
        });
      }
      if (set.has("src/Caller.php")) {
        documents.push({
          relativePath: "src/Caller.php",
          language: "php",
          symbols: [
            { symbol: `${pkg}App/Caller#`, kind: "Class", displayName: "Caller", documentation: [], relationships: [] },
            { symbol: `${pkg}App/Caller#run().`, kind: "Method", displayName: "run", enclosingSymbol: `${pkg}App/Caller#`, documentation: [], relationships: [] },
          ],
          occurrences: [
            { symbol: `${pkg}App/Caller#`, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 12 }, enclosingRange: { startLine: 2, startCharacter: 0, endLine: 2, endCharacter: 78 } },
            { symbol: `${pkg}App/Caller#run().`, symbolRoles: 1, range: { startLine: 2, startCharacter: 31, endLine: 2, endCharacter: 34 }, enclosingRange: { startLine: 2, startCharacter: 15, endLine: 2, endCharacter: 76 } },
            { symbol: `${pkg}App/Callee#work().`, symbolRoles: 0, range: { startLine: 2, startCharacter: 66, endLine: 2, endCharacter: 70 } },
          ],
        });
      }
      if (set.has("src/Unrelated.php")) {
        documents.push({
          relativePath: "src/Unrelated.php",
          language: "php",
          symbols: [
            { symbol: `${pkg}App/Unrelated#`, kind: "Class", displayName: "Unrelated", documentation: [], relationships: [] },
            { symbol: `${pkg}App/Unrelated#idle().`, kind: "Method", displayName: "idle", enclosingSymbol: `${pkg}App/Unrelated#`, documentation: [], relationships: [] },
          ],
          occurrences: [
            { symbol: `${pkg}App/Unrelated#`, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 15 } },
            { symbol: `${pkg}App/Unrelated#idle().`, symbolRoles: 1, range: { startLine: 2, startCharacter: 34, endLine: 2, endCharacter: 38 } },
          ],
        });
      }
      if (set.has("src/Added.php")) {
        documents.push({
          relativePath: "src/Added.php",
          language: "php",
          symbols: [
            { symbol: `${pkg}App/Added#`, kind: "Class", displayName: "Added", documentation: [], relationships: [] },
            { symbol: `${pkg}App/Added#ping().`, kind: "Method", displayName: "ping", enclosingSymbol: `${pkg}App/Added#`, documentation: [], relationships: [] },
          ],
          occurrences: [
            { symbol: `${pkg}App/Added#`, symbolRoles: 1, range: { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 11 }, enclosingRange: { startLine: 2, startCharacter: 0, endLine: 2, endCharacter: 76 } },
            { symbol: `${pkg}App/Added#ping().`, symbolRoles: 1, range: { startLine: 2, startCharacter: 30, endLine: 2, endCharacter: 34 }, enclosingRange: { startLine: 2, startCharacter: 14, endLine: 2, endCharacter: 74 } },
            { symbol: `${pkg}App/Unrelated#idle().`, symbolRoles: 0, range: { startLine: 2, startCharacter: 64, endLine: 2, endCharacter: 68 } },
          ],
        });
      }
      return { documents, externalSymbols: [] };
    };

    const indexedInvocations: string[][] = [];
    const runner = {
      async run(_executable: string, args: readonly string[], options: { cwd: string }) {
        let selected: string[] = ["src/Callee.php", "src/Caller.php", "src/Unrelated.php"];
        if (args[0] && existsSync(args[0])) {
          const parsed = JSON.parse(await readFile(args[0], "utf8")) as { indexOnly?: string[]; paths?: string[] };
          selected = parsed.indexOnly ?? parsed.paths ?? selected;
        } else {
          selected = ["src/Callee.php", "src/Caller.php", "src/Unrelated.php", ...(existsSync(join(options.cwd, "src/Added.php")) ? ["src/Added.php"] : [])];
        }
        indexedInvocations.push([...selected].sort());
        await writeFile(join(options.cwd, "index.scip"), JSON.stringify(buildDocsFor(selected)));
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const indexReader = {
      async read(indexPath: string): Promise<ScipJsonIndex> {
        return JSON.parse(await readFile(indexPath, "utf8")) as ScipJsonIndex;
      },
    };

    const makeProvider = (dir: string) => new ScipPhpProvider(runner, {
      storageRoot: dir,
      indexerExecutable: fakeIndexer,
      externalExecutableAcceptsSelection: true,
      indexReader,
      now: () => "2026-12-28T00:00:00.000Z",
    });
    const inventory = new FileSystemCodeFileInventory();
    const realStore = new FileSystemCodeMapPersistedSnapshotStore(storeDir);
    const makeService = (store: typeof realStore, dir = storeDir) => new CodeMapService(
      new CompositeCodeIntelligenceProvider([makeProvider(dir)], inventory, { now: () => "2026-12-28T00:00:00.000Z" }),
      undefined,
      undefined,
      undefined,
      {
        store,
        sourceState: new FileSystemCodeMapSourceStateProvider(),
        providerConfigFingerprint: "fp-phase-a",
        rootPathForProject: () => root,
        now: () => "2026-12-28T00:00:00.000Z",
      },
      inventory,
    );

    // 1. Initial full refresh seeds both snapshot.json and snapshot.sqlite.
    const svcFull = makeService(realStore);
    const first = await svcFull.refreshForIsolatedReceipt({ projectId: "p-bucket", rootPath: root });
    assert.equal(first.receipt.mode, "full");
    assert.equal(existsSync(projectSnapshotSqlitePath(storeDir, "p-bucket")), true);

    // 2. Wrap store to forbid load() and save() (zero snapshot.json I/O!), allowing only bucket methods.
    let jsonLoads = 0;
    let jsonSaves = 0;
    let bucketCommits = 0;
    const zeroJsonStore = {
      storageRoot: realStore.storageRoot,
      load(projectId: string) { jsonLoads++; return realStore.load(projectId); },
      loadMetadata(projectId: string) { return realStore.loadMetadata(projectId); },
      revisionToken(projectId: string) { return realStore.revisionToken(projectId); },
      readBucketMeta(projectId: string) { return realStore.readBucketMeta(projectId); },
      findReverseCallerPaths(projectId: string, targets: readonly string[]) { return realStore.findReverseCallerPaths(projectId, targets); },
      listUntouchedNativePhpPaths(projectId: string, drop: ReadonlySet<string>) { return realStore.listUntouchedNativePhpPaths(projectId, drop); },
      commitBucketDelta(projectId: string, delta: Parameters<typeof realStore.commitBucketDelta>[1]) {
        bucketCommits++;
        return realStore.commitBucketDelta(projectId, delta);
      },
      save(projectId: string, snapshot: Parameters<typeof realStore.save>[1]) { jsonSaves++; return realStore.save(projectId, snapshot); },
    } as unknown as FileSystemCodeMapPersistedSnapshotStore;

    // 3. Modify Callee.php -> bucket-delta expands 1-hop caller Caller.php via SQLite cross_refs, ignores Unrelated.php!
    await writeFile(join(root, "src", "Callee.php"), "<?php\nnamespace App;\nclass Callee { public function work(): int { return 42; } }\n");
    const svcInc1 = makeService(zeroJsonStore);
    const inc1 = await svcInc1.refreshForIsolatedReceipt({ projectId: "p-bucket", rootPath: root });
    assert.equal(inc1.receipt.mode, "incremental");
    assert.equal(jsonLoads, 0, "bucket-delta incremental refresh must never call store.load()");
    assert.equal(jsonSaves, 0, "bucket-delta incremental refresh must never rewrite snapshot.json via store.save()");
    assert.equal(bucketCommits, 1, "bucket-delta must commit via SQLite commitBucketDelta");
    assert.deepEqual(indexedInvocations.at(-1), ["src/Callee.php", "src/Caller.php"]);

    // 4. Add Added.php referencing untouched Unrelated#idle() -> SQLite symbol_lookup resolves Unrelated without externalizing!
    await writeFile(join(root, "src", "Added.php"), "<?php\nnamespace App;\nclass Added { public function ping(Unrelated $u): int { return $u->idle(); } }\n");
    const svcInc2 = makeService(zeroJsonStore);
    const inc2 = await svcInc2.refreshForIsolatedReceipt({ projectId: "p-bucket", rootPath: root });
    assert.equal(inc2.receipt.mode, "incremental");
    assert.equal(jsonLoads, 0);
    assert.equal(jsonSaves, 0);
    assert.equal(bucketCommits, 2);
    assert.deepEqual(indexedInvocations.at(-1), ["src/Added.php"]);

    // 5. Verify 100% node & relation ID parity against a fresh full index in a separate storage dir!
    const controlDir = join(temp, "storage-control");
    const controlStore = new FileSystemCodeMapPersistedSnapshotStore(controlDir);
    const controlSvc = makeService(controlStore, controlDir);
    const controlFull = await controlSvc.refresh({ projectId: "p-bucket", rootPath: root });

    // Hydrate from SQLite bucket store (merkle-v1) into a brand new CodeMapService!
    const hydratedSvc = makeService(realStore);
    const hydrated = hydratedSvc.getCached("p-bucket");
    assert.ok(hydrated, "CodeMapService.#hydrate() must accept merkle-v1 envelope reconstructed from snapshot.sqlite");
    assert.equal(hydratedSvc.hydrationDiagnostic("p-bucket"), undefined);
    assert.equal(hydratedSvc.snapshotIdentity("p-bucket")?.snapshotId, inc2.receipt.snapshotId);

    const incNodeIds = hydrated.graph.nodes.map((n) => n.id).sort();
    const fullNodeIds = controlFull.graph.nodes.map((n) => n.id).sort();
    assert.deepEqual(incNodeIds, fullNodeIds, "Bucket-delta incremental node IDs must match fresh full index 100%");
    const incRelIds = hydrated.graph.relations.map((r) => r.id).sort();
    const fullRelIds = controlFull.graph.relations.map((r) => r.id).sort();
    assert.deepEqual(incRelIds, fullRelIds, "Bucket-delta incremental relation IDs must match fresh full index 100%");
    assert.equal(
      hydrated.graph.nodes.some((n) => n.canonicalIdentity.startsWith("scip-external:")),
      false,
      "Added.php call to untouched Unrelated::idle must resolve against SQLite baseline without externalizing",
    );

    // 6. A9 Tamper rejection: corrupt 1 byte inside SQLite file_buckets -> #hydrate() must reject with identity_invalid!
    const { DatabaseSync } = await import("node:sqlite");
    const tamperDb = new DatabaseSync(projectSnapshotSqlitePath(storeDir, "p-bucket"));
    try {
      const row = tamperDb.prepare("SELECT nodes_json FROM file_buckets WHERE path = ?").get("src/Added.php") as { nodes_json: string };
      tamperDb.prepare("UPDATE file_buckets SET nodes_json = ? WHERE path = ?")
        .run(row.nodes_json.replace('"Added"', '"Tampered"'), "src/Added.php");
    } finally {
      tamperDb.close();
    }
    const tamperedSvc = makeService(realStore);
    assert.equal(tamperedSvc.getCached("p-bucket"), undefined, "Tampered SQLite bucket must be rejected on hydrate");
    assert.equal(tamperedSvc.hydrationDiagnostic("p-bucket")?.hydrationRejectReason, "identity_invalid");

    // 7. Out-of-band snapshot.json replacement overrides stale/tampered SQLite cleanly!
    const snapPath = join(storeDir, "snapshots",
      (await import("node:crypto")).createHash("sha256").update("p-bucket").digest("hex"), "snapshot.json");
    const future = new Date(Date.now() + 120_000);
    await utimes(snapPath, future, future);
    assert.equal(realStore.readBucketMeta("p-bucket"), undefined, "Out-of-band snapshot.json edit must supersede snapshot.sqlite");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Phase A: staged isolated full + bucket-delta publish and discard keep snapshot.sqlite atomic", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-phase-a-staged-")));
  try {
    const storeDir = join(temp, "storage");
    const store = new FileSystemCodeMapPersistedSnapshotStore(storeDir);
    const token1 = "11111111-1111-4111-8111-111111111111";
    const token2 = "22222222-2222-4222-8222-222222222222";
    const token3 = "33333333-3333-4333-8333-333333333333";

    const envelope = {
      formatVersion: 1 as const,
      graphSchemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      projectId: "p-staged",
      rootIdentity: "root-id",
      providerConfigFingerprint: "fp-staged",
      persistedAt: "2026-12-28T00:00:00.000Z",
      graph: {
        schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        projectId: "p-staged",
        rootPath: temp,
        indexedAt: "2026-12-28T00:00:00.000Z",
        nodes: [{
          id: "code:node:file-a",
          kind: "file" as const,
          name: "A.php",
          canonicalIdentity: "file:src/A.php",
          language: "php",
          location: { path: "src/A.php" },
        }],
        relations: [],
      },
    };

    // 1. Stage full snapshot -> sqlite not published yet until parent calls publishStagedCodeMapSnapshot.
    stageCodeMapSnapshot(storeDir, "p-staged", token1, envelope);
    assert.equal(store.readBucketMeta("p-staged"), undefined);
    publishStagedCodeMapSnapshot(storeDir, "p-staged", token1);
    const meta1 = store.readBucketMeta("p-staged");
    assert.ok(meta1, "Published staged full snapshot must populate authoritative snapshot.sqlite");
    assert.equal(meta1.generation, 1);

    // 2. Stage a bucket delta -> live generation remains 1 until publish; preview returns exact generation 2 snapshotId!
    const delta = {
      projectId: "p-staged",
      expectedGeneration: 1,
      dropPaths: ["src/A.php"],
      updatedBuckets: [{
        path: "src/A.php",
        nodes: [{
          id: "code:node:file-a",
          kind: "file" as const,
          name: "A.php",
          canonicalIdentity: "file:src/A.php",
          language: "php",
          location: { path: "src/A.php" },
        }, {
          id: "code:node:fn-b",
          kind: "function" as const,
          name: "b",
          canonicalIdentity: "scip:src/A.php:b().",
          language: "php",
          location: { path: "src/A.php", startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
        }],
        relations: [],
      }],
      indexedAt: "2026-12-28T00:01:00.000Z",
      persistedAt: "2026-12-28T00:01:00.000Z",
      rootPath: temp,
      rootIdentity: "root-id",
      providerConfigFingerprint: "fp-staged",
      indexedExcludedPaths: [],
    };
    const preview = stageCodeMapBucketDelta(storeDir, "p-staged", token2, delta);
    assert.equal(preview.generation, 2);
    assert.equal(preview.nodeCount, 2);
    assert.equal(store.readBucketMeta("p-staged")?.generation, 1, "staging delta must not mutate live sqlite");

    // 3. Discarding a staged delta leaves live sqlite untouched.
    stageCodeMapBucketDelta(storeDir, "p-staged", token3, delta);
    discardStagedCodeMapSnapshot(storeDir, "p-staged", token3);
    assert.equal(store.readBucketMeta("p-staged")?.generation, 1);

    // 4. Publishing token2 commits exact previewed snapshotId atomically!
    publishStagedCodeMapSnapshot(storeDir, "p-staged", token2);
    const meta2 = store.readBucketMeta("p-staged");
    assert.ok(meta2);
    assert.equal(meta2.generation, 2);
    assert.equal(meta2.nodeCount, 2);
    assert.equal(meta2.snapshotId, preview.snapshotId, "Published snapshotId must match child-previewed snapshotId identically");
    assert.equal(new SqliteCodeMapBucketStore(storeDir).loadFullEnvelope("p-staged")?.graph.nodes.length, 2);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Phase C: PHP AST --daemon resident worker preserves 100% parity with one-shot extraction across repeated calls and declaration cache updates", async (t) => {
  const phpExecutable = process.env.QUESTBOARD_PHP_EXECUTABLE?.trim() || "php";
  if (spawnSync(phpExecutable, ["-v"], { encoding: "utf8" }).status !== 0) {
    t.skip("PHP CLI is unavailable");
    return;
  }
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-phase-c-php-daemon-")));
  try {
    const root = join(temp, "project");
    const cachePath = join(temp, "php-declarations.json");
    const stagedPath = join(temp, "php-declarations.tmp");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "vendor"), { recursive: true });
    await writeFile(join(root, "src", "Alpha.php"), "<?php\nnamespace App;\nclass Alpha {\n  public function greet(): void {}\n}\n");
    await writeFile(join(root, "src", "Beta.php"), "<?php\nnamespace App;\nclass Beta {\n  public function run(): void {}\n}\n");
    await writeFile(join(root, "vendor", "autoload.php"), `<?php
namespace PhpParser {
  class Error extends \\RuntimeException { public function getStartLine(): int { return 1; } public function getRawMessage(): string { return $this->getMessage(); } }
  interface Parser { public function parse(string $code): ?array; }
  class ParserFactory { public function createForNewestSupportedVersion(): Parser { return new class implements Parser {
    public function parse(string $code): ?array {
      $lines = explode("\\n", $code);
      $clsName = 'Unknown';
      $methodName = 'fn';
      foreach ($lines as $idx => $line) {
        if (preg_match('/class\\s+([A-Za-z_][A-Za-z0-9_]*)/', $line, $m)) $clsName = $m[1];
        if (preg_match('/function\\s+([A-Za-z_][A-Za-z0-9_]*)/', $line, $m)) $methodName = $m[1];
      }
      $clsPos = strpos($code, $clsName);
      $fnPos = strpos($code, $methodName);
      $method = new Node\\Stmt\\ClassMethod($methodName, ['startLine'=>4,'endLine'=>4,'startFilePos'=>$fnPos,'endFilePos'=>$fnPos+strlen($methodName)-1]);
      $cls = new Node\\Stmt\\Class_($clsName, [$method], ['startLine'=>3,'endLine'=>5,'startFilePos'=>strpos($code,'class '),'endFilePos'=>strlen($code)-1], 'App\\\\'.$clsName, $clsPos);
      return [$cls];
    }
  }; } }
  abstract class NodeVisitorAbstract { public function enterNode(Node $n): ?int { return null; } public function leaveNode(Node $n): ?int { return null; } }
  class NodeFinder { public function find(array $nodes, callable $filter): array { return []; } }
  class NodeTraverser {
    private array $v = [];
    public function addVisitor($v): void { $this->v[] = $v; }
    public function traverse(array $nodes): array {
      foreach ($nodes as $n) {
        foreach ($this->v as $v) $v->enterNode($n);
        if (property_exists($n, 'stmts') && is_array($n->stmts)) $this->traverse($n->stmts);
        foreach ($this->v as $v) $v->leaveNode($n);
      }
      return $nodes;
    }
  }
}
namespace PhpParser\\NodeVisitor { class NameResolver extends \\PhpParser\\NodeVisitorAbstract {} }
namespace PhpParser {
  class Node {
    public function __construct(public array $attrs = []) {}
    public function getStartLine(): int { return $this->attrs['startLine'] ?? 1; }
    public function getEndLine(): int { return $this->attrs['endLine'] ?? 1; }
    public function getStartFilePos(): int { return $this->attrs['startFilePos'] ?? 0; }
    public function getEndFilePos(): int { return $this->attrs['endFilePos'] ?? 0; }
    public function getDocComment() { return null; }
    public function getAttribute(string $k) { return null; }
    public function getSubNodeNames(): array { return []; }
  }
}
namespace PhpParser\\Node {
  class Name extends \\PhpParser\\Node {
    public function __construct(private string $s, array $a = []) { parent::__construct($a); }
    public function toString(): string { return $this->s; }
    public function getLast(): string { return $this->s; }
  }
  class Identifier extends \\PhpParser\\Node {
    public function __construct(private string $s, array $a = []) { parent::__construct($a); }
    public function toString(): string { return $this->s; }
  }
  class NullableType extends \\PhpParser\\Node { public $type = null; }
  class UnionType extends \\PhpParser\\Node { public array $types = []; }
  class IntersectionType extends \\PhpParser\\Node { public array $types = []; }
  class Param extends \\PhpParser\\Node { public $var; public $type = null; public bool $byRef = false; }
  class Arg extends \\PhpParser\\Node { public $value; public $name = null; public bool $unpack = false; }
}
namespace PhpParser\\Node\\Expr {
  class Variable extends \\PhpParser\\Node { public $name; }
  class Assign extends \\PhpParser\\Node { public $var; public $expr; }
  class AssignOp extends \\PhpParser\\Node { public $var; }
  class AssignRef extends \\PhpParser\\Node {}
  class New_ extends \\PhpParser\\Node { public $class; }
  class MethodCall extends \\PhpParser\\Node { public $var; public $name; public array $args = []; public function isFirstClassCallable(): bool { return false; } }
  class NullsafeMethodCall extends MethodCall {}
  class StaticCall extends \\PhpParser\\Node { public $class; public $name; public array $args = []; public function isFirstClassCallable(): bool { return false; } }
  class FuncCall extends \\PhpParser\\Node { public $name; public array $args = []; }
  class PropertyFetch extends \\PhpParser\\Node { public $var; public $name; }
  class NullsafePropertyFetch extends PropertyFetch {}
  class StaticPropertyFetch extends \\PhpParser\\Node { public $class; public $name; }
  class ClassConstFetch extends \\PhpParser\\Node { public $class; public $name; }
  class ConstFetch extends \\PhpParser\\Node { public $name; }
  class ArrayDimFetch extends \\PhpParser\\Node { public $var; }
  class Closure extends \\PhpParser\\Node { public array $uses = []; public array $params = []; public array $stmts = []; }
  class ArrowFunction extends \\PhpParser\\Node { public array $params = []; public $expr; }
  class Include_ extends \\PhpParser\\Node {}
  class Eval_ extends \\PhpParser\\Node {}
  class Ternary extends \\PhpParser\\Node {}
  class BinaryOp extends \\PhpParser\\Node {}
  class Clone_ extends \\PhpParser\\Node {}
  class Match_ extends \\PhpParser\\Node {}
  class Instanceof_ extends \\PhpParser\\Node {}
}
namespace PhpParser\\Node\\Stmt {
  class Namespace_ extends \\PhpParser\\Node { public $name = null; public array $stmts = []; }
  class Use_ extends \\PhpParser\\Node {}
  class GroupUse extends \\PhpParser\\Node {}
  class ClassLike extends \\PhpParser\\Node {
    public $name; public $namespacedName; public array $stmts = [];
    public function getMethods(): array { return array_values(array_filter($this->stmts, fn($s) => $s instanceof ClassMethod)); }
  }
  class Class_ extends ClassLike {
    public $extends = null; public array $implements = [];
    public function __construct(string $n, array $stmts, array $a, string $fqn, int $namePos) {
      parent::__construct($a);
      $this->name = new \\PhpParser\\Node\\Identifier($n, ['startLine'=>3,'endLine'=>3,'startFilePos'=>$namePos,'endFilePos'=>$namePos+strlen($n)-1]);
      $this->namespacedName = new \\PhpParser\\Node\\Name($fqn, $a);
      $this->stmts = $stmts;
    }
  }
  class Interface_ extends ClassLike { public array $extends = []; }
  class Trait_ extends ClassLike {}
  class Enum_ extends ClassLike { public array $implements = []; }
  class TraitUse extends \\PhpParser\\Node { public array $traits = []; }
  class Property extends \\PhpParser\\Node { public $type = null; public array $props = []; }
  class ClassConst extends \\PhpParser\\Node { public array $consts = []; }
  class EnumCase extends \\PhpParser\\Node { public $name; public $expr = null; }
  class ClassMethod extends \\PhpParser\\Node {
    public $name; public array $params = []; public $returnType = null; public array $stmts = [];
    public function __construct(string $n, array $a) { parent::__construct($a); $this->name = new \\PhpParser\\Node\\Identifier($n, $a); }
    public function getParams(): array { return $this->params; }
    public function getStmts(): array { return $this->stmts; }
    public function isStatic(): bool { return false; }
    public function isPrivate(): bool { return false; }
    public function isProtected(): bool { return false; }
    public function isPublic(): bool { return true; }
    public function isAbstract(): bool { return false; }
  }
  class Function_ extends \\PhpParser\\Node { public $name; public array $params = []; public $returnType = null; public array $stmts = []; }
  class If_ extends \\PhpParser\\Node {}
  class For_ extends \\PhpParser\\Node {}
  class Foreach_ extends \\PhpParser\\Node {}
  class While_ extends \\PhpParser\\Node {}
  class Do_ extends \\PhpParser\\Node {}
  class Switch_ extends \\PhpParser\\Node {}
  class TryCatch extends \\PhpParser\\Node {}
  class Return_ extends \\PhpParser\\Node {}
  class Unset_ extends \\PhpParser\\Node {}
  class Global_ extends \\PhpParser\\Node {}
}
`);

    const oneShot = await extractPhpLexicalScopes(root, ["src/Alpha.php", "src/Beta.php"], {
      phpExecutable,
      useDaemon: false,
      declarationCache: { writePath: cachePath },
    });
    const daemon1 = await extractPhpLexicalScopes(root, ["src/Alpha.php"], {
      phpExecutable,
      useDaemon: true,
      declarationCache: { readPath: cachePath, writePath: stagedPath, dropPaths: ["src/Alpha.php"] },
    });
    assert.deepEqual(daemon1.get("src/Alpha.php"), oneShot.get("src/Alpha.php"));

    // Second request on the SAME warm resident PHP AST daemon picks up edited file immediately!
    await writeFile(join(root, "src", "Beta.php"), "<?php\nnamespace App;\nclass Beta {\n  public function updated(): void {}\n}\n");
    const daemon2 = await extractPhpLexicalScopes(root, ["src/Beta.php"], {
      phpExecutable,
      useDaemon: true,
      declarationCache: { readPath: cachePath, writePath: stagedPath, dropPaths: ["src/Beta.php"] },
    });
    const methodNames = daemon2.get("src/Beta.php")?.filter((s) => s.type === "method").map((s) => s.name);
    assert.deepEqual(methodNames, ["updated"]);
  } finally {
    stopPhpLexicalScopeDaemons();
    await rm(temp, { recursive: true, force: true });
  }
});

test("Phase C: SCIP PHP daemon URL enforces strict loopback-only boundary and reports rpc readiness", async () => {
  assert.equal(validateLoopbackScipPhpDaemonUrl("http://127.0.0.1:4329/index"), "http://127.0.0.1:4329/index");
  assert.equal(validateLoopbackScipPhpDaemonUrl("http://localhost:4329/index"), "http://localhost:4329/index");
  assert.equal(validateLoopbackScipPhpDaemonUrl("http://[::1]:4329/index"), "http://[::1]:4329/index");
  assert.throws(() => validateLoopbackScipPhpDaemonUrl("http://10.0.0.5:4329/index"), TypeError);
  assert.throws(() => validateLoopbackScipPhpDaemonUrl("https://127.0.0.1:4329/index"), TypeError);
  assert.throws(() => validateLoopbackScipPhpDaemonUrl("http://user:pass@127.0.0.1:4329/index"), TypeError);

  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-phase-c-rpc-")));
  try {
    const provider = new ScipPhpProvider(
      { async run() { return { stdout: "", stderr: "", exitCode: 0 }; } },
      { storageRoot: temp, daemonUrl: "http://127.0.0.1:4329/index", daemonToken: "secret-token" },
    );
    assert.deepEqual(provider.describeIncrementalReadiness(temp), { ready: true, reason: "scip_php_daemon_rpc" });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
