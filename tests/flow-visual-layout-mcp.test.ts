import assert from "node:assert/strict";
import test from "node:test";
import {
  createQuestBoardMcpHandler,
  executeQuestBoardAgentTool,
  QuestBoardService,
  QUESTBOARD_AGENT_TOOLS,
  SqliteQuestBoardRepository,
} from "../src/index.js";
import type { ActorRef } from "../src/index.js";
import type { FlowLayoutChange, FlowLayoutElement } from "../src/application/flow-visual-layout.js";
import { detectFlowLayoutOverlaps, flowLayoutScene, withMeasuredFlowGeometry } from "../src/application/flow-visual-layout.js";

const actor: ActorRef = { id: "agent:layout", provider: "test-agent" };
type VisualRead = {
  layoutDigest: string;
  elements: FlowLayoutElement[];
  connections: Array<{ fromNodeId: string; toNodeId: string }>;
  page: { nextOffset: number | null; total: number };
  connectionPage: { nextOffset: number | null; total: number };
  geometry: { cardDimensions: string; groupDimensions: string };
  overlapCount: number;
};
type Plan = {
  preview: boolean; mode: string; layoutDigest: string;
  changes: FlowLayoutChange[]; warnings: string[];
};
const run = (service: QuestBoardService, name: string, args: object) =>
  executeQuestBoardAgentTool(service, name, args);

test("MCP estimated card height ignores descriptions hidden from Flow cards", () => {
  const f = fixture();
  try {
    const graph = f.service.getInvestigationGraph(f.project.id);
    const original = flowLayoutScene(f.project.id, graph);
    const withDescription = flowLayoutScene(f.project.id, {
      ...graph,
      nodes: graph.nodes.map(n => n.id === f.capture.id
        ? { ...n, description: "Details visible only in the inspector" }
        : n),
    });
    const originalCard = original.elements.find(e => e.entityId === f.capture.id);
    const describedCard = withDescription.elements.find(e => e.entityId === f.capture.id);
    assert.equal(describedCard?.height, originalCard?.height);
    assert.equal(describedCard?.descriptionPreview, "Details visible only in the inspector");
  } finally { f.repo.close(); }
});

test("estimated card height does not falsely assert group escape; DOM measurements correct both dimensions and boundaries", () => {
  const f = fixture();
  try {
    f.service.setBoardPosition(f.project.id, {
      entityType: "investigation_node", entityId: f.capture.id, x: 40, y: 80,
    }, actor);
    const scene = flowLayoutScene(f.project.id, f.service.getInvestigationGraph(f.project.id));
    const before = scene.elements.find(e => e.entityId === f.capture.id)!;
    assert.ok(before.y + before.height > f.group.y + f.group.height,
      "fixture: estimated height extends beyond the group");
    assert.equal(scene.overlaps.some(o => o.kind === "card_outside_group" && o.firstId === f.capture.id),
      false, "a guessed height alone must not assert a definite group-boundary violation");
    const geometry = {
      kind: "flow_dom_geometry" as const,
      viewport: { width: 1440, height: 900 },
      geometry: { unit: "unscaled_canvas_css_px" as const, source: "browser_dom" as const },
      cards: scene.elements.filter(e => e.entityType !== "flow_work_group").map(e =>
        ({ entityType: e.entityType, entityId: e.entityId, x: e.x, y: e.y,
          width: e.width, height: e.entityId === f.capture.id ? 120 : e.height })),
      groups: scene.elements.filter(e => e.entityType === "flow_work_group").map(e =>
        ({ entityId: e.entityId, x: e.x, y: e.y, width: e.width, height: e.height })),
    };
    const measured = withMeasuredFlowGeometry(scene, geometry);
    assert.equal(measured.cleanupWarning, undefined);
    const cleanupWarning = "flow_capture_profile_cleanup_failed" as const;
    const measuredWithWarning = withMeasuredFlowGeometry(scene, { ...geometry, cleanupWarning });
    assert.equal(measuredWithWarning.cleanupWarning, cleanupWarning);
    assert.deepEqual(measuredWithWarning.elements, measured.elements);
    const card = measured.elements.find(e => e.entityId === f.capture.id)!;
    assert.equal(card.height, 120);
    assert.equal(card.sizeSource, "browser_dom");
    assert.equal(measured.overlaps.some(o => o.kind === "card_outside_group" && o.firstId === f.capture.id),
      false);
    const outside = withMeasuredFlowGeometry(scene, { ...geometry,
      cards: geometry.cards.map(e => e.entityId === f.capture.id ? { ...e, height: 200 } : e) });
    assert.equal(outside.overlaps.some(o => o.kind === "card_outside_group" && o.firstId === f.capture.id),
      true, "real DOM overflow must be detected");
    assert.throws(() => withMeasuredFlowGeometry(scene, { ...geometry, cards: geometry.cards.slice(1) }),
      /incomplete/);
    assert.throws(() => withMeasuredFlowGeometry(scene, { ...geometry,
      cards: geometry.cards.map(e => e.entityId === f.capture.id ? { ...e, height: -1 } : e),
    }), /invalid/);
  } finally { f.repo.close(); }
});

