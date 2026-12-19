import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODE_GRAPH_SCHEMA_VERSION, projectCodeArchitecture, queryCodeSourceSubsystems,
  SourceStructureFlowSyncService, SourceStructureBindingConflict,
  QuestBoardService, SqliteQuestBoardRepository,
  type CodeGraphSnapshot, type SourceStructureSelection, type SourceStructureApplyInput,
  type SourceStructureTrustedSource,
} from "../src/index.js";

const actor = { id: "agent:s4-synthetic", provider: "synthetic" };
const indexedAt = "2026-10-19T00:00:00.000Z";
const pin = "s4-synthetic-pinned-snapshot";
function raw(projectId: string, edges = true, lang = "php"): CodeGraphSnapshot {
  const ext = lang === "php" ? "php" : "ts";
  const method = (id: string, path: string) => ({
    id: "code:node:" + id, kind: "method" as const, name: id, language: lang,
    canonicalIdentity: lang + ":synthetic:" + path + "#" + id,
    location: { path, startLine: 1 },
  });
  return {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION, projectId, rootPath: "/synthetic/s4", indexedAt,
    nodes: [
      method("handle", "src/Application/Handler." + ext),
      method("load", "src/Service/Loader." + ext),
      method("save", "src/Storage/Writer." + ext),
    ],
    relations: edges ? [
      { id: "code:relation:call-1", from: "code:node:handle", to: "code:node:load",
        kind: "calls", confidence: .99, evidence: [{ location: {
          path: "src/Application/Handler." + ext, startLine: 7 }, label: "synthetic call" }] },
      { id: "code:relation:call-2", from: "code:node:load", to: "code:node:save",
        kind: "calls", confidence: .95, evidence: [{ location: {
          path: "src/Service/Loader." + ext, startLine: 8 }, label: "synthetic call" }] },
    ] : [],
  };
}
function chosen(graph: CodeGraphSnapshot, names: string[] = ["Application", "Service", "Storage"]): SourceStructureSelection {
  const page = queryCodeSourceSubsystems(graph, projectCodeArchitecture(graph),
    { operation: "list_subsystems", offset: 0, limit: 12 }, undefined, pin);
  assert.equal(page.operation, "list_subsystems");
  if (page.operation !== "list_subsystems") throw new Error("Unexpected relation page");
  return { subsystemPage: page, selectedSubsystemIds: page.nodes
    .filter((node) => names.some((part) => node.pathPrefix.includes(part))).map((node) => node.id),
    expectedSourceIndexedAt: indexedAt, expectedSnapshotId: pin };
}
function input(preview: ReturnType<SourceStructureFlowSyncService["preview"]>,
  selection: SourceStructureSelection, requestId: string): SourceStructureApplyInput {
  return { projectId: preview.projectId, selectionKey: preview.selectionKey,
    selection, expectedSnapshotId: preview.snapshotId, expectedSourceIndexedAt: preview.sourceIndexedAt,
    expectedSelectionFingerprint: preview.selectionFingerprint,
    expectedSelectionRevision: preview.expectedSelectionRevision,
    actor, requestId, approved: true };
}
function rejects(code: string, fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => e instanceof SourceStructureBindingConflict && e.code === code);
}
async function fixture(run: (ctx: {
  repo: SqliteQuestBoardRepository; service: QuestBoardService; sync: SourceStructureFlowSyncService;
  current: { graph: CodeGraphSnapshot; snapshotId: string }; selection: SourceStructureSelection;
  projectId: string; databasePath: string;
}) => void | Promise<void>, edges = true, lang = "php") {
  const directory = await mkdtemp(join(tmpdir(), "questboard-s4-synthetic-"));
  const databasePath = join(directory, "isolated.sqlite");
  const repo = new SqliteQuestBoardRepository(databasePath);
  const service = new QuestBoardService(repo);
  const projectId = service.createProject({ name: "S4 isolated synthetic" }, actor).id;
  const current = { graph: raw(projectId, edges, lang), snapshotId: pin };
  const source: SourceStructureTrustedSource = { read: (p) => {
    assert.equal(p, projectId); return current;
  } };
  const sync = new SourceStructureFlowSyncService(repo, source, () => indexedAt);
  const selection = chosen(current.graph);
  try { await run({ repo, service, sync, current, selection, projectId, databasePath }); }
  finally { repo.close(); await rm(directory, { recursive: true, force: true }); }
}
test("S4 preview stays read-only and reports real directed evidence and selection", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const beforeNodes = repo.listInvestigationNodes(projectId).length;
    const preview = sync.preview(projectId, "s4-alpha", selection);
    assert.equal(preview.counts.create, 5);
    assert.equal(preview.nodes.length, 3);
    assert.equal(preview.relations.length, 2);
    assert.equal(preview.relations[0]!.relationKind, "calls");
    assert.equal(preview.relations.flatMap((r) => r.rawRelationIds).length, 2);
    assert.ok(preview.nodes.every((node) => node.pathPrefix?.startsWith("src/")
      && (node.fileCount ?? 0) >= 1 && (node.symbolCount ?? 0) >= 1));
    assert.ok(preview.relations.every((relation) =>
      relation.fromPathPrefix?.startsWith("src/")
      && relation.toPathPrefix?.startsWith("src/")
      && (relation.evidenceCount ?? 0) > 0
      && relation.evidenceSample?.every((sample) => sample.fromSymbolName
        && sample.toSymbolName && sample.sourceLocation?.path && sample.sourceLocation.startLine)));
    assert.equal(preview.placement.proposedGroupId, null);
    assert.equal(preview.placement.newNodesUnplaced, 3);
    assert.equal(preview.placement.overlapRisk, "unknown_until_flow_layout");
    assert.equal(preview.destructiveActions, 0);
    assert.equal(repo.listInvestigationNodes(projectId).length, beforeNodes);
    assert.equal(repo.sourceStructureBindings.getSelection(projectId, "s4-alpha"), undefined);
  });
});
test("S4 apply creates exactly source owned nodes/directed relation items and links atomically", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const preview = sync.preview(projectId, "alpha", selection);
    const result = sync.apply(input(preview, selection, "s4-apply-success-a"));
    assert.equal(result.createdNodes, 3);
    assert.equal(result.createdRelationItems, 2);
    assert.equal(result.createdRelationLinks, 2);
    assert.equal(repo.listInvestigationNodes(projectId).length, 3);
    assert.equal(repo.listInvestigationItems(projectId).length, 2);
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 2);
    assert.ok(repo.listInvestigationNodes(projectId).every((n) => n.kind?.startsWith("source-structure/")));
    assert.ok(repo.listInvestigationItemLinks(projectId).every((l) =>
      l.kind === "source-structure/calls" && l.label === "calls (1)"));
    assert.ok(repo.listInvestigationItems(projectId).every((item) =>
      item.title.includes("(1)") && item.description.includes("Representative calls:")));
    assert.ok(result.placement);
    assert.equal(result.placement.mode, "right_of_existing");
    assert.equal(result.placement.placedNodes.length, 3);
    assert.deepEqual(repo.listBoardPositions(projectId).map(p => p.entityId).sort(), result.nodeIds.slice().sort());
    assert.deepEqual(repo.sourceStructureBindings.listBindings(projectId)
      .filter((b) => b.entityType === "relation").map((b) => b.rawRelationIds).flat().sort(),
      ["code:relation:call-1", "code:relation:call-2"]);
    assert.equal(repo.sourceStructureBindings.getSelection(projectId, "alpha")?.revision, 1);
  });
});
test("S4 new cards occupy vacant area right of existing groups and manual cards", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const manual = service.createInvestigationNode({ projectId, title: "Existing manual card" }, actor);
    service.setBoardPosition(projectId,
      { entityType: "investigation_node", entityId: manual.id, x: 2000, y: 420 }, actor);
    const group = service.createFlowWorkGroup({ projectId, title: "Existing group",
      x: 3000, y: 70, width: 700, height: 800 }, actor);
    const before = repo.listBoardPositions(projectId);
    const p = sync.preview(projectId, "safe-placement", selection);
    const result = sync.apply(input(p, selection, "s4-placement-test-01"));
    assert.ok(result.placement);
    const { placement } = result;
    assert.equal(p.placement.mode, "right_of_existing");
    assert.deepEqual(p.placement.estimatedFirstNode,
      { x: result.placement.placedNodes[0]!.x, y: result.placement.placedNodes[0]!.y });
    assert.equal(result.placement.placedNodes.length, 3);
    assert.ok(result.placement.placedNodes[0]!.x > group.x + group.width);
    assert.deepEqual(result.placement.placedNodes.map(p => p.x),
      placement.placedNodes.map((_, index) => placement.placedNodes[0]!.x + index * 520));
    assert.deepEqual(repo.listBoardPositions(projectId).filter(p => p.entityId === manual.id), before);
    assert.deepEqual(repo.getFlowWorkGroup(group.id), group);
    assert.deepEqual(result.placement.placedNodes.map(p => p.nodeId), result.nodeIds);
  });
});
test("S4 localized relation labels preserve provenance kind and bounded representative calls", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "localized", selection);
    const result = sync.apply({ ...input(p, selection, "s4-label-test-01"),
      relationLabels: { calls: "부름" } });
    assert.equal(result.createdRelationItems, 2);
    assert.ok(repo.listInvestigationItemLinks(projectId).every(link =>
      link.kind === "source-structure/calls" && link.label === "부름 (1)"));
    assert.ok(repo.listInvestigationItems(projectId).every(item =>
      item.title.startsWith("부름 → ") && item.description.includes(".php:")));
  });
});
test("Source Structure existing relations can be relabeled without touching manually moved cards", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const first = sync.preview(projectId, "relabel-existing", selection);
    const created = sync.apply(input(first, selection, "s4-existing-label-initial"));
    const nodeId = created.nodeIds[0]!;
    repo.upsertBoardPosition({ projectId, entityType: "investigation_node",
      entityId: nodeId, x: 4400, y: 220, updatedAt: indexedAt, updatedBy: actor.id });
    const before = repo.listBoardPositions(projectId);
    const preview = sync.previewRelabel(projectId, "relabel-existing", { calls: "부름" });
    assert.equal(preview.changed, 2);
    assert.ok(repo.listInvestigationItemLinks(projectId).every(link => link.label === "calls (1)"));
    const change = { projectId, selectionKey: "relabel-existing", relationLabels: { calls: "부름" },
      actor, requestId: "s4-existing-label-update", approved: true as const };
    const applied = sync.applyRelabel(change);
    assert.equal(applied.changed, 2);
    assert.equal(sync.applyRelabel(change).replayed, true);
    assert.equal(sync.previewRelabel(projectId, "relabel-existing", { calls: "부름" }).changed, 0);
    assert.deepEqual(repo.listBoardPositions(projectId), before);
    assert.ok(repo.listInvestigationItemLinks(projectId).every(link =>
      link.kind === "source-structure/calls" && link.label === "부름 (1)"));
    assert.ok(repo.listInvestigationItems(projectId).every(item =>
      item.title.startsWith("부름 → ") && item.description.includes("Representative calls")));
    service.updateInvestigationItem(applied.changes[0]!.itemId, { title: "Human label" }, actor);
    rejects("manual_edit_conflict", () => sync.applyRelabel({ ...change,
      relationLabels: { calls: "호출" }, requestId: "s4-existing-label-conflict" }));
    assert.ok(repo.listInvestigationItemLinks(projectId).every(link => link.label === "부름 (1)"));
  });
});
test("S4 relabel replaces the complete prior display label even when it contains an arrow", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const preview = sync.preview(projectId, "arrow-in-label", selection);
    sync.apply(input(preview, selection, "s4-arrow-label-initial"));
    sync.applyRelabel({ projectId, selectionKey: "arrow-in-label",
      relationLabels: { calls: "요청 → 연결" }, actor,
      requestId: "s4-arrow-label-first", approved: true });
    assert.ok(repo.listInvestigationItems(projectId).every(item =>
      item.title.startsWith("요청 → 연결 → ")));
    sync.applyRelabel({ projectId, selectionKey: "arrow-in-label",
      relationLabels: { calls: "호출" }, actor,
      requestId: "s4-arrow-label-second", approved: true });
    assert.ok(repo.listInvestigationItems(projectId).every(item =>
      item.title.startsWith("호출 → ") && !item.title.includes("연결 → ")));
    assert.ok(repo.listInvestigationItemLinks(projectId).every(link =>
      link.label === "호출 (1)" && link.kind === "source-structure/calls"));
    assert.equal(sync.previewRelabel(projectId, "arrow-in-label", { calls: "호출" }).changed, 0);
  });
});
test("Source Structure anchor and group creation support later placement in the same group", async () => {
  await fixture(({ repo, service, sync, current, projectId }) => {
    const selection = chosen(current.graph, ["Application", "Service"]);
    const p = sync.preview(projectId, "batch-a", selection, {
      anchor: { x: 1200, y: 400 }, createGroup: { title: "Source regions" },
    });
    assert.equal(p.placement.mode, "created_group");
    const first = sync.apply({ ...input(p, selection, "s4-anchor-create-group"),
      placement: { anchor: { x: 1200, y: 400 }, createGroup: { title: "Source regions" } } });
    assert.ok(first.placement);
    assert.equal(first.placement.mode, "created_group");
    assert.equal(first.placement.placedNodes.length, 2);
    const groupId = first.placement.groupId!;
    const group = repo.getFlowWorkGroup(groupId)!;
    assert.equal(group.title, "Source regions");
    assert.deepEqual(first.placement.placedNodes.map(p => p.x), [1240, 1240]);
    assert.equal(repo.listFlowWorkGroupMemberships(projectId).filter(m => m.groupId === groupId).length, 2);
    const selection2 = chosen(current.graph, ["Storage"]);
    const nextPreview = sync.preview(projectId, "batch-b", selection2, { groupId });
    assert.equal(nextPreview.placement.mode, "existing_group");
    const next = sync.apply({ ...input(nextPreview, selection2, "s4-anchor-existing-group"),
      placement: { groupId } });
    assert.equal(next.createdNodes, 1);
    assert.ok(next.placement);
    assert.ok(next.placement.placedNodes[0]!.y > first.placement.placedNodes[1]!.y);
    assert.equal(repo.listFlowWorkGroupMemberships(projectId).filter(m => m.groupId === groupId).length, 3);
    assert.deepEqual(repo.getFlowWorkGroup(groupId), group);
    const manual = service.createInvestigationNode({ projectId, title: "Unaffected" }, actor);
    repo.upsertBoardPosition({ projectId, entityType: "investigation_node",
      entityId: manual.id, x: 5000, y: 100, updatedAt: indexedAt, updatedBy: actor.id });
    const alreadyApplied = chosen(current.graph, ["Storage"]);
    const noNewNodes = sync.preview(projectId, "bad-group", alreadyApplied,
      { anchor: { x: 5000, y: 100 }, createGroup: { title: "Unused" } });
    assert.equal(noNewNodes.placement.newNodesUnplaced, 0);
  });
});
test("S4 rejects a new group's overlapping anchor before any Flow writes", async () => {
  await fixture(({ service, repo, sync, selection, projectId }) => {
    const manual = service.createInvestigationNode({ projectId, title: "Manual" }, actor);
    repo.upsertBoardPosition({ projectId, entityType: "investigation_node",
      entityId: manual.id, x: 600, y: 200, updatedAt: indexedAt, updatedBy: actor.id });
    rejects("placement_group_overlap", () => sync.preview(projectId, "invalid-overlap",
      selection, { anchor: { x: 600, y: 200 }, createGroup: { title: "Blocked" } }));
    assert.equal(repo.listFlowWorkGroups(projectId).length, 0);
    assert.equal(repo.listInvestigationNodes(projectId).length, 1);
  });
});
test("S4 exact retry replays and a second approved request does not duplicate Flow", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const preview = sync.preview(projectId, "alpha", selection);
    const first = sync.apply(input(preview, selection, "s4-replay-a"));
    const replay = sync.apply(input(preview, selection, "s4-replay-a"));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay, { ...first, replayed: true });
    assert.ok(replay.placement);
    const secondPreview = sync.preview(projectId, "alpha", selection);
    assert.equal(secondPreview.counts.unchanged, 5);
    const second = sync.apply(input(secondPreview, selection, "s4-replay-b"));
    assert.equal(second.createdNodes, 0);
    assert.equal(second.createdRelationLinks, 0);
    assert.equal(repo.listInvestigationNodes(projectId).length, 3);
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 2);
  });
});
test("S4 replays an exact legacy SQLite apply receipt without running writes or inventing placement", async () => {
  await fixture(({ repo, sync, selection, projectId, databasePath }) => {
    const preview = sync.preview(projectId, "old-receipt", selection);
    const req = input(preview, selection, "s4-legacy-receipt-01");
    const rawFingerprint = createHash("sha256").update(JSON.stringify({
      projectId, selectionKey: req.selectionKey, selection,
      snapshotId: req.expectedSnapshotId, indexedAt: req.expectedSourceIndexedAt,
      fingerprint: req.expectedSelectionFingerprint, revision: req.expectedSelectionRevision, actor,
    })).digest("hex");
    const { placement: _placement, counts: { recreate: _recreate, ...counts }, ...previewFields } = preview;
    const historical = {
      preview: { ...previewFields, counts },
      createdNodes: 3, createdRelationItems: 2, createdRelationLinks: 2,
      nodeIds: ["fixture-node-one", "fixture-node-two", "fixture-node-three"],
      itemIds: ["fixture-item-one", "fixture-item-two"], linkIds: ["fixture-link-one", "fixture-link-two"],
      replayed: false,
    };
    const receipt = {
      operation: "source-structure.flow-sync.apply", requestId: req.requestId,
      actorId: actor.id, createdAt: indexedAt, fingerprint: rawFingerprint,
    };
    repo.runIdempotentMutation(receipt, () => historical);
    repo.runIdempotentMutation({ ...receipt, operation: "source-structure.flow-sync.relabel",
      requestId: "s4-legacy-other-operation" }, () => historical);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const state = () => ({
        receipts: db.prepare("SELECT * FROM mutation_receipts ORDER BY request_id").all(),
        bindings: db.prepare("SELECT * FROM source_structure_mutation_receipts ORDER BY request_id").all(),
        graph: repo.listInvestigationNodes(projectId),
        positions: repo.listBoardPositions(projectId),
      });
      const before = state();
      let attempts = 0, callbacks = 0;
      const run = repo.runIdempotentMutation.bind(repo);
      repo.runIdempotentMutation = (request, operation) => {
        attempts++;
        return run(request, () => { callbacks++; return operation(); });
      };
      const replay = sync.apply(req);
      assert.deepEqual(replay, { ...historical, replayed: true });
      assert.equal(attempts, 1);
      assert.equal(callbacks, 0);
      assert.equal(replay.placement, undefined);
      assert.equal(replay.preview.placement, undefined);
      assert.deepEqual(sync.apply({ ...req, relationLabels: {}, placement: {}, recreateDetached: false }), replay);

      for (const changed of [
        { ...req, actor: { ...actor, id: "agent:fixture-other" } },
        { ...req, actor: { ...actor, provider: "fixture-other-provider" } },
        { ...req, projectId: "synthetic-other-project" },
        { ...req, selectionKey: "other-key" },
        { ...req, selection: { ...req.selection, selectedSubsystemIds: req.selection.selectedSubsystemIds.slice(1) } },
        { ...req, expectedSelectionFingerprint: "a".repeat(64) },
        { ...req, expectedSelectionRevision: 1 },
        { ...req, relationLabels: { calls: "Different label" } },
        { ...req, placement: { anchor: { x: 0, y: 0 } } },
        { ...req, placement: { groupId: "different-group" } },
        { ...req, recreateDetached: true },
        { ...req, requestId: "s4-legacy-other-operation" },
      ]) {
        assert.throws(() => sync.apply(changed), { name: "MutationRequestConflictError" });
      }
      rejects("explicit_approval_required", () => sync.apply({ ...req, approved: false as true }));
      rejects("snapshot_pin_mismatch", () => sync.apply({ ...req, expectedSnapshotId: "different-pin" }));
      assert.equal(callbacks, 0);
      assert.deepEqual(state(), before);
    } finally { db.close(); }
  });
});

