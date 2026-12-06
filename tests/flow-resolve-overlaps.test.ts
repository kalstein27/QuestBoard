import assert from "node:assert/strict";
import test from "node:test";
import { QuestBoardService, SqliteQuestBoardRepository, executeQuestBoardAgentTool } from "../src/index.js";
import { detectFlowLayoutOverlaps, planFlowArrangement, flowLayoutScene, measuredFlowArrangement } from "../src/application/flow-visual-layout.js";
import type { FlowLayoutElement, FlowLayoutScene, FlowLayoutChange, FlowLayoutConnection } from "../src/application/flow-visual-layout.js";
import type { FlowDomGeometry } from "../src/adapters/mcp/flow-capture.js";

const actor = { id: "agent:resolve", provider: "test" };
const mode = { mode: "resolve_overlaps" as const };
const card = (entityId: string, x: number, y: number, groupId?: string): FlowLayoutElement =>
  ({ entityId, entityType: "investigation_node", title: entityId, x, y, width: 100, height: 100,
    ...(groupId === undefined ? {} : { groupId }), sizeSource: "browser_dom", positionSource: "persisted" });
const group = (entityId: string, x: number, y: number, width: number, height: number,
  parentGroupId?: string, collapsed = false): FlowLayoutElement =>
  ({ ...card(entityId, x, y), entityType: "flow_work_group", width, height, ...(parentGroupId === undefined ? {} : { parentGroupId }), collapsed, revision: 1 });
function scene(elements: FlowLayoutElement[], connections: FlowLayoutConnection[] = []): FlowLayoutScene {
  return { projectId: "fixture", digest: "a".repeat(64), graphMode: true, elements, connections,
    overlaps: detectFlowLayoutOverlaps(elements), bounds: { x: 0, y: 0, width: 1440, height: 1000 } };
}
function after(s: FlowLayoutScene, changes: FlowLayoutChange[]) {
  return scene(s.elements.map(e => {
    const c = changes.find(c => c.entityId === e.entityId);
    return c ? { ...e, x: c.x, y: c.y } : e;
  }), s.connections);
}
function dom(s: FlowLayoutScene): FlowDomGeometry {
  return { kind: "flow_dom_geometry", viewport: { width: 1440, height: 900 },
    geometry: { unit: "unscaled_canvas_css_px", source: "browser_dom" },
    cards: s.elements.filter(e => e.entityType !== "flow_work_group").map(e =>
      ({ entityType: e.entityType, entityId: e.entityId, x: e.x, y: e.y, width: e.width, height: e.height })),
    groups: s.elements.filter(e => e.entityType === "flow_work_group").map(e =>
      ({ entityId: e.entityId, x: e.x, y: e.y, width: e.width, height: e.height })) };
}

