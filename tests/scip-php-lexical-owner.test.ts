import assert from "node:assert/strict";
import test from "node:test";
import { queryCodeGraph } from "../src/application/code-map-query.js";
import { PHP_AST_CLOSURE_OWNER_EVIDENCE, type CodeGraphSnapshot } from "../src/application/code-intelligence.js";
import {
  normalizeScipGraph,
  parseScipJsonIndex,
  type ScipPhpLexicalScope,
} from "../src/adapters/code-intelligence/scip-normalizer.js";

const caller = "scip-php composer test/example 1.0.0 src/Main.php/caller().";
const callee = "scip-php composer test/example 1.0.0 src/Main.php/callee().";
const widget = "scip-php composer test/example 1.0.0 src/Main.php/Widget#";
const source = [
  "<?php",
  "function caller() {",
  "  callee();",
  "  $fn = function() {",
  "     callee();",
  "  };",
  "  new Widget();",
  "}",
  "function callee() {}",
  "class Widget {}",
].join("\n");

const scopes: ScipPhpLexicalScope[] = [
  { type: "function", name: "caller", nameRange: [1, 9, 1, 15], range: [1, 0, 7, 1] },
  { type: "anonymous", range: [3, 8, 5, 4] },
  { type: "function", name: "callee", nameRange: [8, 9, 8, 15], range: [8, 0, 8, 20] },
];

function phpIndex() {
  return parseScipJsonIndex({
    documents: [{
      relativePath: "src/Main.php",
      language: "php",
      symbols: [
        { symbol: caller, kind: "Function", displayName: "caller" },
        { symbol: callee, kind: "Function", displayName: "callee" },
        { symbol: widget, kind: "Class", displayName: "Widget" },
      ],
      occurrences: [
        { symbol: caller, symbolRoles: 1, range: [1, 9, 15] },
        { symbol: callee, symbolRoles: 0, range: [2, 2, 8] },
        { symbol: callee, symbolRoles: 0, range: [4, 5, 11] },
        { symbol: widget, symbolRoles: 0, range: [6, 6, 12] },
        { symbol: callee, symbolRoles: 1, range: [8, 9, 15] },
        { symbol: widget, symbolRoles: 1, range: [9, 6, 12] },
      ],
    }],
  });
}

function normalize(phpScopes?: ScipPhpLexicalScope[], sourceOverride = source) {
  return normalizeScipGraph({
    projectId: "php-lexical-verified",
    rootPath: "/isolated/php-fixture",
    indexedAt: "2026-10-30T00:00:00.000Z",
    providerId: "scip-php",
    index: phpIndex(),
    sourceTextByPath: new Map([["src/Main.php", sourceOverride]]),
    ...(phpScopes ? { phpLexicalScopes: new Map([["src/Main.php", phpScopes]]) } : {}),
  });
}

test("PHP AST native-name-aligned owner restores one direct call and one instantiation", () => {
  const graph = normalize(scopes);
  const node = (sym: string) => {
    const stable = sym.replace(/^(scip-php\s+composer\s+\S+)\s+\S+\s+/, "$1 ");
    return graph.nodes.find(n => n.canonicalIdentity === "scip:" + sym
      || n.canonicalIdentity.endsWith(":" + stable))?.id;
  };
  assert.ok(node(caller) && node(callee) && node(widget));
  const calls = graph.relations.filter(r => r.kind === "calls");
  const constructions = graph.relations.filter(r => r.kind === "instantiates");
  assert.equal(calls.length, 2, "anonymous callback has its own verified lexical owner");
  assert.equal(constructions.length, 1);
  const direct = calls.find(r => r.from === node(caller));
  const anonymous = graph.nodes.find(n => n.canonicalIdentity.startsWith("php-anonymous:"));
  assert.ok(anonymous, "PHP AST anonymous owner must be preserved");
  const inside = calls.find(r => r.from === anonymous.id);
  assert.ok(direct && inside);
  const ownerEdge = graph.relations.find(r => r.kind === "contains" && r.from === node(caller) && r.to === anonymous.id);
  assert.equal(ownerEdge?.evidence?.[0]?.label, PHP_AST_CLOSURE_OWNER_EVIDENCE);
  const exact = queryCodeGraph(graph, "scip-php", { operation: "get_node", nodeId: anonymous.id });
  assert.equal(exact.operation, "get_node");
  assert.equal(exact.node.lexicalOwner?.id, node(caller));
  assert.equal(exact.node.lexicalOwner?.name, "caller");
  assert.equal(exact.node.lexicalOwner?.kind, "function");
  assert.equal(exact.node.lexicalOwner?.relationId, ownerEdge?.id);
  for (const operation of ["relations", "neighborhood", "call_trace"] as const) {
    const compact = queryCodeGraph(graph, "scip-php", {
      operation, nodeId: node(callee)!, direction: "incoming", compact: true, limit: 10,
    });
    assert.ok(compact.operation === "relations" || compact.operation === "neighborhood" || compact.operation === "call_trace");
    assert.equal(compact.compactNodes?.find(n => n.id === anonymous.id)?.lexicalOwner?.id, node(caller));
    const edge: { from: string } | undefined = compact.compactRelations?.find((r): boolean => r.id === inside.id);
    assert.equal(edge?.from, anonymous.id);
  }
  const found = queryCodeGraph(graph, "scip-php", { operation: "find_nodes", query: "closure@" });
  assert.equal(found.operation, "find_nodes");
  assert.equal(found.nodes[0]?.lexicalOwner?.id, node(caller));
  assert.equal(anonymous.lexicalOwner, undefined, "query annotation must not mutate the saved graph");
  assert.equal(direct.to, node(callee));
  assert.equal(inside.to, node(callee));
  assert.equal(calls.filter(r => r.from === node(caller)).length, 1,
    "anonymous callback must not be attributed to outer caller");
  assert.equal(constructions[0]?.from, node(caller));
  assert.equal(constructions[0]?.to, node(widget));
  assert.equal(direct.evidence?.[0]?.location.path, "src/Main.php");
  assert.equal(direct.provenance?.[0]?.providerId, "scip-php");
});

