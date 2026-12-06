import assert from "node:assert/strict";
import test from "node:test";
import { QuestBoardService, SqliteQuestBoardRepository, executeQuestBoardAgentTool } from "../src/index.js";
import { flowLayoutScene, planFlowArrangement } from "../src/application/flow-visual-layout.js";
import type { FlowDomGeometry } from "../src/adapters/mcp/flow-capture.js";

const actor = { id: "agent:measured", provider: "test" };
function measuredFixture(scene: ReturnType<typeof flowLayoutScene>, height = 100): FlowDomGeometry {
  return {
    kind: "flow_dom_geometry", viewport: { width: 1440, height: 900 },
    geometry: { unit: "unscaled_canvas_css_px", source: "browser_dom" },
    cards: scene.elements.filter(e => e.entityType !== "flow_work_group").map(e =>
      ({ entityType: e.entityType, entityId: e.entityId, x: e.x, y: e.y, width: e.width, height })),
    groups: scene.elements.filter(e => e.entityType === "flow_work_group").map(e =>
      ({ entityId: e.entityId, x: e.x, y: e.y, width: e.width, height: e.height })),
  };
}

test("measured directed arrangement uses heights and commits over 100 atomically", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Measured large" }, actor);
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) {
      const n = service.createInvestigationNode({ projectId: project.id, title: "Card " + i }, actor);
      ids.push(n.id);
      service.setBoardPosition(project.id,
        { entityType: "investigation_node", entityId: n.id, x: 40, y: 91 + i }, actor);
    }
    const before = service.getInvestigationGraph(project.id);
    const scene = flowLayoutScene(project.id, before);
    const dom = measuredFixture(scene);
    const arrangement = { mode: "flow" as const };
    const measure = async () => dom;
    const estimated = planFlowArrangement(scene, arrangement);
    const preview = await service.previewMeasuredFlowArrangement(project.id, arrangement, 1440, measure);
    assert.equal(preview.changes.length, 120);
    assert.equal(estimated.changes.find(c => c.entityId === ids[1])?.y, 201);
    assert.equal(preview.changes.find(c => c.entityId === ids[1])?.y, 218);
    assert.deepEqual(service.listBoardPositions(project.id), before.positions);
    const apply = (m: () => Promise<FlowDomGeometry>, requestId: string, digest = preview.arrangementDigest) =>
      service.applyMeasuredFlowArrangement(project.id, arrangement, 1440, m, actor, { requestId },
        preview.layoutDigest, digest);
    await assert.rejects(apply(async () => measuredFixture(scene, 101), "measured-drift-001"), /geometry or arrangement options changed/);
    await assert.rejects(apply(async () => ({ ...dom, cards: dom.cards.slice(1) }), "measured-incomplete-001"), /incomplete/);
    await assert.rejects(apply(async () => { throw Error("browser unavailable"); }, "measured-failed-001"), /browser unavailable/);
    await assert.rejects(apply(measure, "measured-invalid-pin-001", "0".repeat(64)), /geometry or arrangement options changed/);
    assert.deepEqual(service.listBoardPositions(project.id), before.positions);
    const result = await apply(measure, "measured-apply-001");
    assert.equal(result.applied, 120);
    assert.equal(result.changeCount, preview.changes.length);
    const positions = service.listBoardPositions(project.id);
    for (const change of preview.changes) {
      const stored = positions.find(p => p.entityId === change.entityId);
      assert.deepEqual([stored?.x, stored?.y], [change.x, change.y]);
    }
    const replay = await apply(async () => { throw Error("replay must not measure"); }, "measured-apply-001");
    assert.deepEqual(replay, result);
    await assert.rejects(apply(measure, "measured-apply-001", "0".repeat(64)), /request/i);
    await assert.rejects(apply(measure, "measured-stale-001"), /changed since preview/);
    assert.deepEqual(service.listBoardPositions(project.id), positions);
    assert.deepEqual(service.getInvestigationGraph(project.id).itemLinks, before.itemLinks);
  } finally { repo.close(); }
});