test("Flow overlap count distinguishes sibling groups, membership and parent boundaries", () => {
  const f = fixture();
  try {
    const adjacent = f.service.createFlowWorkGroup({
      projectId: f.project.id, title: "Overlapping sibling", x: 350, y: 50,
      width: 260, height: 240,
    }, actor);
    const child = f.service.createFlowWorkGroup({
      projectId: f.project.id, title: "Child outside parent",
      parentGroupId: f.group.id, x: 60, y: 170, width: 240, height: 160,
    }, actor);
    f.service.updateFlowWorkGroup(f.group.id, { height: 180 }, actor);
    f.service.setBoardPosition(f.project.id, {
      entityType: "investigation_node", entityId: f.encode.id, x: 80, y: 230,
    }, actor);
    const scene = flowLayoutScene(f.project.id, f.service.getInvestigationGraph(f.project.id));
    assert.ok(scene.overlaps.some(c => c.kind === "group_group" &&
      [c.firstId, c.secondId].includes(adjacent.id)));
    assert.ok(scene.overlaps.some(c => c.kind === "group_outside_parent" &&
      c.firstId === child.id && c.secondId === f.group.id));
    assert.ok(scene.overlaps.some(c => c.kind === "card_outside_group" &&
      c.secondId === f.group.id));
    assert.equal(scene.overlaps.some(c => c.kind === "group_group" &&
      [c.firstId, c.secondId].includes(child.id) &&
      [c.firstId, c.secondId].includes(f.group.id)), false,
      "normal ancestor containment is not a collision");
  } finally { f.repo.close(); }
});

test("MCP-created root and child groups use vacant coordinates, preserving explicit positions", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Auto place groups" }, actor);
    const first = service.createFlowWorkGroup({ projectId: project.id, title: "First" }, actor);
    const second = service.createFlowWorkGroup({ projectId: project.id, title: "Second" }, actor);
    const third = service.createFlowWorkGroup({ projectId: project.id, title: "Third" }, actor);
    const overlap = (a: typeof first, b: typeof first) =>
      a.x < b.x + b.width && a.x + a.width > b.x &&
      a.y < b.y + b.height && a.y + a.height > b.y;
    assert.equal(overlap(first, second), false);
    assert.equal(overlap(first, third), false);
    assert.equal(overlap(second, third), false);
    const nested = service.createFlowWorkGroup({
      projectId: project.id, title: "Nested 1", parentGroupId: first.id,
    }, actor);
    const nestedTwo = service.createFlowWorkGroup({
      projectId: project.id, title: "Nested 2", parentGroupId: first.id,
    }, actor);
    const expandedParent = service.getFlowWorkGroup(first.id);
    assert.equal(overlap(nested, nestedTwo), false);
    assert.ok(nested.x >= expandedParent.x && nested.y >= expandedParent.y);
    assert.ok(nestedTwo.x + nestedTwo.width <= expandedParent.x + expandedParent.width);
    assert.ok(nestedTwo.y + nestedTwo.height <= expandedParent.y + expandedParent.height);
    const explicit = service.createFlowWorkGroup({
      projectId: project.id, title: "Manual", x: 777, y: 888,
    }, actor);
    assert.equal(explicit.x, 777);
    assert.equal(explicit.y, 888);
  } finally { repo.close(); }
});

