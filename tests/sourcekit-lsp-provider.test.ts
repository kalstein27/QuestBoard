import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SourceKitLspProvider } from "../src/adapters/code-intelligence/sourcekit-lsp-provider.js";
import { createConfiguredCodeMapService, resolveQuestBoardCodeMapConfig } from "../src/server/code-map-config.js";

test("Swift SourceKit provider stays opt-in and uses the Xcode toolchain", () => {
  const env = { QUESTBOARD_CODE_MAP: "1", QUESTBOARD_CODE_MAP_PROVIDER: "sourcekit-lsp" };
  const config = resolveQuestBoardCodeMapConfig(env);
  assert.equal(config?.provider, "sourcekit-lsp");
  assert.equal(config?.executable, "/usr/bin/xcrun");
  const service = createConfiguredCodeMapService(env);
  assert.equal(service?.providerId, "sourcekit-lsp");
  assert.equal(service?.capabilities.callTrace, true);
});

test("Swift SourceKit provider does not start a language server for projects without Swift", async () => {
  const provider = new SourceKitLspProvider({
    executable: "/does/not/exist",
    inventory: { listFiles: async () => [{ path: "src/main.ts" }] },
  });
  const graph = await provider.indexProject({ projectId: "only-ts", rootPath: "/virtual/project" });
  assert.deepEqual(graph.nodes, []);
  assert.deepEqual(graph.relations, []);
  assert.equal(graph.coverage?.languages[0]?.semanticEligibleFileCount, 0);
});

