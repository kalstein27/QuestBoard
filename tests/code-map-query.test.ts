import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  CODE_MAP_QUERY_MAX_LIMIT,
  CodeMapQueryError,
  CodeMapService,
  createQuestBoardHttpServer,
  queryCodeGraph,
  QuestBoardService,
  SqliteQuestBoardRepository,
  type ActorRef,
  type CodeGraphSnapshot,
  type CodeIndexRequest,
  type CodeIntelligenceProvider,
} from "../src/index.js";

const actor: ActorRef = { id: "agent:code-query-test", provider: "test" };

function fixtureGraph(projectId = "questboard", rootPath = "/workspace/questboard"): CodeGraphSnapshot {
  return {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
    projectId,
    rootPath,
    indexedAt: "2026-09-28T13:00:00.000Z",
    nodes: [
      { id: "file-service", kind: "file", name: "service.ts", canonicalIdentity: "file:src/service.ts", language: "typescript", location: { path: "src/service.ts" } },
      { id: "class-service", kind: "class", name: "Service", canonicalIdentity: "scip:Service#", language: "typescript", location: { path: "src/service.ts", startLine: 1, endLine: 20 } },
      { id: "method-run", kind: "method", name: "run", canonicalIdentity: "scip:Service#run().", language: "typescript", location: { path: "src/service.ts", startLine: 4, endLine: 8 }, signature: "run(): void" },
      { id: "method-helper", kind: "method", name: "helper", canonicalIdentity: "scip:Service#helper().", language: "typescript", location: { path: "src/service.ts", startLine: 10, endLine: 12 } },
      { id: "file-caller", kind: "file", name: "caller.ts", canonicalIdentity: "file:src/caller.ts", language: "typescript", location: { path: "src/caller.ts" } },
      { id: "function-caller", kind: "function", name: "invokeService", canonicalIdentity: "scip:invokeService().", language: "typescript", location: { path: "src/caller.ts", startLine: 1, endLine: 5 } },
      { id: "config", kind: "variable", name: "config", canonicalIdentity: "scip:config.", language: "typescript", location: { path: "src/service.ts", startLine: 14 } },
      { id: "file-readme", kind: "file", name: "README.md", canonicalIdentity: "file:README.md", location: { path: "README.md" } },
    ],
    relations: [
      { id: "contains-file-class", from: "file-service", to: "class-service", kind: "contains", confidence: 1 },
      { id: "contains-class-run", from: "class-service", to: "method-run", kind: "contains", confidence: 1 },
      { id: "contains-class-helper", from: "class-service", to: "method-helper", kind: "contains", confidence: 1 },
      { id: "contains-file-caller", from: "file-caller", to: "function-caller", kind: "contains", confidence: 1 },
      { id: "caller-runs", from: "function-caller", to: "method-run", kind: "calls", confidence: 1, evidence: [{ location: { path: "src/caller.ts", startLine: 3 }, label: "call" }] },
      { id: "run-helper", from: "method-run", to: "method-helper", kind: "calls", confidence: 1 },
      { id: "run-config", from: "method-run", to: "config", kind: "reads", confidence: 0.9, evidence: [{ location: { path: "src/service.ts", startLine: 6 } }] },
    ],
  };
}

class QueryProvider implements CodeIntelligenceProvider {
  readonly providerId = "query-test-provider";
  readonly capabilities = { incrementalIndexing: false, impactAnalysis: false, callTrace: true } as const;

  constructor(private readonly withExternalDependency = false) {}

  async indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    const graph = fixtureGraph(request.projectId, request.rootPath);
    if (this.withExternalDependency) {
      graph.nodes = [
        ...graph.nodes,
        { id: "external-promise", kind: "type", name: "Promise", canonicalIdentity: "scip-external:Promise#", language: "typescript" },
      ];
      graph.relations = [
        ...graph.relations,
        { id: "external-promise-dependency", from: "method-run", to: "external-promise", kind: "depends_on", confidence: 0.9 },
      ];
    }
    return graph;
  }
}