test("scoped Flow arrangement expands ancestors and moves sibling groups with their cards", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Nested arrangement" }, actor);
    const parent = service.createFlowWorkGroup({
      projectId: project.id, title: "Parent", x: 20, y: 30, width: 760, height: 480,
    }, actor);
    const child = service.createFlowWorkGroup({
      projectId: project.id, title: "Target", parentGroupId: parent.id,
      x: 60, y: 130, width: 380, height: 200,
    }, actor);
    const sibling = service.createFlowWorkGroup({
      projectId: project.id, title: "Sibling", parentGroupId: parent.id,
      x: 460, y: 130, width: 380, height: 220,
    }, actor);
    const neighbor = service.createFlowWorkGroup({
      projectId: project.id, title: "Next root", x: 820, y: 30, width: 440, height: 480,
    }, actor);
    const capture = service.createInvestigationNode({ projectId: project.id, title: "Capture" }, actor);
    const encode = service.createInvestigationNode({ projectId: project.id, title: "Encode" }, actor);
    const other = service.createInvestigationNode({ projectId: project.id, title: "Sibling card" }, actor);
    for (const node of [capture, encode]) service.setFlowWorkGroupMembership({
      groupId: child.id, entityType: "investigation_node", entityId: node.id,
    }, actor);
    service.setFlowWorkGroupMembership({
      groupId: sibling.id, entityType: "investigation_node", entityId: other.id,
    }, actor);
    for (const [node, x] of [[capture, 80], [encode, 90], [other, 490]] as const) {
      service.setBoardPosition(project.id, { entityType: "investigation_node",
        entityId: node.id, x, y: 220 }, actor);
    }
    const item = service.createInvestigationItem({ nodeId: capture.id, title: "next" }, actor);
    service.createInvestigationItemLink({ fromItemId: item.id, toNodeId: encode.id }, actor);
    const initial = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const plan = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow", groupId: child.id, resizeGroup: true,
    }) as Plan;
    const changed = new Map(plan.changes.map(c => [c.entityId, c]));
    assert.ok(changed.has(child.id), "target group expands");
    assert.ok(changed.has(sibling.id), "sibling group is pushed away");
    assert.ok(changed.has(parent.id), "parent grows to contain children");
    assert.ok(changed.has(neighbor.id), "neighboring root group is pushed away");
    assert.ok(changed.has(other.id), "moving a sibling moves its card");
    const projected = initial.elements.map(element => {
      const change = changed.get(element.entityId);
      return change ? { ...element, ...change } : element;
    });
    const introduced = detectFlowLayoutOverlaps(projected).filter(c =>
      ["group_group", "group_outside_parent"].includes(c.kind));
    assert.deepEqual(introduced, [], "final group hierarchy must not collide");
    assert.equal(service.getFlowWorkGroup(child.id).revision, 1, "preview does not mutate");
  } finally { repo.close(); }
});

test("global Flow arrangement packs multiple groups as units without losing nested membership", () => {
  const f = fixture();
  try {
    const neighbor = f.service.createFlowWorkGroup({
      projectId: f.project.id, title: "Neighbor", x: 120, y: 90, width: 400, height: 300,
    }, actor);
    const nested = f.service.createFlowWorkGroup({
      projectId: f.project.id, title: "Nested", parentGroupId: f.group.id,
      x: 50, y: 70, width: 230, height: 140,
    }, actor);
    f.service.setFlowWorkGroupMembership({
      groupId: neighbor.id, entityType: "investigation_node", entityId: f.receiver.id,
    }, actor);
    f.service.setBoardPosition(f.project.id, {
      entityType: "investigation_node", entityId: f.receiver.id, x: 155, y: 180,
    }, actor);
    const scene = flowLayoutScene(f.project.id, f.service.getInvestigationGraph(f.project.id));
    const plan = run(f.service, "questboard_arrange_flow_visual_layout", {
      projectId: f.project.id, mode: "grid", resizeGroup: true,
    }) as Plan;
    const changed = new Map(plan.changes.map(c => [c.entityId, c]));
    assert.ok(changed.has(f.capture.id) && changed.has(f.encode.id));
    assert.ok(changed.has(f.receiver.id), "group content is included in global arrangement");
    assert.ok(changed.has(f.group.id) && changed.has(neighbor.id), "both groups are arranged");
    assert.ok(changed.has(nested.id), "nested group is included");
    const projected = scene.elements.map(element => ({
      ...element, ...(changed.get(element.entityId) ?? {}),
    }));
    assert.deepEqual(detectFlowLayoutOverlaps(projected).filter(c =>
      c.kind !== "card_card"), [], "planned global group layout has no group collisions");
    assert.equal(f.service.getFlowWorkGroup(f.group.id).revision, 2,
      "creating a nested group may expand its parent, but preview does not write again");
  } finally { f.repo.close(); }
});

function fixture() {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  const project = service.createProject({ name: "Agent visual layout" }, actor);
  const group = service.createFlowWorkGroup({
    projectId: project.id, title: "Video", goal: "Process video smoothly. ".repeat(18),
    width: 400, height: 180, x: 20, y: 30,
  }, actor);
  const capture = service.createInvestigationNode({ projectId: project.id, title: "Capture" }, actor);
  const encode = service.createInvestigationNode({ projectId: project.id, title: "Encode" }, actor);
  const receiver = service.createInvestigationNode({ projectId: project.id, title: "Receive" }, actor);
  for (const id of [capture.id, encode.id]) service.setFlowWorkGroupMembership({
    groupId: group.id, entityType: "investigation_node", entityId: id,
  }, actor);
  const output = service.createInvestigationItem({ nodeId: capture.id,
    title: "sample", description: "Detailed explanation is inspector-only" }, actor);
  const input = service.createInvestigationItem({ nodeId: encode.id, title: "encoded" }, actor);
  const link1 = service.createInvestigationItemLink({ fromItemId: output.id,
    toNodeId: encode.id, label: "frame" }, actor);
  const link2 = service.createInvestigationItemLink({ fromItemId: input.id,
    toNodeId: receiver.id, label: "packet" }, actor);
  service.setBoardPosition(project.id, { entityType: "investigation_node",
    entityId: capture.id, x: 40, y: 110 }, actor);
  service.setBoardPosition(project.id, { entityType: "investigation_node",
    entityId: encode.id, x: 80, y: 125 }, actor);
  return { repo, service, project, group, capture, encode, receiver, link1, link2 };
}

