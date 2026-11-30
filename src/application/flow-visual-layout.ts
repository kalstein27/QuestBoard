import { createHash } from "node:crypto";
import type { BoardEntityType } from "../core/domain.js";
import type { FlowWorkGroup } from "../core/domain.js";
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
  overlaps: FlowLayoutOverlap[];
  bounds: { x: number; y: number; width: number; height: number };
}

export interface FlowLayoutOverlap {
  firstId: string;
  secondId: string;
  kind: "card_card" | "group_group" | "card_group" | "card_outside_group" | "group_outside_parent";
}

type Rect = { x: number; y: number; width: number; height: number };
const intersects = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && a.x + a.width > b.x &&
  a.y < b.y + b.height && a.y + a.height > b.y;
const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x && inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

/** Normal parent/child containment is intentional; sibling and unrelated overlap is not. */
export function detectFlowLayoutOverlaps(elements: FlowLayoutElement[]): FlowLayoutOverlap[] {
  const groups = elements.filter(e => e.entityType === "flow_work_group");
  const cards = elements.filter(e => e.entityType !== "flow_work_group");
  const byId = new Map(groups.map(g => [g.entityId, g]));
  const isAncestor = (ancestorId: string, childId?: string): boolean => {
    const visited = new Set<string>();
    let current = childId;
    while (current && !visited.has(current)) {
      if (current === ancestorId) return true;
      visited.add(current);
      current = byId.get(current)?.parentGroupId;
    }
    return false;
  };
  const overlaps: FlowLayoutOverlap[] = [];
  const add = (firstId: string, secondId: string, kind: FlowLayoutOverlap["kind"]) =>
    overlaps.push({ firstId, secondId, kind });
  for (let i = 0; i < cards.length && i < 500; i++) {
    for (let j = i + 1; j < cards.length && j < 500; j++) {
      if (intersects(cards[i]!, cards[j]!)) add(cards[i]!.entityId, cards[j]!.entityId, "card_card");
    }
  }
  for (let i = 0; i < groups.length && i < 500; i++) {
    const group = groups[i]!;
    if (group.parentGroupId) {
      const parent = byId.get(group.parentGroupId);
      if (parent && !contains(parent, group)) add(group.entityId, parent.entityId, "group_outside_parent");
    }
    for (let j = i + 1; j < groups.length && j < 500; j++) {
      const other = groups[j]!;
      if (!isAncestor(group.entityId, other.entityId) &&
          !isAncestor(other.entityId, group.entityId) && intersects(group, other)) {
        add(group.entityId, other.entityId, "group_group");
      }
    }
  }
  for (const card of cards.slice(0, 500)) {
    for (const group of groups.slice(0, 500)) {
      if (card.groupId && isAncestor(group.entityId, card.groupId)) {
        if (card.groupId === group.entityId && !contains(group, card)) {
          add(card.entityId, group.entityId, "card_outside_group");
        }
      } else if (intersects(card, group)) {
        add(card.entityId, group.entityId, "card_group");
      }
    }
  }
  return overlaps;
}

