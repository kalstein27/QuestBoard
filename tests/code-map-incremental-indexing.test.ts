import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  type CodeGraphSnapshot,
  type CodeIntelligenceProvider,
} from "../src/application/code-intelligence.js";
import { CompositeCodeIntelligenceProvider } from "../src/application/composite-code-intelligence-provider.js";
import { CodeMapService } from "../src/application/code-map-service.js";
import { FileSystemCodeFileInventory } from "../src/adapters/code-intelligence/file-inventory.js";
import {
  FileSystemCodeMapPersistedSnapshotStore,
  FileSystemCodeMapSourceStateProvider,
} from "../src/adapters/code-intelligence/code-map-persistence.js";
import { SourceKitLspProvider } from "../src/adapters/code-intelligence/sourcekit-lsp-provider.js";
import { createConfiguredCodeMapRuntime } from "../src/server/code-map-config.js";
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

    // Modifying an existing indexed source file mid-index must still fail closed!
    await writeFile(join(root, "A.ts"), "export function alphaV2() { return 1; }\n");
    injectDuringIndex = async () => {
      await writeFile(join(root, "A.ts"), "export function alphaChangedMidIndex() { return 2; }\n");
    };
    await assert.rejects(
      service.refresh({ projectId: "p1", rootPath: root }),
      /Source changed during indexing/,
    );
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
  skip: process.platform === "win32", timeout: 25_000,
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
  skip: process.platform === "win32", timeout: 25_000,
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