test("S4 stale selection revision and distinct payload replay are rejected", async () => {
  await fixture(({ sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    sync.apply(input(p, selection, "s4-cas-first"));
    rejects("selection_revision_conflict", () => sync.apply(input(p, selection, "s4-cas-old")));
    const next = sync.preview(projectId, "alpha", selection);
    assert.throws(() => sync.apply({ ...input(next, selection, "s4-cas-first"), selectionKey: "other" }));
  });
});
test("S4 missing approval or mismatched preview pin fails with zero Flow writes", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    rejects("explicit_approval_required", () => sync.apply({ ...input(p, selection, "s4-no-approval"), approved: false as true }));
    rejects("preview_stale", () => sync.apply({ ...input(p, selection, "s4-preview-stale"), expectedSelectionFingerprint: "wrong" }));
    rejects("snapshot_pin_mismatch", () => sync.apply({ ...input(p, selection, "s4-mismatched-pin"), expectedSnapshotId: "different" }));
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
  });
});
test("S4 manual title and position edits remain untouched, without silent relinking", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    const applied = sync.apply(input(p, selection, "s4-manual-first"));
    const nodeId = applied.nodeIds[0]!;
    service.updateInvestigationNode(nodeId, { title: "Human renamed" }, actor);
    const fresh = sync.preview(projectId, "alpha", selection);
    assert.equal(fresh.counts.blocked >= 1, true);
    rejects("protected_binding_conflict", () => sync.apply(input(fresh, selection, "s4-manual-second")));
    assert.equal(service.getInvestigationNode(nodeId).title, "Human renamed");
    repo.upsertBoardPosition({ projectId, entityType: "investigation_node",
      entityId: applied.nodeIds[1]!, x: 40, y: 80, updatedAt: indexedAt, updatedBy: actor.id });
    assert.equal(sync.preview(projectId, "alpha", selection).counts.blocked >= 2, true);
  });
});
test("S4 removed bound target is detached; recreation and accidental reuse are blocked", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    const applied = sync.apply(input(p, selection, "s4-detach-first"));
    service.deleteInvestigationNode(applied.nodeIds[0]!, actor);
    const fresh = sync.preview(projectId, "alpha", selection);
    assert.equal(fresh.counts.detached >= 1, true);
    rejects("protected_binding_conflict", () => sync.apply(input(fresh, selection, "s4-detach-repeat")));
    assert.equal(repo.listInvestigationNodes(projectId).length, 2);
  });
});
test("S4 explicit recreateDetached restores fully deleted cards and directed links with new IDs", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const first = sync.preview(projectId, "rebuild", selection);
    const original = sync.apply(input(first, selection, "s4-rebuild-first"));
    for (const nodeId of original.nodeIds) service.deleteInvestigationNode(nodeId, actor);
    const ordinary = sync.preview(projectId, "rebuild", selection);
    assert.equal(ordinary.counts.detached, 3);
    assert.equal(ordinary.counts.blocked, 2);
    rejects("protected_binding_conflict", () => sync.apply(input(ordinary, selection, "s4-no-rebuild")));
    const planned = sync.preview(projectId, "rebuild", selection, {}, true);
    assert.equal(planned.counts.recreate, 5);
    assert.equal(planned.placement.newNodesUnplaced, 3);
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
    const request = { ...input(planned, selection, "s4-rebuild-explicit"),
      recreateDetached: true };
    const restored = sync.apply(request);
    assert.equal(restored.createdNodes, 3);
    assert.equal(restored.createdRelationItems, 2);
    assert.equal(restored.createdRelationLinks, 2);
    assert.ok(restored.nodeIds.every(nodeId => !original.nodeIds.includes(nodeId)));
    assert.ok(restored.linkIds.every(linkId => !original.linkIds.includes(linkId)));
    assert.ok(repo.listInvestigationItems(projectId).every(item =>
      item.title.includes("(1)") && item.description.includes("Representative calls")));
    assert.ok(repo.sourceStructureBindings.listBindings(projectId).every(binding =>
      binding.state === "active" && Object.values(binding.target).some(Boolean)));
    assert.equal(sync.apply(request).replayed, true);
    assert.equal(repo.listInvestigationNodes(projectId).length, 3);
    const followup = sync.preview(projectId, "rebuild", selection);
    assert.equal(followup.counts.unchanged, 5);
    assert.equal(sync.preview(projectId, "another-key", selection, {}, true).counts.recreate, 0);
  });
});
test("S4 explicit recreate refuses manually edited surviving relation items and preserves survivors", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const first = sync.preview(projectId, "partial-rebuild", selection);
    sync.apply(input(first, selection, "s4-partial-first"));
    const source = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Application"))!;
    const destination = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Service"))!;
    const preserved = source.id;
    const item = repo.listInvestigationNodeItems(preserved)[0]!;
    service.updateInvestigationItem(item.id, { title: "Manually edited relation item" }, actor);
    service.updateInvestigationNode(preserved, { title: "Manually renamed" }, actor);
    service.deleteInvestigationNode(destination.id, actor);
    const preview = sync.preview(projectId, "partial-rebuild", selection, {}, true);
    assert.equal(preview.nodes.some(node => node.state === "recreate"), true);
    assert.equal(preview.relations.some(relation => relation.state === "blocked"
      && relation.reason === "detached_target_partially_retained_or_edited"), true);
    rejects("protected_binding_conflict", () =>
      sync.apply({ ...input(preview, selection, "s4-partial-protected"), recreateDetached: true }));
    assert.equal(service.getInvestigationNode(preserved).title, "Manually renamed");
    assert.equal(service.getInvestigationItem(item.id).title, "Manually edited relation item");
    assert.equal(repo.listInvestigationNodes(projectId).length, 2);
  });
});
test("S4 deleting only a destination card recreates its links while retaining source items and manual positions", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const first = sync.preview(projectId, "partial-links", selection);
    const applied = sync.apply(input(first, selection, "s4-partial-links-original"));
    const source = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Application"))!;
    const destination = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Service"))!;
    const sourceItem = repo.listInvestigationNodeItems(source.id)[0]!;
    service.updateInvestigationNode(source.id, { title: "User's Application" }, actor);
    repo.upsertBoardPosition({ projectId, entityType: "investigation_node",
      entityId: source.id, x: 888, y: 444, updatedAt: indexedAt, updatedBy: actor.id });
    service.deleteInvestigationNode(destination.id, actor);
    const before = repo.getInvestigationNode(source.id)!;
    const preview = sync.preview(projectId, "partial-links", selection, {}, true);
    assert.equal(preview.nodes.filter(n => n.state === "recreate").length, 1);
    assert.equal(preview.relations.filter(r => r.state === "recreate").length, 2);
    const restored = sync.apply({ ...input(preview, selection, "s4-partial-links-recover"),
      recreateDetached: true });
    assert.equal(restored.createdNodes, 1);
    assert.equal(restored.createdRelationItems, 1);
    assert.equal(restored.createdRelationLinks, 2);
    assert.equal(repo.listInvestigationNodeItems(source.id)[0]!.id, sourceItem.id);
    assert.deepEqual(repo.getInvestigationNode(source.id), before);
    assert.equal(repo.listBoardPositions(projectId).find(p => p.entityId === source.id)!.x, 888);
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 2);
    assert.equal(sync.preview(projectId, "partial-links", selection, {}, true).counts.recreate, 0);
    assert.equal(applied.nodeIds.length, 3);
  });
});
test("S4 recreate flag alone does not bypass manual edits when nothing was deleted", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const initial = sync.preview(projectId, "not-deleted", selection);
    const first = sync.apply(input(initial, selection, "s4-no-deletion-first"));
    service.updateInvestigationNode(first.nodeIds[0]!, { title: "User-owned title" }, actor);
    const preview = sync.preview(projectId, "not-deleted", selection, {}, true);
    assert.equal(preview.counts.recreate, 0);
    assert.equal(preview.counts.blocked >= 1, true);
    rejects("protected_binding_conflict", () => sync.apply({
      ...input(preview, selection, "s4-no-deletion-recreate"), recreateDetached: true,
    }));
    assert.equal(service.getInvestigationNode(first.nodeIds[0]!).title, "User-owned title");
    assert.equal(repo.listInvestigationNodes(projectId).length, 3);
  });
});
test("S4 partial-link reconstruction rolls back cleanly if binding persistence fails", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const first = sync.preview(projectId, "rebuild-rollback", selection);
    sync.apply(input(first, selection, "s4-link-rollback-first"));
    const source = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Application"))!;
    const dest = repo.listInvestigationNodes(projectId).find(n => n.title.includes("Service"))!;
    const itemId = repo.listInvestigationNodeItems(source.id)[0]!.id;
    service.deleteInvestigationNode(dest.id, actor);
    const preview = sync.preview(projectId, "rebuild-rollback", selection, {}, true);
    const request = { ...input(preview, selection, "s4-link-rollback-retry"),
      recreateDetached: true };
    const beforeBindings = repo.sourceStructureBindings.listBindings(projectId);
    const original = repo.sourceStructureBindings.record.bind(repo.sourceStructureBindings);
    repo.sourceStructureBindings.record = () => { throw new Error("synthetic metadata failure"); };
    try { assert.throws(() => sync.apply(request), /synthetic metadata failure/); }
    finally { repo.sourceStructureBindings.record = original; }
    assert.equal(repo.listInvestigationNodes(projectId).length, 2);
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 0);
    assert.equal(repo.listInvestigationNodeItems(source.id)[0]!.id, itemId);
    assert.deepEqual(repo.sourceStructureBindings.listBindings(projectId), beforeBindings);
    const restored = sync.apply(request);
    assert.equal(restored.createdNodes, 1);
    assert.equal(restored.createdRelationLinks, 2);
  });
});
test("S4 current trusted snapshot drift rejects apply without writes", async () => {
  await fixture(({ sync, current, selection, repo, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    current.snapshotId = "changed-after-preview";
    assert.throws(() => sync.apply(input(p, selection, "s4-snapshot-changed")));
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
  });
});
test("S4 transaction failure rolls back Flow nodes, links, bindings and selection receipt", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    const original = repo.createInvestigationItemLink.bind(repo);
    repo.createInvestigationItemLink = () => { throw new Error("injected isolated link failure"); };
    try {
      assert.throws(() => sync.apply(input(p, selection, "s4-rollback")));
    } finally { repo.createInvestigationItemLink = original; }
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
    assert.equal(repo.listInvestigationItems(projectId).length, 0);
    assert.equal(repo.sourceStructureBindings.listBindings(projectId).length, 0);
    assert.equal(repo.sourceStructureBindings.getSelection(projectId, "alpha"), undefined);
  });
});
test("S4 zero raw edges is not invented as a new Flow link", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    assert.equal(p.relations.length, 0);
    assert.match(p.warnings.join(" "), /No selected raw-evidence-backed relations/);
    const applied = sync.apply(input(p, selection, "s4-empty-edges"));
    assert.equal(applied.createdNodes, 3);
    assert.equal(applied.createdRelationLinks, 0);
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 0);
  }, false);
});
test("S4 partial selection and mixed TS/PHP snapshots never link out-of-scope nodes", async () => {
  for (const language of ["php", "typescript"]) {
    await fixture(({ repo, sync, current, projectId }) => {
      const selection = chosen(current.graph, ["Application", "Service"]);
      const p = sync.preview(projectId, "alpha", selection);
      assert.equal(p.nodes.length, 2);
      assert.equal(p.relations.length, 1);
      const r = sync.apply(input(p, selection, "s4-partial-" + language));
      assert.equal(r.createdNodes, 2);
      assert.equal(repo.listInvestigationItemLinks(projectId).length, 1);
    }, true, language);
  }
});
test("S4 cross-project selection cannot mutate another project", async () => {
  await fixture(({ repo, service, sync, selection, projectId }) => {
    const other = service.createProject({ name: "S4 other" }, actor);
    assert.throws(() => sync.preview(other.id, "alpha", selection));
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
    assert.equal(repo.listInvestigationNodes(other.id).length, 0);
  });
});
test("S4 same-file raw anchor relation requires both explicitly selected owners", async () => {
  await fixture(({ repo, sync, current, projectId }) => {
    const helper = { ...current.graph.nodes[0]!,
      id: "code:node:helper", name: "helper",
      canonicalIdentity: "php:synthetic:src/Application/Handler.php#helper" };
    current.graph = { ...current.graph,
      nodes: [...current.graph.nodes, helper],
      relations: [...current.graph.relations, {
        id: "code:relation:same-file", from: "code:node:handle",
        to: "code:node:helper", kind: "calls" as const, confidence: 0.98,
      }] };
    const selection = { ...chosen(current.graph, ["Application"]),
      selectedRawAnchorIds: ["code:node:handle", "code:node:helper"] };
    const p = sync.preview(projectId, "same-file", selection);
    assert.equal(p.nodes.length, 3);
    assert.equal(p.relations.length, 1);
    assert.deepEqual(p.relations[0]?.rawRelationIds, ["code:relation:same-file"]);
    const result = sync.apply(input(p, selection, "s4-same-file"));
    assert.equal(result.createdRelationLinks, 1);
    const relationBinding = repo.sourceStructureBindings.listBindings(projectId)
      .find((binding) => binding.entityType === "relation")!;
    const item = repo.getInvestigationItem(relationBinding.target.investigationItemId!);
    const link = repo.listInvestigationItemLinks(projectId)[0]!;
    const fromNode = repo.sourceStructureBindings.getBinding(projectId, relationBinding.fromBindingId!)!;
    const toNode = repo.sourceStructureBindings.getBinding(projectId, relationBinding.toBindingId!)!;
    assert.equal(item?.nodeId, fromNode.target.investigationNodeId);
    assert.equal(link.toNodeId, toNode.target.investigationNodeId);
  });
});
test("S4 manual deletion of a bound Flow link becomes detached rather than re-created", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    const applied = sync.apply(input(p, selection, "s4-link-first"));
    repo.deleteInvestigationItemLink(applied.linkIds[0]!);
    const fresh = sync.preview(projectId, "alpha", selection);
    assert.equal(fresh.counts.detached >= 1, true);
    rejects("protected_binding_conflict", () => sync.apply(input(fresh, selection, "s4-link-second")));
    assert.equal(repo.listInvestigationItemLinks(projectId).length, 1);
  });
});
test("S4 rollback after S3 metadata recording removes both Flow and metadata", async () => {
  await fixture(({ repo, sync, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    const store = repo.sourceStructureBindings;
    const original = store.record.bind(store);
    store.record = (request) => {
      original(request);
      throw new Error("after S3 record injected rollback");
    };
    try { assert.throws(() => sync.apply(input(p, selection, "s4-after-record-rollback"))); }
    finally { store.record = original; }
    assert.equal(repo.listInvestigationNodes(projectId).length, 0);
    assert.equal(repo.listInvestigationItems(projectId).length, 0);
    assert.equal(repo.sourceStructureBindings.listBindings(projectId).length, 0);
    assert.equal(repo.sourceStructureBindings.getSelection(projectId, "alpha"), undefined);
  });
});
test("S4 changed raw evidence is previewed but never silently re-applied", async () => {
  await fixture(({ repo, sync, current, selection, projectId }) => {
    const p = sync.preview(projectId, "alpha", selection);
    sync.apply(input(p, selection, "s4-evidence-first"));
    const prior = repo.sourceStructureBindings.listBindings(projectId);
    current.graph = { ...current.graph,
      relations: current.graph.relations.map((relation) =>
        relation.id === "code:relation:call-1" ? { ...relation, confidence: 0.5 } : relation) };
    const changed = sync.preview(projectId, "alpha", selection);
    assert.equal(changed.counts.evidence_changed, 3);
    assert.equal(changed.counts.blocked, 2); // Both relation endpoints require reviewed source nodes.
    rejects("protected_binding_conflict", () => sync.apply(input(changed, selection, "s4-evidence-second")));
    assert.deepEqual(repo.sourceStructureBindings.listBindings(projectId), prior);
    assert.equal(repo.listInvestigationNodes(projectId).length, 3);
  });
});
