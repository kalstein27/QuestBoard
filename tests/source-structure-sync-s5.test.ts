import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolveSourceStructureSelection, sourceStructureChannelSelection } from "../src/application/source-structure-channel.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { startQuestBoardHttpRuntime } from "../src/server/runtime.js";
import { QuestBoardDaemonClient } from "../src/adapters/daemon-client.js";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  CodeMapService,
  QuestBoardService,
  SourceStructureFlowSyncService,
  SqliteQuestBoardRepository,
  createQuestBoardHttpServer,
  createQuestBoardMcpHandler,
  describeQuestBoardError,
  executeQuestBoardAgentTool,
  runQuestBoardCli,
  QUESTBOARD_AGENT_TOOLS,
  type ActorRef,
  type CodeGraphSnapshot,
  type CodeIndexRequest,
  type CodeIntelligenceProvider,
  type QuestBoardAgentToolContext,
} from "../src/index.js";

const actor: ActorRef = { id: "agent:s5-synthetic", provider: "synthetic" };
const indexedAt = "2026-10-20T00:00:00.000Z";
function synthetic(projectId: string, stamp = indexedAt): CodeGraphSnapshot {
  const node = (id: string, path: string, language = "php") => ({
    id: "code:node:" + id, kind: "method" as const, name: id, language,
    canonicalIdentity: language + ":synthetic:" + path + "#" + id,
    location: { path, startLine: 2 },
  });
  return {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION, projectId, rootPath: "/synthetic/s5",
    indexedAt: stamp,
    nodes: [
      node("handler", "src/Application/Handler.php"),
      node("service", "src/Service/Worker.php"),
      node("storage", "src/Data/Store.ts", "typescript"),
    ],
    relations: [
      { id: "code:relation:handler-service", from: "code:node:handler", to: "code:node:service",
        kind: "calls", confidence: 0.93, evidence: [{ location: {
          path: "src/Application/Handler.php", startLine: 8 }, label: "synthetic" }] },
      { id: "code:relation:service-storage", from: "code:node:service", to: "code:node:storage",
        kind: "calls", confidence: 0.96, evidence: [{ location: {
          path: "src/Service/Worker.php", startLine: 8 } }] },
    ],
  };
}
class FixtureProvider implements CodeIntelligenceProvider {
  readonly providerId = "synthetic-s5";
  readonly capabilities = { incrementalIndexing: true, impactAnalysis: false, callTrace: false } as const;
  public next: CodeGraphSnapshot | undefined;
  async indexProject(_request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    if (!this.next) throw new Error("Synthetic provider was not seeded");
    return this.next;
  }
}
type Context = {
  repository: SqliteQuestBoardRepository;
  service: QuestBoardService;
  codeMap: CodeMapService;
  sync: SourceStructureFlowSyncService;
  runtime: QuestBoardAgentToolContext;
  provider: FixtureProvider;
  projectId: string;
};
async function fixture(fn: (ctx: Context) => Promise<void> | void) {
  const root = await mkdtemp(join(tmpdir(), "questboard-s5-synthetic-"));
  const repository = new SqliteQuestBoardRepository(join(root, "isolated.sqlite"));
  const service = new QuestBoardService(repository);
  const projectId = service.createProject({ name: "S5 synthetic" }, actor).id;
  const provider = new FixtureProvider();
  provider.next = synthetic(projectId);
  const codeMap = new CodeMapService(provider, undefined, undefined, undefined, {
    store: { load: () => undefined, save: () => {} },
    sourceState: {
      rootIdentity: (path) => "synthetic-root:" + path,
      sourceManifestFingerprint: () => "synthetic-source-manifest",
    },
    providerConfigFingerprint: "synthetic-s5-provider",
  });
  await codeMap.refresh({ projectId, rootPath: "/synthetic/s5" });
  const sync = new SourceStructureFlowSyncService(repository, {
    read: (id) => {
      const cached = codeMap.getCached(id);
      const snapshotId = codeMap.snapshotIdentity(id)?.snapshotId;
      if (!cached || !snapshotId) throw new Error("Not indexed in synthetic fixture");
      return { graph: cached.graph, snapshotId };
    },
  });
  const runtime: QuestBoardAgentToolContext = { service, codeMapService: codeMap,
    sourceStructureFlowSyncService: sync };
  try { await fn({ repository, service, codeMap, sync, runtime, provider, projectId }); }
  finally { repository.close(); await rm(root, { recursive: true, force: true }); }
}
function tool<T>(ctx: Context, name: string, args: unknown): T {
  return executeQuestBoardAgentTool(ctx.runtime, name, args) as T;
}
type CandidateResult = { candidates: {
  projectId: string; snapshotId: string; sourceIndexedAt: string; offset: number;
  queryId: string;
  nodes: Array<{ id: string; pathPrefix: string }>;
  hasMore: boolean; truncated: boolean; candidateCount: number; limit: number;
} };
type PreviewResult = { preview: {
  projectId: string; snapshotId: string; sourceIndexedAt: string;
  selectionFingerprint: string; expectedSelectionRevision: number | null;
  nodes: Array<{ bindingId: string }>; relations: Array<{ rawRelationIds?: readonly string[] }>;
  counts: Record<string, number>; warnings: string[];
} };
type ApplyResult = { result: {
  createdNodes: number; createdRelationItems: number; createdRelationLinks: number;
  replayed: boolean; nodeIds: string[]; linkIds: string[];
} };
function prepare(ctx: Context, selectionKey = "s5-alpha") {
  const c = tool<CandidateResult>(ctx, "questboard_list_source_structure_candidates",
    { projectId: ctx.projectId }).candidates;
  assert.ok(c.snapshotId);
  const args = {
    projectId: ctx.projectId, selectionKey,
    selectedSubsystemIds: c.nodes.map((node) => node.id),
    expectedSnapshotId: c.snapshotId,
    expectedSourceIndexedAt: c.sourceIndexedAt,
    offset: c.offset, limit: c.limit,
  };
  const preview = tool<PreviewResult>(ctx, "questboard_preview_source_structure_flow_sync", args).preview;
  return { candidates: c, args, preview };
}
function authorize(ctx: Context): QuestBoardAgentToolContext {
  return { ...ctx.runtime, sourceStructureApplyAuthority: (projectId, claimed) =>
    projectId === ctx.projectId && claimed.id === actor.id && claimed.provider === actor.provider
      ? actor : undefined };
}
async function http(ctx: Context, authorizeHttp = false) {
  const server = createQuestBoardHttpServer(ctx.service, {
    codeMapService: ctx.codeMap, sourceStructureFlowSyncService: ctx.sync,
    ...(authorizeHttp ? { authorizeSourceStructureApply: (request, projectId, claimed) =>
      request.headers["x-s5-fixture-auth"] === "trusted-session" &&
      projectId === ctx.projectId && claimed.id === actor.id && claimed.provider === actor.provider
        ? actor : undefined } : {}),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    get: async (path: string) => {
      const response = await fetch(url + path);
      return { status: response.status, body: await response.json() as Record<string, any> };
    },
    post: async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(url + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    },
    close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}
function mcpCall(context: QuestBoardAgentToolContext, name: string, args: unknown, id = 1) {
  const handler = createQuestBoardMcpHandler(context, "s5-synthetic-session");
  return Promise.resolve(handler.handle({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name, arguments: args } })).then((value) => {
    if (!value || !("result" in value)) throw new Error("Expected MCP tool result");
    const result = value.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
    return { isError: result.isError ?? false, body: JSON.parse(result.content[0]!.text) as any };
  });
}
function cli(context: QuestBoardAgentToolContext, args: string[]) {
  const out: string[] = [], err: string[] = [];
  return runQuestBoardCli((name, payload) => executeQuestBoardAgentTool(context, name, payload),
    args, { defaultActor: actor, io: { stdout: (x) => out.push(x), stderr: (x) => err.push(x) } })
    .then((exitCode) => ({ exitCode, body: JSON.parse((exitCode ? err : out)[0]!) as any }));
}
function flags(args: ReturnType<typeof prepare>["args"]): string[] {
  return ["--project", args.projectId, "--selection-key", args.selectionKey,
    "--subsystems", args.selectedSubsystemIds.join(","),
    "--snapshot", args.expectedSnapshotId, "--indexed-at", args.expectedSourceIndexedAt,
    "--offset", String(args.offset), "--limit", String(args.limit)];
}
const applyFields = (p: ReturnType<typeof prepare>, requestId: string) => ({
  ...p.args, expectedSelectionFingerprint: p.preview.selectionFingerprint,
  expectedSelectionRevision: p.preview.expectedSelectionRevision, approved: true, requestId, actor,
});
const route = (projectId: string, action: string) =>
  "/projects/" + projectId + "/source-structure/flow-sync/" + action;

test("subsystem relation pages reuse one pinned graph's completed result, never a refreshed snapshot", async () => {
  await fixture(async (ctx) => {
    const query = {
      operation: "list_relations" as const,
      fromPathPrefix: "src/Application",
      toPathPrefix: "src/Service",
    };
    const first = ctx.codeMap.querySourceSubsystems(ctx.projectId, query);
    const repeat = ctx.codeMap.querySourceSubsystems(ctx.projectId, query);
    assert.strictEqual(repeat, first, "same graph/filters should avoid another expensive derivation");
    ctx.provider.next = synthetic(ctx.projectId, "2026-10-22T00:00:00.000Z");
    await ctx.codeMap.refresh({ projectId: ctx.projectId, rootPath: "/synthetic/s5" });
    const next = ctx.codeMap.querySourceSubsystems(ctx.projectId, query);
    assert.notStrictEqual(next, first, "a newly indexed graph cannot reuse prior snapshot results");
    assert.equal(next.sourceIndexedAt, "2026-10-22T00:00:00.000Z");
  });
});

test("S5 candidate/list and preview parity across HTTP, MCP, CLI and direct agent tool", async () => {
  await fixture(async (ctx) => {
    const h = await http(ctx);
    try {
      const p = prepare(ctx);
      const viaHttp = await h.get(route(ctx.projectId, "candidates"));
      const viaMcp = await mcpCall(ctx.runtime, "questboard_list_source_structure_candidates",
        { projectId: ctx.projectId });
      const viaCli = await cli(ctx.runtime, ["source-structure-candidates", "--project", ctx.projectId]);
      assert.equal(viaHttp.status, 200);
      assert.equal(viaCli.exitCode, 0);
      assert.deepEqual(viaHttp.body, { candidates: p.candidates });
      assert.deepEqual(viaMcp.body, { candidates: p.candidates });
      assert.deepEqual(viaCli.body, { candidates: p.candidates });
      const httpPreview = await h.post(route(ctx.projectId, "preview"), p.args);
      const mcpPreview = await mcpCall(ctx.runtime, "questboard_preview_source_structure_flow_sync", p.args);
      const cliPreview = await cli(ctx.runtime, ["source-structure-preview", ...flags(p.args)]);
      assert.equal(httpPreview.status, 200);
      assert.equal(cliPreview.exitCode, 0);
      assert.deepEqual(httpPreview.body.preview, p.preview);
      assert.deepEqual(mcpPreview.body.preview, p.preview);
      assert.deepEqual(cliPreview.body.preview, p.preview);
      assert.equal(p.preview.nodes.length, 3);
      assert.equal(p.preview.relations.length, 2);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
      assert.equal(ctx.repository.sourceStructureBindings.listBindings(ctx.projectId).length, 0);
    } finally { await h.close(); }
  });
});
test("S5 legacy receipt replay still requires current transport authority and approval", async () => {
  await fixture((ctx) => {
    const p = prepare(ctx, "legacy-auth");
    const req = applyFields(p, "s5-legacy-auth-01");
    const selection = resolveSourceStructureSelection(ctx.codeMap, sourceStructureChannelSelection(req));
    const fingerprint = createHash("sha256").update(JSON.stringify({
      projectId: ctx.projectId, selectionKey: p.args.selectionKey, selection,
      snapshotId: p.preview.snapshotId, indexedAt: p.preview.sourceIndexedAt,
      fingerprint: p.preview.selectionFingerprint, revision: p.preview.expectedSelectionRevision, actor,
    })).digest("hex");
    const legacyPreview = ctx.sync.preview(ctx.projectId, p.args.selectionKey, selection);
    const { placement: _placement, counts: { recreate: _recreate, ...counts }, ...preview } = legacyPreview;
    ctx.repository.runIdempotentMutation({
      operation: "source-structure.flow-sync.apply", requestId: req.requestId,
      actorId: actor.id, createdAt: indexedAt, fingerprint,
    }, () => ({ preview: { ...preview, counts }, nodeIds: ["legacy-fixture-node"], itemIds: [], linkIds: [],
      createdNodes: 1, createdRelationItems: 0, createdRelationLinks: 0, replayed: false }));
    const apply = "questboard_apply_source_structure_flow_sync";
    assert.throws(() => executeQuestBoardAgentTool(ctx.runtime, apply, req),
      (error: unknown) => describeQuestBoardError(error).code === "source_structure_apply_unauthorized");
    assert.throws(() => executeQuestBoardAgentTool(authorize(ctx), apply, { ...req, approved: false }),
      (error: unknown) => describeQuestBoardError(error).code === "source_structure_approval_required");
    const replay = executeQuestBoardAgentTool(authorize(ctx), apply, req) as ApplyResult;
    assert.equal(replay.result.replayed, true);
    assert.deepEqual(replay.result.nodeIds, ["legacy-fixture-node"]);
    assert.equal(Object.hasOwn(replay.result, "placement"), false);
    assert.equal(Object.hasOwn(replay.result, "preview"), false);
    const detailed = executeQuestBoardAgentTool(authorize(ctx), apply, { ...req, includePreview: true }) as
      { result: { preview: unknown; replayed: boolean } };
    assert.equal(detailed.result.replayed, true);
    assert.deepEqual(detailed.result.preview, { ...preview, counts });
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
  });
});

test("S5 summary-only preview and default apply omit evidence and repeated preview", async () => {
  await fixture((ctx) => {
    const p = prepare(ctx, "compact-v2");
    const full = tool<PreviewResult>(ctx,
      "questboard_preview_source_structure_flow_sync", p.args);
    const compact = tool<any>(ctx,
      "questboard_preview_source_structure_flow_sync", { ...p.args, summaryOnly: true });
    assert.equal(compact.preview.selectionFingerprint, p.preview.selectionFingerprint);
    assert.equal(compact.preview.nodes.length, full.preview.nodes.length);
    assert.equal(compact.preview.relations.length, full.preview.relations.length);
    assert.ok(compact.preview.relations.every((r: any) =>
      r.fromPathPrefix && r.toPathPrefix && r.kind && r.evidenceCount));
    assert.equal(compact.preview.relations[0].evidenceSample, undefined);
    assert.equal(compact.preview.relations[0].rawRelationIds, undefined);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
    const req = applyFields(p, "s5-compact-apply-01");
    const result = (executeQuestBoardAgentTool(authorize(ctx),
      "questboard_apply_source_structure_flow_sync", req) as any).result;
    assert.equal(result.preview, undefined);
    assert.equal(result.createdNodes, 3);
    assert.equal(result.placement.placedNodes.length, 3);
    assert.equal(result.linkIds.length, 2);
    assert.ok(JSON.stringify(result).length < JSON.stringify(full.preview).length);
  });
});
test("S5 explicitly recreates deleted Source Structure cards across MCP, HTTP and CLI without bypassing auth", async () => {
  await fixture(async ctx => {
    const prepared = prepare(ctx, "s5-recreate-cards");
    const first = (executeQuestBoardAgentTool(authorize(ctx),
      "questboard_apply_source_structure_flow_sync",
      applyFields(prepared, "s5-recreate-original")) as any).result;
    for (const nodeId of first.nodeIds) {
      const deletion = executeQuestBoardAgentTool(ctx.runtime,
        "questboard_delete_investigation_node", { nodeId, actor,
          requestId: "s5-delete-" + nodeId }) as any;
      assert.equal(deletion.deleted, true);
      assert.match(deletion.warning, /detached/);
      assert.match(deletion.warning, /recreateDetached:true/);
    }
    const ordinary = tool<any>(ctx, "questboard_preview_source_structure_flow_sync",
      prepared.args).preview;
    assert.equal(ordinary.counts.detached, 3);
    assert.equal(ordinary.counts.blocked, 2);
    const explicitArgs = { ...prepared.args, recreateDetached: true };
    const preview = tool<any>(ctx, "questboard_preview_source_structure_flow_sync",
      { ...explicitArgs, summaryOnly: true }).preview;
    assert.equal(preview.counts.recreate, 5);
    const viaCli = await cli(ctx.runtime, ["source-structure-preview", ...flags(prepared.args),
      "--recreate-detached", "--summary-only"]);
    assert.equal(viaCli.exitCode, 0);
    assert.equal(viaCli.body.preview.counts.recreate, 5);
    const replayRequest = {
      ...explicitArgs, expectedSelectionFingerprint: preview.selectionFingerprint,
      expectedSelectionRevision: preview.expectedSelectionRevision, approved: true, actor,
      requestId: "s5-recreate-authorized",
    };
    const h = await http(ctx, true);
    try {
      const headers = { "x-questboard-actor-id": actor.id,
        "x-questboard-actor-provider": actor.provider,
        "x-questboard-request-id": replayRequest.requestId };
      const denied = await h.post(route(ctx.projectId, "apply"), replayRequest, headers);
      assert.equal(denied.status, 403);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
      const accepted = await h.post(route(ctx.projectId, "apply"), replayRequest,
        { ...headers, "x-s5-fixture-auth": "trusted-session" });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.result.createdNodes, 3);
      assert.equal(accepted.body.result.createdRelationLinks, 2);
      assert.ok(accepted.body.result.nodeIds.every((id: string) => !first.nodeIds.includes(id)));
      const mcpReplay = await mcpCall(authorize(ctx),
        "questboard_apply_source_structure_flow_sync", replayRequest);
      assert.equal(mcpReplay.isError, false);
      assert.equal(mcpReplay.body.result.replayed, true);
      const cliReplay = await cli(authorize(ctx), ["source-structure-apply",
        ...flags(prepared.args), "--recreate-detached",
        "--selection-fingerprint", preview.selectionFingerprint,
        "--selection-revision", String(preview.expectedSelectionRevision),
        "--approved", "--request-id", replayRequest.requestId]);
      assert.equal(cliReplay.exitCode, 0);
      assert.equal(cliReplay.body.result.replayed, true);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 3);
      assert.equal(ctx.repository.listInvestigationItemLinks(ctx.projectId).length, 2);
    } finally { await h.close(); }
  });
});
test("S5 bounded ungrouped node lookup exposes representative calls without full Flow graph", async () => {
  await fixture(async ctx => {
    const p = prepare(ctx, "single-node-lookup");
    const created = (executeQuestBoardAgentTool(authorize(ctx),
      "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-node-detail-apply")) as any).result;
    const withItems = created.nodeIds.find((nodeId: string) =>
      ctx.repository.listInvestigationNodeItems(nodeId).length > 0);
    assert.ok(withItems);
    const result = await mcpCall(ctx.runtime, "questboard_get_investigation_node",
      { nodeId: withItems });
    assert.notEqual(result.isError, true);
    assert.equal(result.body.node.id, withItems);
    assert.equal(result.body.memberships.length, 0);
    assert.equal(result.body.position.entityId, withItems);
    assert.ok(result.body.items.some((item: any) => item.description.includes("Representative calls:")));
    assert.ok(result.body.itemLinks.length > 0);
    assert.equal(result.body.tasks, undefined);
    assert.ok(JSON.stringify(result.body).length < 64 * 1024);
  });
});
test("S5 relabel preview is read-only and authorized apply only changes attached labels", async () => {
  await fixture(ctx => {
    const p = prepare(ctx, "mcp-existing-labels");
    const created = (executeQuestBoardAgentTool(authorize(ctx),
      "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-existing-labels-initial")) as any).result;
    const args = { projectId: ctx.projectId, selectionKey: p.args.selectionKey,
      relationLabels: { calls: "부름" }, mode: "preview" };
    const preview = tool<any>(ctx, "questboard_relabel_source_structure_flow", args);
    assert.equal(preview.preview.changed, 2);
    assert.ok(ctx.repository.listInvestigationItemLinks(ctx.projectId).every(link => link.label === "calls (1)"));
    assert.throws(() => tool(ctx, "questboard_relabel_source_structure_flow", {
      ...args, mode: "apply", actor, approved: true, requestId: "s5-relabel-no-authority",
    }), (error: unknown) => error instanceof Error && "code" in error
      && error.code === "source_structure_apply_unauthorized");
    const applied = executeQuestBoardAgentTool(authorize(ctx), "questboard_relabel_source_structure_flow", {
      ...args, mode: "apply", actor, approved: true, requestId: "s5-relabel-authorized",
    }) as any;
    assert.equal(applied.result.changed, 2);
    assert.equal(applied.result.replayed, false);
    const replay = executeQuestBoardAgentTool(authorize(ctx), "questboard_relabel_source_structure_flow", {
      ...args, mode: "apply", actor, approved: true, requestId: "s5-relabel-authorized",
    }) as any;
    assert.equal(replay.result.replayed, true);
    assert.ok(ctx.repository.listInvestigationItemLinks(ctx.projectId).every(link => link.label === "부름 (1)"));
    assert.deepEqual(created.nodeIds.slice().sort(),
      ctx.repository.listInvestigationNodes(ctx.projectId).map(n => n.id).sort());
  });
});
test("S5 HTTP relabel preview stays public-read while applying needs transport authority", async () => {
  await fixture(async ctx => {
    const p = prepare(ctx, "s5-http-existing-labels");
    executeQuestBoardAgentTool(authorize(ctx), "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-http-relabel-first"));
    const h = await http(ctx, true);
    try {
      const args = { selectionKey: p.args.selectionKey,
        relationLabels: { calls: "호출" }, mode: "preview" };
      const path = route(ctx.projectId, "relabel");
      const preview = await h.post(path, args);
      assert.equal(preview.status, 200);
      assert.equal(preview.body.preview.changed, 2);
      const mutation = { ...args, mode: "apply", approved: true };
      const headers = {
        "x-questboard-actor-id": actor.id, "x-questboard-actor-provider": actor.provider,
        "x-questboard-request-id": "s5-http-relabel-auth",
      };
      const denied = await h.post(path, mutation, headers);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, "source_structure_apply_unauthorized");
      const accepted = await h.post(path, mutation,
        { ...headers, "x-s5-fixture-auth": "trusted-session" });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.result.changed, 2);
    } finally { await h.close(); }
  });
});
test("S5 CLI compact preview and explicitly requested full apply preview preserve labels and pins", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx, "s5-cli-compact-v2");
    const small = await cli(ctx.runtime, ["source-structure-preview", ...flags(p.args),
      "--summary-only"]);
    assert.equal(small.exitCode, 0);
    assert.equal(small.body.preview.selectionFingerprint, p.preview.selectionFingerprint);
    assert.equal(small.body.preview.relations[0].rawRelationIds, undefined);
    const applied = await cli(authorize(ctx), ["source-structure-apply", ...flags(p.args),
      "--selection-fingerprint", p.preview.selectionFingerprint, "--new-selection",
      "--approved", "--request-id", "s5-cli-full-apply-v2",
      "--include-preview", "--relation-labels", '{"calls":"부름"}']);
    assert.equal(applied.exitCode, 0);
    assert.equal(applied.body.result.preview.selectionFingerprint, p.preview.selectionFingerprint);
    assert.equal(applied.body.result.placement.placedNodes.length, 3);
    assert.ok(ctx.repository.listInvestigationItemLinks(ctx.projectId).every(link =>
      link.label === "부름 (1)" && link.kind === "source-structure/calls"));
  });
});
test("explicit grouping depth is consistent across HTTP, MCP, CLI and Flow preview", async () => {
  await fixture(async ctx => {
    const h = await http(ctx);
    try {
      const p = prepare(ctx);
      const viaHttp = await h.get(route(ctx.projectId, "candidates") + "?directoryDepth=2");
      const viaMcp = await mcpCall(ctx.runtime, "questboard_list_source_structure_candidates",
        { projectId: ctx.projectId, directoryDepth: 2 });
      const viaCli = await cli(ctx.runtime, ["source-structure-candidates", "--project", ctx.projectId, "--directory-depth", "2"]);
      assert.equal(viaHttp.status, 200);
      assert.equal(viaMcp.isError, false);
      assert.equal(viaCli.exitCode, 0);
      assert.equal(viaHttp.body.candidates.directoryDepth, 2);
      assert.deepEqual(viaHttp.body, viaMcp.body);
      assert.deepEqual(viaHttp.body, viaCli.body);
      const args = { ...p.args, directoryDepth: 2,
        selectedSubsystemIds: viaHttp.body.candidates.nodes.map((node: {id: string}) => node.id) };
      const hp = await h.post(route(ctx.projectId, "preview"), args);
      const mp = await mcpCall(ctx.runtime, "questboard_preview_source_structure_flow_sync", args);
      const cp = await cli(ctx.runtime, ["source-structure-preview", ...flags(args), "--directory-depth", "2"]);
      assert.equal(hp.status, 200);
      assert.equal(mp.isError, false);
      assert.equal(cp.exitCode, 0);
      assert.deepEqual(hp.body, mp.body);
      assert.deepEqual(hp.body, cp.body);
      assert.notEqual(hp.body.preview.selectionFingerprint, p.preview.selectionFingerprint);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
    } finally { await h.close(); }
  });
});

