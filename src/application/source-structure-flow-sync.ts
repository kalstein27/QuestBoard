import { createHash, randomUUID } from "node:crypto";
import type { ActorRef, InvestigationItem, InvestigationItemLink, InvestigationNode } from "../core/domain.js";
import { MutationRequestConflictError } from "../core/errors.js";
import { deriveSourceStructureSyncGraph, type SourceStructureEvidence, type SourceStructureSelection, type SourceStructureSyncGraph } from "./source-structure-sync-graph.js";
import type { CodeGraphSnapshot } from "./code-intelligence.js";
import { SourceStructureBindingConflict, type SourceStructureBinding, type SourceStructureWrite } from "./source-structure-binding.js";
import type { MutationRequest } from "./quest-board-repository.js";
import { SqliteQuestBoardRepository } from "../storage/sqlite/sqlite-quest-board-repository.js";
import type { SourceStructurePlacementInput } from "./source-structure-channel.js";

/**
 * S4-only local domain service. S5 owns external authorization and the transport
 * adapters. The supplier must be a server-owned snapshot cache, not client JSON.
 */
export interface SourceStructureTrustedSource {
  read(projectId: string): { graph: CodeGraphSnapshot; snapshotId: string };
}
export type SourceStructurePreviewState =
  "create" | "recreate" | "unchanged" | "evidence_changed" | "stale" | "detached" | "blocked";
export interface SourceStructurePreviewEntry {
  bindingId: string;
  sourceId: string;
  state: SourceStructurePreviewState;
  reason?: string;
  targetId?: string | undefined;
  title?: string;
  pathPrefix?: string;
  fileCount?: number;
  symbolCount?: number;
  fromPathPrefix?: string;
  toPathPrefix?: string;
  fromBindingId?: string;
  toBindingId?: string;
  relationKind?: string;
  rawRelationIds?: readonly string[];
  evidenceCount?: number;
  evidenceTruncated?: boolean;
  evidenceSample?: readonly SourceStructureEvidence[];
}
export interface SourceStructureFlowPreview {
  projectId: string;
  snapshotId: string;
  sourceIndexedAt: string;
  selectionFingerprint: string;
  evidenceFingerprint: string;
  selectionKey: string;
  expectedSelectionRevision: number | null;
  selection: SourceStructureSyncGraph["selection"];
  diagnostics: SourceStructureSyncGraph["diagnostics"];
  nodes: SourceStructurePreviewEntry[];
  relations: SourceStructurePreviewEntry[];
  counts: Record<SourceStructurePreviewState, number>;
  warnings: string[];
  /** These are honest layout facts; unplaced new nodes have no collision-free coordinates yet. */
  placement: {
    mode: "right_of_existing" | "anchor" | "existing_group" | "created_group" | "selection_continuation";
    estimatedFirstNode: { x: number; y: number };
    existingPlacedNodes: number;
    existingFlowGroups: number;
    proposedGroupId: string | null;
    newNodesUnplaced: number;
    overlapRisk: "unknown_until_flow_layout";
  };
  /** No user changes are ever overwritten, and no delete is supported. */
  destructiveActions: 0;
}
export interface SourceStructureApplyInput {
  projectId: string;
  selectionKey: string;
  selection: SourceStructureSelection;
  expectedSnapshotId: string;
  expectedSourceIndexedAt: string;
  expectedSelectionFingerprint: string;
  expectedSelectionRevision: number | null;
  requestId: string;
  actor: ActorRef;
  /** Distinct acknowledgement of the exact preview; never a default. */
  approved: true;
  /** Optional human-readable relation labels; canonical kind stays unchanged. */
  relationLabels?: Readonly<Record<string, string>>;
  placement?: SourceStructurePlacementInput;
  /** Deliberate user request to replace only fully detached source-owned targets. */
  recreateDetached?: boolean;
}
export interface SourceStructureApplyResult {
  preview: SourceStructureFlowPreview;
  createdNodes: number;
  createdRelationItems: number;
  createdRelationLinks: number;
  nodeIds: string[];
  itemIds: string[];
  linkIds: string[];
  placement: { mode: "right_of_existing" | "anchor" | "existing_group" | "created_group" | "selection_continuation";
    groupId?: string; placedNodes: { nodeId: string; x: number; y: number }[] };
  replayed: boolean;
}
/** Old receipts have no placement data or recreate count; never invent them on replay. */
export type SourceStructureLegacyApplyReplay =
  Omit<SourceStructureApplyResult, "preview" | "placement" | "replayed"> & {
    preview: Omit<SourceStructureFlowPreview, "placement" | "counts"> & {
      placement?: never;
      counts: Omit<SourceStructureFlowPreview["counts"], "recreate"> & { recreate?: never };
    };
    placement?: never;
    replayed: true;
  };
