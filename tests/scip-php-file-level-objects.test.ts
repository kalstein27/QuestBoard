import assert from "node:assert/strict";
import test from "node:test";
import { normalizeScipGraph, parseScipJsonIndex, type ScipPhpLexicalScope } from "../src/adapters/code-intelligence/scip-normalizer.js";
import { materializeCodeFileHierarchy } from "../src/application/code-map-hierarchy.js";
import { queryCodeGraph } from "../src/application/code-map-query.js";
import { deriveCodeSourceSubsystems } from "../src/application/code-map-subsystems.js";
import { extractPhpLexicalScopes, phpFileStaticReturnContext } from "../src/adapters/code-intelligence/php-lexical-scopes.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prefix = "scip-php composer demo/pkg 1.0 ";
const klass = prefix + "src/Worker.php/Domain\\Worker#";
const method = klass + "start().";

function fixture() {
  const instantiations = Array.from({ length: 7 }, (_, i) => ({
    className: "Domain\\Worker",
    nameRange: [i + 1, 12, i + 1, 18] as const,
  }));
  const calls = Array.from({ length: 7 }, (_, i) => ({
    className: "Domain\\Worker", name: "start",
    nameRange: [i + 1, 23, i + 1, 28] as const,
    callStyle: "object" as const,
  }));
  const scopes = new Map<string, readonly ScipPhpLexicalScope[]>([
    ["src/Worker.php", [
      { type: "class", className: "Domain\\Worker",
        range: [1, 0, 4, 1], nameRange: [1, 6, 1, 12], ancestors: [] },
      { type: "method", name: "start", className: "Domain\\Worker",
        range: [2, 0, 2, 38], nameRange: [2, 18, 2, 23] },
    ]],
    ["src/bootstrap.php", [
      { type: "file", range: [0, 0, 9, 1],
        instantiations, calls,
        unresolvedCalls: [
          { name: "start", nameRange: [8, 12, 8, 17] },
        ] },
    ]],
  ]);
  const index = parseScipJsonIndex({ documents: [
    { relativePath: "src/Worker.php", language: "php",
      symbols: [
        { symbol: klass, displayName: "Worker", kind: "Class" },
        { symbol: method, displayName: "start", kind: "Method" },
      ],
      occurrences: [
        { symbol: klass, symbolRoles: 1, range: [1, 6, 12] },
        { symbol: method, symbolRoles: 1, range: [2, 18, 23] },
      ] },
    { relativePath: "src/bootstrap.php", language: "php", symbols: [], occurrences: [] },
  ] });
  const graph = normalizeScipGraph({
    projectId: "php-file-level", rootPath: "/tmp/php-file-level",
    indexedAt: "2026-11-03T00:00:00Z",
    providerId: "scip-php", index, phpLexicalScopes: scopes,
  });
  return materializeCodeFileHierarchy(graph, [
    { path: "src/Worker.php" }, { path: "src/bootstrap.php" },
  ]);
}

test("C2: seven file-level new occurrences and typed object calls preserve exact evidence", () => {
  const graph = fixture();
  const file = graph.nodes.find((node) => node.canonicalIdentity === "file:src/bootstrap.php")!;
  const worker = graph.nodes.find((node) => node.name === "Worker")!;
  const start = graph.nodes.find((node) => node.name === "start")!;
  assert.ok(file && worker && start);
  const instantiated = graph.relations.filter((relation) =>
    relation.kind === "instantiates" && relation.from === file.id && relation.to === worker.id);
  assert.equal(instantiated.length, 1);
  assert.equal(instantiated[0]?.evidence?.length, 7);
  const called = graph.relations.filter((relation) =>
    relation.kind === "calls" && relation.from === file.id && relation.to === start.id);
  assert.equal(called.length, 1);
  assert.equal(called[0]?.evidence?.length, 7);
  assert.ok(called[0]?.evidence?.every((item) =>
    item.receiverClass === "Domain\\Worker" && item.label?.includes("typed object call")));
  assert.deepEqual(graph.unresolvedPhpMethodCalls?.filter((item) => item.name === "start"),
    [{ name: "start", count: 1 }]);
});

test("C2: unindexed class instantiations are not fabricated", () => {
  const graph = fixture();
  assert.equal(graph.relations.filter((relation) =>
    relation.kind === "instantiates" && graph.nodes.some((node) =>
      node.id === relation.to && node.canonicalIdentity.startsWith("scip-external:"))).length, 0);
});