test("MCP exposes a paginated browser-free visual scene with geometry, topology and overlaps", () => {
  const f = fixture();
  try {
    for (const name of [
      "questboard_get_flow_visual_layout",
      "questboard_arrange_flow_visual_layout",
      "questboard_apply_flow_visual_layout",
    ]) assert.ok(QUESTBOARD_AGENT_TOOLS.some(t => t.name === name));
    const first = run(f.service, "questboard_get_flow_visual_layout", {
      projectId: f.project.id, limit: 2, connectionLimit: 1,
    }) as VisualRead;
    assert.match(first.layoutDigest, /^[0-9a-f]{64}$/);
    assert.equal(first.elements.length, 2);
    assert.equal(first.page.total, 4);
    assert.equal(first.page.nextOffset, 2);
    assert.equal(first.connectionPage.total, 2);
    assert.equal(first.connectionPage.nextOffset, 1);
    assert.equal(first.geometry.groupDimensions, "persisted");
    assert.equal(first.geometry.cardDimensions, "estimated");
    const groupElement = first.elements.find(e => e.entityId === f.group.id);
    assert.equal(groupElement?.goal, f.group.goal, "MCP must expose the full group goal");
    assert.equal(groupElement?.goalPreview?.length, 240, "preview remains intentionally short");
    assert.deepEqual(groupElement?.canvasHeader, {
      label: "Video", indicator: "Goal", action: "select_group",
      goalInline: false, position: "collision_avoiding",
    });
    const second = run(f.service, "questboard_get_flow_visual_layout", {
      projectId: f.project.id, limit: 5, offset: 2, connectionOffset: 1,
    }) as VisualRead;
    assert.equal(second.layoutDigest, first.layoutDigest);
    assert.deepEqual(
      new Set([...first.elements, ...second.elements].map(e => e.entityId)),
      new Set([f.group.id, f.capture.id, f.encode.id, f.receiver.id]),
    );
    assert.deepEqual(
      new Set([...first.connections, ...second.connections].map(e => e.toNodeId)),
      new Set([f.encode.id, f.receiver.id]),
    );
    assert.ok(first.overlapCount > 0, "overlapping stored node positions should be reported");
  } finally { f.repo.close(); }
});

test("group-scoped grid preview and atomic apply change layout without editing graph semantics", () => {
  const f = fixture();
  try {
    f.service.setBoardPosition(f.project.id, {
      entityType: "investigation_node", entityId: f.receiver.id, x: 1200, y: 90,
    }, actor);
    const plan = run(f.service, "questboard_arrange_flow_visual_layout", {
      projectId: f.project.id, mode: "grid", columns: 1, groupId: f.group.id, resizeGroup: true,
    }) as Plan;
    assert.equal(plan.preview, true);
    assert.equal(plan.changes.some(c => c.entityId === f.receiver.id), false,
      "unrelated nodes must be preserved");
    assert.equal(plan.changes.some(c => c.entityType === "flow_work_group"), true,
      "small group must expand for arranged content");
    assert.equal(f.service.getFlowWorkGroup(f.group.id).revision, 1,
      "preview must not write");
    const originalPositions = f.service.listBoardPositions(f.project.id);
    const handler = createQuestBoardMcpHandler(f.service, "flow-mcp-retry");
    const message = (id: number, changes = plan.changes) => ({
      jsonrpc: "2.0", id, method: "tools/call",
      params: {
        name: "questboard_apply_flow_visual_layout",
        arguments: { projectId: f.project.id, changes,
          expectedLayoutDigest: plan.layoutDigest, actor },
      },
    });
    const apply = handler.handle(message(1)) as { result: {
      isError?: boolean; structuredContent: { applied: number; layoutDigest: string };
    } };
    assert.equal(apply.result.isError, undefined);
    assert.ok(apply.result.structuredContent.applied > 0);
    assert.notEqual(apply.result.structuredContent.layoutDigest, plan.layoutDigest);
    const positions = f.service.listBoardPositions(f.project.id);
    assert.notDeepEqual(positions, originalPositions);
    assert.deepEqual(positions.find(p => p.entityId === f.receiver.id),
      originalPositions.find(p => p.entityId === f.receiver.id), "unrelated card positions must remain untouched");
    assert.ok(f.service.getFlowWorkGroup(f.group.id).height > f.group.height);
    assert.deepEqual(
      new Set(f.service.getInvestigationGraph(f.project.id).itemLinks.map(l => l.id)),
      new Set([f.link1.id, f.link2.id]),
    );
    const replay = handler.handle(message(1)) as { result: { structuredContent: { layoutDigest: string } } };
    assert.deepEqual(replay.result.structuredContent, apply.result.structuredContent,
      "retrying the same MCP message must be idempotent");
  } finally { f.repo.close(); }
});

