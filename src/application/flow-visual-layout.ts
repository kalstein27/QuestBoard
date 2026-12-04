import { createHash } from "node:crypto";
import type { BoardEntityType } from "../core/domain.js";
import type { FlowWorkGroup } from "../core/domain.js";
import type { InvestigationGraphSnapshot } from "./quest-board-service.js";
import type { FlowDomGeometry } from "../adapters/mcp/flow-capture.js";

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
  sizeSource: "persisted" | "estimated" | "browser_dom";
  positionSource: "persisted" | "estimated" | "browser_dom";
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
  cleanupWarning?: FlowDomGeometry["cleanupWarning"];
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
  const orderedCards = [...cards].sort((a, b) => a.x - b.x);
  const orderedGroups = [...groups].sort((a, b) => a.x - b.x);
  for (let i = 0; i < orderedCards.length; i++) {
    const card = orderedCards[i]!;
    for (let j = i + 1; j < orderedCards.length && orderedCards[j]!.x < card.x + card.width; j++) {
      if (intersects(card, orderedCards[j]!)) add(card.entityId, orderedCards[j]!.entityId, "card_card");
    }
  }
  for (let i = 0; i < orderedGroups.length; i++) {
    const group = orderedGroups[i]!;
    if (group.parentGroupId) {
      const parent = byId.get(group.parentGroupId);
      if (parent && !contains(parent, group)) add(group.entityId, parent.entityId, "group_outside_parent");
    }
    for (let j = i + 1; j < orderedGroups.length && orderedGroups[j]!.x < group.x + group.width; j++) {
      const other = orderedGroups[j]!;
      if (!isAncestor(group.entityId, other.entityId) &&
          !isAncestor(other.entityId, group.entityId) && intersects(group, other)) {
        add(group.entityId, other.entityId, "group_group");
      }
    }
  }
  for (const card of cards) {
    for (const group of groups) {
      if (card.groupId && isAncestor(group.entityId, card.groupId)) {
        // An estimated height is not proof that a member extends beyond its
        // group. Report definite coordinate/width escapes, or use actual DOM
        // rectangles when available. Collapsed groups deliberately hide bounds.
        const definitelyOutside = card.x < group.x || card.y < group.y ||
          card.x + card.width > group.x + group.width ||
          card.y >= group.y + group.height;
        if (!group.collapsed && card.groupId === group.entityId &&
            (card.sizeSource === "browser_dom" ? !contains(group, card) : definitelyOutside)) {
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
// Approximate the bold title font and CSS normal whitespace / overflow-wrap.
// Hangul and CJK allow breaks between characters; Latin words wrap together
// unless too long for a line. Font fallback remains platform dependent.
function lines(text: string, width: number, fontSize: number): number {
  let count = 1, used = 0;
  for (const word of text.trim().split(/\s+/u)) {
    const tokens = word.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]|[^\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]+/gu) ?? [];
    let gap = used ? fontSize * .27 : 0;
    for (const token of tokens) {
      const widths = Array.from(token, c => fontSize * (
        /[\uac00-\ud7af]/u.test(c) ? .87 : /[\u3000-\u9fff\uff00-\uffef]/u.test(c) ? 1
          : c === "W" ? 1.02 : /[Mm@%]/u.test(c) ? .95 : /[Iil.,:;!|']/u.test(c) ? .30
          : /[0-9]/u.test(c) ? .66
          : /[frt]/u.test(c) ? .43 : /[A-Z]/u.test(c) ? .72 : .62));
      const wordWidth = widths.reduce((sum, n) => sum + n, 0);
      if (used && used + gap + wordWidth > width) { count++; used = 0; }
      else used += gap;
      gap = 0;
      for (const glyph of widths) {
        if (used + glyph > width) { count++; used = 0; }
        used += glyph;
      }
    }
  }
  return count;
}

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
    itemTasks: graph.itemTaskLinks.map(l => [l.itemId, l.taskId])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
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
  const outgoingCounts = new Map<string, number>();
  const taskLinkCounts = new Map<string, number>();
  for (const link of graph.itemLinks) outgoingCounts.set(link.fromItemId, (outgoingCounts.get(link.fromItemId) ?? 0) + 1);
  for (const link of graph.itemTaskLinks) if (tasksById.has(link.taskId))
    taskLinkCounts.set(link.itemId, (taskLinkCounts.get(link.itemId) ?? 0) + 1);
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
        const itemHeight = visible.reduce((sum, item) => {
          const outgoing = outgoingCounts.get(item.id) ?? 0;
          const linkedTasks = taskLinkCounts.get(item.id) ?? 0;
          // 330px card - 2px border - 20px row padding - 8px head gap
          // - approximately 74px for desktop action buttons = 226px.
          // Match the desktop browser_dom capture; touch buttons are wider.
          // The action buttons retain their space when hidden.
          return sum + 13 + Math.max(20, lines(item.title, 226, 11) * 15.4)
            + (outgoing ? 22 + (Math.min(2, outgoing) - 1) * 19 : 0) + (outgoing > 2 ? 28 : 0)
            + linkedTasks * 33;
        }, 0);
        return {
          entityType: "investigation_node" as const, entityId: n.id,
          title: label(n.title), descriptionPreview: label(n.description, 240), width: 330,
          // Approximate desktop browser-free footprint. The actual DOM may grow with
          // linked Tasks/badges; image/DOM readings must report measured sizes.
          height: Math.ceil(83 + Math.max(0, lines(n.title, 275, 12) * 15 - 25) +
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

/** Overlay a *complete* browser DOM measurement onto one scene. Never merge a
 * partial or duplicate measurement with estimated dimensions, which could
 * silently create incorrect collision and group-boundary conclusions. */
export function withMeasuredFlowGeometry(
  scene: FlowLayoutScene,
  measured: FlowDomGeometry,
): FlowLayoutScene {
  const expected = new Map(scene.elements.map(e => [e.entityType + ":" + e.entityId, e]));
  const seen = new Set<string>();
  const rectangles = [
    ...measured.cards.map(card => ({ ...card })),
    ...measured.groups.map(group => ({ ...group, entityType: "flow_work_group" })),
  ];
  if (rectangles.length !== expected.size) throw new TypeError("Browser Flow geometry is incomplete");
  const bounds = new Map<string, { x: number; y: number; width: number; height: number }>();
  for (const item of rectangles) {
    const key = item.entityType + ":" + item.entityId;
    if (!expected.has(key) || seen.has(key) ||
      ![item.x, item.y, item.width, item.height].every(Number.isFinite) ||
      item.width <= 0 || item.height <= 0 || item.width > 20_000 || item.height > 20_000 ||
      Math.abs(item.x) > 20_000 || Math.abs(item.y) > 20_000) {
      throw new TypeError("Browser Flow geometry contains an invalid or duplicate entity");
    }
    seen.add(key);
    bounds.set(key, item);
  }
  const elements = scene.elements.map(element => ({
    ...element,
    ...bounds.get(element.entityType + ":" + element.entityId)!,
    sizeSource: "browser_dom" as const,
    positionSource: "browser_dom" as const,
  }));
  const minX = Math.min(0, ...elements.map(e => e.x));
  const minY = Math.min(0, ...elements.map(e => e.y));
  const maxX = Math.max(measured.viewport.width, ...elements.map(e => e.x + e.width));
  const maxY = Math.max(1000, ...elements.map(e => e.y + e.height));
  return {
    ...scene, elements, overlaps: detectFlowLayoutOverlaps(elements),
    ...(measured.cleanupWarning ? { cleanupWarning: measured.cleanupWarning } : {}),
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
  };
}

export interface FlowArrangeOptions {
  mode: "grid" | "flow" | "resolve_overlaps";
  groupId?: string;
  columns?: number;
  resizeGroup?: boolean;
}

/** Bind a measured plan to the precise canonical snapshot and browser rectangles.
 *  A different font, viewport, position, or option must be previewed again. */
export function measuredFlowArrangement(
  canonical: FlowLayoutScene, measured: FlowDomGeometry, options: FlowArrangeOptions,
): { changes: FlowLayoutChange[]; warnings: string[]; arrangementDigest: string } {
  const scene = withMeasuredFlowGeometry(canonical, measured);
  const plan = planFlowArrangement(scene, options);
  // A card with no persisted coordinates may be automatically reflowed by the
  // browser after other cards move. Persist its planned position in the full
  // arrangement, even when the measured starting position was already right.
  // Scoped arrangements must not materialize unrelated cards.
  const changes = new Map(plan.changes.map(c => [c.entityType + ":" + c.entityId, c]));
  const groups = new Map(scene.elements.filter(e => e.entityType === "flow_work_group")
    .map(e => [e.entityId, e]));
  const inScope = (e: FlowLayoutElement): boolean => {
    if (!options.groupId) return true;
    const visited = new Set<string>();
    let groupId = e.groupId;
    while (groupId && !visited.has(groupId)) {
      if (groupId === options.groupId) return true;
      visited.add(groupId);
      groupId = groups.get(groupId)?.parentGroupId;
    }
    return false;
  };
  const canonicalById = new Map(canonical.elements.map(e => [e.entityType + ":" + e.entityId, e]));
  const preserve = options.mode === "resolve_overlaps";
  // Browser auto-placement can otherwise relocate unrelated unsaved cards
  // when a saved card changes. Only pin unchanged coordinates if needed.
  const pinUnsaved = !preserve || (scene.graphMode &&
    plan.changes.some(c => c.entityType !== "flow_work_group"));
  if (scene.graphMode && options.groupId &&
      plan.changes.some(c => c.entityType !== "flow_work_group") && scene.elements.some(e => {
    const key = e.entityType + ":" + e.entityId;
    return e.entityType !== "flow_work_group" && !inScope(e) && !changes.has(key) &&
      canonicalById.get(key)!.positionSource !== "persisted";
  })) {
    // The browser balances unsaved cards against earlier saved coordinates.
    // A scoped plan cannot silently reflow or persist unrelated cards.
    const warning = "Scoped measured arrangement cannot preserve unsaved cards outside the group; no changes proposed. Save their positions or use a whole-project measured preview.";
    if (!preserve) throw new TypeError(warning);
    plan.changes = [];
    changes.clear();
    plan.warnings = [warning];
  }
  let pinned = 0;
  for (const e of scene.elements) {
    const key = e.entityType + ":" + e.entityId;
    const prior = canonicalById.get(key)!;
    if (pinUnsaved && (!preserve || changes.size > 0) &&
        e.entityType !== "flow_work_group" && inScope(e) && !changes.has(key) &&
        (prior.positionSource !== "persisted" || prior.x !== e.x || prior.y !== e.y)) {
      changes.set(key, { entityType: e.entityType, entityId: e.entityId, x: e.x, y: e.y });
      pinned++;
    }
  }
  if (preserve && pinned) plan.warnings.push(
    `Preserved ${pinned} automatically positioned card(s) at their existing measured coordinates to prevent browser reflow.`);
  const finalChanges = [...changes.values()];
  const rectangles = scene.elements.map(e => [e.entityType, e.entityId, e.x, e.y, e.width, e.height])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])));
  const arrangementDigest = createHash("sha256").update(JSON.stringify({
    layoutDigest: scene.digest, viewport: measured.viewport, rectangles,
    options: [options.mode, options.groupId, options.columns, options.resizeGroup],
    changes: finalChanges,
  })).digest("hex");
  return { changes: finalChanges, warnings: plan.warnings, arrangementDigest };
}

/** Condense directed feedback loops before layering. Kahn's algorithm on raw
 * nodes cannot rank any downstream node of a cycle, even when its edge is
 * acyclic. SCCs keep those downstream dependencies flowing left-to-right. */
function directedBlockLevels(
  ids: readonly string[], targets: ReadonlyMap<string, ReadonlySet<string>>,
): { levels: Map<string, number>; cycles: number } {
  let nextIndex = 0;
  const index = new Map<string, number>(), low = new Map<string, number>();
  const stack: string[] = [], active = new Set<string>(), components: string[][] = [];
  const visit = (id: string): void => {
    const current = nextIndex++;
    index.set(id, current); low.set(id, current);
    stack.push(id); active.add(id);
    for (const next of targets.get(id) ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id)!, low.get(next)!));
      } else if (active.has(next)) {
        low.set(id, Math.min(low.get(id)!, index.get(next)!));
      }
    }
    if (low.get(id) === current) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        active.delete(member);
        component.push(member);
      } while (member !== id);
      components.push(component);
    }
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  const owner = new Map<string, number>();
  components.forEach((members, id) => members.forEach(member => owner.set(member, id)));
  const edges = components.map(() => new Set<number>());
  const incoming = components.map(() => 0);
  for (const id of ids) for (const target of targets.get(id) ?? []) {
    const from = owner.get(id)!, to = owner.get(target)!;
    if (from !== to && !edges[from]!.has(to)) {
      edges[from]!.add(to);
      incoming[to]!++;
    }
  }
  const depths = components.map(() => 0);
  const queue = incoming.flatMap((count, id) => count === 0 ? [id] : []);
  for (let head = 0; head < queue.length; head++) {
    const from = queue[head]!;
    for (const to of edges[from]!) {
      depths[to] = Math.max(depths[to]!, depths[from]! + 1);
      incoming[to]!--;
      if (incoming[to] === 0) queue.push(to);
    }
  }
  return {
    levels: new Map(ids.map(id => [id, depths[owner.get(id)!]!])),
    cycles: components.filter(component => component.length > 1).length,
  };
}

