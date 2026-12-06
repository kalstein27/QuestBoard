import assert from "node:assert/strict";
import test from "node:test";
import { flowLayoutScene } from "../src/application/flow-visual-layout.js";
import { renderFlowSvg, wrapFlowLabel } from "../src/adapters/mcp/flow-svg-render.js";
import { renderFlowPng } from "../src/adapters/mcp/flow-png-render.js";
import { createQuestBoardMcpHandler } from "../src/adapters/mcp/mcp-server.js";
import { QUESTBOARD_AGENT_TOOLS } from "../src/adapters/agent-tools.js";
import { QuestBoardService } from "../src/application/quest-board-service.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";

const actor = { id: "agent:flow-svg-poc", provider: "test" };

test("direct Flow SVG includes accurate group extents, item-driven arrow, wrapped items and valid XML escapes", () => {
  const repo = new SqliteQuestBoardRepository();
  try {
    const service = new QuestBoardService(repo);
    const project = service.createProject({ name: "SVG directly" }, actor);
    const group = service.createFlowWorkGroup({
      projectId: project.id, title: "Stage <A> & checks", x: 40, y: 30, width: 800, height: 420,
    }, actor);
    const first = service.createInvestigationNode({
      projectId: project.id, title: "Card <unsafe> & connected",
    }, actor);
    const second = service.createInvestigationNode({
      projectId: project.id, title: "End node",
    }, actor);
    service.setFlowWorkGroupMembership({
      groupId: group.id, entityType: "investigation_node", entityId: first.id,
    }, actor);
    service.setFlowWorkGroupMembership({
      groupId: group.id, entityType: "investigation_node", entityId: second.id,
    }, actor);
    const item = service.createInvestigationItem({
      nodeId: first.id, title: "A very long item title that should be split into several visible lines without clipping at the right border",
    }, actor);
    service.createInvestigationItemLink({ fromItemId: item.id, toNodeId: second.id }, actor);
    service.setBoardPosition(project.id, {
      entityType: "investigation_node", entityId: first.id, x: 90, y: 100,
    }, actor);
    service.setBoardPosition(project.id, {
      entityType: "investigation_node", entityId: second.id, x: 490, y: 100,
    }, actor);
    const scene = flowLayoutScene(project.id, service.getInvestigationGraph(project.id));
    const diagram = renderFlowSvg(scene, { width: 960, height: 600 });
    assert.equal(diagram.width, 960);
    assert.equal(diagram.height, 600);
    assert.equal(diagram.geometry.source, "svg_layout");
    assert.equal(diagram.groups.length, 1);
    assert.deepEqual(diagram.groups[0], {
      entityId: group.id, x: 40, y: 30, width: 800, height: 420,
    });
    assert.equal(diagram.cards.length, 2);
    const sourceCard = diagram.cards.find(card => card.entityId === first.id);
    assert.equal(sourceCard?.width, 330);
    assert.ok((sourceCard?.itemLineCounts[0] ?? 0) >= 2);
    assert.equal(diagram.connections.length, 1);
    assert.equal(diagram.connections[0]!.fromItemId, item.id);
    assert.equal(diagram.connections[0]!.start.x, 90 + 330);
    assert.equal(diagram.connections[0]!.end.x, 490);
    assert.ok(diagram.svg.includes('marker-end="url(#flow-generated-arrow)"'));
    assert.ok(diagram.svg.includes("Stage &lt;A&gt; &amp; checks"));
    assert.ok(diagram.svg.includes("Card &lt;unsafe&gt; &amp; connected"));
    assert.ok(!diagram.svg.includes("<unsafe>"));
  } finally {
    repo.close();
  }
});

test("SVG text wrapping handles mixed Korean/English and returns bounded lines", () => {
  const lines = wrapFlowLabel("안녕하세요 This is a very long item with 한국어 words and wrapping", 114, 11);
  assert.ok(lines.length >= 2 && lines.length <= 4);
  assert.ok(lines.every(line => line.length > 0));
  assert.deepEqual(wrapFlowLabel("", 200, 11), [""]);
});