test("directed Flow preview puts upstream nodes left of downstream nodes and does not write", () => {
  const f = fixture();
  try {
    const scene = run(f.service, "questboard_get_flow_visual_layout", {
      projectId: f.project.id,
    }) as VisualRead;
    const preview = run(f.service, "questboard_arrange_flow_visual_layout", {
      projectId: f.project.id, mode: "flow",
    }) as Plan;
    assert.equal(preview.layoutDigest, scene.layoutDigest);
    const moved = new Map(preview.changes.map(c => [c.entityId, c]));
    const x = (id: string) => moved.get(id)?.x ?? scene.elements.find(e => e.entityId === id)!.x;
    assert.ok(x(f.capture.id) < x(f.encode.id));
    assert.ok(x(f.encode.id) < x(f.receiver.id));
    assert.equal(f.service.getFlowWorkGroup(f.group.id).revision, 1);
  } finally { f.repo.close(); }
});

test("global directed Flow follows arrows through nested and sibling groups, regardless of original placement", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Directed groups" }, actor);
    const sourceGroup = service.createFlowWorkGroup({
      projectId: project.id, title: "Source root", x: 1200, y: 600, width: 500, height: 500,
    }, actor);
    const nested = service.createFlowWorkGroup({
      projectId: project.id, title: "Nested producer", parentGroupId: sourceGroup.id,
      x: 1250, y: 700, width: 380, height: 260,
    }, actor);
    const middleGroup = service.createFlowWorkGroup({
      projectId: project.id, title: "Middle root", x: 60, y: 70, width: 480, height: 400,
    }, actor);
    const endGroup = service.createFlowWorkGroup({
      projectId: project.id, title: "End root", x: 600, y: 80, width: 480, height: 400,
    }, actor);
    const nodes = ["A", "B", "C"].map(title =>
      service.createInvestigationNode({ projectId: project.id, title }, actor));
    for (const [node, group] of [[nodes[0]!, nested], [nodes[1]!, middleGroup], [nodes[2]!, endGroup]] as const) {
      service.setFlowWorkGroupMembership({
        groupId: group.id, entityType: "investigation_node", entityId: node.id,
      }, actor);
    }
    for (let i = 0; i < nodes.length - 1; i++) {
      const output = service.createInvestigationItem({ nodeId: nodes[i]!.id, title: "next" }, actor);
      service.createInvestigationItemLink({ fromItemId: output.id, toNodeId: nodes[i + 1]!.id }, actor);
    }
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const plan = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow",
    }) as Plan;
    const moves = new Map(plan.changes.map(change => [change.entityId, change]));
    const final = (id: string) => {
      const original = scene.elements.find(element => element.entityId === id)!;
      return { ...original, ...moves.get(id) };
    };
    assert.ok(final(sourceGroup.id).x < final(middleGroup.id).x);
    assert.ok(final(middleGroup.id).x < final(endGroup.id).x);
    assert.ok(final(nodes[0]!.id).x < final(nodes[1]!.id).x);
    assert.ok(final(nodes[1]!.id).x < final(nodes[2]!.id).x);
    assert.ok(final(sourceGroup.id).x + final(sourceGroup.id).width < final(middleGroup.id).x);
    assert.deepEqual(detectFlowLayoutOverlaps(scene.elements.map(e => final(e.entityId)))
      .filter(o => o.kind === "group_group" || o.kind === "group_outside_parent"), []);
    assert.equal(service.getFlowWorkGroup(sourceGroup.id).x, 1200, "preview cannot write");
  } finally { repo.close(); }
});

test("Flow identifies feedback cycles and places downstream nodes after the cycle", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Feedback cycle" }, actor);
    const groups = ["A", "B", "C"].map((title, i) =>
      service.createFlowWorkGroup({
        projectId: project.id, title: "Group " + title, x: 850 - i * 370, y: 80,
        width: 340, height: 320,
      }, actor));
    const nodes = groups.map((g, i) => {
      const card = service.createInvestigationNode({ projectId: project.id, title: "Node " + i }, actor);
      service.setFlowWorkGroupMembership({
        groupId: g.id, entityType: "investigation_node", entityId: card.id,
      }, actor);
      return card;
    });
    const connect = (from: number, to: number) => {
      const output = service.createInvestigationItem({ nodeId: nodes[from]!.id, title: "to " + to }, actor);
      service.createInvestigationItemLink({ fromItemId: output.id, toNodeId: nodes[to]!.id }, actor);
    };
    connect(0, 1); connect(1, 0); connect(1, 2);
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const plan = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow",
    }) as Plan;
    const changed = new Map(plan.changes.map(c => [c.entityId, c]));
    const x = (id: string) => changed.get(id)?.x ?? scene.elements.find(e => e.entityId === id)!.x;
    assert.equal(x(groups[0]!.id), x(groups[1]!.id), "cycle blocks share one rank");
    assert.ok(x(groups[2]!.id) > x(groups[0]!.id), "outgoing edge must remain rightward");
    assert.ok(x(nodes[2]!.id) > x(nodes[0]!.id));
    assert.ok(plan.warnings.some(w => w.includes("feedback cycle")));
    const grid = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "grid",
    }) as Plan;
    assert.ok(grid.warnings.some(w => w.includes("Grid layout does not preserve arrow direction")));
  } finally { repo.close(); }
});