test("PHP graph never guesses calls without an AST owner", () => {
  const noScope = normalize();
  assert.equal(noScope.relations.filter(r => r.kind === "calls").length, 0);
  const wrongName = normalize(scopes.map(scope => scope.name === "caller"
    ? { ...scope, name: "differentFunction" } : scope));
  const anonymous = wrongName.nodes.find(n => n.canonicalIdentity.startsWith("php-anonymous:"));
  assert.ok(anonymous);
  const unmatched = queryCodeGraph(wrongName, "scip-php", { operation: "get_node", nodeId: anonymous.id });
  assert.equal(unmatched.operation, "get_node");
  assert.equal(unmatched.node.lexicalOwner, undefined);
  assert.equal(wrongName.relations.filter(r => r.kind === "calls").length, 1);
  assert.ok(wrongName.relations.some(r => r.kind === "calls" && r.from === anonymous.id),
    "verified anonymous owner survives a missing outer named owner");
  assert.equal(wrongName.relations.filter(r => r.kind === "instantiates").length, 0);
});

test("PHP scopes with unknown named ownership block outer lexical attribution", () => {
  const nestedUnknown: ScipPhpLexicalScope[] = [
    scopes[0]!,
    { type: "function", name: "nonexistent", nameRange: [2, 2, 2, 8], range: [2, 0, 2, 11] },
    scopes[1]!,
    scopes[2]!,
  ];
  const graph = normalize(nestedUnknown);
  const anonymous = graph.nodes.find(n => n.canonicalIdentity.startsWith("php-anonymous:"));
  assert.ok(anonymous);
  assert.equal(graph.relations.filter(r => r.kind === "calls").length, 1);
  assert.ok(graph.relations.some(r => r.kind === "calls" && r.from === anonymous.id),
    "unknown nested named owner must still block its own call without suppressing the verified closure");
  assert.equal(graph.relations.filter(r => r.kind === "instantiates").length, 1);
});

test("C4 nearest unknown, class, equal or crossing scopes never invent an outer closure owner", () => {
  const barriers: ScipPhpLexicalScope[][] = [
    [{ type: "function", name: "unmatched", nameRange: [2, 2, 2, 8], range: [2, 0, 6, 16] }],
    [{ type: "anonymous_class", range: [2, 0, 6, 16] }],
    [{ type: "class", className: "Nested", nameRange: [2, 2, 2, 8], range: [2, 0, 6, 16] }],
    [scopes[0]!],
    [{ type: "function", name: "unmatched", nameRange: [3, 8, 3, 15], range: scopes[1]!.range }],
    [{ type: "anonymous_class", range: [4, 0, 6, 16] }],
  ];
  for (const barrier of barriers) {
    const graph = normalize([...scopes, ...barrier]);
    const anonymous = graph.nodes.find(n => n.canonicalIdentity.startsWith("php-anonymous:"))!;
    const query = queryCodeGraph(graph, "scip-php", { operation: "get_node", nodeId: anonymous.id });
    assert.equal(query.operation, "get_node");
    assert.equal(query.node.lexicalOwner, undefined, JSON.stringify(barrier));
    assert.ok(!graph.relations.some(r => r.kind === "contains" && r.to === anonymous.id
      && r.evidence?.some(e => e.label === PHP_AST_CLOSURE_OWNER_EVIDENCE)));
  }
});

