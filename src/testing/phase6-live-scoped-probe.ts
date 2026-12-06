// Phase 6 isolated acceptance probe. It never opens QuestBoard SQLite or writes
// to the indexed repository; SCIP output is kept under a new OS temporary path.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertValidCodeGraphSnapshot } from "../application/code-intelligence.js";
import { queryCodeGraph } from "../application/code-map-query.js";
import { ExecFileScipProcessRunner, loadScipGraphInProcess } from "../adapters/code-intelligence/scip-provider.js";

const root = resolve(process.cwd(), "../ChatGPT2Codex");
assert.ok(existsSync(join(root, "tsconfig.json")), "Expected sibling ChatGPT2Codex checkout is absent");
const output = mkdtempSync(join(tmpdir(), "questboard-phase6-scip-"));
const indexPath = join(output, "index.scip");
const executable = join(process.cwd(), "node_modules", ".bin", "scip-typescript");
const runner = new ExecFileScipProcessRunner();
await runner.run(executable, ["index", "--output", indexPath, "."], { cwd: root });
const graph = await loadScipGraphInProcess({
  indexPath,
  request: { projectId: "phase6-isolated-chatgpt2codex", rootPath: root },
  indexedAt: new Date().toISOString(),
  providerId: "scip-typescript",
});
assertValidCodeGraphSnapshot(graph);
const handlers = ["managed_mcp_update", "operation_status"].map((name) => {
  const result = queryCodeGraph(graph, "scip-typescript", {
    operation: "find_nodes", query: name, limit: 20,
  });
  const node = graph.nodes.find((candidate) =>
    candidate.canonicalIdentity.startsWith(`source-registration:src/server/tools.ts:registerTool:${name}:`));
  assert.ok(node, `Handler ${name} should exist`);
  const edges = graph.relations.filter((edge) =>
    edge.from === node.id && (edge.kind === "calls" || edge.kind === "instantiates"));
  assert.ok(edges.length > 0, `Handler ${name} should have a real SCIP-backed outgoing call`);
  return {
    name,
    nodeId: node.id,
    foundRank: result.operation === "find_nodes"
      ? result.nodes.findIndex((candidate) => candidate.id === node.id) + 1 : -1,
    outgoing: edges.length,
    evidence: edges.slice(0, 5).map((edge) => ({
      kind: edge.kind,
      target: graph.nodes.find((candidate) => candidate.id === edge.to)?.name,
      targetId: edge.to,
      source: edge.evidence?.[0]?.location,
      provenance: edge.provenance,
    })),
  };
});
console.log(JSON.stringify({
  mode: "isolated_non_deploy",
  root,
  storageRoot: output,
  nodes: graph.nodes.length,
  relations: graph.relations.length,
  handlers,
}, null, 2));