test("scoped Flow refuses to create a new reversed arrow while resolving sibling overlaps", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Scoped direction safety" }, actor);
    const upstream = service.createFlowWorkGroup({
      projectId: project.id, title: "Upstream", x: 150, y: 80, width: 330, height: 300,
    }, actor);
    const downstream = service.createFlowWorkGroup({
      projectId: project.id, title: "Downstream", x: 360, y: 80, width: 340, height: 300,
    }, actor);
    const source = service.createInvestigationNode({ projectId: project.id, title: "Source" }, actor);
    const target = service.createInvestigationNode({ projectId: project.id, title: "Target" }, actor);
    for (const [node, group, x] of [[source, upstream, 170], [target, downstream, 400]] as const) {
      service.setFlowWorkGroupMembership({
        groupId: group.id, entityType: "investigation_node", entityId: node.id,
      }, actor);
      service.setBoardPosition(project.id, {
        entityType: "investigation_node", entityId: node.id, x, y: 180,
      }, actor);
    }
    const output = service.createInvestigationItem({ nodeId: source.id, title: "next" }, actor);
    service.createInvestigationItemLink({ fromItemId: output.id, toNodeId: target.id }, actor);
    assert.throws(() => run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow", groupId: downstream.id,
    }), /Scoped Flow arrangement would reverse a directed connection/);
    const global = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow",
    }) as Plan;
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const changes = new Map(global.changes.map(c => [c.entityId, c]));
    const x = (id: string) => changes.get(id)?.x ?? scene.elements.find(e => e.entityId === id)!.x;
    assert.ok(x(source.id) < x(target.id), "global layout can keep the directed connection rightward");
  } finally { repo.close(); }
});

test("scoped layout never grows an unrelated group with pre-existing overflowing members", () => {
  const f = fixture();
  try {
    const unrelated = f.service.createFlowWorkGroup({ projectId: f.project.id, title: "Unrelated",
      x: 9000, y: 90, width: 360, height: 140 }, actor);
    const card = f.service.createInvestigationNode({ projectId: f.project.id, title: "Existing overflow" }, actor);
    f.service.setFlowWorkGroupMembership({ groupId: unrelated.id, entityType: "investigation_node", entityId: card.id }, actor);
    f.service.setBoardPosition(f.project.id, { entityType: "investigation_node", entityId: card.id, x: 9020, y: 500 }, actor);
    const options = { projectId: f.project.id, groupId: f.group.id, mode: "grid" };
    const plan = run(f.service, "questboard_arrange_flow_visual_layout", options) as Plan;
    assert.ok(!plan.changes.some(change => change.entityId === unrelated.id || change.entityId === card.id));
    run(f.service, "questboard_apply_project_flow_arrangement", { ...options, expectedLayoutDigest: plan.layoutDigest, actor });
    assert.deepEqual(f.service.getFlowWorkGroup(unrelated.id), unrelated);
  } finally { f.repo.close(); }
});

test("layout writes reject stale scenes, invalid foreign entities and duplicate operations atomically", () => {
  const f = fixture();
  try {
    const original = run(f.service, "questboard_get_flow_visual_layout", {
      projectId: f.project.id,
    }) as VisualRead;
    f.service.setBoardPosition(f.project.id, {
      entityType: "investigation_node", entityId: f.receiver.id, x: 900, y: 900,
    }, actor);
    const valid = { entityType: "investigation_node", entityId: f.capture.id, x: 350, y: 450 };
    assert.throws(() => run(f.service, "questboard_apply_flow_visual_layout", {
      projectId: f.project.id, expectedLayoutDigest: original.layoutDigest, changes: [valid], actor,
    }), /changed since preview/);
    const otherProject = f.service.createProject({ name: "Separate" }, actor);
    const foreign = f.service.createInvestigationNode({ projectId: otherProject.id, title: "Foreign" }, actor);
    assert.throws(() => run(f.service, "questboard_apply_flow_visual_layout", {
      projectId: f.project.id, changes: [valid,
        { entityType: "investigation_node", entityId: foreign.id, x: 1, y: 1 }], actor,
    }), /another project/);
    assert.throws(() => run(f.service, "questboard_apply_flow_visual_layout", {
      projectId: f.project.id, changes: [valid, valid], actor,
    }), /Duplicate Flow layout entity/);
    assert.throws(() => run(f.service, "questboard_apply_flow_visual_layout", {
      projectId: f.project.id, changes: [
        valid,
        { entityType: "flow_work_group", entityId: f.group.id,
          x: 100, y: 120, expectedRevision: 999 },
      ], actor,
    }), /revision conflict/);
    const capture = f.service.listBoardPositions(f.project.id)
      .find(p => p.entityId === f.capture.id);
    assert.equal(capture?.x, 40, "prevalidation and transaction must preserve original position");
    assert.equal(f.service.getFlowWorkGroup(f.group.id).x, 20);
  } finally { f.repo.close(); }
});