test("native target at an unresolved file call token is kept; ambiguous and nested sites are not promoted", () => {
  const otherClass = prefix + "src/Other.php/Domain\\Other#";
  const otherMethod = otherClass + "start().";
  const script = "api-v2/entry.php";
  const graph = normalizeScipGraph({
    projectId: "native-file-owner", rootPath: "/tmp/native-file-owner",
    indexedAt: "2026-12-02T00:00:00Z", providerId: "scip-php",
    index: parseScipJsonIndex({documents: [
      {relativePath: "src/Worker.php", language: "php", symbols: [
        {symbol: klass, displayName: "Worker", kind: "Class"},
        {symbol: method, displayName: "start", kind: "Method"},
      ], occurrences: [
        {symbol: klass, symbolRoles: 1, range: [1, 6, 12]},
        {symbol: method, symbolRoles: 1, range: [2, 18, 23]},
      ]},
      {relativePath: "src/Other.php", language: "php", symbols: [
        {symbol: otherClass, displayName: "Other", kind: "Class"},
        {symbol: otherMethod, displayName: "start", kind: "Method"},
      ], occurrences: [
        {symbol: otherClass, symbolRoles: 1, range: [1, 6, 11]},
        {symbol: otherMethod, symbolRoles: 1, range: [2, 18, 23]},
      ]},
      {relativePath: script, language: "php", symbols: [], occurrences: [
        {symbol: method, symbolRoles: 0, range: [1, 9, 14]},
        {symbol: method, symbolRoles: 0, range: [2, 9, 14]},
        {symbol: otherMethod, symbolRoles: 0, range: [2, 9, 14]},
        {symbol: method, symbolRoles: 0, range: [4, 9, 14]},
        {symbol: method, symbolRoles: 0, range: [6, 9, 14]},
      ]},
    ]}),
    phpLexicalScopes: new Map([[script, [
      {type: "file", range: [0,0,8,0], unresolvedCalls: [
        {name: "start", nameRange: [1,9,1,14]},
        {name: "start", nameRange: [2,9,2,14]},
        {name: "start", nameRange: [4,9,4,14]},
      ]},
      {type: "anonymous", range: [3,0,5,1]},
    ]]]),
  });
  const owner = graph.nodes.find(node => node.canonicalIdentity === "file:" + script)!;
  assert.ok(owner);
  const edges = graph.relations.filter(edge => edge.from === owner.id && edge.kind === "calls");
  assert.equal(edges.length, 1);
  assert.equal(edges[0]?.evidence?.length, 1);
  assert.equal(edges[0]?.evidence?.[0]?.location?.startLine, 2);
  assert.ok(edges[0]?.provenance?.some(item => item.providerId === "scip-php"));
});