/** Omitted coordinates select a vacant slot. Explicit caller coordinates remain untouched. */
export function findVacantFlowGroupPosition(
  groups: FlowWorkGroup[], width: number, height: number, parentGroupId?: string,
  occupiedCards: Rect[] = [],
): { x: number; y: number } {
  const parent = parentGroupId ? groups.find(g => g.id === parentGroupId) : undefined;
  const siblings = groups.filter(g => (g.parentGroupId ?? undefined) === parentGroupId);
  const obstacles: Rect[] = [...siblings, ...occupiedCards];
  const startX = parent ? parent.x + 20 : 60;
  const startY = parent ? parent.y + 76 : 70;
  const stepX = width + 32, stepY = height + 32;
  const columns = parent ? Math.max(1, Math.floor((parent.width - 40 + 32) / stepX)) : 4;
  for (let index = 0; index < 4096; index++) {
    const x = startX + (index % columns) * stepX;
    const y = startY + Math.floor(index / columns) * stepY;
    const candidate = { x, y, width, height };
    if (!obstacles.some(other => intersects(candidate, other))) return { x, y };
  }
  throw new TypeError("Unable to find a free Flow group position");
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
          // Conservative browser-free footprint. The actual DOM may grow with
          // linked Tasks/badges; image/DOM readings must report measured sizes.
          height: Math.max(140, 110 + Math.min(3, lines(n.title, 40)) * 16 +
            itemHeight + (items.length > 4 ? 28 : 0)),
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
  const overlaps = detectFlowLayoutOverlaps(elements);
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
  const elements = scene.elements.map(element => ({ ...element }));
  const groups = elements.filter(e => e.entityType === "flow_work_group");
  const cards = elements.filter(e => e.entityType !== "flow_work_group");
  const groupById = new Map(groups.map(group => [group.entityId, group]));
  const cardsById = new Map(cards.map(card => [card.entityId, card]));
  const selected = options.groupId ? groupById.get(options.groupId) : undefined;
  if (options.groupId && !selected) throw new TypeError("Flow group was not found in this project");
  if (selected?.collapsed) throw new TypeError("Expand the collapsed Flow group before arranging its cards");
  if (options.columns !== undefined &&
      (!Number.isInteger(options.columns) || options.columns < 1 || options.columns > 8)) {
    throw new TypeError("columns must be between 1 and 8");
  }
  const resize = options.resizeGroup !== false;
  const warnings: string[] = [];
  const original = new Map(scene.elements.map(e => [e.entityType + ":" + e.entityId, e]));
  const childGroups = (parent?: FlowLayoutElement) =>
    groups.filter(g => g.parentGroupId === parent?.entityId && (parent || !g.parentGroupId));
  const directCards = (parent?: FlowLayoutElement) =>
    cards.filter(c => parent ? c.groupId === parent.entityId : !c.groupId);
  const depth = (group: FlowLayoutElement): number => {
    let level = 0, current = group.parentGroupId;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      visited.add(current);
      level++;
      current = groupById.get(current)?.parentGroupId;
    }
    return level;
  };
  const order = (a: FlowLayoutElement, b: FlowLayoutElement) =>
    a.y - b.y || a.x - b.x || a.title.localeCompare(b.title) || a.entityId.localeCompare(b.entityId);
  const shiftGroup = (group: FlowLayoutElement, dx: number, dy: number): void => {
    group.x += dx; group.y += dy;
    for (const card of directCards(group)) { card.x += dx; card.y += dy; }
    for (const child of childGroups(group)) shiftGroup(child, dx, dy);
  };
  const move = (element: FlowLayoutElement, x: number, y: number) => {
    const dx = x - element.x, dy = y - element.y;
    if (element.entityType === "flow_work_group") shiftGroup(element, dx, dy);
    else { element.x = x; element.y = y; }
  };
  const growToChildren = (group: FlowLayoutElement): void => {
    if (group.collapsed) return;
    const children = [...childGroups(group), ...directCards(group)];
    if (!children.length) return;
    const right = Math.max(...children.map(e => e.x + e.width));
    const bottom = Math.max(...children.map(e => e.y + e.height));
    const width = Math.max(group.width, Math.ceil(right - group.x + 20));
    const height = Math.max(group.height, Math.ceil(bottom - group.y + 20));
    if (width > group.width || height > group.height) {
      if (resize) { group.width = width; group.height = height; }
      else if (!warnings.includes("Cards or child groups exceed the group bounds; set resizeGroup=true.")) {
        warnings.push("Cards or child groups exceed the group bounds; set resizeGroup=true.");
      }
    }
  };
  const toDirectBlock = (cardId: string, parent?: FlowLayoutElement): string | null => {
    const card = cardsById.get(cardId);
    if (!card) return null;
    if (parent && card.groupId === parent.entityId) return card.entityId;
    if (!card.groupId) return parent ? null : card.entityId;
    let current = groupById.get(card.groupId);
    const visited = new Set<string>();
    while (current && !visited.has(current.entityId)) {
      visited.add(current.entityId);
      if (current.parentGroupId === parent?.entityId) return current.entityId;
      current = current.parentGroupId ? groupById.get(current.parentGroupId) : undefined;
    }
    return null;
  };
  const arrange = (parent?: FlowLayoutElement): void => {
    if (parent?.collapsed) return;
    const blocks = [...childGroups(parent), ...directCards(parent)].sort(order);
    if (!blocks.length) return;
    const startX = parent ? parent.x + 20 : 40;
    const startY = parent ? parent.y + 76 : 90;
    const gapX = 32, gapY = 28;
    const stepX = Math.max(...blocks.map(b => b.width)) + gapX;
    const columns = options.columns ?? (parent
      ? Math.max(1, Math.min(8, Math.floor((parent.width - 32 + gapX) / stepX)))
      : Math.max(1, Math.min(4, Math.floor((scene.bounds.width - 80 + gapX) / stepX))));
    const result = new Map<string, { x: number; y: number }>();

    if (options.mode === "flow" && scene.graphMode) {
      const ids = new Set(blocks.map(block => block.entityId));
      const incoming = new Map(blocks.map(block => [block.entityId, 0]));
      const targets = new Map(blocks.map(block => [block.entityId, new Set<string>()]));
      for (const edge of scene.connections) {
        const from = toDirectBlock(edge.fromNodeId, parent);
        const to = toDirectBlock(edge.toNodeId, parent);
        if (!from || !to || from === to || !ids.has(from) || !ids.has(to)) continue;
        if (!targets.get(from)!.has(to)) {
          targets.get(from)!.add(to);
          incoming.set(to, incoming.get(to)! + 1);
        }
      }
      const levels = new Map<string, number>();
      const queue = blocks.filter(b => incoming.get(b.entityId) === 0).map(b => b.entityId);
      for (const id of queue) levels.set(id, 0);
      while (queue.length) {
        const id = queue.shift()!;
        for (const next of targets.get(id) ?? []) {
          levels.set(next, Math.max(levels.get(next) ?? 0, (levels.get(id) ?? 0) + 1));
          incoming.set(next, incoming.get(next)! - 1);
          if (incoming.get(next) === 0) queue.push(next);
        }
      }
      const cycleLevel = levels.size ? Math.max(...levels.values()) + 1 : 0;
      const bottoms = new Map<number, number>();
      for (const block of [...blocks].sort((a, b) =>
        (levels.get(a.entityId) ?? cycleLevel) - (levels.get(b.entityId) ?? cycleLevel) || order(a, b))) {
        const col = levels.get(block.entityId) ?? cycleLevel;
        const y = bottoms.get(col) ?? startY;
        result.set(block.entityId, { x: startX + col * stepX, y });
        bottoms.set(col, y + block.height + gapY);
      }
    } else {
      const bottoms = Array(columns).fill(startY) as number[];
      for (const block of blocks) {
        let col = 0;
        for (let i = 1; i < columns; i++) if (bottoms[i]! < bottoms[col]!) col = i;
        result.set(block.entityId, { x: startX + col * stepX, y: bottoms[col]! });
        bottoms[col] = bottoms[col]! + block.height + gapY;
      }
    }
    for (const block of blocks) {
      const next = result.get(block.entityId)!;
      move(block, next.x, next.y);
    }
    if (parent) growToChildren(parent);
  };

  if (selected) arrange(selected);
  else {
    for (const group of [...groups].sort((a, b) => depth(b) - depth(a) || order(a, b))) {
      arrange(group);
    }
    arrange();
  }
  // A changed child may enlarge its parent, which may in turn touch a sibling.
  // Resolve from deepest parents outward, moving entire subtrees together.
  const protectedIds = new Set<string>();
  let current = selected;
  while (current && !protectedIds.has(current.entityId)) {
    protectedIds.add(current.entityId);
    current = current.parentGroupId ? groupById.get(current.parentGroupId) : undefined;
  }
  const parents: Array<FlowLayoutElement | undefined> = [
    ...[...groups].sort((a, b) => depth(b) - depth(a)), undefined,
  ];
  for (const parent of parents) {
    const siblings = childGroups(parent).sort((a, b) =>
      Number(protectedIds.has(b.entityId)) - Number(protectedIds.has(a.entityId)) || order(a, b));
    const placed: FlowLayoutElement[] = [];
    for (const sibling of siblings) {
      for (let tries = 0; tries < placed.length + 1; tries++) {
        const obstacle = placed.find(other => intersects(sibling, other));
        if (!obstacle) break;
        shiftGroup(sibling, Math.max(1, obstacle.x + obstacle.width + 32 - sibling.x), 0);
      }
      placed.push(sibling);
    }
    if (parent) growToChildren(parent);
  }
  const changes: FlowLayoutChange[] = elements.flatMap(element => {
    const prev = original.get(element.entityType + ":" + element.entityId)!;
    const moved = prev.x !== element.x || prev.y !== element.y;
    const resized = element.entityType === "flow_work_group" &&
      (prev.width !== element.width || prev.height !== element.height);
    if (!moved && !resized) return [];
    return [{
      entityType: element.entityType, entityId: element.entityId, x: element.x, y: element.y,
      ...(resized ? { width: element.width, height: element.height } : {}),
      ...(element.entityType === "flow_work_group" && element.revision !== undefined
        ? { expectedRevision: element.revision } : {}),
    }];
  });
  if (changes.length > 100) throw new TypeError("Arrange at most 100 elements at once; use groupId to scope the layout");
  const before = new Set(scene.overlaps.map(c => [c.kind, ...[c.firstId, c.secondId].sort()].join(":")));
  const after = detectFlowLayoutOverlaps(elements);
  const introduced = after.filter(c => !before.has([c.kind, ...[c.firstId, c.secondId].sort()].join(":")));
  if (introduced.length) warnings.push("Proposed layout introduces " + introduced.length +
    " overlap/boundary issue(s); review before applying.");
  if (after.length) warnings.push("Preview has " + after.length + " overlap/boundary issue(s).");
  return { changes, warnings };
}