test("180-node project preview pages all changes and applies one full directed arrangement atomically", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Large directed project" }, actor);
    const groups = Array.from({ length: 4 }, (_, i) =>
      service.createFlowWorkGroup({
        projectId: project.id, title: "Stage " + i,
        x: 1200 - i * 340, y: 80, width: 360, height: 300,
      }, actor));
    const firstInGroup: string[] = [];
    for (let i = 0; i < 180; i++) {
      const groupIndex = Math.floor(i / 45);
      const node = service.createInvestigationNode({
        projectId: project.id, title: "Stage " + groupIndex + " card " + i,
      }, actor);
      service.setFlowWorkGroupMembership({
        groupId: groups[groupIndex]!.id, entityType: "investigation_node", entityId: node.id,
      }, actor);
      if (i % 45 === 0) firstInGroup.push(node.id);
    }
    for (let i = 0; i < firstInGroup.length - 1; i++) {
      const item = service.createInvestigationItem({
        nodeId: firstInGroup[i]!, title: "Proceed to next stage",
      }, actor);
      service.createInvestigationItemLink({
        fromItemId: item.id, toNodeId: firstInGroup[i + 1]!,
      }, actor);
    }
    const before = service.getInvestigationGraph(project.id);
    const beforeDigest = flowLayoutScene(project.id, before).digest;
    const first = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow", changeLimit: 80,
    }) as Plan & { changeCount: number; changePage: { total: number; nextOffset: number | null } };
    assert.ok(first.changeCount > 100, "this fixture must exceed the legacy whole-project cap");
    assert.equal(first.changes.length, 80);
    assert.equal(first.changePage.nextOffset, 80);
    assert.equal(first.changePage.total, first.changeCount);
    const second = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow", changeLimit: 80, changeOffset: 80,
    }) as Plan & { changeCount: number; changePage: { nextOffset: number | null } };
    const third = run(service, "questboard_arrange_flow_visual_layout", {
      projectId: project.id, mode: "flow", changeLimit: 80, changeOffset: 160,
    }) as Plan & { changeCount: number; changePage: { nextOffset: number | null } };
    assert.deepEqual(new Set([...first.changes, ...second.changes, ...third.changes]
      .map(c => c.entityType + ":" + c.entityId)).size, first.changeCount);
    assert.equal(third.changePage.nextOffset, null);
    assert.deepEqual(service.listBoardPositions(project.id), before.positions,
      "all three preview pages must be read-only");
    const metadata = QUESTBOARD_AGENT_TOOLS.find(t => t.name === "questboard_apply_project_flow_arrangement");
    assert.ok(metadata, "the project-wide atomic apply tool must be available over MCP");
    const oldManualTool = QUESTBOARD_AGENT_TOOLS.find(t => t.name === "questboard_apply_flow_visual_layout");
    const manualProps = oldManualTool?.inputSchema?.properties as
      { changes?: { maxItems?: number } } | undefined;
    assert.equal(manualProps?.changes?.maxItems, 100,
      "manual coordinate batches must retain their original safety cap");
    const request = {
      projectId: project.id, mode: "flow", expectedLayoutDigest: beforeDigest, actor,
      requestId: "large-directed-project-atomic-apply-001",
    };
    const applied = run(service, "questboard_apply_project_flow_arrangement", request) as {
      applied: number; changeCount: number; layoutDigest: string; warnings: string[];
    };
    assert.equal(applied.changeCount, first.changeCount);
    assert.ok(applied.applied > 100);
    assert.notEqual(applied.layoutDigest, beforeDigest);
    const after = service.getInvestigationGraph(project.id);
    const afterScene = flowLayoutScene(project.id, after);
    assert.equal(afterScene.digest, applied.layoutDigest);
    assert.deepEqual(after.itemLinks.map(l => l.id), before.itemLinks.map(l => l.id),
      "automatic layout may not touch semantic links");
    assert.deepEqual(after.flowWorkGroupMemberships.map(m => m.entityId),
      before.flowWorkGroupMemberships.map(m => m.entityId),
      "group membership is unaffected");
    const x = (id: string) => afterScene.elements.find(e => e.entityId === id)!.x;
    for (let i = 0; i < groups.length - 1; i++) {
      assert.ok(x(groups[i]!.id) < x(groups[i + 1]!.id), "stage arrows must point right");
      assert.ok(x(firstInGroup[i]!) < x(firstInGroup[i + 1]!), "card arrows must point right");
    }
    const replay = run(service, "questboard_apply_project_flow_arrangement", request);
    assert.deepEqual(replay, applied, "exact request retry must return the prior atomic receipt");
    const positionsBeforeStale = service.listBoardPositions(project.id);
    assert.throws(() => run(service, "questboard_apply_project_flow_arrangement", {
      ...request, requestId: "large-directed-project-stale-layout-001",
    }), /changed since preview/);
    assert.deepEqual(service.listBoardPositions(project.id), positionsBeforeStale,
      "stale preview must leave all 180 positions untouched");
    assert.throws(() => run(service, "questboard_apply_flow_visual_layout", {
      projectId: project.id, actor,
      changes: Array.from({ length: 101 }, (_, i) => ({
        entityType: "investigation_node", entityId: after.nodes[i]!.id, x: 80, y: 90,
      })),
    }), /1 to 100 changes/);
  } finally { repo.close(); }
});