test("C4 method and nested arrow closures expose immediate owners without rewriting calls", () => {
  const path = "src/Nested.php";
  const lines = [
    "<?php",
    "class Runner {",
    "  function run() {",
    "    $outer = function() {",
    "      $inner = fn() => callee();",
    "      callee();",
    "    };",
    "    callee();",
    "  }",
    "}",
    "function callee() {}",
  ];
  const method = "scip-php composer test/example 1.0.0 src/Nested.php/Runner#run().";
  const target = "scip-php composer test/example 1.0.0 src/Nested.php/callee().";
  const occ = (symbol: string, line: number, token: string, symbolRoles: number) => ({
    symbol, symbolRoles, range: [line, lines[line]!.indexOf(token), lines[line]!.indexOf(token) + token.length],
  });
  const graph = normalizeScipGraph({
    projectId: "nested-closure", rootPath: "/fixture", indexedAt: "2026-12-02T00:00:00Z",
    providerId: "scip-php",
    index: parseScipJsonIndex({ documents: [{ relativePath: path, language: "php",
      symbols: [{ symbol: method, kind: "Method", displayName: "run" }, { symbol: target, kind: "Function", displayName: "callee" }],
      occurrences: [occ(method, 2, "run", 1), occ(target, 4, "callee", 0), occ(target, 5, "callee", 0),
        occ(target, 7, "callee", 0), occ(target, 10, "callee", 1)],
    }] }),
    sourceTextByPath: new Map([[path, lines.join("\n")]]),
    phpLexicalScopes: new Map([[path, [
      { type: "class", className: "Runner", nameRange: [1, 6, 1, 12], range: [1, 0, 9, 1] },
      { type: "method", className: "Runner", name: "run", nameRange: [2, 11, 2, 14], range: [2, 2, 8, 3] },
      { type: "anonymous", range: [3, 13, 6, 5] },
      { type: "anonymous", range: [4, 15, 4, 30] },
      { type: "function", name: "callee", nameRange: [10, 9, 10, 15], range: [10, 0, 10, 20] },
    ]]]),
  });
  const run = graph.nodes.find(n => n.name === "run")!;
  const callee = graph.nodes.find(n => n.name === "callee")!;
  const outer = graph.nodes.find(n => n.name === "closure@4:14")!;
  const inner = graph.nodes.find(n => n.name === "closure@5:16")!;
  const owner = (id: string, snapshot: CodeGraphSnapshot = graph) => {
    const result = queryCodeGraph(snapshot, "scip-php", { operation: "get_node", nodeId: id });
    assert.equal(result.operation, "get_node");
    return result.node.lexicalOwner;
  };
  assert.equal(owner(outer.id)?.id, run.id);
  assert.equal(owner(outer.id)?.kind, "method");
  assert.equal(owner(inner.id)?.id, outer.id);
  const calls = graph.relations.filter(r => r.kind === "calls");
  assert.deepEqual(calls.map(r => [r.from, r.to]).sort(), [run.id, outer.id, inner.id].map(id => [id, callee.id]).sort());
  const raw = queryCodeGraph(graph, "scip-php", { operation: "call_trace", nodeId: callee.id, direction: "incoming", limit: 10 });
  assert.equal(raw.operation, "call_trace");
  assert.equal(raw.nodes.find(n => n.id === inner.id)?.lexicalOwner?.id, outer.id);
  const marked = graph.relations.find(r => r.kind === "contains" && r.from === outer.id && r.to === inner.id)!;
  const unmarked = { ...marked, id: "manual:fake-parent", from: run.id, provenance: [{ providerId: "manual", freshness: "fresh" as const }] };
  assert.equal(owner(inner.id, { ...graph, relations: [...graph.relations, unmarked] })?.id, outer.id);
  const conflicting = { ...marked, id: "conflict", from: run.id };
  assert.equal(owner(inner.id, { ...graph, relations: [...graph.relations, conflicting] }), undefined);
  const stale = { ...graph, relations: graph.relations.map(r => r.id === marked.id
    ? { ...r, provenance: r.provenance?.map(p => ({ ...p, freshness: "stale" as const })) ?? [] } : r) };
  assert.equal(owner(inner.id, stale)?.provenance[0]?.freshness, "stale");
  assert.equal(owner(inner.id, { ...graph, relations: graph.relations.filter(r => r.id !== marked.id) }), undefined);
});


test("new without constructor parentheses still yields instantiates only for verified new keyword", () => {
  const graph = normalize(scopes, source.replace("new Widget();", "new Widget;"));
  assert.equal(graph.relations.filter((edge) => edge.kind === "instantiates").length, 1);
  const negative = normalize(scopes, source.replace("new Widget();", "use Widget();"));
  assert.equal(negative.relations.filter((edge) => edge.kind === "instantiates").length, 0);
});