test("Swift SourceKit provider fails closed when a Swift project has no BSP configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-bsp-"));
  try {
    const provider = new SourceKitLspProvider({
      executable: "/does/not/exist",
      inventory: { listFiles: async () => [{ path: "Sources/Test.swift" }] },
    });
    await assert.rejects(
      provider.indexProject({ projectId: "unconfigured", rootPath: root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, "code_map_semantic_index_failed");
        assert.match(String(error.cause), /buildServer\.json/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Exercise the actual stdio LSP protocol and provider, without requiring Xcode in CI.
async function swiftLspFixture(root: string): Promise<string> {
  const executable = join(root, "mock-sourcekit");
  await writeFile(join(root, "buildServer.json"), "{}");
  await writeFile(executable, `#!${process.execPath}\n` + String.raw`
const { pathToFileURL, fileURLToPath } = require('node:url');
const { basename, join } = require('node:path');
const point = (line, character) => ({ line, character });
const range = (line, character) => ({ start: point(line, character), end: point(line, character + 6) });
const item = (name, uri, line = 0, column = 5) => ({ name, uri, kind: 12, range: range(line, column), selectionRange: range(line, column) });
const symbol = (name, line = 0, kind = 12) => ({ name, kind, range: range(line, 5), selectionRange: range(line, 5) });
const uriFor = name => pathToFileURL(join(process.cwd(), name)).href;
function answer(method, p) {
  if (method === 'initialize') {
    if (!p.capabilities.textDocument.documentSymbol?.hierarchicalDocumentSymbolSupport) throw new Error('hierarchical symbols required');
    return { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
  }
  const uri = p.textDocument?.uri ?? p.item?.uri;
  const file = basename(fileURLToPath(uri));
  if (file === 'LocalBudget.swift') {
    const total = 12, stride = 22, firstCall = 1 + total * stride;
    const localStart = index => 1 + index * stride;
    const children = Array.from({length: total}, (_, i) => ({
      name: 'local' + i + '()', kind: 12, selectionRange: range(localStart(i), 7),
      range: { start: point(localStart(i), 2), end: point(localStart(i) + 21, 3) }
    }));
    if (method === 'textDocument/documentSymbol') return [{
      ...symbol('outer()'), range: { start: point(0, 0), end: point(firstCall + total * 10, 1) }, children
    }];
    if (method === 'textDocument/prepareCallHierarchy')
      return p.position.line === 0 ? [item('outer()', uri)] : [];
    if (method === 'callHierarchy/outgoingCalls') return [];
    if (method === 'textDocument/definition') {
      answer.localBudget = (answer.localBudget ?? 0) + 1;
      if (answer.localBudget > 256) throw new Error('global definition budget exceeded');
      if (p.position.line >= firstCall)
        return { uri, range: range(localStart(Math.floor((p.position.line - firstCall) / 10)), 7) };
      return { uri: uriFor('B.swift'), range: range(0, 5) };
    }
  }
  if (file === 'Local.swift') {
    const block = (name, line, col, endLine, endCol, children = []) => ({
      name, kind: 12, selectionRange: range(line, col),
      range: { start: point(line, col - 5), end: point(endLine, endCol) }, children
    });
    if (method === 'textDocument/documentSymbol') return [
      block('outer()', 0, 5, 13, 1, [
        block('inner()', 1, 7, 9, 3, [block('nested()', 6, 9, 8, 5)])
      ]), block('unavailable()', 14, 5, 14, 22)
    ];
    if (method === 'textDocument/prepareCallHierarchy')
      return p.position.line === 0 ? [item('outer()', uri)] : [];
    if (method === 'callHierarchy/outgoingCalls') return [];
    if (method === 'textDocument/definition') {
      // Only these exact sites are real calls. Any request for an apparent
      // call in a comment, string, nested owner, declaration or sibling fails.
      if (p.position.line === 10 && p.position.character === 2)
        return { targetUri: uri, targetSelectionRange: range(1, 7) };
      if (p.position.line === 2 && p.position.character === 4)
        return { uri: uriFor('B.swift'), range: range(0, 5) };
      if (p.position.line === 3 && p.position.character === 4)
        return [{ uri: uriFor('B.swift'), range: range(0, 5) },
          { uri: uriFor('B.swift'), range: range(1, 5) }];
      if (p.position.line === 4 && p.position.character === 4)
        return { uri: uriFor('B.swift'), range: range(0, 6) }; // wrong column
      if (p.position.line === 7 && p.position.character === 6)
        return { uri: uriFor('B.swift'), range: range(0, 5) };
      throw new Error('unexpected definition probe ' + JSON.stringify(p.position));
    }
  }
  // Model SourceKit becoming ready for one owner only after other declarations are queried.
  if (file === 'W.swift') {
    if (method === 'textDocument/documentSymbol') return [symbol('early()', 0), symbol('later()', 1)];
    if (method === 'textDocument/prepareCallHierarchy') {
      if (p.position.line === 0) return answer.wLaterPrepared ? [item('early()', uri, 0)] : null;
      answer.wLaterPrepared = true;
      return [item('later()', uri, 1)];
    }
    if (method === 'callHierarchy/outgoingCalls') return p.item.name === 'early()'
      ? [{ to: item('target()', uriFor('B.swift')), fromRanges: [range(0, 15)] }] : [];
  }
  if (file === 'X.swift') {
    if (method === 'textDocument/documentSymbol') return [symbol('absent()', 0), symbol('available()', 1)];
    if (method === 'textDocument/prepareCallHierarchy') {
      if (p.position.line === 0) {
        answer.xAbsentQueries = (answer.xAbsentQueries ?? 0) + 1;
        return answer.xAbsentQueries > 2 ? [item('absent()', uri, 0)] : null;
      }
      return [item('available()', uri, 1)];
    }
    if (method === 'callHierarchy/outgoingCalls') return p.item.name === 'absent()'
      ? [{ to: item('target()', uriFor('B.swift')), fromRanges: [range(0, 16)] }] : [];
  }
  if (method === 'textDocument/documentSymbol') {
    if (file === 'E.swift') return null;
    if (file === 'F.swift' || file === 'I.swift') return [];
    if (file === 'G.swift') return [{ name: 'flat()', kind: 12, location: { uri, range: range(0, 5) } }];
    if (file === 'H.swift') return [symbol('caller()', 0)]; // stale SourceKit coordinates
    if (file === 'J.swift') return [symbol('target()', 0)]; // stale SourceKit coordinates
    if (file === 'K.swift') return [symbol('first()', 0)]; // partial documentSymbol list
    if (file === 'L.swift') return [symbol('maker()', 0)];
    if (file === 'M.swift') return [{ ...symbol('init()', 1), selectionRange: range(1, 2) }];
    if (file === 'N.swift') return [symbol('big()', 0)];
    if (file === 'O.swift' || file === 'P.swift' || file === 'Y.swift'
      || file === 'AC.swift' || file === 'AF.swift') return [symbol('caller()', 0)];
    if (file === 'Q.swift' || file === 'R.swift') return [
      { ...symbol('Alpha', 0, 23), children: [
        { ...symbol('reduce(value:nextValue:)', 1, 6), selectionRange: range(1, 7) },
      ] },
      { ...symbol('Beta', 5, 23), children: [
        { ...symbol('reduce(value:nextValue:)', 6, 6), selectionRange: range(6, 7) },
      ] },
    ];
    if (file === 'S.swift') return [
      { ...symbol('Alpha', 0, 23), children: [
        { ...symbol('reduce(value:nextValue:)', 1, 6), selectionRange: range(1, 7) },
        { ...symbol('reduce(value:nextValue:)', 2, 6), selectionRange: range(2, 7) },
      ] },
    ];
    if (file === 'T.swift') return [{ ...symbol('Worker', 0, 23), children: [
      symbol('outer()', 1, 6), symbol('sibling()', 8, 6),
    ] }];
    if (file === 'U.swift') return [symbol('caller()', 0)];
    if (file === 'V.swift') return [symbol('outer()', 0)];
    if (file === 'A.swift') return [{ ...symbol('Controller', 0, 23), children: [symbol('caller()', 1, 6)] }];
    return [symbol(file === 'B.swift' ? 'target()' : 'unknown()')];
  }
  if (method === 'textDocument/prepareCallHierarchy') {
    if (file === 'C.swift') return null;
    // The compiler index only understands its own stale line 0, while the
    // current source declares both functions on line 2.
    if (file === 'H.swift') return p.position.line === 0 ? [item('caller()', uri, 0)] : null;
    if (file === 'I.swift') return [item('caller()', uri, 0)];
    if (file === 'J.swift') return p.position.line === 0 ? [item('target()', uri, 0)] : null;
    if (file === 'K.swift') return p.position.line === 0 ? [item('first()', uri, 0)]
      : p.position.line === 1 ? [item('second()', uri, 0)] : null;
    if (file === 'L.swift') return [item('maker()', uri, 0)];
    if (file === 'M.swift') return [item('Widget.init()', uri, 1, 2)];
    if (file === 'N.swift') return [item('big()', uri, 0)];
    if (file === 'O.swift' || file === 'P.swift') return [item('caller()', uri, 0)];
    if (file === 'Q.swift' || file === 'R.swift') {
      if (p.position.line === 1) return [
        item((file === 'R.swift' ? 'Beta' : 'Alpha') + '.reduce(value:nextValue:)', uri, 6, 7),
      ];
      if (p.position.line === 6) return [
        item((file === 'R.swift' ? 'Alpha' : 'Beta') + '.reduce(value:nextValue:)', uri, 1, 7),
      ];
      return null;
    }
    if (file === 'S.swift') {
      if (p.position.line === 1) return [item('Alpha.reduce(value:nextValue:)', uri, 2, 7)];
      if (p.position.line === 2) return [item('Alpha.reduce(value:nextValue:)', uri, 1, 7)];
      return null;
    }
    if (file === 'T.swift') return p.position.line === 1
      ? [item('Worker.outer()', uri, 1, 5)]
      : p.position.line === 8 ? [item('Worker.sibling()', uri, 8, 5)] : null;
    if (file === 'U.swift') return [item('caller()', uri, 0)];
    if (file === 'V.swift') return [item('outer()', uri, 0)];
    if (file === 'Y.swift') return [item('caller()', uri, 0)];
    if (file === 'AC.swift' || file === 'AF.swift') return [item('caller()', uri, 0)];
    if (file === 'A.swift') return [item('caller()', uri, 1)];
    return [item(file === 'B.swift' ? 'target()' : 'unknown()', uri)];
  }
  if (method === 'callHierarchy/outgoingCalls') {
    if (file === 'D.swift') return null;
    if (file === 'I.swift') return [{
      to: item('target()', uriFor('B.swift')), fromRanges: [range(0, 16)],
    }];
    if (file === 'H.swift') return [{
      to: item('target()', uriFor('J.swift'), 0),
      fromRanges: [range(0, 16), range(0, 26), range(1, 16)],
    }];
    if (file === 'K.swift') return p.item.name === 'second()'
      ? [{ to: item('target()', uriFor('J.swift'), 0), fromRanges: [range(1, 16)] }] : [];
    if (file === 'L.swift') return [{
      to: item('Widget.init()', uriFor('M.swift'), 1, 2), fromRanges: [range(0, 15)],
    }];
    if (file === 'O.swift' || file === 'P.swift') return [{
      to: item('target()', uriFor('B.swift')), fromRanges: [range(0, 2)],
    }];
    if (file === 'Q.swift' || file === 'R.swift') return [{
      to: item('target()', uriFor('B.swift')),
      fromRanges: [range(p.item.name.startsWith('Alpha.') ? 7 : 2, 4)],
    }];
    if (file === 'T.swift') return p.item.name === 'Worker.outer()'
      ? [{ to: item('target()', uriFor('B.swift')),
        fromRanges: [range(6, 8), range(9, 8)] }] : [];
    if (file === 'U.swift') return [{ to: item('target()', uriFor('B.swift')),
      fromRanges: [range(0, 16), range(0, 45)] }];
    if (file === 'V.swift') return [{ to: item('target()', uriFor('B.swift')),
      fromRanges: [range(2, 4), range(4, 2)] }];
    if (file === 'Y.swift') return [
      { to: item('ScreenVideoRenderer.enqueue(_:codedSize:startsIndependentSequence:)', uriFor('Z.swift'), 1, 7),
        fromRanges: [range(1, 14), range(2, 14)] },
      // SourceKit can return a human-readable signature, not compact labels.
      // Match the current declaration before certifying the outgoing target.
      { to: item('ScreenVideoRenderer.enqueue(_ buffer: Int, codedSize: Int?)', uriFor('Z.swift'), 1, 7),
        fromRanges: [range(1, 14), range(2, 14)] },
      { to: item('ScreenVideoSampleSupply.enqueue(_:measuring:expectedGeneration:path:)', uriFor('AA.swift'), 1, 7),
        fromRanges: [range(1, 14), range(2, 14)] },
    ];
    if (file === 'AC.swift' || file === 'AF.swift') return [{
      to: item('ScreenVideoRenderer.enqueue(_:codedSize:startsIndependentSequence:)',
        uriFor('AE.swift'), 1, 7),
      fromRanges: [range(1, 14)],
    }];
    if (file !== 'A.swift') return [];
    // Compiler-index callees may carry the physical source URI rather than
    // the isolated workspace symlink URI. Both must normalize to the same node.
    const targetUri = p.item.uri.includes('/MacHost/')
      ? pathToFileURL(join(require('node:fs').realpathSync(join(process.cwd(), 'MacHost')),
        '..', 'B.swift')).href : uriFor('B.swift');
    return [
      { to: item('target()', targetUri), fromRanges: [range(1, 16), range(1, 26), range(1, 16)] },
      { to: item('unknown()', uriFor('C.swift')), fromRanges: [] },
      { to: item('external()', 'file:///outside/External.swift'), fromRanges: [range(1, 40)] },
    ];
  }
  if (method === 'textDocument/definition') {
    if (file === 'AC.swift') return { uri: uriFor('AD.swift'), range: range(1, 7) };
    if (file === 'AF.swift') return [
      { uri: uriFor('AD.swift'), range: range(1, 7) },
      { uri: uriFor('AE.swift'), range: range(1, 7) },
    ];
    return null;
  }
  throw new Error('unexpected method ' + method);
}
let buffer = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const header = buffer.indexOf('\r\n\r\n');
    if (header < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, header).toString())[1]);
    if (buffer.length < header + 4 + size) return;
    const message = JSON.parse(buffer.subarray(header + 4, header + 4 + size).toString());
    buffer = buffer.subarray(header + 4 + size);
    if (message.id == null) continue;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message.method, message.params) }));
    process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
    process.stdout.write(body);
  }
});
`, { mode: 0o700 });
  return executable;
}

test("Swift hierarchical symbols preserve exact calls and report unresolved functions as partial coverage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "questboard-swift-calls-"));
  const root = join(parent, "project");
  const alias = join(parent, "alias");
  try {
    await mkdir(root);
    await symlink(root, alias, "dir");
    const executable = await swiftLspFixture(root);
    const files = ["A.swift", "B.swift", "C.swift", "D.swift", "E.swift", "F.swift", "G.swift"];
    for (const path of files) await writeFile(join(root, path), path === "A.swift"
      ? "struct Controller {\nfunc caller() { target(); target() }\n}\n"
      : path === "B.swift" ? "func target() {}\n" : path === "F.swift" ? "// empty\n" : "func unknown() {}\n");
    const observations: unknown[] = [];
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => files.map(path => ({ path })) },
      onFileResult: result => observations.push(result),
    });
    const graph = await provider.indexProject({ projectId: "swift-calls", rootPath: alias });
    assert.equal(graph.rootPath, alias);
    assert.equal(graph.coverage?.degraded, true);
    assert.equal(graph.coverage?.languages[0]?.semanticEligibleFileCount, 7);
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 3);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics, {
      attemptedCount: 5, preparedCount: 4, resolvedCount: 3,
      partiallyIndexedFileCount: 1, missingDeclarationPositionCount: 1,
      rejectedEvidenceRangeCount: 0,
      deduplicatedEvidenceRangeCount: 1, rejectedEvidenceReasons: [],
      failureReasons: [
        { reason: "outgoing_unavailable", functionCount: 1 },
        { reason: "prepare_empty", functionCount: 1 },
      ],
      failureExamples: [
        { path: "C.swift", symbol: "unknown", lspLine: 1, reason: "prepare_empty" },
        { path: "D.swift", symbol: "unknown", lspLine: 1, reason: "outgoing_unavailable" },
      ],
    });
    assert.equal(graph.relations.length, 1);
    const relation = graph.relations[0]!;
    assert.equal(relation.kind, "calls");
    assert.equal(graph.nodes.find(node => node.id === relation.from)?.name, "caller");
    assert.equal(graph.nodes.find(node => node.id === relation.to)?.name, "target");
    assert.deepEqual(relation.evidence?.map(e => [e.location.path, e.location.startLine, e.location.startColumn]),
      [["A.swift", 2, 17], ["A.swift", 2, 27]]);
    assert.equal(relation.provenance?.[0]?.providerId, "sourcekit-lsp");
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFileGapReasons, [
      { reason: "call_hierarchy_unavailable", fileCount: 1 },
      { reason: "document_symbol_positions_unavailable", fileCount: 1 },
      { reason: "document_symbols_unavailable", fileCount: 1 },
      { reason: "outgoing_calls_unavailable", fileCount: 1 },
    ]);
    assert.deepEqual(observations, [
      { path: "A.swift", indexed: true, discoveredFunctions: 1, preparedFunctions: 1, resolvedFunctions: 1 },
      { path: "B.swift", indexed: true, discoveredFunctions: 1, preparedFunctions: 1, resolvedFunctions: 1 },
      { path: "C.swift", indexed: false, reason: "call_hierarchy_unavailable", discoveredFunctions: 1, preparedFunctions: 0, resolvedFunctions: 0 },
      { path: "D.swift", indexed: false, reason: "outgoing_calls_unavailable", discoveredFunctions: 1, preparedFunctions: 1, resolvedFunctions: 0 },
      { path: "E.swift", indexed: false, reason: "document_symbols_unavailable", discoveredFunctions: 1, preparedFunctions: 1, resolvedFunctions: 1 },
      { path: "F.swift", indexed: true, discoveredFunctions: 0, preparedFunctions: 0, resolvedFunctions: 0 },
      { path: "G.swift", indexed: false, reason: "document_symbol_positions_unavailable", discoveredFunctions: 1, preparedFunctions: 0, resolvedFunctions: 0 },
    ]);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("Swift probes SourceKit for lexical functions when documentSymbol returns an empty array", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-empty-symbols-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "I.swift"), "func caller() { target() }\n");
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () => ["B.swift", "I.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "empty-doc-symbol", rootPath: root });
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 2);
    assert.equal(graph.relations.length, 1);
    assert.deepEqual(graph.relations[0]?.evidence?.map(e => [e.location.path, e.location.startLine]),
      [["I.swift", 1]]);
    assert.equal(graph.nodes.find(n => n.id === graph.relations[0]?.to)?.name, "target");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift queries stale SourceKit coordinates but normalizes verified current-source declarations and calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-stale-"));
  try {
    const executable = await swiftLspFixture(root);
    // The old position also contains a same-name call in unrelated current
    // source. It must not steal the caller's shifted evidence.
    await writeFile(join(root, "H.swift"), "let ghost = target()\n// old\nfunc caller() { target(); target() }\n");
    await writeFile(join(root, "J.swift"), "// old\n// old\nfunc target() {}\n");
    await writeFile(join(root, "K.swift"), "func first() {}\nfunc second() { target() }\n");
    const observations: Array<{ path: string; indexed: boolean; reason?: string }> = [];
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["H.swift", "J.swift", "K.swift"].map(path => ({ path })) },
      onFileResult: result => observations.push(result),
    });
    const graph = await provider.indexProject({ projectId: "stale-swift", rootPath: root });
    const caller = graph.nodes.find(node => node.name === "caller");
    const target = graph.nodes.find(node => node.name === "target");
    const second = graph.nodes.find(node => node.name === "second");
    assert.equal(caller?.location?.startLine, 3);
    assert.equal(target?.location?.startLine, 3);
    assert.equal(second?.location?.startLine, 2); // recovered from an incomplete documentSymbol response
    assert.equal(graph.relations.length, 2);
    assert.deepEqual(graph.relations.find(rel => rel.from === caller?.id)?.evidence
      ?.map(item => item.location.startLine), [3, 3]);
    assert.equal(graph.relations.find(rel => rel.from === second?.id)?.to, target?.id);
    assert.deepEqual(observations.map(entry => [entry.path, entry.indexed]),
      [["H.swift", true], ["J.swift", true], ["K.swift", true]]);
    assert.equal(graph.coverage?.languages[0]?.semanticFileGapReasons, undefined);
    assert.equal(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.partiallyIndexedFileCount, 0);
    assert.equal(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.rejectedEvidenceRangeCount, 0);
    assert.equal(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.deduplicatedEvidenceRangeCount, 1);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.rejectedEvidenceReasons,
      []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift binds stale duplicate method selections to their verified qualified owners only", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-qualified-owner-"));
  try {
    const executable = await swiftLspFixture(root);
    const methods = [
      "struct Alpha {",
      "  func reduce(value: Int, nextValue: Int) {",
      "    target()",
      "  }",
      "}",
      "struct Beta {",
      "  func reduce(value: Int, nextValue: Int) {",
      "    target()",
      "  }",
      "}",
    ].join("\n") + "\n";
    await writeFile(join(root, "Q.swift"), methods);
    // This fixture deliberately returns the other owner's qualified name.
    await writeFile(join(root, "R.swift"), methods);
    await writeFile(join(root, "S.swift"), [
      "struct Alpha {",
      "  func reduce(value: Int, nextValue: Int) { target() }",
      "  func reduce(value: String, nextValue: String) { target() }",
      "}",
    ].join("\n") + "\n");
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "Q.swift", "R.swift", "S.swift"].map(path => ({ path })) },
    });
    const graph = await provider.indexProject({ projectId: "qualified-owner", rootPath: root });
    const qCallers = graph.nodes.filter(node => node.name === "reduce" && node.location?.path === "Q.swift");
    assert.deepEqual(qCallers.map(node => node.location!.startLine).sort((a, b) => a! - b!), [2, 7]);
    assert.equal(graph.nodes.some(node => node.name === "reduce" && node.location?.path === "R.swift"), false);
    assert.equal(graph.nodes.some(node => node.name === "reduce" && node.location?.path === "S.swift"), false,
      "same-owner overloads with identical LSP signatures must remain unresolved");
    assert.deepEqual(graph.relations.filter(rel => qCallers.some(node => node.id === rel.from))
      .flatMap(rel => rel.evidence?.map(entry => entry.location.startLine) ?? []).sort((a, b) => a! - b!),
      [3, 8]);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFileGapReasons,
      [{ reason: "call_hierarchy_unavailable", fileCount: 2 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift constructor calls retain proven call sites when source spells Widget() rather than init()", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-constructor-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "L.swift"), "func maker() { Widget() }\n");
    await writeFile(join(root, "M.swift"), "struct Widget {\n  init() {}\n}\n");
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["L.swift", "M.swift"].map(path => ({ path })) },
    });
    const graph = await provider.indexProject({ projectId: "constructor-swift", rootPath: root });
    const call = graph.relations.find(relation => relation.kind === "calls");
    assert.equal(graph.nodes.find(node => node.id === call?.to)?.name, "init");
    assert.deepEqual(call?.evidence?.map(item => [item.location.path, item.location.startLine]),
      [["L.swift", 1]]);
    assert.equal(graph.coverage?.degraded, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift file and function caps expose skipped files instead of silently claiming coverage", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-limits-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "H.swift"), "// old\n// old\nfunc caller() { target() }\n");
    await writeFile(join(root, "Z.swift"), " ".repeat(768 * 1024 + 1));
    const observations: Array<{ path: string; indexed: boolean; reason?: string }> = [];
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "H.swift", "Z.swift"].map(path => ({ path })) },
      maxFunctions: 3, onFileResult: result => observations.push(result),
    });
    const graph = await provider.indexProject({ projectId: "limited-swift", rootPath: root });
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 2);
    assert.deepEqual(observations.map(entry => [entry.path, entry.reason ?? null]),
      [["B.swift", null], ["H.swift", null], ["Z.swift", "file_size_or_content_limit"]]);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFileGapReasons,
      [{ reason: "file_size_or_content_limit", fileCount: 1 }]);
    const capped = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "H.swift"].map(path => ({ path })) },
      maxFunctions: 1, onFileResult: result => observations.push(result),
    });
    const partial = await capped.indexProject({ projectId: "capped-swift", rootPath: root });
    assert.equal(partial.coverage?.degraded, true);
    assert.deepEqual(observations.slice(-2).map(entry => [entry.path, entry.reason ?? null]),
      [["B.swift", null], ["H.swift", "function_limit"]]);
    assert.deepEqual(partial.coverage?.languages[0]?.semanticFileGapReasons,
      [{ reason: "function_limit", fileCount: 1 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift target-scale source is no longer skipped at the former 512 KiB limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-large-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "N.swift"), "func big() {}\n" + " ".repeat(532_831));
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => [{ path: "N.swift" }] },
    });
    const graph = await provider.indexProject({ projectId: "large-swift", rootPath: root });
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 1);
    assert.equal(graph.coverage?.languages[0]?.semanticFileGapReasons, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift multiline nearby source evidence is recovered but ambiguous evidence is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-nearby-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "O.swift"), "func caller() {\n  target(\n    1\n  )\n}\n");
    await writeFile(join(root, "P.swift"), "func caller() {\n  target()\n  target()\n}\n");
    const provider = new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "O.swift", "P.swift"].map(path => ({ path })) },
    });
    const graph = await provider.indexProject({ projectId: "nearby-swift", rootPath: root });
    const from = graph.nodes.find(node => node.name === "caller" && node.location?.path === "O.swift");
    const relation = graph.relations.find(rel => rel.from === from?.id);
    assert.deepEqual(relation?.evidence?.map(ev => [ev.location.path, ev.location.startLine]),
      [["O.swift", 2]]);
    assert.equal(graph.relations.some(rel =>
      graph.nodes.find(node => node.id === rel.from)?.location?.path === "P.swift"), false);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.rejectedEvidenceReasons,
      [{ reason: "ambiguous_nearby_site", rangeCount: 1 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift callee labels reject stale same-name links for inline and multiline calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-callee-labels-"));
  try {
    const executable = await swiftLspFixture(root);
    const source = [
      "func caller() {",
      "  videoSupply.enqueue(item, measuring: true)",
      "  videoSupply.enqueue(",
      "    item, measuring: wrap(enabled: true)",
      "  )",
      "}",
    ].join("\n") + "\n";
    await writeFile(join(root, "Y.swift"), source);
    await writeFile(join(root, "Z.swift"), [
      "struct ScreenVideoRenderer {",
      "  @discardableResult",
      "  func enqueue(",
      "    _ sampleBuffer: CMSampleBuffer,",
      "    codedSize: CGSize?,",
      "    startsIndependentSequence: Bool = false",
      "  ) async -> EnqueueResult {}",
      "}",
    ].join("\n") + "\n");
    await writeFile(join(root, "AA.swift"),
      "struct ScreenVideoSampleSupply {\n  func enqueue(_ item: Int, measuring: Bool) {}\n}\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () =>
        ["Y.swift", "Z.swift", "AA.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "callee-labels", rootPath: root });
    assert.equal(graph.relations.length, 1, "matching name and position alone must not certify a callee");
    const target = graph.nodes.find(node => node.id === graph.relations[0]?.to);
    assert.equal(target?.location?.path, "AA.swift");
    assert.deepEqual(graph.relations[0]?.evidence?.map(e => [e.location.path, e.location.startLine]),
      [["Y.swift", 2], ["Y.swift", 3]]);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.rejectedEvidenceReasons,
      [{ reason: "callee_label_mismatch", rangeCount: 4 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift recovers a stale outgoing target only through a unique SourceKit definition", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-definition-"));
  try {
    const executable = await swiftLspFixture(root);
    const source = "func caller() {\n  videoSupply.enqueue(item, measuring: true)\n}\n";
    await writeFile(join(root, "AC.swift"), source);
    await writeFile(join(root, "AF.swift"), source);
    await writeFile(join(root, "AD.swift"),
      "struct ScreenVideoSampleSupply {\n  func enqueue(_ item: Int, measuring: Bool) {}\n}\n");
    await writeFile(join(root, "AE.swift"),
      "struct ScreenVideoRenderer {\n  func enqueue(_ item: Int, codedSize: Int?) {}\n}\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () =>
        ["AC.swift", "AF.swift", "AD.swift", "AE.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "definition-recovery", rootPath: root });
    const caller = graph.nodes.find(node => node.name === "caller" && node.location?.path === "AC.swift");
    const edges = graph.relations.filter(relation => relation.from === caller?.id);
    assert.equal(edges.length, 1);
    const target = graph.nodes.find(node => node.id === edges[0]?.to);
    assert.equal(target?.location?.path, "AD.swift");
    assert.equal(edges[0]?.evidence?.[0]?.label, "SourceKit-LSP definition");
    assert.deepEqual(edges[0]?.evidence?.map(entry => [entry.location.path, entry.location.startLine]),
      [["AC.swift", 2]]);
    const ambiguousCaller = graph.nodes.find(node => node.name === "caller" && node.location?.path === "AF.swift");
    assert.equal(graph.relations.some(relation => relation.from === ambiguousCaller?.id), false);
    assert.equal(graph.relations.some(relation =>
      graph.nodes.find(node => node.id === relation.to)?.location?.path === "AE.swift"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift local functions cannot truncate their parent caller or admit a sibling's call", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-nested-caller-span-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "T.swift"), [
      "struct Worker {",
      "    private func outer() {",
      "        let gate: Bool = {",
      "            func isReady() -> Bool { return true }",
      "            return isReady()",
      "        }()",
      "        target()",
      "    }",
      "    private func sibling() {",
      "        target()",
      "    }",
      "}",
    ].join("\n") + "\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () => ["B.swift", "T.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "nested-caller-span", rootPath: root });
    const outer = graph.nodes.find(node => node.name === "outer" && node.location?.path === "T.swift");
    const relation = graph.relations.find(rel => rel.from === outer?.id && rel.kind === "calls");
    assert.ok(relation, "outgoing call after the nested function must be recovered");
    assert.deepEqual(relation.evidence?.map(e => [e.location.startLine, e.location.startColumn]),
      [[7, 9]], "the sibling function's call must not be attributed to outer");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift same-line calls after a caller's closing brace cannot become its evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-inline-body-end-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "U.swift"),
      "func caller() { target() }; func sibling() { target() }\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () => ["B.swift", "U.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "inline-body-end", rootPath: root });
    const caller = graph.nodes.find(node => node.name === "caller" && node.location?.path === "U.swift");
    const relation = graph.relations.find(rel => rel.from === caller?.id && rel.kind === "calls");
    assert.deepEqual(relation?.evidence?.map(e => e.location.startColumn), [17]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift parent call evidence never borrows a nested local function's call site", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-local-call-owner-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "V.swift"), [
      "func outer() {",
      "  func inner() {",
      "    target()",
      "  }",
      "  target()",
      "}",
    ].join("\n") + "\n");
    // SourceKit can include nested-local calls in an outer function's outgoing ranges.
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () => ["B.swift", "V.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "local-call-owner", rootPath: root });
    const outer = graph.nodes.find(node => node.name === "outer" && node.location?.path === "V.swift");
    const relation = graph.relations.find(rel => rel.from === outer?.id && rel.kind === "calls");
    assert.deepEqual(relation?.evidence?.map(e => [e.location.startLine, e.location.startColumn]),
      [[5, 3]], "nested inner() call cannot be attributed to outer()");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Swift local definition fallback recovers exact calls without claiming complete hierarchy", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-local-definition-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "Local.swift"), [
      "func outer() {",                // 0
      "  func inner() {",              // 1
      "    target()",                  // 2 verified
      "    target()",                  // 3 ambiguous
      "    target()",                  // 4 shifted target
      "    // target()",               // 5 comment
      "    func nested() {",           // 6
      "      target()",                // 7 nested owner
      "    }",                         // 8
      "  }",                           // 9
      "  inner()",                     // 10 verified
      '  let _ = "inner()"',           // 11 string
      "  // inner()",                  // 12 comment
      "}",                             // 13
      "func unavailable() {}",         // 14 not local
    ].join("\n") + "\n");
    const graph = await new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "Local.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "local-definition", rootPath: root });
    const byId = new Map(graph.nodes.map(node => [node.id, node.name]));
    const edges = graph.relations.filter(rel => rel.kind === "calls").map(rel =>
      [byId.get(rel.from), byId.get(rel.to), rel.evidence?.map(e => e.location.startLine)]);
    assert.deepEqual(edges, [["outer", "inner", [11]], ["inner", "target", [3]],
      ["nested", "target", [8]]]);
    assert.ok(graph.relations.every(rel => rel.evidence?.every(e =>
      e.label === "SourceKit-LSP local definition")));
    assert.equal(graph.nodes.some(node => node.name === "unavailable"), false);
    const diagnostics = graph.coverage?.languages[0]?.semanticFunctionDiagnostics;
    assert.equal(diagnostics?.resolvedCount, 2);
    assert.deepEqual(diagnostics?.failureReasons, [{ reason: "prepare_empty", functionCount: 3 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift local definition fallback observes per-owner and whole-index request budgets", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-local-budget-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    const declarations = Array.from({ length: 12 }, (_, i) =>
      ["  func local" + i + "() {", ...Array(20).fill("    target()"), "  }"]).flat();
    const calls = Array.from({ length: 12 }, (_, i) => Array(10).fill("  local" + i + "()")).flat();
    await writeFile(join(root, "LocalBudget.swift"),
      ["func outer() {", ...declarations, ...calls, "}"].join("\n") + "\n");
    const graph = await new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "LocalBudget.swift"].map(path => ({ path })) },
    }).indexProject({ projectId: "local-budget", rootPath: root });
    const byId = new Map(graph.nodes.map(node => [node.id, node.name]));
    const edges = graph.relations.filter(rel => rel.kind === "calls");
    assert.equal(edges.reduce((sum, edge) => sum + (edge.evidence?.length ?? 0), 0), 256);
    for (const edge of edges) assert.ok((edge.evidence?.length ?? 0) <=
      (byId.get(edge.from) === "outer" ? 8 : 16));
    assert.equal(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.resolvedCount, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift retries initially empty preparation once after scanning the same file", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-deferred-prepare-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "W.swift"), "func early() { target() }\nfunc later() {}\n");
    const observations: unknown[] = [];
    const graph = await new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "W.swift"].map(path => ({ path })) },
      onFileResult: result => observations.push(result),
    }).indexProject({ projectId: "deferred-prepare", rootPath: root });
    assert.deepEqual(observations.find(item => (item as { path: string }).path === "W.swift"), {
      path: "W.swift", indexed: true, discoveredFunctions: 2, preparedFunctions: 2, resolvedFunctions: 2,
    });
    const call = graph.relations.find(rel =>
      graph.nodes.find(node => node.id === rel.from)?.name === "early");
    assert.equal(graph.nodes.find(node => node.id === call?.to)?.name, "target");
    assert.deepEqual(call?.evidence?.map(e => [e.location.path, e.location.startLine, e.location.startColumn]),
      [["W.swift", 1, 16]]);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.failureReasons, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Swift persistent empty preparation stops after one deferred retry without invented calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-persistent-prepare-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "X.swift"), "func absent() { target() }\nfunc available() {}\n");
    const observations: unknown[] = [];
    const graph = await new SourceKitLspProvider({ executable,
      inventory: { listFiles: async () => ["B.swift", "X.swift"].map(path => ({ path })) },
      onFileResult: result => observations.push(result),
    }).indexProject({ projectId: "persistent-prepare", rootPath: root });
    assert.deepEqual(observations.find(item => (item as { path: string }).path === "X.swift"), {
      path: "X.swift", indexed: false, reason: "call_hierarchy_unavailable",
      discoveredFunctions: 2, preparedFunctions: 1, resolvedFunctions: 1,
    });
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.failureReasons,
      [{ reason: "prepare_empty", functionCount: 1 }]);
    assert.equal(graph.nodes.some(node => node.name === "absent"), false);
    assert.equal(graph.relations.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift skips redundant deferred prepare retries for files with zero prepared owners", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-skip-empty-file-retry-"));
  try {
    const executable = join(root, "count-sourcekit");
    await writeFile(join(root, "buildServer.json"), "{}");
    await writeFile(join(root, "A.swift"), "func indexed() {}\n");
    await writeFile(join(root, "Unbuilt.swift"), "func one() {}\nfunc two() {}\nfunc three() {}\n");
    const logPath = join(root, "prepare-count.log");
    await writeFile(executable, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const { fileURLToPath } = require("node:url");
const logPath = ${JSON.stringify(logPath)};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const i = buf.indexOf("\r\n\r\n");
    if (i < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, i).toString())[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString());
    buf = buf.subarray(i + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result = null;
    if (msg.method === "initialize") result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    if (msg.method === "textDocument/documentSymbol") {
      const f = basename(fileURLToPath(msg.params.textDocument.uri));
      if (f === "A.swift") {
        const r = { start: { line: 0, character: 5 }, end: { line: 0, character: 12 } };
        result = [{ name: "indexed()", kind: 12, range: r, selectionRange: r }];
      } else {
        result = [0, 1, 2].map((line, idx) => {
          const name = ["one", "two", "three"][idx];
          const r = { start: { line, character: 5 }, end: { line, character: 5 + name.length } };
          return { name: name + "()", kind: 12, range: r, selectionRange: r };
        });
      }
    }
    if (msg.method === "textDocument/prepareCallHierarchy") {
      const f = basename(fileURLToPath(msg.params.textDocument.uri));
      fs.appendFileSync(logPath, f + ":" + msg.params.position.line + "\n");
      if (f === "A.swift") {
        const r = { start: { line: 0, character: 5 }, end: { line: 0, character: 12 } };
        result = [{ name: "indexed()", kind: 12, range: r, selectionRange: r, uri: msg.params.textDocument.uri }];
      } else {
        result = [];
      }
    }
    if (msg.method === "callHierarchy/outgoingCalls") result = [];
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o700 });
    const graph = await new SourceKitLspProvider({
      executable,
      inventory: { listFiles: async () => [{ path: "A.swift" }, { path: "Unbuilt.swift" }] },
    }).indexProject({ projectId: "skip-empty-retry", rootPath: root });
    const calls = (await readFile(logPath, "utf8")).trim().split("\n").filter(l => l.startsWith("Unbuilt.swift:"));
    assert.equal(calls.length, 3);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.failureReasons,
      [{ reason: "prepare_empty", functionCount: 3 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift supplemental Xcode context preserves original paths and source-proven calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-multiple-builds-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "buildServer.json"), JSON.stringify({ build_root: root }));
    await mkdir(join(root, "MacHost"));
    await mkdir(join(root, "MacDerived", "Logs", "Build"), { recursive: true });
    await mkdir(join(root, "MacDerived", "Index.noindex", "DataStore"), { recursive: true });
    await symlink(join(root, "MacDerived"), join(root, "MacAlias"));
    await writeFile(join(root, "MacDerived", "Logs", "Build", "mac.xcactivitylog"), "mock log");
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "MacHost", "A.swift"),
      "struct Controller {\nfunc caller() { target(); target() }\n}\n");
    const parser = join(root, "xcode-build-server");
    await writeFile(parser, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "parse") process.exit(3);