test("group-scoped automatic arrangement applies more than 100 changes in one MCP transaction", async () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  try {
    const project = service.createProject({ name: "Large group" }, actor);
    const group = service.createFlowWorkGroup({ projectId: project.id, title: "Large group", x: 40, y: 90, width: 1500, height: 300 }, actor);
    for (let i = 0; i < 130; i++) {
      const card = service.createInvestigationNode({ projectId: project.id, title: "Card " + i }, actor);
      service.setFlowWorkGroupMembership({ groupId: group.id, entityType: "investigation_node", entityId: card.id }, actor);
      service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: card.id, x: 80, y: 180 }, actor);
    }
    const outsider = service.createInvestigationNode({ projectId: project.id, title: "Unrelated" }, actor);
    service.setBoardPosition(project.id, { entityType: "investigation_node", entityId: outsider.id, x: 19000, y: 90 }, actor);
    const before = service.getInvestigationGraph(project.id);
    const options = { projectId: project.id, groupId: group.id, mode: "grid", columns: 4 };
    const plan = run(service, "questboard_arrange_flow_visual_layout", options) as Plan & { changeCount: number };
    assert.ok(plan.changeCount > 100);
    const handler = createQuestBoardMcpHandler(service, "large-scoped-apply");
    const request = { ...options, expectedLayoutDigest: plan.layoutDigest, actor, requestId: "large-scoped-apply-001" };
    const rpc = await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "questboard_apply_project_flow_arrangement", arguments: request,
    } }) as { result: { isError?: boolean; structuredContent: { applied: number; changeCount: number } } };
    assert.equal(rpc.result.isError, undefined, JSON.stringify(rpc));
    assert.equal(rpc.result.structuredContent.changeCount, plan.changeCount);
    assert.ok(rpc.result.structuredContent.applied > 100);
    const after = service.getInvestigationGraph(project.id);
    assert.deepEqual(after.positions.find(p => p.entityId === outsider.id), before.positions.find(p => p.entityId === outsider.id));
    assert.deepEqual(after.itemLinks, before.itemLinks);
    assert.deepEqual(after.flowWorkGroupMemberships, before.flowWorkGroupMemberships);
    assert.equal(flowLayoutScene(project.id, after).overlaps.length, 0);
    console.log("SCOPED_FLOW_APPLY", rpc.result.structuredContent.applied);
  } finally { repo.close(); }
});

test("overlap detection includes cards and groups beyond the former first-500 cutoff", () => {
  const card = (i: number): FlowLayoutElement => ({
    entityType: "investigation_node", entityId: "card-" + i, title: "Card", x: i * 400, y: 0,
    width: 330, height: 100, sizeSource: "estimated", positionSource: "persisted",
  });
  const cards = Array.from({ length: 502 }, (_, i) => card(i));
  cards[501]!.x = cards[500]!.x;
  assert.ok(detectFlowLayoutOverlaps(cards).some(o => o.kind === "card_card" && o.firstId === "card-500" && o.secondId === "card-501"));
  const groups: FlowLayoutElement[] = Array.from({ length: 502 }, (_, i) => ({
    ...card(i), entityType: "flow_work_group", entityId: "group-" + i, y: 400, height: 200, sizeSource: "persisted",
  }));
  groups[501]!.x = groups[500]!.x;
  cards[501]!.y = 400;
  const overlaps = detectFlowLayoutOverlaps([...cards, ...groups]);
  assert.ok(overlaps.some(o => o.kind === "group_group" && o.firstId === "group-500" && o.secondId === "group-501"));
  assert.ok(overlaps.some(o => o.kind === "card_group" && o.firstId === "card-501" && o.secondId === "group-501"));
});