export type SourceStructureApplyOutcome = SourceStructureApplyResult | SourceStructureLegacyApplyReplay;
const isEmptyDefault = (value: object | undefined) => value === undefined ||
  (value !== null && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === 0);
const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function deny(code: string, message: string): never { throw new SourceStructureBindingConflict(code, message); }
const states = (): Record<SourceStructurePreviewState, number> => ({
  create: 0, recreate: 0, unchanged: 0, evidence_changed: 0, stale: 0, detached: 0, blocked: 0,
});
const occupied = (binding: SourceStructureBinding) =>
  binding.entityType === "node"
    ? binding.target.investigationNodeId ?? undefined
    : binding.target.investigationItemLinkId ?? binding.target.investigationItemId ?? undefined;

/** Strict no-delete synchronization: existing bound Flow entities are only reused. */
export class SourceStructureFlowSyncService {
  constructor(
    private readonly repository: SqliteQuestBoardRepository,
    private readonly source: SourceStructureTrustedSource,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly newId: () => string = randomUUID,
  ) {}
  previewRelabel(projectId: string, selectionKey: string, labels: Readonly<Record<string, string>>) {
    if (!this.repository.getProject(projectId)) deny("project_not_found", "Unknown project");
    return this.repository.sourceStructureBindings.relabelSelection(projectId, selectionKey,
      labels, { id: "preview", provider: "internal" }, this.now(), false);
  }
  applyRelabel(input: { projectId: string; selectionKey: string;
    relationLabels: Readonly<Record<string, string>>; actor: ActorRef; requestId: string; approved: true }) {
    if (input.approved !== true || !input.requestId?.trim() || !input.actor?.id?.trim()) {
      deny("explicit_approval_required", "Relabel requires authenticated actor, request ID and explicit approval");
    }
    if (!this.repository.getProject(input.projectId)) deny("project_not_found", "Unknown project");
    const mutation: MutationRequest = {
      operation: "source-structure.flow-sync.relabel", requestId: input.requestId,
      actorId: input.actor.id, createdAt: this.now(),
      fingerprint: fingerprint({ projectId: input.projectId, selectionKey: input.selectionKey,
        relationLabels: input.relationLabels, actor: input.actor }),
    };
    const execution = this.repository.runIdempotentMutation(mutation, () =>
      this.repository.sourceStructureBindings.relabelSelection(input.projectId,
        input.selectionKey, input.relationLabels, input.actor, this.now(), true));
    return { ...execution.value, replayed: execution.replayed };
  }
  /** Conservative world-space layout. Occupancy is estimated, never DOM-measured. */
  private planPlacement(projectId: string, selectionKey: string,
    options: SourceStructurePlacementInput, count: number) {
    const positions = this.repository.listBoardPositions(projectId);
    const groups = this.repository.listFlowWorkGroups(projectId);
    const rightEdge = Math.max(0, ...positions.map(position => position.x + 460),
      ...groups.map(group => group.x + group.width));
    const group = options.groupId ? this.repository.getFlowWorkGroup(options.groupId) : undefined;
    if (options.groupId && (!group || group.projectId !== projectId))
      deny("placement_group_not_found", "Placement group does not belong to this project");
    if (options.groupId && options.createGroup)
      deny("source_structure_bad_request", "Choose existing group or new group");
    const previous = !group && !options.anchor && !options.createGroup
      ? this.repository.sourceStructureBindings.getSelection(projectId, selectionKey) : undefined;
    const priorPositions = previous?.selectedNodeIds.flatMap(id => {
      const nodeId = this.repository.sourceStructureBindings.getBinding(projectId, id)?.target.investigationNodeId;
      return nodeId ? positions.filter(p => p.entityType === "investigation_node" && p.entityId === nodeId) : [];
    }) ?? [];
    const mode: SourceStructureApplyResult["placement"]["mode"] = options.createGroup ? "created_group" : group ? "existing_group" : options.anchor
      ? "anchor" : priorPositions.length ? "selection_continuation" : "right_of_existing";
    const start = group ? { x: group.x + 40, y: group.y + 120 } : options.anchor
      ?? (priorPositions.length
        ? { x: priorPositions[0]!.x, y: Math.max(...priorPositions.map(p => p.y)) + 320 }
        : { x: Math.ceil((rightEdge + 120) / 20) * 20, y: 140 });
    const origin = options.createGroup ? { x: start.x + 40, y: start.y + 120 } : start;
    const groupSpec = options.createGroup && count > 0
      ? { title: options.createGroup.title, x: start.x, y: start.y,
        width: 560, height: Math.max(1200, (count + 2) * 320 + 160) } : undefined;
    if (groupSpec && (groups.some(other => groupSpec.x < other.x + other.width
      && groupSpec.x + groupSpec.width > other.x
      && groupSpec.y < other.y + other.height
      && groupSpec.y + groupSpec.height > other.y)
      || positions.some(p => p.entityType === "investigation_node"
        && groupSpec.x < p.x + 480 && groupSpec.x + groupSpec.width > p.x
        && groupSpec.y < p.y + 300 && groupSpec.y + groupSpec.height > p.y))) {
      deny("placement_group_overlap", "New group's estimated bounds overlap existing Flow elements");
    }
    const coordinates: { x: number; y: number }[] = [];
    const occupied = positions.filter(p => p.entityType === "investigation_node")
      .map(p => ({ x: p.x, y: p.y }));
    const collides = (p: { x: number; y: number }) => {
      const intersect = (a: { x: number; y: number }, b: { x: number; y: number }) =>
        a.x < b.x + 480 && a.x + 480 > b.x && a.y < b.y + 300 && a.y + 300 > b.y;
      if ([...occupied, ...coordinates].some(other => intersect(p, other))) return true;
      // An anchor may never place a card inside an unrelated existing group.
      return !group && !groupSpec && groups.some(other => p.x < other.x + other.width
        && p.x + 480 > other.x && p.y < other.y + other.height && p.y + 300 > other.y);
    };
    for (let index = 0; index < count; index++) {
      const horizontal = mode === "right_of_existing";
      const columns = group ? Math.max(1, Math.floor((group.width - 80) / 520)) : 1;
      const cell = { x: origin.x + (horizontal ? index * 520 : (index % columns) * 520),
        y: origin.y + (horizontal ? 0 : Math.floor(index / columns) * 320) };
      let attempts = 0;
      while (collides(cell) && attempts++ < 1000) cell.y += 320;
      if (attempts >= 1000) deny("placement_no_room", "No unoccupied bounded placement near anchor");
      if (group && (cell.x + 480 > group.x + group.width || cell.y + 300 > group.y + group.height))
        deny("placement_group_no_room", "Existing group has no room for these cards; choose an anchor or create a group");
      coordinates.push(cell);
    }
    return { mode, coordinates, group, groupSpec,
      existingPlacedNodes: occupied.length, existingFlowGroups: groups.length };
  }