test("bounded Code Map queries navigate definition, hierarchy, callers, callees, and references", () => {
  const graph = fixtureGraph();
  const found = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    query: "run",
    kinds: ["method"],
  });
  assert.equal(found.operation, "find_nodes");
  assert.deepEqual(found.nodes.map((node) => node.id), ["method-run"]);
  assert.equal(found.providerId, "query-test-provider");

  const exact = queryCodeGraph(graph, "query-test-provider", {
    operation: "get_node",
    canonicalIdentity: "scip:Service#run().",
  });
  assert.equal(exact.operation, "get_node");
  assert.equal(exact.node.id, "method-run");
  assert.equal(exact.node.location?.path, "src/service.ts");

  const hierarchy = queryCodeGraph(graph, "query-test-provider", {
    operation: "hierarchy",
    nodeId: "method-run",
    direction: "parents",
    depth: 2,
  });
  assert.equal(hierarchy.operation, "hierarchy");
  assert.deepEqual(hierarchy.entries.map((entry) => [entry.node.id, entry.depth]), [
    ["class-service", 1],
    ["file-service", 2],
  ]);

  const children = queryCodeGraph(graph, "query-test-provider", {
    operation: "hierarchy",
    nodeId: "class-service",
    direction: "children",
    depth: 1,
  });
  assert.equal(children.operation, "hierarchy");
  assert.deepEqual(children.entries.map((entry) => entry.node.id), ["method-run", "method-helper"]);

  const callers = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    semantic: "callers",
  });
  assert.equal(callers.operation, "relations");
  assert.deepEqual(callers.entries.map((entry) => entry.node.id), ["function-caller"]);
  assert.equal(callers.entries[0]?.relation.evidence?.[0]?.location.path, "src/caller.ts");

  const callees = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    semantic: "callees",
  });
  assert.equal(callees.operation, "relations");
  assert.deepEqual(callees.entries.map((entry) => entry.node.id), ["method-helper"]);

  const references = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    semantic: "references",
  });
  assert.equal(references.operation, "relations");
  assert.deepEqual(references.entries.map((entry) => entry.node.id), ["config"]);
});

test("semantic references exclude broad depends_on noise while explicit dependency queries preserve it", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    { id: "stable-global", kind: "variable", name: "GLOBAL_SCHEMA", canonicalIdentity: "scip:GLOBAL_SCHEMA.", language: "typescript", location: { path: "src/service.ts", startLine: 2 } },
    { id: "local-noise", kind: "variable", name: "parsed", canonicalIdentity: "scip:src/service.ts:local 7", language: "typescript", location: { path: "src/service.ts", startLine: 7 } },
  ];
  graph.relations = [
    ...graph.relations,
    { id: "run-stable-global", from: "method-run", to: "stable-global", kind: "depends_on", confidence: 0.9 },
    { id: "run-local-noise", from: "method-run", to: "local-noise", kind: "depends_on", confidence: 0.9 },
  ];

  const references = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    semantic: "references",
  });
  assert.equal(references.operation, "relations");
  assert.deepEqual(references.entries.map((entry) => entry.node.id), ["config"]);

  const dependencies = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    direction: "outgoing",
    relationKinds: ["depends_on"],
  });
  assert.equal(dependencies.operation, "relations");
  assert.deepEqual(dependencies.entries.map((entry) => entry.node.id), ["stable-global", "local-noise"]);

  const boundedDependencies = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations",
    nodeId: "method-run",
    direction: "outgoing",
    relationKinds: ["depends_on"],
    limit: 1,
  });
  assert.equal(boundedDependencies.operation, "relations");
  assert.deepEqual(boundedDependencies.entries.map((entry) => entry.node.id), ["stable-global"]);
  assert.equal(boundedDependencies.truncated, true);
});

test("find_nodes normalizes unknown language and ranks exact names ahead of enclosing canonical matches", () => {
  const graph = fixtureGraph();
  const unknown = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    language: "unknown",
  });
  assert.equal(unknown.operation, "find_nodes");
  assert.deepEqual(unknown.nodes.map((node) => node.id), ["file-readme"]);

  const ranked = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    query: "Service",
    limit: 5,
  });
  assert.equal(ranked.operation, "find_nodes");
  assert.equal(ranked.nodes[0]?.id, "class-service");
});