test("S5 default apply fails closed on HTTP, MCP and CLI even with spoofed actor headers", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx); const req = applyFields(p, "s5-denied-apply-01");
    const h = await http(ctx);
    try {
      const httpResponse = await h.post(route(ctx.projectId, "apply"), req, {
        "x-questboard-actor-id": actor.id, "x-questboard-actor-provider": actor.provider,
        "x-questboard-request-id": req.requestId, "x-questboard-daemon-client": "1",
      });
      const mcpResponse = await mcpCall(ctx.runtime, "questboard_apply_source_structure_flow_sync", req);
      const cliResponse = await cli(ctx.runtime, ["source-structure-apply", ...flags(p.args),
        "--selection-fingerprint", p.preview.selectionFingerprint, "--new-selection",
        "--approved", "--request-id", req.requestId]);
      assert.equal(httpResponse.status, 403);
      assert.equal(httpResponse.body.error.code, "source_structure_apply_unauthorized");
      assert.equal(mcpResponse.isError, true);
      assert.equal(mcpResponse.body.error.code, "source_structure_apply_unauthorized");
      assert.equal(cliResponse.exitCode, 1);
      assert.equal(cliResponse.body.error.code, "source_structure_apply_unauthorized");
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
      assert.equal(ctx.repository.sourceStructureBindings.getSelection(ctx.projectId, p.args.selectionKey), undefined);
    } finally { await h.close(); }
  });
});

