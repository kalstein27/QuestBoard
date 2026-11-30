import { createHash } from "node:crypto";
import type { BoardEntityType } from "../core/domain.js";
import type { InvestigationGraphSnapshot } from "./quest-board-service.js";

/** Scene coordinates are CSS pixels in the unscaled Flow canvas. */
export type FlowLayoutEntityType = BoardEntityType | "flow_work_group";
export interface FlowLayoutChange {
  entityType: FlowLayoutEntityType;
  entityId: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  expectedRevision?: number;
}
export interface FlowLayoutElement {
  entityType: FlowLayoutEntityType;
  entityId: string;
  title: string;
  descriptionPreview?: string;
  goal?: string;
  goalPreview?: string;
  canvasHeader?: {
    label: string;
    indicator: string | null;
    action: "select_group";
    goalInline: false;
    position: "collision_avoiding";
  };
  status?: string;
  priority?: string;
  memberTaskCount?: number;
  memberTasks?: Array<{ id: string; title: string; status: string }>;
  x: number;
  y: number;
  width: number;
  height: number;
  sizeSource: "persisted" | "estimated";
  positionSource: "persisted" | "estimated";
  groupId?: string;
  parentGroupId?: string;
  revision?: number;
  collapsed?: boolean;
  itemCount?: number;
  previewItems?: Array<{ id: string; title: string }>;
}
export interface FlowLayoutConnection {
  fromNodeId: string;
  fromItemId: string;
  toNodeId: string;
  label: string;
  kind: string;
}
export interface FlowLayoutScene {
  projectId: string;
  digest: string;
  graphMode: boolean;
  elements: FlowLayoutElement[];
  connections: FlowLayoutConnection[];
  overlaps: Array<{ firstId: string; secondId: string }>;
  bounds: { x: number; y: number; width: number; height: number };
}

const label = (text: string, max = 160) => Array.from(text).slice(0, max).join("");
const lines = (text: string, chars = 42) =>
  Math.max(1, Math.ceil(Array.from(text).length / chars));