test("find_nodes prefers implementation symbols over same-name properties and locals within the same text rank", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    {
      id: "resource-local",
      kind: "variable",
      name: "ResourceDiagnostics",
      canonicalIdentity: "scip:src/cli.ts:local 212",
      language: "typescript",
      location: { path: "src/cli.ts", startLine: 304 },
    },
    {
      id: "resource-property",
      kind: "property",
      name: "ResourceDiagnostics",
      canonicalIdentity: "scip:BridgeOptions#ResourceDiagnostics.",
      language: "typescript",
      location: { path: "src/exec/mobile-approval.ts", startLine: 136 },
    },
    {
      id: "resource-class",
      kind: "class",
      name: "ResourceDiagnostics",
      canonicalIdentity: "scip:ResourceDiagnostics#",
      language: "typescript",
      location: { path: "src/runtime/resource-diagnostics.ts", startLine: 168 },
    },
  ];

  const result = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    query: "ResourceDiagnostics",
    limit: 10,
  });

  assert.equal(result.operation, "find_nodes");
  assert.deepEqual(
    result.nodes.filter((node) => node.name === "ResourceDiagnostics").map((node) => node.id),
    ["resource-class", "resource-property", "resource-local"],
  );
});

test("find_nodes keeps exact text matches ahead of higher-value prefix symbols", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    {
      id: "operation-property",
      kind: "property",
      name: "operation_status",
      canonicalIdentity: "scip:activityHint#operation_status.",
      language: "typescript",
      location: { path: "src/runtime/activity.ts", startLine: 351 },
    },
    {
      id: "operation-function",
      kind: "function",
      name: "operation_status_handler",
      canonicalIdentity: "scip:operation_status_handler().",
      language: "typescript",
      location: { path: "src/server/tools.ts", startLine: 13428 },
    },
  ];

  const result = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    query: "operation_status",
    limit: 10,
  });

  assert.equal(result.operation, "find_nodes");
  assert.equal(result.nodes[0]?.id, "operation-property");
  assert.equal(result.nodes[1]?.id, "operation-function");
});

test("neighborhood keeps broad depends_on edges behind more useful navigation relations", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    { id: "dependency-noise", kind: "type", name: "DependencyNoise", canonicalIdentity: "scip:DependencyNoise#", language: "typescript", location: { path: "src/noise.ts", startLine: 1 } },
  ];
  graph.relations = [
    ...graph.relations,
    { id: "dependency-noise-edge", from: "method-run", to: "dependency-noise", kind: "depends_on", confidence: 0.9 },
  ];

  const neighborhood = queryCodeGraph(graph, "query-test-provider", {
    operation: "neighborhood",
    nodeId: "method-run",
    direction: "outgoing",
    depth: 1,
    limit: 3,
  });
  assert.equal(neighborhood.operation, "neighborhood");
  assert.deepEqual(neighborhood.nodes.map((node) => node.id), ["method-run", "method-helper", "config"]);
});