test("full generated SVG fits visible geometry in explicit output dimensions and ignores far hidden descendants", async () => {
  const repo = new SqliteQuestBoardRepository();
  try {
    const service = new QuestBoardService(repo);
    const project = service.createProject({name:"Review projection bounds"}, actor);
    const group = service.createFlowWorkGroup({projectId:project.id,title:"Collapsed",x:40,y:90,width:500,height:400}, actor);
    const hidden = service.createInvestigationNode({projectId:project.id,title:"Far hidden"}, actor);
    const visible = service.createInvestigationNode({projectId:project.id,title:"Visible"}, actor);
    service.setFlowWorkGroupMembership({groupId:group.id,entityType:"investigation_node",entityId:hidden.id},actor);
    service.setBoardPosition(project.id,{entityType:"investigation_node",entityId:hidden.id,x:12000,y:100},actor);
    service.setBoardPosition(project.id,{entityType:"investigation_node",entityId:visible.id,x:700,y:120},actor);
    const item=service.createInvestigationItem({nodeId:hidden.id,title:"External link"},actor);
    service.createInvestigationItemLink({fromItemId:item.id,toNodeId:visible.id},actor);
    service.updateFlowWorkGroup(group.id,{collapsed:true},actor);
    const graph=service.getInvestigationGraph(project.id);
    const scene=flowLayoutScene(project.id,graph);
    assert.ok(scene.bounds.width>8192);
    const folded=renderFlowSvg(scene,undefined,{detail:"full",graph});
    assert.ok(folded.width<1600);
    assert.deepEqual(folded.cards.map(c=>c.entityId),[visible.id]);
    assert.equal(folded.connections.length,1);
    service.updateFlowWorkGroup(group.id,{collapsed:false},actor);
    const expandedGraph=service.getInvestigationGraph(project.id);
    const expandedScene=flowLayoutScene(project.id,expandedGraph);
    const diagram=renderFlowSvg(expandedScene,{width:640,height:480},{detail:"full",graph:expandedGraph});
    assert.equal(diagram.width,640);
    assert.equal(diagram.height,480);
    const match=diagram.svg.match(/viewBox="([^"]+)"/);
    assert.ok(match);
    const [x,y,w,h]=match[1]!.split(" ").map(Number) as [number,number,number,number];
    assert.ok(w>12000);
    for(const card of [...diagram.cards,...diagram.groups]){
      assert.ok(card.x>=x&&card.y>=y&&card.x+card.width<=x+w&&card.y+card.height<=y+h);
    }
    for(const edge of diagram.connections)for(const point of [edge.start,edge.end]){
      assert.ok(point.x>=x&&point.y>=y&&point.x<=x+w&&point.y<=y+h);
    }
    const png=await renderFlowPng(expandedScene,{width:640,height:480},{detail:"full",graph:expandedGraph});
    const bytes=Buffer.from(png.imageBase64,"base64");
    assert.equal(bytes.readUInt32BE(16),640);
    assert.equal(bytes.readUInt32BE(20),480);
    assert.deepEqual(png.cards,diagram.cards);
    assert.deepEqual(png.connections,diagram.connections);
  } finally {repo.close();}
});

test("SVG protects against excessive output dimensions and entity counts", () => {
  const scene = {
    projectId: "test", digest: "0", graphMode: true,
    elements: [], connections: [], overlaps: [],
    bounds: { x: 0, y: 0, width: 300, height: 200 },
  };
  assert.throws(() => renderFlowSvg(scene, {width: 9000, height: 500}), /within 320..8192/);
  assert.equal(renderFlowSvg(scene, {width: 640, height: 480}).svg.startsWith("<svg"), true);
});

test("Flow MCP returns a directly generated SVG image without Chrome or resvg", async () => {
  const tool = QUESTBOARD_AGENT_TOOLS.find(tool => tool.name === "questboard_generate_flow_image");
  assert.ok(tool);
  assert.deepEqual((tool.inputSchema.properties as {format?: {enum: readonly string[]}}).format?.enum,
    ["png", "svg"]);
  const repo = new SqliteQuestBoardRepository();
  try {
    const service = new QuestBoardService(repo);
    const project = service.createProject({ name: "Direct SVG MCP" }, actor);
    const group = service.createFlowWorkGroup({
      projectId: project.id, title: "Flow <Group> & stage", x: 15, y: 20, width: 750, height: 420,
    }, actor);
    const first = service.createInvestigationNode({projectId: project.id, title: "Start"}, actor);
    const second = service.createInvestigationNode({projectId: project.id, title: "Finish"}, actor);
    const item = service.createInvestigationItem({
      nodeId: first.id, title: "Start this SVG image without PNG conversion",
    }, actor);
    service.createInvestigationItemLink({fromItemId: item.id, toNodeId: second.id}, actor);
    service.setBoardPosition(project.id, {
      entityType: "investigation_node", entityId: first.id, x: 30, y: 120,
    }, actor);
    service.setBoardPosition(project.id, {
      entityType: "investigation_node", entityId: second.id, x: 420, y: 120,
    }, actor);
    const handler = createQuestBoardMcpHandler(service, "direct-svg-regression");
    const response = await handler.handle({
      jsonrpc: "2.0", id: 46, method: "tools/call",
      params: {name: "questboard_generate_flow_image",
        arguments: {projectId: project.id, format: "svg", width: 960, height: 600}},
    }) as {result: {
      isError?: boolean;
      content: Array<{type: string; mimeType: string; data: string}>;
      structuredContent: {kind: string; width: number; height: number;
        geometry: {source: string}; cards: unknown[]; groups: unknown[]; connections: unknown[]};
    }};
    assert.equal(response.result.isError, undefined);
    assert.equal(response.result.content.length, 1);
    const image = response.result.content[0]!;
    assert.equal(image.type, "image");
    assert.equal(image.mimeType, "image/svg+xml");
    const svg = Buffer.from(image.data, "base64").toString("utf8");
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.ok(svg.includes('width="960" height="600"'));
    assert.ok(svg.includes("Flow &lt;Group&gt; &amp; stage"));
    assert.ok(svg.includes('marker-end="url(#flow-generated-arrow)"'));
    assert.equal(response.result.structuredContent.kind, "flow_generated_svg");
    assert.equal(response.result.structuredContent.geometry.source, "svg_layout");
    assert.equal(response.result.structuredContent.cards.length, 2);
    assert.equal(response.result.structuredContent.groups.length, 1);
    assert.equal(response.result.structuredContent.connections.length, 1);
    assert.equal(response.result.structuredContent.width, 960);
    assert.equal(response.result.structuredContent.height, 600);
  } finally { repo.close(); }
});

