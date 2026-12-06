// Read-only R5 acceptance against the sibling ChatGPT2Codex checkout.
// Never opens QuestBoard SQLite, refreshes the live snapshot, or writes to the
// indexed repository. All SCIP provider output goes to a fresh OS temp path.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertValidCodeGraphSnapshot } from "../application/code-intelligence.js";
import { queryCodeGraph } from "../application/code-map-query.js";
import { projectCodeArchitecture } from "../application/code-map-projection.js";
import { ExecFileScipProcessRunner, loadScipGraphInProcess } from "../adapters/code-intelligence/scip-provider.js";

const root = resolve(process.cwd(), "../ChatGPT2Codex");
assert.ok(existsSync(join(root, "tsconfig.json")), "Sibling ChatGPT2Codex checkout missing");
const output = mkdtempSync(join(tmpdir(), "questboard-r5-closure-"));
const indexPath = join(output, "index.scip");
const executable = join(process.cwd(), "node_modules", ".bin", "scip-typescript");
await new ExecFileScipProcessRunner().run(executable, ["index", "--output", indexPath, "."], { cwd: root });
const graph = await loadScipGraphInProcess({
  indexPath,
  request: { projectId: "r5-readonly-c2ct", rootPath: root },
  indexedAt: new Date().toISOString(),
  providerId: "scip-typescript",
});
assertValidCodeGraphSnapshot(graph);
const byId = new Map(graph.nodes.map((node) => [node.id, node]));
const checks = ["managed_mcp_update", "operation_status"].map((name) => {
  const handler = graph.nodes.find((node) => node.canonicalIdentity.startsWith(
    `source-registration:src/server/tools.ts:registerTool:${name}:`,
  ));
  assert.ok(handler, `missing ${name} registration handler`);
  const direct = graph.relations.filter((relation) => relation.from === handler.id && relation.kind === "calls");
  assert.ok(direct.some((relation) => byId.get(relation.to)?.name === "withErrorMapping"),
    `missing ${name} direct wrapper call`);
  const callbackLinks = graph.relations.filter((relation) =>
    relation.from === handler.id && relation.kind === "contains"
      && byId.get(relation.to)?.canonicalIdentity.startsWith("source-registration-callback:"));
  assert.ok(callbackLinks.length > 0, `missing ${name} nested callback owner`);
  const callbackId = callbackLinks[0]!.to;
  const hierarchy = queryCodeGraph(graph, "scip-typescript", {
    operation: "hierarchy", nodeId: handler.id, direction: "children", limit: 20,
  });
  assert.ok(hierarchy.operation === "hierarchy" && hierarchy.entries.some((entry) => entry.node.id === callbackId));
  const callees = queryCodeGraph(graph, "scip-typescript", {
    operation: "relations", nodeId: callbackId, semantic: "callees", limit: 100,
  });
  assert.equal(callees.operation, "relations");
  const wanted = name === "managed_mcp_update" ? "runDurableHostTool" : "durableOperationManager";
  assert.ok(callees.entries.some((entry) => entry.node.name === wanted),
    `missing ${name} -> nested callback -> ${wanted} call evidence`);
  assert.equal(direct.some((relation) => byId.get(relation.to)?.name === wanted), false,
    "indirect nested callback call must not be attributed to the registration handler");
  const supported = callees.entries.find((entry) => entry.node.name === wanted);
  assert.ok(supported?.relation.evidence?.some((item) => item.location.path === "src/server/tools.ts"));
  return {
    name,
    directCalls: direct.length,
    lexicalChildren: callbackLinks.length,
    scopedCallees: callees.entries.length,
    verifiedTarget: wanted,
  };
});
const projection = projectCodeArchitecture(graph);
console.log(JSON.stringify({
  mode: "r5-closure-isolated-non-deploy",
  rawNodes: graph.nodes.length,
  rawRelations: graph.relations.length,
  architectureQuality: projection.quality.status,
  architectureReason: projection.quality.reason ?? null,
  checks,
}, null, 2));