test("neighborhood hides external SCIP dependencies by default but explicit queries preserve the raw graph", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    { id: "local-diagnostic", kind: "type", name: "LocalDiagnostic", canonicalIdentity: "scip:LocalDiagnostic#", language: "typescript", location: { path: "src/diagnostics.ts", startLine: 3 } },
    ...["Promise", "NodeJS", "MemoryUsage", "Timeout"].map((name) => ({
      id: `external-${name}`,
      kind: "type" as const,
      name,
      canonicalIdentity: `scip-external:${name}#`,
      language: "typescript",
    })),
  ];
  graph.relations = [
    ...graph.relations,
    { id: "local-diagnostic-dependency", from: "method-run", to: "local-diagnostic", kind: "depends_on", confidence: 0.9 },
    ...["Promise", "NodeJS", "MemoryUsage", "Timeout"].map((name) => ({
      id: `external-${name}-dependency`,
      from: "method-run",
      to: `external-${name}`,
      kind: "depends_on" as const,
      confidence: 0.9,
    })),
  ];
  const originalRelationCount = graph.relations.length;

  const defaultResult = queryCodeGraph(graph, "query-test-provider", {
    operation: "neighborhood", nodeId: "method-run", direction: "outgoing", limit: 100,
  });
  assert.equal(defaultResult.operation, "neighborhood");
  assert.ok(defaultResult.nodes.some((node) => node.id === "local-diagnostic"));
  assert.equal(defaultResult.nodes.some((node) => node.id.startsWith("external-")), false);
  assert.equal(defaultResult.relations.some((relation) => relation.id.startsWith("external-")), false);
  assert.equal(defaultResult.truncated, false);

  const allResult = queryCodeGraph(graph, "query-test-provider", {
    operation: "neighborhood", nodeId: "method-run", direction: "outgoing",
    includeExternalDependencies: true, limit: 100,
  });
  assert.equal(allResult.operation, "neighborhood");
  assert.equal(allResult.nodes.filter((node) => node.id.startsWith("external-")).length, 4);
  assert.equal(allResult.relations.filter((relation) => relation.id.startsWith("external-")).length, 4);
  assert.equal(allResult.truncated, false);

  const explicit = queryCodeGraph(graph, "query-test-provider", {
    operation: "neighborhood", nodeId: "method-run", direction: "outgoing",
    relationKinds: ["depends_on"], limit: 100,
  });
  assert.equal(explicit.operation, "neighborhood");
  assert.equal(explicit.relations.filter((relation) => relation.id.startsWith("external-")).length, 4);

  const bounded = queryCodeGraph(graph, "query-test-provider", {
    operation: "neighborhood", nodeId: "method-run", direction: "outgoing",
    relationKinds: ["depends_on"], limit: 2,
  });
  assert.equal(bounded.operation, "neighborhood");
  assert.deepEqual(bounded.nodes.map((node) => node.id), ["method-run", "local-diagnostic"]);
  assert.equal(bounded.truncated, true);

  const rawRelations = queryCodeGraph(graph, "query-test-provider", {
    operation: "relations", nodeId: "method-run", direction: "outgoing",
    relationKinds: ["depends_on"], limit: 100,
  });
  assert.equal(rawRelations.operation, "relations");
  assert.equal(rawRelations.entries.filter((entry) => entry.node.id.startsWith("external-")).length, 4);
  assert.equal(graph.relations.length, originalRelationCount, "navigation filtering must never alter provider facts");
});

test("call_trace is deterministic, project-local-only, cycle preserving, and independently cap bounded", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    { id: "trace-a", kind: "function", name: "a", canonicalIdentity: "scip:a().", location: { path: "src/a.ts", startLine: 1 } },
    { id: "trace-b", kind: "function", name: "b", canonicalIdentity: "scip:b().", location: { path: "src/b.ts", startLine: 1 } },
    { id: "trace-c", kind: "function", name: "c", canonicalIdentity: "scip:c().", location: { path: "src/c.ts", startLine: 1 } },
    { id: "trace-d", kind: "function", name: "d", canonicalIdentity: "scip:d().", location: { path: "src/d.ts", startLine: 1 } },
    { id: "trace-external", kind: "function", name: "Promise", canonicalIdentity: "scip-external:Promise#then()." },
    { id: "trace-no-location", kind: "function", name: "generated", canonicalIdentity: "scip:generated()." },
  ];
  graph.relations = [
    { id: "trace-a-b", from: "trace-a", to: "trace-b", kind: "calls", confidence: 1 },
    { id: "trace-a-d", from: "trace-a", to: "trace-d", kind: "calls", confidence: 1 },
    { id: "trace-b-c", from: "trace-b", to: "trace-c", kind: "calls", confidence: 1 },
    { id: "trace-c-a", from: "trace-c", to: "trace-a", kind: "calls", confidence: 1 },
    { id: "trace-a-external", from: "trace-a", to: "trace-external", kind: "calls", confidence: 1 },
    { id: "trace-a-no-location", from: "trace-a", to: "trace-no-location", kind: "calls", confidence: 1 },
  ];

  const input = {
    operation: "call_trace" as const,
    nodeId: "trace-a",
    direction: "outgoing" as const,
    depth: 3,
    limit: 100,
  };
  const first = queryCodeGraph(graph, "query-test-provider", input);
  const second = queryCodeGraph(
    { ...graph, nodes: [...graph.nodes].reverse(), relations: [...graph.relations].reverse() },
    "query-test-provider",
    input,
  );
  assert.equal(first.operation, "call_trace");
  assert.equal(second.operation, "call_trace");
  assert.deepEqual(first.nodes.map((node) => node.id), ["trace-a", "trace-b", "trace-d", "trace-c"]);
  assert.deepEqual(first.relations.map((relation) => relation.id), [
    "trace-a-b", "trace-a-d", "trace-b-c", "trace-c-a",
  ]);
  assert.deepEqual(second, first);
  assert.equal(first.externalFilteredNodeCount, 2);
  assert.equal(first.externalFilteredRelationCount, 2);
  assert.equal(first.truncated, false);
  assert.deepEqual(first.reasons, []);

  const nodeCapped = queryCodeGraph(graph, "query-test-provider", {
    operation: "call_trace", nodeId: "trace-a", direction: "outgoing", depth: 2, limit: 2,
  });
  assert.equal(nodeCapped.operation, "call_trace");
  assert.deepEqual(nodeCapped.nodes.map((node) => node.id), ["trace-a", "trace-b"]);
  assert.deepEqual(nodeCapped.relations.map((relation) => relation.id), ["trace-a-b"]);
  assert.deepEqual(nodeCapped.reasons, ["node_cap"]);

  const relationCapGraph: CodeGraphSnapshot = {
    ...graph,
    nodes: graph.nodes.filter((node) => ["trace-a", "trace-b", "trace-c"].includes(node.id)),
    relations: [
      { id: "trace-a-b", from: "trace-a", to: "trace-b", kind: "calls", confidence: 1 },
      { id: "trace-a-c", from: "trace-a", to: "trace-c", kind: "calls", confidence: 1 },
      { id: "trace-b-c", from: "trace-b", to: "trace-c", kind: "calls", confidence: 1 },
      { id: "trace-c-a", from: "trace-c", to: "trace-a", kind: "calls", confidence: 1 },
    ],
  };
  const relationCapped = queryCodeGraph(relationCapGraph, "query-test-provider", {
    operation: "call_trace", nodeId: "trace-a", direction: "both", depth: 3, limit: 3,
  });
  assert.equal(relationCapped.operation, "call_trace");
  assert.equal(relationCapped.nodes.length, 3);
  assert.equal(relationCapped.relations.length, 3);
  assert.deepEqual(relationCapped.reasons, ["relation_cap"]);
  assert.equal(relationCapped.truncated, true);

  assert.throws(
    () => queryCodeGraph(graph, "query-test-provider", { operation: "call_trace", nodeId: "trace-external" }),
    (error: unknown) => error instanceof CodeMapQueryError && error.code === "code_map_query_invalid",
  );
});