const path = require("node:path");
const bsp = JSON.parse(fs.readFileSync(path.join(path.dirname(args[args.indexOf("-o") + 1]), "buildServer.json"), "utf8"));
const expected = path.join(path.dirname(path.dirname(path.dirname(args[args.indexOf("-l") + 1]))), "Index.noindex", "DataStore");
if (bsp.indexStorePath !== expected) process.exit(4);
fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify([{ module_name: "MacHost" }]));
`, { mode: 0o700 });
    const observed: string[] = [];
    const graph = await new SourceKitLspProvider({
      executable, buildServerExecutable: parser,
      inventory: { listFiles: async () => [
        { path: "B.swift" }, { path: "MacHost/A.swift" },
      ] },
      supplementalBuilds: [{ sourcePrefixes: ["MacHost/"], logsPath: "MacAlias/Logs/Build" }],
      onFileResult: result => observed.push(result.path),
    }).indexProject({ projectId: "multi-context", rootPath: root });
    assert.equal(graph.rootPath, root);
    assert.deepEqual(observed.sort(), ["B.swift", "MacHost/A.swift"]);
    assert.equal(graph.coverage?.languages[0]?.semanticEligibleFileCount, 2);
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 2);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFunctionDiagnostics?.failureReasons, []);
    const caller = graph.nodes.find(node => node.name === "caller");
    const target = graph.nodes.find(node => node.name === "target");
    assert.equal(caller?.location?.path, "MacHost/A.swift");
    assert.equal(target?.location?.path, "B.swift");
    assert.equal(graph.relations.length, 1);
    const call = graph.relations[0]!;
    assert.equal(call.from, caller?.id);
    assert.equal(call.to, target?.id);
    assert.deepEqual(call.evidence?.map(evidence => [
      evidence.location.path, evidence.location.startLine, evidence.location.startColumn,
    ]), [["MacHost/A.swift", 2, 17], ["MacHost/A.swift", 2, 27]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Swift supplemental build without compiler records fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-missing-mac-flags-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "buildServer.json"), JSON.stringify({ build_root: root }));
    await mkdir(join(root, "MacHost"));
    await mkdir(join(root, "MacLogs"));
    await mkdir(join(root, "MacIndex"), { recursive: true });
    await writeFile(join(root, "MacLogs", "empty.xcactivitylog"), "empty");
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    await writeFile(join(root, "MacHost", "A.swift"), "struct Controller {\nfunc caller() {}\n}\n");
    const parser = join(root, "xcode-build-server");
    await writeFile(parser, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf("-o") + 1], "[]");
`, { mode: 0o700 });
    await assert.rejects(new SourceKitLspProvider({
      executable, buildServerExecutable: parser,
      inventory: { listFiles: async () => [
        { path: "B.swift" }, { path: "MacHost/A.swift" },
      ] },
      supplementalBuilds: [{ sourcePrefixes: ["MacHost/"], logsPath: "MacLogs", indexStorePath: join(root, "MacIndex") }],
    }).indexProject({ projectId: "no-mac-flags", rootPath: root }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "code_map_semantic_index_failed");
      assert.match(String(error.cause), /No usable supplemental Swift compiler commands/);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});