test("measured scoped arrangement keeps existing group bounds and rejects concurrent changes", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Measured groups" }, actor);
    const group = service.createFlowWorkGroup({ projectId: project.id, title: "Selected", x: 40, y: 90, width: 400, height: 600 }, actor);
    const other = service.createFlowWorkGroup({ projectId: project.id, title: "Unrelated", x: 1000, y: 90, width: 400, height: 600 }, actor);
    const first = service.createInvestigationNode({ projectId: project.id, title: "First" }, actor);
    const second = service.createInvestigationNode({ projectId: project.id, title: "Second" }, actor);
    const outsider = service.createInvestigationNode({ projectId: project.id, title: "Outside" }, actor);
    for (const [n, g, y] of [[first, group, 166], [second, group, 200], [outsider, other, 166]] as const) {
      service.setFlowWorkGroupMembership({ groupId: g.id, entityType: "investigation_node", entityId: n.id }, actor);
      service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: n.id, x: g.x + 20, y }, actor);
    }
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const options = { mode: "flow" as const, groupId: group.id };
    const dom = measuredFixture(scene, 100);
    const preview = await service.previewMeasuredFlowArrangement(project.id, options, 1440, async () => dom);
    const estimated = planFlowArrangement(scene, options);
    assert.equal(estimated.changes.find(c => c.entityId === second.id)?.y, 277);
    assert.equal(preview.changes.find(c => c.entityId === second.id)?.y, 294);
    assert.ok(!preview.changes.some(c => c.entityId === group.id || c.entityId === other.id || c.entityId === outsider.id));
    const before = service.listBoardPositions(project.id);
    await assert.rejects(service.applyMeasuredFlowArrangement(project.id, options, 1440, async () => {
      service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: outsider.id, x: 1020, y: 190 }, actor);
      return dom;
    }, actor, { requestId: "measured-concurrent-001" }, preview.layoutDigest, preview.arrangementDigest), /changed during DOM measurement/);
    assert.deepEqual(service.listBoardPositions(project.id).filter(p => p.entityId !== outsider.id),
      before.filter(p => p.entityId !== outsider.id));
  } finally { repo.close(); }
});

test("measured arrangement materializes an unchanged unsaved card, requires preview pins", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Measured unsaved" }, actor);
    const n = service.createInvestigationNode({ projectId: project.id, title: "First" }, actor);
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const options = { mode: "flow" as const };
    const dom = measuredFixture(scene);
    const preview = await service.previewMeasuredFlowArrangement(project.id, options, 1440, async () => dom);
    assert.deepEqual(preview.changes, [{ entityType: "investigation_node", entityId: n.id, x: 40, y: 90 }]);
    assert.throws(() => executeQuestBoardAgentTool(service, "questboard_apply_project_flow_arrangement", {
      projectId: project.id, ...options, geometryMode: "browser_dom", actor,
    }), /expectedLayoutDigest/);
    assert.throws(() => executeQuestBoardAgentTool(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, ...options, geometryMode: "browser_dom", changeOffset: 1,
    }), /expectedArrangementDigest/);
    assert.equal(service.listBoardPositions(project.id).length, 0);
  } finally { repo.close(); }
});

test("scoped measured grid and flow reject unplanned browser reflow of an unsaved outside card", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Scoped reflow" }, actor);
    const group = service.createFlowWorkGroup({ projectId: project.id, title: "Selected", x: 400, y: 90, width: 400, height: 600 }, actor);
    const inside = service.createInvestigationNode({ projectId: project.id, title: "Inside" }, actor);
    const outside = service.createInvestigationNode({ projectId: project.id, title: "Outside" }, actor);
    service.setFlowWorkGroupMembership({ groupId: group.id, entityType: "investigation_node", entityId: inside.id }, actor);
    service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: inside.id, x: 40, y: 200 }, actor);
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id), 400);
    const measure = async () => ({ ...measuredFixture(scene, 83), viewport: { width: 400, height: 900 } });
    const before = service.listBoardPositions(project.id);
    for (const mode of ["grid", "flow"] as const) {
      const options = { mode, groupId: group.id };
      await assert.rejects(service.previewMeasuredFlowArrangement(project.id, options, 400, measure), /unsaved cards outside/);
      await assert.rejects(service.applyMeasuredFlowArrangement(project.id, options, 400, measure, actor,
        { requestId: "scoped-reflow-" + mode }, scene.digest, "a".repeat(64)), /unsaved cards outside/);
      assert.deepEqual(service.listBoardPositions(project.id), before);
    }
    service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: outside.id, x: 40, y: 311 }, actor);
    const pinned = flowLayoutScene(project.id, service.getInvestigationGraph(project.id), 400);
    const preview = await service.previewMeasuredFlowArrangement(project.id, { mode: "flow", groupId: group.id }, 400,
      async () => ({ ...measuredFixture(pinned, 83), viewport: { width: 400, height: 900 } }));
    assert.deepEqual(preview.changes, [{ entityType: "investigation_node", entityId: inside.id, x: 420, y: 166 }]);
  } finally { repo.close(); }
});