test("Code Map query limits are hard bounded and ambiguous search stays explicit", () => {
  const graph = fixtureGraph();
  graph.nodes = [
    ...graph.nodes,
    ...Array.from({ length: 140 }, (_, index) => ({
      id: `extra-${index}`,
      kind: "function" as const,
      name: `sharedName${index}`,
      canonicalIdentity: `extra:${index}`,
      location: { path: `src/generated-${index}.ts`, startLine: 1 },
    })),
  ];

  const result = queryCodeGraph(graph, "query-test-provider", {
    operation: "find_nodes",
    query: "sharedName",
    limit: 10_000,
  });
  assert.equal(result.operation, "find_nodes");
  assert.equal(result.limit, CODE_MAP_QUERY_MAX_LIMIT);
  assert.equal(result.nodes.length, CODE_MAP_QUERY_MAX_LIMIT);
  assert.equal(result.matchedCount, 140);
  assert.equal(result.truncated, true);

});

test("exact ambiguous identities and unindexed service queries fail explicitly", () => {
  const graph = fixtureGraph();
  assert.throws(
    () => queryCodeGraph({
      ...graph,
      nodes: [
        ...graph.nodes,
        { id: "duplicate-canonical", kind: "method", name: "runDuplicate", canonicalIdentity: "scip:Service#run()." },
      ],
    }, "query-test-provider", {
      operation: "get_node",
      canonicalIdentity: "scip:Service#run().",
    }),
    (error: unknown) => error instanceof CodeMapQueryError && error.code === "code_node_ambiguous",
  );

  const service = new CodeMapService(new QueryProvider());
  assert.throws(
    () => service.query("questboard", { operation: "find_nodes", query: "run" }),
    (error: unknown) => error instanceof CodeMapQueryError && error.code === "code_map_not_indexed",
  );
});