test("rev5 indexed and omitted entry scripts trace through a native interface to the service", () => {
  const path = "public/index.php";
  const specs = [
    { name: "HandlerInterface", method: "handle", kind: "interface" as const },
    { name: "FooHandler", method: "handle", kind: "class" as const },
    { name: "Service", method: "execute", kind: "class" as const },
    { name: "Unrelated", method: "handle", kind: "class" as const },
    { name: "Factory", method: "make", kind: "class" as const },
    { name: "Hidden", method: "handle", kind: "class" as const },
  ];
  const scopes = new Map<string, ScipPhpLexicalScope[]>();
  const documents = specs.map(spec => {
    const relativePath = "src/" + spec.name + ".php";
    const cls = prefix + relativePath + "/Domain\\" + spec.name + "#";
    const sym = cls + spec.method + "().";
    const methodScope: ScipPhpLexicalScope = {
      type: "method", name: spec.method, className: "Domain\\" + spec.name,
      range: [2, 0, 8, 1], nameRange: [2, 20, 2, 20 + spec.method.length],
      visibility: spec.name === "Hidden" ? "private" : "public",
      isStatic: spec.name === "Factory", isConcretePublic: spec.kind !== "interface" && spec.name !== "Hidden",
      ...(spec.name === "FooHandler" ? { calls: [{ className: "Domain\\Service", name: "execute", nameRange: [4, 12, 4, 19], callStyle: "object", evidenceSource: "native" }] } : {}),
    };
    scopes.set(relativePath, [
      { type: "class", classKind: spec.kind, className: "Domain\\" + spec.name,
        range: [1, 0, 10, 1], nameRange: [1, 6, 1, 6 + spec.name.length],
        ancestors: spec.name === "FooHandler" ? [{ className: "Domain\\HandlerInterface", relation: "implements" }] : [] },
      methodScope,
    ]);
    return { relativePath, language: "php", symbols: [
      { symbol: cls, displayName: spec.name, kind: spec.kind === "interface" ? "Interface" : "Class" },
      { symbol: sym, displayName: spec.method, kind: "Method" },
    ], occurrences: [
      { symbol: cls, symbolRoles: 1, range: [1, 6, 6 + spec.name.length] },
      { symbol: sym, symbolRoles: 1, range: [2, 20, 20 + spec.method.length] },
    ] };
  });
  const fileScope: ScipPhpLexicalScope = { type: "file", range: [0, 0, 20, 0], calls: [
    { className: "Domain\\Factory", name: "make", nameRange: [2, 20, 2, 24], callStyle: "static", evidenceSource: "native" },
    { className: "Domain\\HandlerInterface", name: "handle", nameRange: [3, 10, 3, 16], callStyle: "object", evidenceSource: "native" },
  ], unresolvedCalls: [{ name: "handle", nameRange: [5, 10, 5, 16] }] };
  for (const native of [true, false]) {
    const nativeScopes = new Map(scopes);
    const fileScopes = [fileScope];
    if (native) nativeScopes.set(path, fileScopes);
    const omitted = native ? [] : [
      [path, [...fileScopes, { type: "anonymous", range: [7, 0, 9, 1], calls: [
        { className: "Domain\\Unrelated", name: "handle", nameRange: [8, 10, 8, 16], callStyle: "object", evidenceSource: "native" },
      ] }]] as [string, ScipPhpLexicalScope[]],
      ["public/negative.php", [{ type: "file", range: [0, 0, 15, 1], calls: [
        { className: "Domain\\Hidden", name: "handle", nameRange: [2, 10, 2, 16], callStyle: "object", evidenceSource: "native" },
        { className: "Domain\\Factory", name: "make", nameRange: [3, 10, 3, 14], callStyle: "object", evidenceSource: "native" },
        { className: "Domain\\HandlerInterface", name: "handle", nameRange: [4, 10, 4, 16], callStyle: "object", evidenceSource: "native" },
        { className: "Domain\\Unrelated", name: "handle", nameRange: [4, 10, 4, 16], callStyle: "object", evidenceSource: "native" },
        { className: "Domain\\HandlerInterface", name: "handle", nameRange: [6, 10, 6, 16], callStyle: "object", evidenceSource: "docblock" },
        { className: "Domain\\Unrelated", name: "handle", nameRange: [9, 10, 9, 16], callStyle: "object", evidenceSource: "native" },
      ] }, { type: "anonymous", range: [8, 0, 10, 1] }]] as [string, ScipPhpLexicalScope[]],
    ];
    const paths = [...documents.map(d => d.relativePath), path, ...(!native ? ["public/negative.php"] : [])];
    const graph = materializeCodeFileHierarchy(normalizeScipGraph({
      projectId: "rev5", rootPath: "/tmp/rev5", indexedAt: "2026-12-02T00:00:00Z",
      providerId: "scip-php", index: parseScipJsonIndex({ documents: native ? [...documents, { relativePath: path, language: "php", symbols: [], occurrences: [] }] : documents }),
      phpLexicalScopes: nativeScopes, phpSyntaxOnlyScopes: new Map(omitted),
      phpEligibleFilePaths: paths, phpDiscoveredFilePaths: paths,
    }), paths.map(path => ({ path })));
    const find = (name: string, file: string) => graph.nodes.find(n => n.name === name && n.location?.path === file)!;
    const file = find("index.php", path);
    const contract = find("handle", "src/HandlerInterface.php");
    const service = find("execute", "src/Service.php");
    assert.ok(file && contract && service);
    const callers = queryCodeGraph(graph, "scip-php", { operation: "relations", nodeId: contract.id, semantic: "callers" });
    assert.equal(callers.operation, "relations");
    assert.equal(callers.entries.length, 1);
    assert.equal(callers.entries[0]?.node.id, file.id);
    assert.equal(callers.entries[0]?.relation.evidence?.[0]?.location.startLine, 4);
    assert.equal(callers.entries[0]?.relation.provenance?.[0]?.fidelity, "syntax");
    for (const compact of [true, false]) {
      const trace = queryCodeGraph(graph, "scip-php", { operation: "call_trace", nodeId: service.id, direction: "incoming", depth: 3, includeImplementations: true, compact });
      assert.equal(trace.operation, "call_trace");
      const entry = trace.dispatchTrace?.paths.find(p => p.relatedNode.id === file.id);
      assert.ok(entry);
      assert.equal(entry.callDepth, 2);
      assert.deepEqual(entry.steps.map(s => s.kind), ["call", "possible_dispatch", "call"]);
    }
    const publicGroup = deriveCodeSourceSubsystems(graph).nodes.find(n => n.pathPrefix === "public");
    assert.ok(publicGroup?.notableNodes.some(n => n.nodeId === file.id && n.roles.includes("entrypoint")));
    assert.equal(graph.relations.filter(r => r.kind === "calls" && r.from === file.id).length, 2);
    assert.ok(!graph.relations.some(r => r.kind === "calls" && graph.nodes.find(n => n.id === r.from)?.location?.path === "public/negative.php"));
    const inventory = queryCodeGraph(graph, "scip-php", { operation: "list_files", path: "public", language: "php" });
    assert.equal(inventory.operation, "list_files");
    assert.equal(inventory.counts.semantic, native ? 1 : 0);
    if (!native) {
      assert.equal(inventory.files.find(f => f.path === path)?.reason, "scip_php_document_missing");
      assert.ok(graph.unresolvedPhpMethodCalls?.some(m => m.name === "handle" && m.count >= 4));
    }
  }
});