export function planFlowArrangement(
  scene: FlowLayoutScene, options: FlowArrangeOptions,
): { changes: FlowLayoutChange[]; warnings: string[] } {
  if (options.mode === "resolve_overlaps") return resolveFlowOverlaps(scene, options);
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
      const targets = new Map(blocks.map(block => [block.entityId, new Set<string>()]));
      for (const edge of scene.connections) {
        const from = toDirectBlock(edge.fromNodeId, parent);
        const to = toDirectBlock(edge.toNodeId, parent);
        if (!from || !to || from === to || !ids.has(from) || !ids.has(to)) continue;
        targets.get(from)!.add(to);
      }
      const { levels, cycles } = directedBlockLevels(blocks.map(b => b.entityId), targets);
      if (cycles) warnings.push(
        `Directed Flow has ${cycles} feedback cycle(s) in ${parent?.title ?? "the project"}; ` +
        "nodes within each cycle share one column because not every cycle arrow can point right.");
      const bottoms = new Map<number, number>();
      const widths = new Map<number, number>();
      for (const block of blocks) {
        const col = levels.get(block.entityId)!;
        widths.set(col, Math.max(widths.get(col) ?? 0, block.width));
      }
      const lefts = new Map<number, number>();
      let left = startX;
      for (const col of [...widths.keys()].sort((a, b) => a - b)) {
        lefts.set(col, left);
        left += widths.get(col)! + gapX;
      }
      for (const block of [...blocks].sort((a, b) =>
        levels.get(a.entityId)! - levels.get(b.entityId)! || order(a, b))) {
        const col = levels.get(block.entityId)!;
        const y = bottoms.get(col) ?? startY;
        result.set(block.entityId, { x: lefts.get(col)!, y });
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
  const changedRect = (element: FlowLayoutElement) => {
    const prev = original.get(element.entityType + ":" + element.entityId)!;
    return prev.x !== element.x || prev.y !== element.y ||
      prev.width !== element.width || prev.height !== element.height;
  };
  // Full directed layouts have already packed every block in disjoint
  // left-to-right layers (after child sizes are final). A second, coordinate-
  // ordered rightward push can reverse a previously valid directed group edge.
  // Scoped layouts still need to move neighboring, untouched groups apart.
  for (const parent of options.mode === "flow" && !selected ? [] : parents) {
    if (parent?.collapsed) continue;
    const siblings = [...childGroups(parent), ...directCards(parent)].sort((a, b) =>
      Number(protectedIds.has(b.entityId)) - Number(protectedIds.has(a.entityId)) || order(a, b));
    const placed: FlowLayoutElement[] = [];
    for (const sibling of siblings) {
      for (let tries = 0; tries < placed.length + 1; tries++) {
        const obstacle = placed.find(other => {
          if (!intersects(sibling, other)) return false;
          if (!selected) return true;
          // Leave unrelated, pre-existing card collisions alone. Repair only
          // collisions involving a block affected by this arrangement.
          return changedRect(sibling) || changedRect(other);
        });
        if (!obstacle) break;
        move(sibling, Math.max(sibling.x + 1, obstacle.x + obstacle.width + 32), sibling.y);
      }
      placed.push(sibling);
    }
    if (parent && (!selected || protectedIds.has(parent.entityId) || siblings.some(changedRect))) growToChildren(parent);
  }
  if (options.mode === "grid" && scene.graphMode && scene.connections.length) {
    warnings.push("Grid layout does not preserve arrow direction; use mode=flow for directed connections.");
  }
  if (options.mode === "flow" && selected) {
    // Scoped collision repair moves neighboring groups but cannot globally
    // reorder their directed dependencies. Fail closed if that repair would
    // introduce a new reversed arrow; an entire-project Flow pass can solve it.
    const backward = (from: FlowLayoutElement, to: FlowLayoutElement) =>
      from.x + from.width / 2 > to.x + to.width / 2;
    let unresolved = 0;
    for (const edge of scene.connections) {
      const from = cardsById.get(edge.fromNodeId), to = cardsById.get(edge.toNodeId);
      const previousFrom = original.get("investigation_node:" + edge.fromNodeId);
      const previousTo = original.get("investigation_node:" + edge.toNodeId);
      if (!from || !to || !previousFrom || !previousTo || !backward(from, to)) continue;
      if (!backward(previousFrom, previousTo)) {
        throw new TypeError(
          "Scoped Flow arrangement would reverse a directed connection; use whole-project mode=flow.");
      }
      unresolved++;
    }
    if (unresolved) warnings.push(
      `Scoped Flow leaves ${unresolved} pre-existing leftward connection(s); use whole-project mode=flow.`);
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
  const before = new Set(scene.overlaps.map(c => [c.kind, ...[c.firstId, c.secondId].sort()].join(":")));
  const after = detectFlowLayoutOverlaps(elements);
  const introduced = after.filter(c => !before.has([c.kind, ...[c.firstId, c.secondId].sort()].join(":")));
  if (introduced.length) warnings.push("Proposed layout introduces " + introduced.length +
    " overlap/boundary issue(s); review before applying.");
  if (after.length) warnings.push("Preview has " + after.length + " overlap/boundary issue(s).");
  return { changes, warnings };
}

/** Conservative local repair: move only a colliding card/group, or a member
 * outside its parent. Never introduce a collision, resize, or reorder an
 * existing aligned row/column or directed connection. Group moves are rigid
 * subtree translations. A bounded greedy search may leave issues unresolved. */
function resolveFlowOverlaps(scene: FlowLayoutScene, options: FlowArrangeOptions):
  { changes: FlowLayoutChange[]; warnings: string[] } {
  if (options.columns !== undefined || options.resizeGroup === true) {
    throw new TypeError("resolve_overlaps does not use columns or resize groups");
  }
  const elements = scene.elements.map(e => ({ ...e }));
  const byId = new Map(elements.map(e => [e.entityId, e]));
  const original = new Map(scene.elements.map(e => [e.entityId, e]));
  const parentId = (e: FlowLayoutElement) => e.entityType === "flow_work_group" ? e.parentGroupId : e.groupId;
  const ancestors = (e: FlowLayoutElement): string[] => {
    const ids: string[] = [];
    let p = parentId(e);
    while (p && !ids.includes(p)) {
      ids.push(p);
      const parent = byId.get(p);
      p = parent && parentId(parent);
    }
    return ids;
  };
  const parents = new Map(elements.map(e => [e.entityId, ancestors(e)]));
  const selected = options.groupId ? byId.get(options.groupId) : undefined;
  if (options.groupId && selected?.entityType !== "flow_work_group") {
    throw new TypeError("Flow group was not found in this project");
  }
  if (selected?.collapsed) throw new TypeError("Expand the collapsed Flow group before arranging its cards");
  const movable = (e: FlowLayoutElement) => {
    const ids = parents.get(e.entityId)!;
    return (!selected || ids.includes(selected.entityId)) &&
      !ids.some(id => byId.get(id)?.collapsed);
  };
  const subtrees = new Map(elements.filter(e => e.entityType === "flow_work_group").map(g =>
    [g.entityId, elements.filter(e => e === g || parents.get(e.entityId)!.includes(g.entityId))]));
  const center = (e: Rect, axis: "x" | "y") => e[axis] + (axis === "x" ? e.width : e.height) / 2;
  const reversed = (before: number, after: number) => before * after < 0;
  const orderPreserved = (moved: FlowLayoutElement[]) => {
    const movedIds = new Set(moved.map(e => e.entityId));
    for (const e of moved) {
      const a = original.get(e.entityId)!;
      for (const other of elements) {
        if (movedIds.has(other.entityId) || parentId(e) !== parentId(other)) continue;
        const b = original.get(other.entityId)!;
        // Preserve order along the axis of an existing row or column.
        if (a.y < b.y + b.height && a.y + a.height > b.y &&
            reversed(center(a, "x") - center(b, "x"), center(e, "x") - center(other, "x"))) return false;
        if (a.x < b.x + b.width && a.x + a.width > b.x &&
            reversed(center(a, "y") - center(b, "y"), center(e, "y") - center(other, "y"))) return false;
      }
    }
    for (const edge of scene.connections) {
      if (!movedIds.has(edge.fromNodeId) && !movedIds.has(edge.toNodeId)) continue;
      const a = original.get(edge.fromNodeId), b = original.get(edge.toNodeId);
      const from = byId.get(edge.fromNodeId), to = byId.get(edge.toNodeId);
      if (a && b && from && to &&
          reversed(center(a, "x") - center(b, "x"), center(from, "x") - center(to, "x"))) return false;
      // A previously non-leftward arrow, including equal x, must not turn left.
      if (a && b && from && to && center(a, "x") <= center(b, "x") &&
          center(from, "x") > center(to, "x")) return false;
    }
    return true;
  };
  const key = (o: FlowLayoutOverlap) => [o.kind, ...[o.firstId, o.secondId].sort()].join(":");
  const priority: Record<FlowLayoutOverlap["kind"], number> = {
    group_outside_parent: 0, group_group: 1, card_outside_group: 2, card_group: 3, card_card: 4,
  };
  const sortedIssues = (issues: FlowLayoutOverlap[]) => [...issues].sort((a, b) =>
    priority[a.kind] - priority[b.kind] || key(a).localeCompare(key(b)));
  const warnings: string[] = [];
  let issues = detectFlowLayoutOverlaps(elements);
  let attempts = 0;
  const maxAttempts = 2048;
  while (issues.length && attempts < maxAttempts) {
    const beforeKeys = new Set(issues.map(key));
    let accepted = false;
    for (const issue of sortedIssues(issues)) {
      const a = byId.get(issue.firstId)!, b = byId.get(issue.secondId)!;
      const containment = issue.kind === "card_outside_group" || issue.kind === "group_outside_parent";
      const candidates: Array<{ e: FlowLayoutElement; dx: number; dy: number }> = [];
      const propose = (e: FlowLayoutElement, obstacle: FlowLayoutElement) => {
        if (!movable(e)) return;
        if (containment) {
          if (obstacle.collapsed || e.width > obstacle.width || e.height > obstacle.height) return;
          const x = Math.max(obstacle.x, Math.min(e.x, obstacle.x + obstacle.width - e.width));
          const y = Math.max(obstacle.y, Math.min(e.y, obstacle.y + obstacle.height - e.height));
          candidates.push({ e, dx: x - e.x, dy: y - e.y });
        } else {
          candidates.push(
            { e, dx: obstacle.x - (e.x + e.width), dy: 0 },
            { e, dx: obstacle.x + obstacle.width - e.x, dy: 0 },
            { e, dx: 0, dy: obstacle.y - (e.y + e.height) },
            { e, dx: 0, dy: obstacle.y + obstacle.height - e.y });
        }
      };
      propose(a, b);
      if (!containment) propose(b, a);
      // Prefer the smallest displacement; on ties move fewer elements, then
      // the later (lower/rightward) block. ID tie-break makes output stable.
      candidates.sort((l, r) => Math.abs(l.dx) + Math.abs(l.dy) - Math.abs(r.dx) - Math.abs(r.dy) ||
        (subtrees.get(l.e.entityId)?.length ?? 1) - (subtrees.get(r.e.entityId)?.length ?? 1) ||
        r.e.y - l.e.y || r.e.x - l.e.x || l.e.entityId.localeCompare(r.e.entityId) ||
        r.dy - l.dy || r.dx - l.dx);
      for (const c of candidates) {
        if (++attempts > maxAttempts) break;
        if (!c.dx && !c.dy) continue;
        const moved = subtrees.get(c.e.entityId) ?? [c.e];
        if (moved.some(e => e.x + c.dx < 0 || e.y + c.dy < 0 ||
            e.x + c.dx > 20000 || e.y + c.dy > 20000)) continue;
        const previous = moved.map(e => ({ e, x: e.x, y: e.y }));
        for (const e of moved) { e.x += c.dx; e.y += c.dy; }
        const after = orderPreserved(moved) ? detectFlowLayoutOverlaps(elements) : undefined;
        if (after && after.length < issues.length && !after.some(o => !beforeKeys.has(key(o))) &&
            !after.some(o => key(o) === key(issue))) {
          issues = after;
          accepted = true;
          break;
        }
        for (const p of previous) { p.e.x = p.x; p.e.y = p.y; }
      }
      if (accepted || attempts >= maxAttempts) break;
    }
    if (!accepted) break;
  }
  if (issues.length) warnings.push(
    `Unresolved overlap/boundary issues: ${issues.length}. No safe local move found within current scope, order, containment and search limits. ` +
    sortedIssues(issues).slice(0, 10).map(o => `${o.kind}(${o.firstId},${o.secondId})`).join(", "));
  const changes = elements.flatMap(e => {
    const prior = original.get(e.entityId)!;
    if (e.x === prior.x && e.y === prior.y) return [];
    return [{ entityType: e.entityType, entityId: e.entityId, x: e.x, y: e.y,
      ...(e.entityType === "flow_work_group" && e.revision !== undefined ? { expectedRevision: e.revision } : {}) }];
  });
  return { changes, warnings };
}