test("HTTP and MCP share the same bounded Code Map query surface", async () => {
  const repository = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repository);
  const project = service.createProject({ name: "Query boundary", rootPath: "/workspace/query-boundary" }, actor);
  const codeMapService = new CodeMapService(new QueryProvider(true));
  const server = createQuestBoardHttpServer(service, { codeMapService });

  try {
    await listen(server);
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const codeMapUrl = `${baseUrl}/projects/${encodeURIComponent(project.id)}/code-map`;
    const queryUrl = `${codeMapUrl}/query`;

    const before = await json(queryUrl, {
      method: "POST",
      body: JSON.stringify({ operation: "find_nodes", query: "run" }),
    });
    assert.equal(before.response.status, 409);
    assert.equal(before.body.error.code, "code_map_not_indexed");

    assert.equal((await json(codeMapUrl, { method: "POST" })).response.status, 200);

    const httpFound = await json(queryUrl, {
      method: "POST",
      body: JSON.stringify({ operation: "find_nodes", query: "run", kinds: ["method"], limit: 5 }),
    });
    assert.equal(httpFound.response.status, 200);
    assert.equal(httpFound.body.query.nodes[0]?.id, "method-run");
    assert.equal(httpFound.body.query.providerId, "query-test-provider");

    const tools = await mcp(baseUrl, 1, "tools/list");
    const toolNames = (tools.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    assert.ok(toolNames.includes("questboard_query_code_map"));

    const mcpCall = await mcp(baseUrl, 2, "tools/call", {
      name: "questboard_query_code_map",
      arguments: {
        projectId: project.id,
        operation: "relations",
        nodeId: "method-run",
        semantic: "callers",
        limit: 5,
      },
    });
    const content = mcpCall.result.content as Array<{ text: string }>;
    const payload = JSON.parse(content[0]?.text ?? "{}") as {
      query: { entries: Array<{ node: { id: string } }>; truncated: boolean };
    };
    assert.deepEqual(payload.query.entries.map((entry) => entry.node.id), ["function-caller"]);
    assert.equal(payload.query.truncated, false);

    const neighborhood = await json(queryUrl, {
      method: "POST",
      body: JSON.stringify({
        operation: "neighborhood",
        nodeIds: ["method-run"],
        depth: 3,
        limit: 3,
      }),
    });
    assert.equal(neighborhood.body.query.nodes.length <= 3, true);
    assert.equal(neighborhood.body.query.relations.length <= 3, true);

    const defaultNeighborhood = await json(queryUrl, {
      method: "POST",
      body: JSON.stringify({ operation: "neighborhood", nodeId: "method-run", direction: "outgoing", limit: 100 }),
    });
    assert.equal(defaultNeighborhood.response.status, 200);
    assert.equal(defaultNeighborhood.body.query.nodes.some((node: { id: string }) => node.id === "external-promise"), false);

    const explicitNeighborhoodInput = {
      operation: "neighborhood", nodeId: "method-run", direction: "outgoing",
      includeExternalDependencies: true, limit: 100,
    };
    const httpExplicit = await json(queryUrl, {
      method: "POST", body: JSON.stringify(explicitNeighborhoodInput),
    });
    assert.equal(httpExplicit.response.status, 200);
    assert.ok(httpExplicit.body.query.nodes.some((node: { id: string }) => node.id === "external-promise"));
    const mcpExplicit = await mcp(baseUrl, 3, "tools/call", {
      name: "questboard_query_code_map",
      arguments: { projectId: project.id, ...explicitNeighborhoodInput },
    });
    const mcpPayload = JSON.parse((mcpExplicit.result.content as Array<{ text: string }>)[0]?.text ?? "{}");
    assert.deepEqual(mcpPayload.query, httpExplicit.body.query);

    const traceInput = {
      operation: "call_trace", nodeId: "method-run", direction: "both", depth: 2, limit: 10,
    };
    const httpTrace = await json(queryUrl, { method: "POST", body: JSON.stringify(traceInput) });
    assert.equal(httpTrace.response.status, 200);
    const mcpTrace = await mcp(baseUrl, 4, "tools/call", {
      name: "questboard_query_code_map",
      arguments: { projectId: project.id, ...traceInput },
    });
    const mcpTracePayload = JSON.parse((mcpTrace.result.content as Array<{ text: string }>)[0]?.text ?? "{}");
    assert.deepEqual(mcpTracePayload.query, httpTrace.body.query);
    assert.equal(httpTrace.body.query.projectLocalOnly, true);
    const dispatchInput = { ...traceInput, includeImplementations: true, includeTotalCount: true, compact: true, limit: 1 };
    const httpDispatch = await json(queryUrl, { method: "POST", body: JSON.stringify(dispatchInput) });
    const mcpDispatch = await mcp(baseUrl, 6, "tools/call", {
      name: "questboard_query_code_map", arguments: { projectId: project.id, ...dispatchInput },
    });
    assert.equal(httpDispatch.response.status, 200);
    assert.equal(typeof httpDispatch.body.query.totalCount, "number");
    assert.ok(httpDispatch.body.query.totalCount >= httpDispatch.body.query.returnedCount);
    assert.equal(httpDispatch.body.query.dispatchNavigation.interpretation, "possible_dispatch_not_confirmed_calls");
    assert.deepEqual(JSON.parse((mcpDispatch.result.content as Array<{ text: string }>)[0]?.text ?? "{}").query,
      httpDispatch.body.query);
    assert.equal(httpDispatch.body.query.totalCountLowerBound, httpDispatch.body.query.totalCount);
    assert.match(httpDispatch.body.query.relationSetId, /^[a-f0-9]{64}$/);
    // Even without a persisted snapshot, both adapters must transport and
    // validate the set pin, rather than silently discard it.
    const samePin = { ...dispatchInput, offset: 0, expectedRelationSetId: httpDispatch.body.query.relationSetId,
      dispatchOffset: 0, expectedDispatchSetId: httpDispatch.body.query.dispatchTrace.dispatchSetId };
    const httpPinned = await json(queryUrl, { method: "POST", body: JSON.stringify(samePin) });
    const mcpPinned = await mcp(baseUrl, 7, "tools/call", {
      name: "questboard_query_code_map", arguments: { projectId: project.id, ...samePin },
    });
    assert.equal(httpPinned.response.status, 200);
    assert.deepEqual(JSON.parse((mcpPinned.result.content as Array<{ text: string }>)[0]?.text ?? "{}").query,
      httpPinned.body.query);
    const changedPin = await json(queryUrl, { method: "POST", body: JSON.stringify({ ...samePin, depth: 3 }) });
    assert.equal(changedPin.response.status, 409);
    assert.equal(changedPin.body.error.code, "code_map_snapshot_changed");
    const changedDispatchPin = { ...dispatchInput, dispatchOffset: 0, expectedDispatchSetId: "wrong-set" };
    const httpWrongDispatch = await json(queryUrl, { method: "POST", body: JSON.stringify(changedDispatchPin) });
    assert.equal(httpWrongDispatch.response.status, 409);
    const mcpWrongDispatch = await mcp(baseUrl, 8, "tools/call", {
      name: "questboard_query_code_map", arguments: { projectId: project.id, ...changedDispatchPin },
    });
    assert.equal(mcpWrongDispatch.result.isError, true);

    for (const input of [
      { operation: "relations", nodeId: "method-run", semantic: "callers", compact: true, offset: 0, includeImplementations: true },
      { ...explicitNeighborhoodInput, compact: true },
    ]) {
      const httpCompact = await json(queryUrl, { method: "POST", body: JSON.stringify(input) });
      const mcpCompact = await mcp(baseUrl, 5, "tools/call", {
        name: "questboard_query_code_map", arguments: { projectId: project.id, ...input },
      });
      assert.equal(httpCompact.response.status, 200);
      assert.deepEqual(JSON.parse((mcpCompact.result.content as Array<{ text: string }>)[0]?.text ?? "{}").query,
        httpCompact.body.query);
      assert.equal(httpCompact.body.query.compact, true);
      assert.ok(httpCompact.body.query.compactRelations.length > 0);
    }
  } finally {
    await closeServer(server);
    repository.close();
  }
});