test("PNG is independently rasterized without browser when resvg is available", async t => {
  const moduleName: string = "@resvg/resvg-js";
  if (!(await import(moduleName).then(() => true).catch(() => false))) {
    t.skip("Native SVG rasterizer dependency not yet installed");
    return;
  }
  const scene = {
    projectId: "render-test", digest: "0", graphMode: false,
    elements: [], connections: [], overlaps: [],
    bounds: { x: 0, y: 0, width: 640, height: 480 },
  };
  const generated = await renderFlowPng(scene, { width: 640, height: 480 });
  const png = Buffer.from(generated.imageBase64, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 640);
  assert.equal(png.readUInt32BE(20), 480);
  assert.equal(generated.geometry.source, "svg_layout");
  assert.equal(generated.kind, "flow_generated_png");
});

test("Flow MCP returns real browserless PNG bytes and generated scene metadata", async t => {
  assert.ok(QUESTBOARD_AGENT_TOOLS.some(tool => tool.name === "questboard_generate_flow_image"));
  const moduleName: string = "@resvg/resvg-js";
  if (!(await import(moduleName).then(() => true).catch(() => false))) {
    t.skip("Native SVG rasterizer dependency pending approval");
    return;
  }
  const repo = new SqliteQuestBoardRepository();
  try {
    const service = new QuestBoardService(repo);
    const project = service.createProject({ name: "MCP direct PNG" }, actor);
    const group = service.createFlowWorkGroup({
      projectId: project.id, title: "Direct generation", x: 25, y: 25, width: 700, height: 440,
    }, actor);
    const source = service.createInvestigationNode({
      projectId: project.id, title: "Source card with Item",
    }, actor);
    const destination = service.createInvestigationNode({
      projectId: project.id, title: "Destination",
    }, actor);
    for (const [node, x] of [[source, 50], [destination, 430]] as const) {
      service.setFlowWorkGroupMembership({
        groupId: group.id, entityType: "investigation_node", entityId: node.id,
      }, actor);
      service.setBoardPosition(project.id, {
        entityType: "investigation_node", entityId: node.id, x, y: 110,
      }, actor);
    }
    const item = service.createInvestigationItem({
      nodeId: source.id, title: "Create an image without Chrome",
    }, actor);
    service.createInvestigationItemLink({
      fromItemId: item.id, toNodeId: destination.id,
    }, actor);
    const handler = createQuestBoardMcpHandler(service, "direct-png-regression");
    const originalExecutable = process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE;
    // A missing browser must not affect directly generated PNG.
    process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE = "/missing/chrome/for/png-test";
    let response: Awaited<ReturnType<typeof handler.handle>>;
    try {
      response = await handler.handle({ jsonrpc: "2.0", id: 40, method: "tools/call",
        params: { name: "questboard_generate_flow_image", arguments: {
          projectId: project.id, width: 960, height: 600,
        } },
      });
    } finally {
      if (originalExecutable === undefined) delete process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE;
      else process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE = originalExecutable;
    }
    const envelope = response as { result: {
      isError?: boolean;
      content: Array<{ type: string; mimeType: string; data: string }>;
      structuredContent: {
        kind: string; cards: unknown[]; groups: unknown[]; connections: unknown[];
        geometry: { source: string }; width: number; height: number;
      };
    } };
    assert.equal(envelope.result.isError, undefined);
    assert.equal(envelope.result.content.length, 1);
    assert.equal(envelope.result.content[0]!.type, "image");
    assert.equal(envelope.result.content[0]!.mimeType, "image/png");
    const png = Buffer.from(envelope.result.content[0]!.data, "base64");
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 960);
    assert.equal(png.readUInt32BE(20), 600);
    const metadata = envelope.result.structuredContent;
    assert.equal(metadata.kind, "flow_generated_png");
    assert.equal(metadata.geometry.source, "svg_layout");
    assert.equal(metadata.width, 960);
    assert.equal(metadata.height, 600);
    assert.equal(metadata.cards.length, 2);
    assert.equal(metadata.groups.length, 1);
    assert.equal(metadata.connections.length, 1);
    assert.deepEqual(service.listBoardPositions(project.id).map(p => p.entityId).sort(),
      [source.id, destination.id].sort(), "PNG render must not mutate board state");
  } finally {
    repo.close();
  }
});
