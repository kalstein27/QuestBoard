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
import { detectFlowLayoutOverlaps, flowLayoutScene } from "../src/application/flow-visual-layout.js";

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
    assert.equal(positions.some(p => p.entityId === f.receiver.id), false,
      "unrelated card positions must remain untouched");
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