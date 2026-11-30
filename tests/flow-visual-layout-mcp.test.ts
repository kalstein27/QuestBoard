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
import { flowLayoutScene } from "../src/application/flow-visual-layout.js";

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