test("repair is a no-op for a clear scene including unsaved cards", () => {
  const s = scene([card("a", 40, 90), { ...card("b", 200, 90), positionSource: "estimated" }]);
  assert.deepEqual(planFlowArrangement(s, mode), { changes: [], warnings: [] });
  assert.deepEqual(measuredFlowArrangement(s, dom(s), mode).changes, []);
});
test("minimum local displacement preserves other cards and aligned order, then becomes a no-op", () => {
  const s = scene([card("a", 40, 90), card("b", 130, 90), card("c", 400, 90)]);
  const plan = planFlowArrangement(s, mode);
  assert.deepEqual(plan.changes, [{ entityType: "investigation_node", entityId: "b", x: 140, y: 90 }]);
  assert.deepEqual(planFlowArrangement(s, mode), plan);
  assert.equal(after(s, plan.changes).overlaps.length, 0);
  assert.deepEqual(planFlowArrangement(after(s, plan.changes), mode).changes, []);
});
test("blocked shortest move takes a safe alternative without moving unrelated cards or reversing arrows", () => {
  const s = scene([card("a", 0, 90), card("b", 90, 90), card("c", 190, 90)],
    [{ fromNodeId: "a", fromItemId: "i", toNodeId: "b", label: "", kind: "" }]);
  const plan = planFlowArrangement(s, mode);
  assert.equal(plan.changes.length, 1);
  assert.notEqual(plan.changes[0]!.entityId, "c");
  const result = after(s, plan.changes);
  assert.equal(result.overlaps.length, 0);
  assert.ok(result.elements[0]!.x <= result.elements[1]!.x);
});
test("group overlap translates a nested subtree rigidly, without resizing or moving unrelated groups", () => {
  const s = scene([group("a", 0, 50, 400, 300), group("b", 390, 50, 400, 300),
    group("child", 410, 90, 200, 200, "b"), card("member", 430, 110, "child"),
    group("c", 1000, 50, 400, 300)]);
  // Block moving the first group left at x=0; the second moves exactly 10.
  const plan = planFlowArrangement(s, mode);
  assert.deepEqual(plan.changes.map(c => [c.entityId, c.x, c.y]), [
    ["b", 400, 50], ["child", 420, 90], ["member", 440, 110]]);
  assert.ok(plan.changes.every(c => c.width === undefined && c.height === undefined));
  assert.equal(after(s, plan.changes).overlaps.length, 0);
});
test("scoped containment repair keeps parent fixed; impossible and collapsed issues remain explicit", () => {
  const s = scene([group("p", 100, 100, 300, 300), card("a", 80, 180, "p"),
    { ...card("too-big", 100, 290, "p"), width: 350 }, card("outside", 700, 100)]);
  const plan = planFlowArrangement(s, { ...mode, groupId: "p" });
  assert.deepEqual(plan.changes, [{ entityType: "investigation_node", entityId: "a", x: 100, y: 180 }]);
  assert.match(plan.warnings.join(" "), /Unresolved.*too-big/);
  const closed = scene([group("p", 100, 100, 300, 56, undefined, true),
    card("a", 120, 180, "p"), card("b", 130, 180, "p")]);
  assert.deepEqual(planFlowArrangement(closed, mode).changes, []);
  assert.match(planFlowArrangement(closed, mode).warnings.join(" "), /Unresolved/);
  assert.throws(() => planFlowArrangement(closed, { ...mode, groupId: "p" }), /Expand/);
});
test("no safe candidate leaves positions unchanged rather than pushing a noncolliding neighbor", () => {
  const s = scene([group("p", 100, 100, 180, 100), card("a", 100, 100, "p"), card("b", 180, 100, "p")]);
  const plan = planFlowArrangement(s, { ...mode, groupId: "p" });
  assert.deepEqual(plan.changes, []);
  assert.match(plan.warnings.join(" "), /Unresolved/);
});
test("measured local repair pins only unchanged unsaved coordinates when necessary, never writes outside scoped group", () => {
  const s = scene([group("p", 0, 0, 400, 300), card("a", 40, 90, "p"), card("b", 130, 90, "p"),
    { ...card("unsaved", 500, 90), positionSource: "estimated" }]);
  const global = measuredFlowArrangement(s, dom(s), mode);
  assert.deepEqual(global.changes.map(c => [c.entityId, c.x, c.y]), [["b", 140, 90], ["unsaved", 500, 90]]);
  assert.match(global.warnings.join(" "), /prevent browser reflow/);
  const scoped = measuredFlowArrangement(s, dom(s), { ...mode, groupId: "p" });
  assert.deepEqual(scoped.changes, []);
  assert.match(scoped.warnings.join(" "), /unsaved cards outside/);
});
test("measured repair persists only planned moves, pins stale requests, and replays idempotently", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const p = service.createProject({ name: "Resolve" }, actor);
    const nodes = ["A", "B", "C"].map(title => service.createInvestigationNode({ projectId: p.id, title }, actor));
    for (const [i, n] of nodes.entries()) service.setBoardPosition(p.id,
      { entityType: "investigation_node", entityId: n.id, x: [40, 360, 800][i]!, y: 90 }, actor);
    const before = service.getInvestigationGraph(p.id);
    const canonical = flowLayoutScene(p.id, before);
    const measured = dom(canonical);
    const preview = await service.previewMeasuredFlowArrangement(p.id, mode, 1440, async () => measured);
    assert.equal(preview.changes.length, 1);
    assert.equal(preview.changes[0]!.entityId, nodes[1]!.id);
    assert.throws(() => service.arrangeProjectFlowLayout(p.id, mode, actor), /browser_dom/);
    const estimated = executeQuestBoardAgentTool(service, "questboard_arrange_flow_visual_layout",
      { projectId: p.id, ...mode, geometryMode: "estimated" }) as { warnings: string[] };
    assert.match(estimated.warnings.join(" "), /preview-only/);
    const apply = (requestId: string, measure = async () => measured) =>
      service.applyMeasuredFlowArrangement(p.id, mode, 1440, measure, actor, { requestId },
        preview.layoutDigest, preview.arrangementDigest);
    const applied = await apply("resolve-measured-001");
    assert.equal(applied.applied, 1);
    const updated = service.getInvestigationGraph(p.id);
    assert.deepEqual(updated.positions.filter(p => p.entityId !== nodes[1]!.id),
      before.positions.filter(p => p.entityId !== nodes[1]!.id));
    assert.deepEqual(await apply("resolve-measured-001", async () => { throw Error("no browser on replay"); }), applied);
    await assert.rejects(apply("resolve-measured-stale"), /changed since preview/);
    const fresh = flowLayoutScene(p.id, updated);
    const next = await service.previewMeasuredFlowArrangement(p.id, mode, 1440, async () => dom(fresh));
    assert.equal(next.changes.length, 0);
  } finally { repo.close(); }
});