  private derive(projectId: string, selection: SourceStructureSelection): SourceStructureSyncGraph {
    if (!this.repository.getProject(projectId)) deny("project_not_found", "Unknown project");
    const fresh = this.source.read(projectId);
    if (!fresh || fresh.graph.projectId !== projectId) deny("source_project_mismatch", "Trusted source project mismatch");
    return deriveSourceStructureSyncGraph(fresh.graph, selection, fresh.snapshotId);
  }

  preview(projectId: string, selectionKey: string, selection: SourceStructureSelection,
    placement: SourceStructurePlacementInput = {}, recreateDetached = false): SourceStructureFlowPreview {
    return this.previewGraph(this.derive(projectId, selection), selectionKey, placement, recreateDetached);
  }

  /** Trusted server-only projection from the pinned P2 read child. No raw graph
   * is hydrated into the daemon for a read-only preview. Apply still re-derives
   * inside the SQLite transaction and preserves its original strict CAS. */
  previewTrustedProjection(
    projectId: string, selectionKey: string, graph: SourceStructureSyncGraph,
    placement: SourceStructurePlacementInput = {},
    recreateDetached = false,
  ): SourceStructureFlowPreview {
    if (!this.repository.getProject(projectId)) deny("project_not_found", "Unknown project");
    if (graph.projectId !== projectId || !graph.snapshotId || !graph.sourceIndexedAt) {
      deny("source_project_mismatch", "Trusted Source Structure preview identity mismatch");
    }
    return this.previewGraph(graph, selectionKey, placement, recreateDetached);
  }