test("Swift unresolved outgoing calls cannot replace the last-good graph with empty semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-unresolved-"));
  try {
    const executable = await swiftLspFixture(root);
    await writeFile(join(root, "D.swift"), "func unknown() {}\n");
    const provider = new SourceKitLspProvider({ executable, inventory: { listFiles: async () => [{ path: "D.swift" }] } });
    await assert.rejects(provider.indexProject({ projectId: "swift-unresolved", rootPath: root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, "code_map_semantic_index_failed");
        assert.match(String(error.cause), /no resolved outgoing call hierarchies/);
        return true;
      });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("configured Swift Code Map preserves last-good instead of persisting a file-only graph", async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-guard-"));
  try {
    await writeFile(join(root, "Test.swift"), "func hello() {}\n");
    const service = createConfiguredCodeMapService({
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDER: "sourcekit-lsp",
    });
    assert.ok(service);
    await assert.rejects(
      service.refresh({ projectId: "guarded-swift", rootPath: root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, "code_map_semantic_index_failed");
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Swift LSP session reaps its owned helper process before the next index context", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "questboard-swift-owned-lsp-"));
  let helperPid: number | undefined;
  const helperAlive = () => {
    if (!helperPid) return false;
    try {
      const state = execFileSync("/bin/ps", ["-p", String(helperPid), "-o", "stat="], {
        encoding: "utf8", timeout: 1000,
      }).trim();
      return Boolean(state && !state.startsWith("Z"));
    } catch { return false; }
  };
  try {
    const executable = await swiftLspFixture(root);
    const source = await readFile(executable, "utf8");
    const helper = [
      'const { spawn: spawnHelper } = require("node:child_process");',
      'const { writeFileSync: saveHelperPid } = require("node:fs");',
      'const helper = spawnHelper(process.execPath, ["-e", "setInterval(()=>{},10000)"], { stdio: "ignore" });',
      'saveHelperPid("helper.pid", String(helper.pid));',
    ].join("\n");
    assert.ok(source.includes("const { pathToFileURL, fileURLToPath }"));
    await writeFile(executable, source.replace(
      "const { pathToFileURL, fileURLToPath }",
      helper + "\nconst { pathToFileURL, fileURLToPath }",
    ), { mode: 0o700 });
    await writeFile(join(root, "B.swift"), "func target() {}\n");
    const graph = await new SourceKitLspProvider({
      executable, inventory: { listFiles: async () => [{ path: "B.swift" }] },
    }).indexProject({ projectId: "owned-session-cleanup", rootPath: root });
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 1);
    helperPid = Number(await readFile(join(root, "helper.pid"), "utf8"));
    for (let attempt = 0; attempt < 10 && helperAlive(); attempt++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(helperAlive(), false, "Closing the LSP must reap its compiler helpers");
  } finally {
    if (helperAlive()) {
      try { process.kill(helperPid!, "SIGKILL"); } catch { /* helper already exited */ }
    }
    await rm(root, { recursive: true, force: true });
  }
});