test("single-operator localhost token enables only explicitly approved Source Structure apply", async () => {
  await fixture(async (ctx) => {
    const token = "local-questboard-source-structure-authorization-123456";
    await assert.rejects(
      startQuestBoardHttpRuntime(ctx.service, {
        host: "0.0.0.0", port: 0, sourceStructureApplyLocalToken: token,
      }), /localhost-only/);
    await assert.rejects(
      startQuestBoardHttpRuntime(ctx.service, {
        host: "127.0.0.1", tailnetMode: true, port: 0,
        sourceStructureApplyLocalToken: token,
      }), /localhost-only/);
    const runtime = await startQuestBoardHttpRuntime(ctx.service, {
      host: "127.0.0.1", port: 0, codeMapService: ctx.codeMap,
      sourceStructureFlowSyncService: ctx.sync,
      sourceStructureApplyLocalToken: token,
    });
    const prepared = prepare(ctx);
    const request = applyFields(prepared, "s5-local-token-apply-01");
    const headers = {
      "content-type": "application/json",
      "x-questboard-request-id": request.requestId,
      "x-questboard-actor-id": actor.id,
      "x-questboard-actor-provider": actor.provider,
    };
    const post = async (tokenHeader?: string) => {
      const response = await fetch(runtime.url + route(ctx.projectId, "apply"), {
        method: "POST",
        headers: {
          ...headers,
          ...(tokenHeader ? { "x-questboard-source-structure-apply-token": tokenHeader } : {}),
        },
        body: JSON.stringify(request),
      });
      return { status: response.status, body: await response.json() as any };
    };
    try {
      for (const supplied of [undefined, "wrong-token"]) {
        const denied = await post(supplied);
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error.code, "source_structure_apply_unauthorized");
      }
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
      const accepted = await post(token);
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.result.createdNodes, 3);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 3);
      const replay = await post(token);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.result.replayed, true);
      const oldToken = process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
      process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = token;
      try {
        const client = new QuestBoardDaemonClient(runtime.url);
        const settings = await client.callAgentTool("questboard_get_code_map_runtime_settings") as any;
        assert.equal(settings.runtimeSettings.sourceStructureApply.daemonToken, "configured");
        const cliReplay = await client.callAgentTool(
          "questboard_apply_source_structure_flow_sync", request) as any;
        assert.equal(cliReplay.result.replayed, true);
        const mcpReplay = await client.forwardMcp("s5-local-token-session", {
          jsonrpc: "2.0", id: 42, method: "tools/call",
          params: { name: "questboard_apply_source_structure_flow_sync", arguments: request },
        }) as any;
        assert.notEqual(mcpReplay.result.isError, true);
        assert.equal(JSON.parse(mcpReplay.result.content[0].text).result.replayed, true);
      } finally {
        if (oldToken === undefined) delete process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
        else process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = oldToken;
      }
    } finally {
      await runtime.close();
    }
  });
});
test("S5 transport-authenticated HTTP apply and MCP/CLI exact request replays share one terminal receipt", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx);
    const req = applyFields(p, "s5-authorized-replay-01");
    const h = await http(ctx, true);
    try {
      const applied = await h.post(route(ctx.projectId, "apply"), req, {
        "x-questboard-actor-id": actor.id, "x-questboard-actor-provider": actor.provider,
        "x-questboard-request-id": req.requestId, "x-s5-fixture-auth": "trusted-session",
      });
      assert.equal(applied.status, 200);
      const result = applied.body.result as ApplyResult["result"];
      assert.equal(result.createdNodes, 3);
      assert.equal(result.createdRelationLinks, 2);
      const mcpReplay = await mcpCall(authorize(ctx), "questboard_apply_source_structure_flow_sync", req);
      const cliReplay = await cli(authorize(ctx), ["source-structure-apply", ...flags(p.args),
        "--selection-fingerprint", p.preview.selectionFingerprint, "--new-selection",
        "--approved", "--request-id", req.requestId]);
      assert.equal(mcpReplay.isError, false);
      assert.equal(mcpReplay.body.result.replayed, true);
      assert.equal(cliReplay.exitCode, 0);
      assert.equal(cliReplay.body.result.replayed, true);
      assert.deepEqual(mcpReplay.body.result.nodeIds, result.nodeIds);
      assert.deepEqual(cliReplay.body.result.linkIds, result.linkIds);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 3);
      assert.equal(ctx.repository.listInvestigationItemLinks(ctx.projectId).length, 2);
      assert.equal(ctx.repository.sourceStructureBindings.getSelection(ctx.projectId, p.args.selectionKey)?.revision, 1);
    } finally { await h.close(); }
  });
});
test("S5 distinct conflicting writer fails CAS; same exact authorized selection avoids duplicate Flow", async () => {
  await fixture((ctx) => {
    const p = prepare(ctx);
    const trusted = authorize(ctx);
    executeQuestBoardAgentTool(trusted, "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-cas-first-01"));
    assert.throws(() => executeQuestBoardAgentTool(trusted, "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-cas-second-01")),
    (error: unknown) => describeQuestBoardError(error).code === "selection_revision_conflict");
    const next = prepare(ctx);
    const again = executeQuestBoardAgentTool(trusted, "questboard_apply_source_structure_flow_sync",
      applyFields(next, "s5-cas-third-01")) as ApplyResult;
    assert.equal(again.result.createdNodes, 0);
    assert.equal(again.result.createdRelationLinks, 0);
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 3);
  });
});
test("S5 hardened boundary rejects forged pages, oversized or malformed selections and foreign ownership", async () => {
  await fixture((ctx) => {
    const p = prepare(ctx); const trusted = authorize(ctx);
    const reject = (payload: Record<string, unknown>, code: string) => {
      assert.throws(() => executeQuestBoardAgentTool(trusted,
        "questboard_preview_source_structure_flow_sync", payload),
      (error: unknown) => describeQuestBoardError(error).code === code);
    };
    reject({ ...p.args, subsystemPage: { operation: "list_subsystems" } },
      "source_structure_bad_request");
    reject({ ...p.args, selectedSubsystemIds: Array(13).fill("code-subsystem:node:x") },
      "source_structure_selection_cap");
    reject({ ...p.args, selectedSubsystemIds: ["code-map:node:legacy"] },
      "source_structure_bad_request");
    reject({ ...p.args, pathPrefix: "/Users/" + "private/source" },
      "source_structure_bad_request");
    reject({ ...p.args, offset: -1 }, "source_structure_bad_request");
    reject({ ...p.args, selectedSubsystemIds: ["code-subsystem:node:" + "x".repeat(30_000)] },
      "source_structure_request_too_large");
    const foreign = ctx.service.createProject({ name: "S5 other project" }, actor);
    const args = { ...p.args, projectId: foreign.id, selectionKey: "foreign" };
    assert.throws(() => executeQuestBoardAgentTool(trusted,
      "questboard_apply_source_structure_flow_sync",
      { ...applyFields(p, "s5-foreign-apply-01"), ...args }),
    (error: unknown) => describeQuestBoardError(error).code === "source_structure_apply_unauthorized");
    assert.equal(ctx.repository.listInvestigationNodes(foreign.id).length, 0);
  });
});
test("S5 exact pinned source rejects changed source before applying, preserving prior objects", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx);
    const trusted = authorize(ctx);
    ctx.provider.next = synthetic(ctx.projectId, "2026-10-20T01:00:00.000Z");
    await ctx.codeMap.refresh({ projectId: ctx.projectId, rootPath: "/synthetic/s5",
      changes: [{ path: "src/Application/Handler.php", kind: "modified" }] });
    assert.throws(() => executeQuestBoardAgentTool(trusted, "questboard_apply_source_structure_flow_sync",
      applyFields(p, "s5-stale-apply-01")),
    (error: unknown) => ["code_map_subsystem_snapshot_stale", "code_map_snapshot_changed"].includes(
      describeQuestBoardError(error).code));
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
  });
});
test("S5 bounded candidate pagination retains pins; legacy six-role names and schema are untouched", async () => {
  await fixture(async (ctx) => {
    const first = tool<CandidateResult>(ctx, "questboard_list_source_structure_candidates", {
      projectId: ctx.projectId, limit: 1,
    }).candidates;
    assert.equal(first.nodes.length, 1);
    assert.equal(first.hasMore, true);
    assert.equal(first.truncated, true);
    const second = tool<CandidateResult>(ctx, "questboard_list_source_structure_candidates", {
      projectId: ctx.projectId, limit: 1, offset: 1,
      expectedSnapshotId: first.snapshotId, expectedSourceIndexedAt: first.sourceIndexedAt,
      expectedQueryId: first.queryId,
    }).candidates;
    assert.equal(second.nodes.length, 1);
    assert.notEqual(second.nodes[0]?.id, first.nodes[0]?.id);
    assert.equal(second.snapshotId, first.snapshotId);
    assert.ok(QUESTBOARD_AGENT_TOOLS.some((tool) =>
      tool.name === "questboard_preview_code_map_investigation_sync"));
    assert.ok(QUESTBOARD_AGENT_TOOLS.some((tool) =>
      tool.name === "questboard_apply_code_map_investigation_sync"));
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
  });
});
test("S5 CLI apply without its explicit review/receipt flags rejects before accessing a mutation", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx);
    const noApproval = await cli(authorize(ctx), ["source-structure-apply", ...flags(p.args),
      "--selection-fingerprint", p.preview.selectionFingerprint,
      "--new-selection", "--request-id", "s5-without-approval-01"]);
    assert.equal(noApproval.exitCode, 1);
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
    const noCas = await cli(authorize(ctx), ["source-structure-apply", ...flags(p.args),
      "--selection-fingerprint", p.preview.selectionFingerprint, "--approved",
      "--request-id", "s5-without-cas-01"]);
    assert.equal(noCas.exitCode, 1);
    assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 0);
  });
});
test("S5 concurrent authorized HTTP apply requests serialize with one winner and no duplicate Flow", async () => {
  await fixture(async (ctx) => {
    const p = prepare(ctx);
    const h = await http(ctx, true);
    const authHeaders = {
      "x-questboard-actor-id": actor.id,
      "x-questboard-actor-provider": actor.provider,
      "x-s5-fixture-auth": "trusted-session",
    };
    try {
      const [first, second] = await Promise.all([
        h.post(route(ctx.projectId, "apply"), applyFields(p, "s5-race-first-01"), {
          ...authHeaders, "x-questboard-request-id": "s5-race-first-01",
        }),
        h.post(route(ctx.projectId, "apply"), applyFields(p, "s5-race-second-01"), {
          ...authHeaders, "x-questboard-request-id": "s5-race-second-01",
        }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [200, 409]);
      assert.equal(ctx.repository.listInvestigationNodes(ctx.projectId).length, 3);
      assert.equal(ctx.repository.listInvestigationItemLinks(ctx.projectId).length, 2);
      assert.equal(ctx.repository.sourceStructureBindings.getSelection(
        ctx.projectId, p.args.selectionKey)?.revision, 1);
    } finally { await h.close(); }
  });
});