  private previewGraph(graph: SourceStructureSyncGraph, selectionKey: string,
    options: SourceStructurePlacementInput = {}, recreateDetached = false): SourceStructureFlowPreview {
    if (!selectionKey.trim()) deny("selection_key_required", "Selection key is mandatory");
    const previousSelection = this.repository.sourceStructureBindings.getSelection(graph.projectId, selectionKey);
    const counts = states();
    const nodes: SourceStructurePreviewEntry[] = [];
    const relations: SourceStructurePreviewEntry[] = [];
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    const existingBindings = this.repository.sourceStructureBindings.listBindings(graph.projectId);
    const allBindings = new Map(existingBindings.map((binding) => [binding.bindingId, binding]));
    const hasRecoverableDeletion = recreateDetached && [...graph.nodes, ...graph.relations].some(entry => {
      const binding = allBindings.get(entry.id);
      return binding?.state === "detached"
        && this.repository.sourceStructureBindings.detachedRecreationMode(binding) !== "blocked";
    });
    const classify = (id: string): { state: SourceStructurePreviewState; reason?: string; binding?: SourceStructureBinding } => {
      const binding = allBindings.get(id);
      if (!binding) return { state: "create" };
      const target = this.repository.sourceStructureBindings.inspectTarget(binding);
      if (recreateDetached && binding.state === "detached") {
        const mode = this.repository.sourceStructureBindings.detachedRecreationMode(binding);
        if (mode === "blocked")
          return { state: "blocked", reason: "detached_target_partially_retained_or_edited", binding };
        return { state: "recreate",
          reason: mode === "reuse_item" ? "recreate_link_preserve_source_item" : "explicit_detached_recreation",
          binding };
      }
      if (binding.state === "detached" || !target.intact) return { state: "detached", reason: "flow_target_removed", binding };
      if (hasRecoverableDeletion && binding.entityType === "node" && binding.state === "active"
        && target.intact && target.manuallyChanged
        && binding.snapshotId === graph.snapshotId && binding.indexedAt === graph.sourceIndexedAt) {
        // A survivor's manual title, position or membership is authoritative.
        // It can still be an immutable endpoint of a freshly restored link.
        return { state: "unchanged", reason: "manually_edited_live_node_preserved", binding };
      }
      if (binding.state === "blocked" || target.manuallyChanged) return { state: "blocked", reason: "manual_flow_edit_or_collision", binding };
      if (binding.state === "stale" || binding.snapshotId !== graph.snapshotId ||
        binding.indexedAt !== graph.sourceIndexedAt) return { state: "stale", reason: "source_snapshot_changed", binding };
      if (binding.state === "evidence_changed" ||
        binding.graphEvidenceFingerprint !== graph.evidenceFingerprint ||
        binding.selectionFingerprint !== graph.selectionFingerprint) {
        return { state: "evidence_changed", reason: "source_evidence_or_selection_changed", binding };
      }
      return { state: "unchanged", binding };
    };
    for (const node of graph.nodes) {
      const state = classify(node.id);
      // Stable source binding IDs cannot take over a different semantic identity.
      if (state.binding && (state.binding.entityType !== "node" || state.binding.identityKey !== node.identityKey)) {
        state.state = "blocked";
        state.reason = "semantic_identity_collision";
      }
      counts[state.state]++;
      nodes.push({ bindingId: node.id, sourceId: node.sourceId, state: state.state,
        title: node.title, pathPrefix: node.pathPrefix,
        ...(node.fileCount !== undefined ? { fileCount: node.fileCount } : {}),
        ...(node.symbolCount !== undefined ? { symbolCount: node.symbolCount } : {}),
        ...(state.reason ? { reason: state.reason } : {}),
        ...(occupiedTarget(state.binding) ? { targetId: occupiedTarget(state.binding) } : {}) });
    }
    const nodeState = new Map(nodes.map((node) => [node.bindingId, node.state]));
    for (const relation of graph.relations) {
      const state = classify(relation.id);
      if (state.binding && (state.binding.entityType !== "relation" || state.binding.fromBindingId !== relation.from ||
        state.binding.toBindingId !== relation.to || state.binding.relationKind !== relation.kind)) {
        state.state = "blocked";
        state.reason = "relation_identity_collision";
      }
      if (!nodesById.has(relation.from) || !nodesById.has(relation.to)) {
        state.state = "blocked";
        state.reason = !nodesById.has(relation.from) ? "from_node_unselected" : "to_node_unselected";
      } else if (!["create", "recreate", "unchanged"].includes(nodeState.get(relation.from) ?? "")) {
        state.state = "blocked";
        state.reason = "from_node_unavailable";
      } else if (!["create", "recreate", "unchanged"].includes(nodeState.get(relation.to) ?? "")) {
        state.state = "blocked";
        state.reason = "to_node_unavailable";
      }
      counts[state.state]++;
      relations.push({ bindingId: relation.id, sourceId: relation.sourceId, state: state.state,
        fromBindingId: relation.from, toBindingId: relation.to, relationKind: relation.kind,
        fromPathPrefix: relation.fromPathPrefix, toPathPrefix: relation.toPathPrefix,
        rawRelationIds: relation.rawRelationIds, evidenceCount: relation.sourceRelationCount,
        evidenceTruncated: relation.evidenceTruncated,
        // Preview exposes only project-local locations and bounded identities.
        // Provider labels/provenance can contain raw output or private details.
        evidenceSample: relation.evidence.map((sample) => ({
          rawRelationId: sample.rawRelationId,
          fromRawNodeId: sample.fromRawNodeId,
          toRawNodeId: sample.toRawNodeId,
          confidence: sample.confidence,
          ...(sample.fromSymbolName ? { fromSymbolName: sample.fromSymbolName } : {}),
          ...(sample.toSymbolName ? { toSymbolName: sample.toSymbolName } : {}),
          ...(sample.fromSymbolPath ? { fromSymbolPath: sample.fromSymbolPath } : {}),
          ...(sample.toSymbolPath ? { toSymbolPath: sample.toSymbolPath } : {}),
          ...(sample.sourceLocation ? { sourceLocation: sample.sourceLocation } : {}),
        })),
        ...(state.reason ? { reason: state.reason } : {}),
        ...(occupiedTarget(state.binding) ? { targetId: occupiedTarget(state.binding) } : {}) });
    }
    const warnings: string[] = [];
    if (graph.relations.length === 0) warnings.push(
      "No selected raw-evidence-backed relations: " + (graph.diagnostics.noSelectedRelationsReason ?? "no_eligible_edges"));
    if (graph.selection.omittedEligibleRelationCount) warnings.push(
      graph.selection.omittedEligibleRelationCount + " lower-evidence eligible relations omitted by selection or the 24-edge cap");
    if (graph.diagnostics.evidenceSamplesTruncated) warnings.push("Raw evidence samples truncated; full count retained");
    if (graph.selection.subsystemPage.truncated) warnings.push("Subsystem page is truncated; never sync entire project implicitly");
    if (counts.detached || counts.blocked || counts.stale || counts.evidence_changed)
      warnings.push("Review protected bindings; apply refuses unresolved conflicts");
    if (counts.recreate) warnings.push(
      "Explicit recreation replaces fully deleted Source Structure targets; intact source items may be reused for missing links without changing their contents");
    for (const node of nodes) if (!relations.some((r) => r.fromBindingId === node.bindingId || r.toBindingId === node.bindingId))
      warnings.push("Isolated selected source node: " + node.bindingId);
    const plan = this.planPlacement(graph.projectId, selectionKey, options,
      nodes.filter(node => node.state === "create" || node.state === "recreate").length);
    const placement = {
      mode: plan.mode,
      estimatedFirstNode: plan.coordinates[0] ?? { x: 0, y: 0 },
      existingPlacedNodes: plan.existingPlacedNodes,
      existingFlowGroups: plan.existingFlowGroups,
      proposedGroupId: plan.group?.id ?? null,
      newNodesUnplaced: nodes.filter((node) => node.state === "create" || node.state === "recreate").length,
      overlapRisk: "unknown_until_flow_layout" as const,
    };
    if (placement.newNodesUnplaced) warnings.push(
      "New cards will use the specified placement/continuation, with estimated dimensions rather than browser measurement.");
    // Even a valid marker is not permission to claim an unbound manual target.
    return { projectId: graph.projectId, snapshotId: graph.snapshotId,
      sourceIndexedAt: graph.sourceIndexedAt, selectionFingerprint: graph.selectionFingerprint,
      evidenceFingerprint: graph.evidenceFingerprint, selectionKey,
      expectedSelectionRevision: previousSelection?.revision ?? null,
      selection: graph.selection, diagnostics: graph.diagnostics, nodes, relations, counts, warnings, placement,
      destructiveActions: 0 };
  }