export function flowLayoutDigest(graph: InvestigationGraphSnapshot): string {
  // Include membership and topology, so rearranging from a stale map cannot
  // silently overwrite a collaborator's newer semantic or spatial edits.
  const state = {
    groups: graph.flowWorkGroups.map(g => [g.id, g.revision, g.parentGroupId, g.x, g.y, g.width, g.height, g.collapsed])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    positions: graph.positions.map(p => [p.entityType, p.entityId, p.x, p.y])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    nodes: graph.nodes.map(n => [n.id, n.title, n.revision])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    tasks: graph.tasks.map(t => [t.id, t.title, t.revision])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    artifacts: graph.artifacts.map(a => [a.id, a.title])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    memberships: graph.flowWorkGroupMemberships.map(m => [m.groupId, m.entityType, m.entityId])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    links: graph.itemLinks.map(l => [l.id, l.fromItemId, l.toNodeId])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    items: graph.items.map(i => [i.id, i.nodeId, i.title, i.sortOrder])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

export function flowLayoutScene(
  projectId: string, graph: InvestigationGraphSnapshot, viewportWidth = 1440,
): FlowLayoutScene {
  const graphMode = graph.nodes.length > 0;
  const positions = new Map(graph.positions.map(p => [p.entityType + ":" + p.entityId, p]));
  const members = new Map(graph.flowWorkGroupMemberships.map(m => [m.entityType + ":" + m.entityId, m.groupId]));
  const tasksById = new Map(graph.tasks.map(t => [t.id, t]));
  const itemsByNode = new Map<string, typeof graph.items>();
  for (const item of graph.items) {
    const nodeItems = itemsByNode.get(item.nodeId) ?? [];
    nodeItems.push(item);
    itemsByNode.set(item.nodeId, nodeItems);
  }
  const tasksByGroup = new Map<string, string[]>();
  for (const member of graph.flowWorkGroupMemberships) {
    if (member.entityType !== "task") continue;
    const taskIds = tasksByGroup.get(member.groupId) ?? [];
    taskIds.push(member.entityId);
    tasksByGroup.set(member.groupId, taskIds);
  }
  const elements: FlowLayoutElement[] = graph.flowWorkGroups.map(g => ({
    entityType: "flow_work_group", entityId: g.id, title: label(g.title),
    goal: g.goal,
    goalPreview: label(g.goal, 240),
    canvasHeader: {
      label: label(g.title), indicator: g.goal ? "Goal" : null,
      action: "select_group", goalInline: false, position: "collision_avoiding",
    },
    memberTaskCount: (tasksByGroup.get(g.id) ?? []).length,
    memberTasks: (tasksByGroup.get(g.id) ?? []).slice(0, 20).flatMap(id => {
      const task = tasksById.get(id);
      return task ? [{ id: task.id, title: label(task.title), status: task.status }] : [];
    }),
    x: g.x, y: g.y, width: g.width, height: g.collapsed ? 56 : g.height,
    sizeSource: "persisted", positionSource: "persisted",
    revision: g.revision, collapsed: g.collapsed,
    ...(g.parentGroupId ? { parentGroupId: g.parentGroupId } : {}),
  }));
  const cards = graphMode
    ? graph.nodes.map(n => {
        const items = [...(itemsByNode.get(n.id) ?? [])]
          .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
        const visible = items.slice(0, 4);
        const itemHeight = visible.reduce((sum, item) =>
          sum + 18 + Math.min(4, lines(item.title, 46)) * 14, 0);
        return {
          entityType: "investigation_node" as const, entityId: n.id,
          title: label(n.title), descriptionPreview: label(n.description, 240), width: 330,
          height: 70 + Math.min(3, lines(n.title, 40)) * 16 +
            itemHeight + (items.length > 4 ? 28 : 0),
          itemCount: items.length,
          previewItems: visible.map(i => ({ id: i.id, title: label(i.title) })),
        };
      })
    : [
        ...graph.tasks.map(t => ({ entityType: "task" as const, entityId: t.id,
          title: label(t.title), status: t.status, priority: t.priority, width: 230, height: 83 })),
        ...graph.artifacts.map(a => ({ entityType: "artifact" as const, entityId: a.id,
          title: label(a.title), width: 230, height: 83 })),
      ];
  const columns = Math.max(1, Math.min(4,
    Math.floor((Math.max(330, viewportWidth - 80) + 30) / 360)));
  const bottoms = Array(columns).fill(90) as number[];
  for (const card of cards) {
    const key = card.entityType + ":" + card.entityId;
    const saved = positions.get(key);
    let x: number, y: number;
    if (saved) {
      x = saved.x; y = saved.y;
    } else {
      let col = 0;
      for (let i = 1; i < columns; i++) {
        if (bottoms[i]! < bottoms[col]!) col = i;
      }
      x = 40 + col * 360;
      y = bottoms[col]!;
    }
    for (let col = 0; col < columns; col++) {
      const colX = 40 + col * 360;
      if (x < colX + 330 && x + card.width > colX) {
        bottoms[col] = Math.max(bottoms[col]!, y + card.height + 28);
      }
    }
    const groupId = members.get(key);
    elements.push({
      ...card, x, y, sizeSource: "estimated",
      positionSource: saved ? "persisted" : "estimated",
      ...(groupId ? { groupId } : {}),
    });
  }
  const itemNodes = new Map(graph.items.map(i => [i.id, i.nodeId]));
  const connections: FlowLayoutConnection[] = graph.itemLinks.flatMap(l => {
    const fromNodeId = itemNodes.get(l.fromItemId);
    return fromNodeId ? [{ fromNodeId, fromItemId: l.fromItemId, toNodeId: l.toNodeId,
      label: label(l.label), kind: label(l.kind) }] : [];
  });
  // Only card/card collisions count. A card inside its Work Group is intentional.
  const spatialCards = elements.filter(e => e.entityType !== "flow_work_group");
  const overlaps: FlowLayoutScene["overlaps"] = [];
  for (let i = 0; i < spatialCards.length && i < 500; i++) {
    const a = spatialCards[i]!;
    for (let j = i + 1; j < spatialCards.length && j < 500; j++) {
      const b = spatialCards[j]!;
      if (a.x < b.x + b.width && a.x + a.width > b.x &&
          a.y < b.y + b.height && a.y + a.height > b.y) {
        overlaps.push({ firstId: a.entityId, secondId: b.entityId });
      }
    }
  }
  const minX = Math.min(0, ...elements.map(e => e.x));
  const minY = Math.min(0, ...elements.map(e => e.y));
  const maxX = Math.max(viewportWidth, ...elements.map(e => e.x + e.width));
  const maxY = Math.max(1000, ...elements.map(e => e.y + e.height));
  return {
    projectId, digest: flowLayoutDigest(graph), graphMode, elements, connections, overlaps,
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
  };
}

export interface FlowArrangeOptions {
  mode: "grid" | "flow";
  groupId?: string;
  columns?: number;
  resizeGroup?: boolean;
}

export function planFlowArrangement(
  scene: FlowLayoutScene, options: FlowArrangeOptions,
): { changes: FlowLayoutChange[]; warnings: string[] } {
  const group = options.groupId
    ? scene.elements.find(e => e.entityType === "flow_work_group" && e.entityId === options.groupId)
    : undefined;
  if (options.groupId && !group) throw new TypeError("Flow group was not found in this project");
  if (group?.collapsed) throw new TypeError("Expand the collapsed Flow group before arranging its cards");
  const cards = scene.elements.filter(e =>
    e.entityType !== "flow_work_group" && (!group || e.groupId === group.entityId));
  if (!cards.length) return { changes: [], warnings: [] };
  if (cards.length > 100) throw new TypeError("Arrange at most 100 cards at once; use groupId to scope the layout");
  const gapX = 32, gapY = 28;
  const stepX = Math.max(...cards.map(c => c.width)) + gapX;
  const originX = group ? group.x + 20 : 40;
  const originY = group ? group.y + 76 : 90;
  const result = new Map<string, { x: number; y: number }>();
  const sorted = [...cards].sort((a, b) => a.y - b.y || a.x - b.x ||
    a.title.localeCompare(b.title) || a.entityId.localeCompare(b.entityId));

  if (options.mode === "flow" && scene.graphMode) {
    const ids = new Set(cards.map(c => c.entityId));
    const incoming = new Map(cards.map(c => [c.entityId, 0]));
    const targets = new Map(cards.map(c => [c.entityId, new Set<string>()]));
    for (const edge of scene.connections) {
      if (!ids.has(edge.fromNodeId) || !ids.has(edge.toNodeId) ||
          edge.fromNodeId === edge.toNodeId) continue;
      const list = targets.get(edge.fromNodeId)!;
      if (!list.has(edge.toNodeId)) {
        list.add(edge.toNodeId);
        incoming.set(edge.toNodeId, incoming.get(edge.toNodeId)! + 1);
      }
    }
    const levels = new Map<string, number>();
    const queue = sorted.filter(c => incoming.get(c.entityId) === 0).map(c => c.entityId);
    for (const id of queue) levels.set(id, 0);
    while (queue.length) {
      const id = queue.shift()!;
      for (const next of targets.get(id) ?? []) {
        levels.set(next, Math.max(levels.get(next) ?? 0, (levels.get(id) ?? 0) + 1));
        incoming.set(next, incoming.get(next)! - 1);
        if (incoming.get(next) === 0) queue.push(next);
      }
    }
    // Cycles are not invented as an ordered DAG. Put unresolved nodes in a
    // separate column and keep their deterministic relative order.
    const cycleLevel = levels.size ? Math.max(...levels.values()) + 1 : 0;
    const bottoms = new Map<number, number>();
    for (const card of sorted.sort((a, b) =>
      (levels.get(a.entityId) ?? cycleLevel) - (levels.get(b.entityId) ?? cycleLevel) ||
      a.y - b.y || a.entityId.localeCompare(b.entityId))) {
      const col = levels.get(card.entityId) ?? cycleLevel;
      const y = bottoms.get(col) ?? originY;
      result.set(card.entityId, { x: originX + col * stepX, y });
      bottoms.set(col, y + card.height + gapY);
    }
  } else {
    const defaultColumns = group
      ? Math.max(1, Math.floor((group.width - 32 + gapX) / stepX))
      : Math.max(1, Math.min(4, Math.floor((scene.bounds.width - 80 + gapX) / stepX)));
    const count = options.columns ?? defaultColumns;
    if (!Number.isInteger(count) || count < 1 || count > 8) throw new TypeError("columns must be between 1 and 8");
    const bottoms = Array(count).fill(originY) as number[];
    for (const card of sorted) {
      let col = 0;
      for (let i = 1; i < count; i++) if (bottoms[i]! < bottoms[col]!) col = i;
      const y = bottoms[col]!;
      result.set(card.entityId, { x: originX + col * stepX, y });
      bottoms[col] = y + card.height + gapY;
    }
  }
  const changes: FlowLayoutChange[] = cards.flatMap(card => {
    const next = result.get(card.entityId)!;
    return next.x === card.x && next.y === card.y ? [] :
      [{ entityType: card.entityType as BoardEntityType, entityId: card.entityId, ...next }];
  });
  const warnings: string[] = [];
  if (group) {
    const maxRight = Math.max(...cards.map(c => result.get(c.entityId)!.x + c.width));
    const maxBottom = Math.max(...cards.map(c => result.get(c.entityId)!.y + c.height));
    const newWidth = Math.max(group.width, Math.ceil(maxRight - group.x + 20));
    const newHeight = Math.max(group.height, Math.ceil(maxBottom - group.y + 20));
    if (newWidth > group.width || newHeight > group.height) {
      if (options.resizeGroup) changes.push({
        entityType: "flow_work_group", entityId: group.entityId,
        x: group.x, y: group.y, width: newWidth, height: newHeight,
        ...(group.revision === undefined ? {} : { expectedRevision: group.revision }),
      });
      else warnings.push("Cards exceed the group bounds; set resizeGroup=true to expand the group.");
    }
  }
  if (scene.overlaps.length) warnings.push("Existing card overlaps detected; review the preview before applying.");
  return { changes, warnings };
}