test("rev4 persisted snapshot dispatch pagination is identical through HTTP and MCP after hydration", async () => {
  const repository = new SqliteQuestBoardRepository();
  const root = mkdtempSync(join(tmpdir(), "qb-dispatch-persisted-"));
  const service = new QuestBoardService(repository);
  const project = service.createProject({ name: "Dispatch persistence", rootPath: root }, actor);
  const path = join(root, "snapshot.json");
  const store = {
    load: () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined,
    save: (_id: string, data: unknown) => writeFileSync(path, JSON.stringify(data)),
  };
  const persistence = {
    store, providerConfigFingerprint: "dispatch-fixture",
    sourceState: { rootIdentity: (p: string) => p, sourceManifestFingerprint: () => "same-manifest" },
    rootPathForProject: () => root,
  };
  const graph = fixtureGraph(project.id, root);
  const implementations = Array.from({length:252}, (_,i)=>({
    id: "impl-"+i, name: "handle", kind: "method" as const,
    canonicalIdentity: "scip:Implementation"+i+"#handle().", language: "php",
    location: {path:"src/Implementation"+i+".php",startLine:1},
  }));
  graph.nodes = [...graph.nodes, ...implementations];
  graph.relations = [...graph.relations, ...implementations.map(node=>({
    id:"dispatch-"+node.id, from:node.id, to:"method-run", kind:"implements" as const, confidence:1,
  }))];
  const provider: CodeIntelligenceProvider = {
    providerId:"dispatch-fixture", capabilities:{incrementalIndexing:false,impactAnalysis:false,callTrace:true},
    indexProject:async()=>graph,
  };
  const writer = new CodeMapService(provider, undefined, undefined, undefined, persistence);
  await writer.refresh({projectId:project.id,rootPath:root});
  assert.ok(existsSync(path));
  const reader = new CodeMapService({...provider,indexProject:async()=>{throw new Error("must hydrate, not reindex");}},
    undefined,undefined,undefined,persistence);
  const server = createQuestBoardHttpServer(service,{codeMapService:reader});
  try {
    await listen(server);
    const baseUrl = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
    const url = baseUrl+"/projects/"+encodeURIComponent(project.id)+"/code-map/query";
    const input={operation:"call_trace",nodeId:"function-caller",direction:"outgoing",depth:1,compact:true,includeImplementations:true,limit:100};
    let args: Record<string, unknown> = input;
    const seen: string[] = [];
    let pins: Record<string, unknown> = {};
    for(let i=0;i<3;i++){
      const http=await json(url,{method:"POST",body:JSON.stringify(args)});
      assert.equal(http.response.status,200);
      const result=http.body.query;
      const proxy=await mcp(baseUrl,100+i,"tools/call",{name:"questboard_query_code_map",arguments:{projectId:project.id,...args}});
      assert.deepEqual(JSON.parse(proxy.result.content[0].text).query,result);
      assert.equal(result.totalCount,1);
      assert.equal(result.hasMore,false);
      assert.ok(result.snapshotId);
      seen.push(...result.dispatchTrace.paths.map((p:{relatedNode:{id:string}})=>p.relatedNode.id));
      pins={expectedSnapshotId:result.snapshotId,expectedSourceIndexedAt:result.indexedAt,expectedDispatchSetId:result.dispatchTrace.dispatchSetId};
      assert.equal(result.dispatchTrace.hasMore,i<2);
      args={...input,...pins,dispatchOffset:result.dispatchTrace.nextOffset};
    }
    assert.equal(seen.length,252);
    assert.deepEqual(new Set(seen),new Set(implementations.map(n=>n.id)));
    const stale={...input,...pins,dispatchOffset:100,expectedSnapshotId:"stale"};
    const httpError=await json(url,{method:"POST",body:JSON.stringify(stale)});
    assert.equal(httpError.response.status,409);
    const mcpError=await mcp(baseUrl,104,"tools/call",{name:"questboard_query_code_map",arguments:{projectId:project.id,...stale}});
    assert.equal(mcpError.result.isError,true);
  } finally {
    await closeServer(server);
    repository.close();
    rmSync(root,{recursive:true,force:true});
  }
});

async function listen(server: ReturnType<typeof createQuestBoardHttpServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
}

async function closeServer(server: ReturnType<typeof createQuestBoardHttpServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function json(url: string, init?: RequestInit): Promise<{ response: Response; body: any }> {
  const response = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  return { response, body: await response.json() };
}

async function mcp(
  baseUrl: string,
  id: number,
  method: string,
  params?: unknown,
): Promise<any> {
  const result = await json(`${baseUrl}/_questboard/mcp-proxy`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-questboard-daemon-client": "1" },
    body: JSON.stringify({
      sessionId: "code-map-query-boundary",
      message: { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) },
    }),
  });
  assert.equal(result.response.status, 200);
  return result.body;
}