  apply(
    input: SourceStructureApplyInput,
    trusted?: { graph: SourceStructureSyncGraph; assertCurrent: () => void },
  ): SourceStructureApplyOutcome {
    if (input.approved !== true || !input.actor?.id?.trim() || !input.actor.provider?.trim() ||
      !input.requestId?.trim() || !input.expectedSelectionFingerprint?.trim() ||
      !input.expectedSnapshotId?.trim() || !input.expectedSourceIndexedAt?.trim()) {
      deny("explicit_approval_required", "Apply requires actor, approval, request ID and exact preview pins");
    }
    if (input.selection.expectedSnapshotId !== input.expectedSnapshotId ||
      input.selection.expectedSourceIndexedAt !== input.expectedSourceIndexedAt) {
      deny("snapshot_pin_mismatch", "Apply pins must match the selected page pins");
    }
    const legacyInput = { projectId: input.projectId, selectionKey: input.selectionKey,
      selection: input.selection, snapshotId: input.expectedSnapshotId,
      indexedAt: input.expectedSourceIndexedAt, fingerprint: input.expectedSelectionFingerprint,
      revision: input.expectedSelectionRevision, actor: input.actor };
    const mutation: MutationRequest = {
      operation: "source-structure.flow-sync.apply", requestId: input.requestId,
      actorId: input.actor.id, createdAt: this.now(),
      fingerprint: fingerprint({ ...legacyInput, relationLabels: input.relationLabels ?? {},
        placement: input.placement ?? {}, recreateDetached: input.recreateDetached === true }),
    };
    if (trusted && (trusted.graph.projectId !== input.projectId
      || trusted.graph.snapshotId !== input.expectedSnapshotId
      || trusted.graph.sourceIndexedAt !== input.expectedSourceIndexedAt)) {
      deny("preview_stale", "Trusted apply graph does not match the approved source");
    }
    // Legacy mode re-derives from the trusted source inside this transaction.
    // P2 mode uses a trusted child projection and verifies its persisted-source
    // revision before and after writes, alongside the existing Flow CAS.
    let enteredApply = false;
    const execute = () => this.repository.runIdempotentMutation(mutation, () => {
      enteredApply = true;
      trusted?.assertCurrent();
      const graph = trusted?.graph ?? this.derive(input.projectId, input.selection);
      if (graph.snapshotId !== input.expectedSnapshotId ||
        graph.sourceIndexedAt !== input.expectedSourceIndexedAt ||
        graph.selectionFingerprint !== input.expectedSelectionFingerprint) {
        deny("preview_stale", "Current trusted source no longer matches approved preview");
      }
      const preview = this.previewGraph(graph, input.selectionKey, input.placement,
        input.recreateDetached === true);
      if (preview.expectedSelectionRevision !== input.expectedSelectionRevision)
        deny("selection_revision_conflict", "Selected Flow binding changed since preview");
      const conflicts = preview.nodes.concat(preview.relations).filter((entry) =>
        entry.state !== "create" && entry.state !== "unchanged" && entry.state !== "recreate");
      if (conflicts.length) deny("protected_binding_conflict", "Stale, detached or manually edited bindings require separate review");
      const timestamp = this.now();
      const nodeMap = new Map<string, string>();
      const writes: SourceStructureWrite[] = [];
      const nodeIds: string[] = [], itemIds: string[] = [], linkIds: string[] = [];
      const plan = this.planPlacement(graph.projectId, input.selectionKey, input.placement ?? {},
        preview.nodes.filter(node => node.state === "create" || node.state === "recreate").length);
      const createdGroup = plan.groupSpec ? {
        id: this.newId(), projectId: graph.projectId, ...plan.groupSpec,
        goal: "", collapsed: false, createdBy: input.actor.id,
        createdAt: timestamp, updatedAt: timestamp, revision: 1,
      } : undefined;
      if (createdGroup) this.repository.createFlowWorkGroup(createdGroup);
      const groupId = plan.group?.id ?? createdGroup?.id;
      const placedNodes: { nodeId: string; x: number; y: number }[] = [];
      for (const entry of preview.nodes) {
        if (entry.state === "unchanged") {
          if (!entry.targetId) deny("missing_owned_target", "Existing node binding is missing target");
          nodeMap.set(entry.bindingId, entry.targetId);
          continue;
        }
        const sourceNode = graph.nodes.find((n) => n.id === entry.bindingId)!;
        const id = this.newId();
        const node: InvestigationNode = {
          id, projectId: graph.projectId, title: sourceNode.title,
          description: "Source Structure " + sourceNode.sourceType + " (" + sourceNode.pathPrefix + ")",
          kind: "source-structure/" + sourceNode.sourceType,
          createdAt: timestamp, updatedAt: timestamp, revision: 1,
        };
        this.repository.createInvestigationNode(node);
        const { x, y } = plan.coordinates[placedNodes.length]!;
        this.repository.upsertBoardPosition({
          projectId: graph.projectId, entityType: "investigation_node", entityId: id,
          x, y, updatedBy: input.actor.id, updatedAt: timestamp,
        });
        if (groupId) this.repository.setFlowWorkGroupMembership({
          projectId: graph.projectId, groupId, entityType: "investigation_node",
          entityId: id, createdBy: input.actor.id, createdAt: timestamp,
        });
        placedNodes.push({ nodeId: id, x, y });
        nodeMap.set(entry.bindingId, id);
        nodeIds.push(id);
        writes.push({ bindingId: entry.bindingId, target: { investigationNodeId: id },
          expectedRevision: entry.state === "recreate"
            ? this.repository.sourceStructureBindings.getBinding(graph.projectId, entry.bindingId)!.revision : null,
          ...(entry.state === "recreate" ? { recreateDetached: true as const } : {}) });
      }
      for (const entry of preview.relations) {
        if (entry.state !== "create" && entry.state !== "recreate") continue;
        const sourceRel = graph.relations.find((r) => r.id === entry.bindingId)!;
        const from = nodeMap.get(sourceRel.from), to = nodeMap.get(sourceRel.to);
        if (!from || !to) deny("relation_endpoint_missing", "An unselected or detached endpoint cannot be linked");
        const previous = entry.state === "recreate"
          ? this.repository.sourceStructureBindings.getBinding(graph.projectId, entry.bindingId)
          : undefined;
        const retainedItemId = previous && this.repository.sourceStructureBindings
          .detachedRecreationMode(previous) === "reuse_item"
          ? previous.target.investigationItemId : undefined;
        const id = retainedItemId ?? this.newId(), linkId = this.newId();
        const count = sourceRel.sourceRelationCount.toLocaleString("en-US");
        const label = input.relationLabels?.[sourceRel.kind] ?? sourceRel.kind;
        const samples = sourceRel.evidence.slice(0, 3).map((sample) => {
          const fromName = sample.fromSymbolName ?? sample.fromRawNodeId;
          const toName = sample.toSymbolName ?? sample.toRawNodeId;
          const where = sample.sourceLocation
            ? ` (${sample.sourceLocation.path}:${sample.sourceLocation.startLine ?? "?"})`
            : "";
          return `${fromName} → ${toName}${where}`;
        });
        if (!retainedItemId) {
          const item: InvestigationItem = {
            id, nodeId: from, title: label + " → " + graph.nodes.find((n) => n.id === sourceRel.to)!.title + " (" + count + ")",
            description: "Source Structure " + sourceRel.kind + "; evidence count: " + count
              + (samples.length ? "\nRepresentative calls:\n" + samples.join("\n") : ""),
            sortOrder: this.repository.listInvestigationNodeItems(from).length,
            createdAt: timestamp, updatedAt: timestamp, revision: 1,
          };
          this.repository.createInvestigationItem(item);
          itemIds.push(id);
        }
        const link: InvestigationItemLink = {
          id: linkId, projectId: graph.projectId, fromItemId: id, toNodeId: to,
          label: label + " (" + count + ")", kind: "source-structure/" + sourceRel.kind,
          createdBy: input.actor.id, createdAt: timestamp,
        };
        this.repository.createInvestigationItemLink(link);
        linkIds.push(linkId);
        writes.push({ bindingId: entry.bindingId,
          target: { investigationItemId: id, investigationItemLinkId: linkId },
          expectedRevision: entry.state === "recreate"
            ? this.repository.sourceStructureBindings.getBinding(graph.projectId, entry.bindingId)!.revision : null,
          ...(entry.state === "recreate" ? { recreateDetached: true as const } : {}) });
      }
      if (writes.length) this.repository.sourceStructureBindings.record({
        graph, selectionKey: input.selectionKey, expectedSelectionRevision: input.expectedSelectionRevision,
        currentSnapshotId: graph.snapshotId, currentIndexedAt: graph.sourceIndexedAt,
        requestId: input.requestId, actor: input.actor, recordedAt: timestamp, writes,
        recreateDetached: input.recreateDetached === true,
      });
      // If a background atomic snapshot replacement crossed this transaction,
      // throw before SQLite commit so none of the Flow writes survive.
      trusted?.assertCurrent();
      return { preview, createdNodes: nodeIds.length, createdRelationItems: itemIds.length,
        createdRelationLinks: linkIds.length, nodeIds, itemIds, linkIds,
        placement: { mode: plan.mode, ...(groupId ? { groupId } : {}), placedNodes }, replayed: false };
    });
    try {
      const execution = execute();
      return { ...execution.value, replayed: execution.replayed };
    } catch (error) {
      // An exact old completed operation can be replayed; never retry writes
      // or weaken the current fingerprint for any new operation.
      if (enteredApply || !(error instanceof MutationRequestConflictError)
        || error.requestId !== input.requestId || !isEmptyDefault(input.relationLabels)
        || !isEmptyDefault(input.placement)
        || (input.recreateDetached !== undefined && input.recreateDetached !== false)) throw error;
      let legacy;
      try {
        legacy = this.repository.readMutationReplay<Omit<SourceStructureLegacyApplyReplay, "replayed">>({
          ...mutation, fingerprint: fingerprint(legacyInput),
        });
      } catch (readError) {
        if (readError instanceof MutationRequestConflictError && readError.requestId === input.requestId)
          throw error;
        throw readError;
      }
      if (!legacy) throw error;
      return { ...legacy.value, replayed: true };
    }
  }
}
function occupiedTarget(binding?: SourceStructureBinding): string | undefined {
  return binding ? occupied(binding) : undefined;
}