test("rev5 PHP Parser declaration context preserves assigned factory return, rejects unsafe bindings", async t => {
  const autoload = process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if (!autoload) { t.skip("Trusted PHP Parser 5 autoload.php unavailable"); return; }
  const root = mkdtempSync(join(tmpdir(), "qb-rev5-file-owner-"));
  try {
    mkdirSync(join(root, "src")); mkdirSync(join(root, "public")); mkdirSync(join(root, "vendor"));
    writeFileSync(join(root, "vendor/autoload.php"), "<?php require " + JSON.stringify(autoload) + ";");
    writeFileSync(join(root, "src/Factory.php"), "<?php namespace Domain; interface HandlerInterface { public function handle(): void; } class Factory { public static function make(): HandlerInterface { throw new \\RuntimeException(); } public static function optional(): ?HandlerInterface { return null; } }");
    const source = [
      "<?php", "use Domain\\Factory;",
      "$handler = Factory::make();", "$handler->handle();",
      "$handler = null;", "$handler->handle();",
      "$nullable = Factory::optional();", "$nullable->handle();",
      "$callable = Factory::make(...);", "$callable->handle();",
      "if ($condition) { $branch = Factory::make(); } else { $branch->handle(); }",
      "$mutated = Factory::make();", "unset($mutated);", "$mutated->handle();",
      "$passed = Factory::make();", "unknown($passed);", "$passed->handle();",
      "$condition && ($conditional = Factory::make());", "$conditional->handle();",
      "function hidden() { Factory::make()->handle(); }",
      "$closure = function () { Factory::make()->handle(); };",
    ].join("\n");
    writeFileSync(join(root, "public/index.php"), source);
    const context = phpFileStaticReturnContext(await extractPhpLexicalScopes(root, ["src/Factory.php"]));
    const result = await extractPhpLexicalScopes(root, ["public/index.php"], { fileStaticReturns: context });
    assert.deepEqual([...result.keys()], ["public/index.php"]);
    const file = result.get("public/index.php")!.find(s => s.type === "file")!;
    assert.deepEqual(file.calls?.filter(c => c.name === "handle").map(c => [c.className, c.nameRange[0], c.evidenceSource]), [["Domain\\HandlerInterface", 3, "native"]]);
    assert.equal(file.unresolvedCalls?.filter(c => c.name === "handle").length, 7);
    writeFileSync(join(root, "src/Factory.php"), "<?php namespace Domain; class A { public function handle() {} } class B { public function handle() {} } class Factory { public static function make(): A { return new A; } }");
    const cases = [
      "$h = Factory::make(); try { $h = new B; throw new \\Exception(); } catch (\\Exception $e) { $h->handle(); }",
      "$h = Factory::make(); try { $h = new B; } finally { $h->handle(); }",
      "$h = Factory::make(); for($i=0;$i<2;$i++){ $h->handle(); $h = new B; }",
      "$h = Factory::make(); switch($x){case 1: $h = new B; break; case 2: $h->handle(); break;}",
      "$h = Factory::make(); $flag && ($h = new B); $h->handle();",
      "$h = Factory::make(); extract($data); $h->handle();",
      "$h = Factory::make(); foreach($items as $item){ $h->handle(); $h = new B; }",
    ];
    const changedContext = phpFileStaticReturnContext(await extractPhpLexicalScopes(root, ["src/Factory.php"]));
    for (const body of cases) {
      writeFileSync(join(root, "public/index.php"), "<?php use Domain\\Factory; use Domain\\B; " + body);
      const result = await extractPhpLexicalScopes(root, ["public/index.php"], { fileStaticReturns: changedContext });
      const file = result.get("public/index.php")!.find(s => s.type === "file")!;
      assert.deepEqual(file.calls?.filter(c => c.name === "handle") ?? [], [], body);
      assert.equal(file.unresolvedCalls?.filter(c => c.name === "handle").length, 1, body);
    }
  } finally { rmSync(root, {recursive:true,force:true}); }
});
