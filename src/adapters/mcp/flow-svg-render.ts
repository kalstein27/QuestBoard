import type { FlowLayoutScene, FlowLayoutElement } from "../../application/flow-visual-layout.js";
import type { InvestigationGraphSnapshot } from "../../application/quest-board-service.js";

export type FlowDetail = "overview" | "cards" | "full";
export interface FlowDisplayConnection {
  from: string;
  to: string;
  count: number;
  kinds: Record<string, number>;
  aggregate: boolean;
}
export interface FlowImagePresentation {
  detail: FlowDetail;
  graph?: InvestigationGraphSnapshot;
}

/** A deterministic, browser-free diagram. It is NOT a pixel-identical HTML screenshot. */
export interface RenderedFlowSvg {
  kind: "flow_generated_svg";
  svg: string;
  width: number;
  height: number;
  detail: FlowDetail;
  geometry: { source: "svg_layout"; unit: "unscaled_canvas_css_px"; exactDomMatch: false };
  cards: Array<{ entityId: string; x: number; y: number; width: number; height: number; titleLines: number; itemLineCounts: number[] }>;
  groups: Array<{ entityId: string; x: number; y: number; width: number; height: number }>;
  connections: Array<FlowDisplayConnection & { fromNodeId: string; toNodeId: string; fromItemId: string; path: string; start: { x: number; y: number }; end: { x: number; y: number } }>;
}
type Rect = { x: number; y: number; width: number; height: number };
type Row = { id: string; lines: string[]; y: number; height: number; links: number };

const xml = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const round = (n: number) => Math.round(n * 10) / 10;
// Approximate font width for layout in the absence of the browser font engine.
function glyphWidth(text: string, size: number): number {
  return [...text].reduce((width, c) => width + (
    /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/u.test(c) ? size
      : /[MW@%]/u.test(c) ? size * .85
        : /[il1.,:;!|' ]/u.test(c) ? size * .32 : size * .54), 0);
}
function elide(text: string, maxWidth: number, size: number): string {
  if (glyphWidth(text, size) <= maxWidth) return text;
  let out = "";
  for (const c of text) {
    if (glyphWidth(out + c + "…", size) > maxWidth) break;
    out += c;
  }
  return out + "…";
}
export function wrapFlowLabel(text: string, maxWidth: number, size: number, maxLines = 4): string[] {
  const words = text.trim().split(/(\s+)/u);
  const lines: string[] = [];
  let current = "";
  const flush = () => { if (current) { lines.push(current.trim()); current = ""; } };
  for (const word of words) {
    if (!word || /^\s+$/u.test(word) && !current) continue;
    if (glyphWidth(current + word, size) <= maxWidth) { current += word; continue; }
    if (current) flush();
    for (const c of word) {
      if (glyphWidth(current + c, size) > maxWidth && current) flush();
      current += c;
    }
  }
  flush();
  if (lines.length <= maxLines) return lines.length ? lines : [""];
  return [...lines.slice(0, maxLines - 1), elide(lines[maxLines - 1] ?? "", maxWidth, size)];
}
const rect = (r: Rect, fill: string, stroke: string, radius = 8) =>
  '<rect x="' + round(r.x) + '" y="' + round(r.y) + '" width="' + round(r.width) +
  '" height="' + round(r.height) + '" rx="' + radius + '" fill="' + fill +
  '" stroke="' + stroke + '"/>';
const textSvg = (x: number, y: number, value: string, size: number, fill: string, weight = 400) =>
  '<text x="' + round(x) + '" y="' + round(y) + '" font-family="Arial, sans-serif" font-size="' +
  size + '" font-weight="' + weight + '" fill="' + fill + '">' + xml(value) + '</text>';

function cardLayout(card: FlowLayoutElement, counts: Map<string, number>) {
  const rows: Row[] = [];
  let y = 47;
  for (const item of card.previewItems ?? []) {
    const lines = wrapFlowLabel(item.title, Math.max(120, card.width - 99), 11, 4);
    const links = counts.get(item.id) ?? 0;
    const height = Math.max(30, Math.ceil(15 + lines.length * 15.4 + (links ? 18 : 0)));
    rows.push({ id: item.id, lines, y, height, links });
    y += height;
  }
  if ((card.itemCount ?? 0) > rows.length) y += 28;
  y += 43; // add-item control includes vertical margins as well as the button
  return { rows, height: Math.max(card.entityType === "investigation_node" ? 138 : 116, y + 1) };
}
// Same outermost collapsed ancestor/root representation and directed bundling
// as the Web projection, without changing the canonical layout scene.
function projectScene(scene: FlowLayoutScene, options: FlowImagePresentation) {
  const { detail, graph } = options;
  const key = (e: FlowLayoutElement) => e.entityType + ":" + e.entityId;
  const groups = scene.elements.filter(e => e.entityType === "flow_work_group");
  const byId = new Map(groups.map(g => [g.entityId, g]));
  const ancestor = (id?: string) => {
    let outer: string | undefined;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const group = byId.get(id);
      if (!group) break;
      if (group.collapsed || detail === "overview") outer = id;
      id = group.parentGroupId;
    }
    return outer;
  };
  const summaries = new Map<string, { cards: number; incoming: number; outgoing: number; planned: number; active: number; done: number }>();
  const visibleGroups = groups.filter(g => !ancestor(g.parentGroupId)).map(g => {
    if (g.collapsed || detail === "overview") summaries.set(key(g), {cards:0,incoming:0,outgoing:0,planned:0,active:0,done:0});
    return detail === "overview" ? {...g, height:192} : g;
  });
  const cards = scene.elements.filter(e => e.entityType !== "flow_work_group");
  const representatives = new Map(cards.map(card => {
    const group = ancestor(card.groupId);
    const rep = group ? "flow_work_group:" + group : key(card);
    const summary = summaries.get(rep);
    if (summary) summary.cards++;
    return [key(card), rep];
  }));
  const taskStatuses = new Map(graph?.tasks.map(t => [t.id, t.status]) ?? []);
  const seenTasks = new Set<string>();
  for (const member of graph?.flowWorkGroupMemberships ?? []) {
    if (member.entityType !== "task" || !taskStatuses.has(member.entityId)) continue;
    const group = ancestor(member.groupId);
    const rep = "flow_work_group:" + group;
    const summary = summaries.get(rep);
    const dedup = JSON.stringify([rep, member.entityId]);
    if (!summary || seenTasks.has(dedup)) continue;
    seenTasks.add(dedup);
    const status = taskStatuses.get(member.entityId);
    summary[status === "done" ? "done" : ["in_progress","blocked","review"].includes(status ?? "") ? "active" : "planned"]++;
  }
  const raw = scene.graphMode ? scene.connections.map(c => ({
    from:"investigation_node:"+c.fromNodeId, to:"investigation_node:"+c.toNodeId, item:c.fromItemId, kind:c.kind || "link",
  })) : (graph?.relations ?? []).map(c => ({
    from:c.fromType+":"+c.fromId, to:c.toType+":"+c.toId, item:"", kind:c.kind || "link",
  }));
  const edges: Array<FlowDisplayConnection & { item: string }> = [];
  const bundles = new Map<string, typeof edges[number]>();
  for (const entry of raw) {
    const from = representatives.get(entry.from), to = representatives.get(entry.to);
    if (!from || !to) continue;
    const remapped = from !== entry.from || to !== entry.to;
    if (remapped && from === to) continue;
    const aggregate = remapped || detail !== "full";
    if (!aggregate) {
      edges.push({from,to,item:entry.item,count:1,kinds:{[entry.kind]:1},aggregate:false});
      continue;
    }
    const id = JSON.stringify([from,to]);
    let bundle = bundles.get(id);
    if (!bundle) {
      bundle = {from,to,item:entry.item,count:0,kinds:Object.create(null) as Record<string,number>,aggregate:true};
      bundles.set(id,bundle); edges.push(bundle);
    }
    bundle.count++;
    bundle.kinds[entry.kind] = (bundle.kinds[entry.kind] ?? 0)+1;
    const source = summaries.get(from), target = summaries.get(to);
    if (source) source.outgoing++;
    if (target) target.incoming++;
  }
  return { groups:visibleGroups, nodes:cards.filter(c=>representatives.get(key(c))===key(c)), summaries, edges };
}

export function renderFlowSvg(scene: FlowLayoutScene, viewport?: { width?: number; height?: number }, presentation: FlowImagePresentation = { detail:"full" }): RenderedFlowSvg {
  const detail = presentation.detail;
  if (!["overview","cards","full"].includes(detail)) throw new TypeError("Unknown Flow detail");
  if (scene.elements.length > 3000 || scene.connections.length > 6000 || (presentation.graph?.relations.length ?? 0) > 6000) {
    throw new TypeError("Generated Flow exceeds the bounded PoC scene budget");
  }
  const {groups,nodes,summaries,edges} = projectScene(scene,presentation);
  const linkCounts = new Map<string, number>();
  for (const c of scene.connections) linkCounts.set(c.fromItemId, (linkCounts.get(c.fromItemId) ?? 0) + 1);
  const key = (e: FlowLayoutElement) => e.entityType + ":" + e.entityId;
  const layouts = new Map(nodes.map(node => [key(node), detail === "full" ? cardLayout(node, linkCounts) : { rows: [] as Row[], height: 60 }]));
  const geometry = new Map(nodes.map(node => [key(node), {
    x: node.x, y: node.y, width: node.width, height: layouts.get(key(node))!.height,
  }]));
  for (const group of groups) geometry.set(key(group), {x:group.x,y:group.y,width:group.width,height:group.height});
  // Output pixels are independent of scene coordinates. Hidden descendants
  // must not inflate the image, and explicitly sized images fit the visible
  // projection rather than silently cropping the returned geometry.
  const visible = [...geometry.values()];
  const x = Math.min(0,...visible.map(e=>e.x-40));
  const y = Math.min(0,...visible.map(e=>e.y-40));
  const view = {
    x, y,
    width: Math.ceil(Math.max(640,...visible.map(e=>e.x+e.width+40))-x),
    height: Math.ceil(Math.max(480,...visible.map(e=>e.y+e.height+40))-y),
  };
  const width = viewport?.width ?? Math.min(detail==="full"?8192:1920, view.width);
  const height = viewport?.height ?? Math.min(detail==="full"?8192:1200, view.height);
  if (![width, height].every(v => Number.isInteger(v) && v >= 320 && v <= 8192)) {
    throw new TypeError("Generated Flow dimensions must be integers within 320..8192");
  }
  const parts: string[] = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" viewBox="' + [view.x,view.y,view.width,view.height].join(" ") + '">',
    '<defs><marker id="flow-generated-arrow" markerWidth="6" markerHeight="6" refX="7" refY="4" orient="auto" viewBox="0 0 8 8"><path d="M0 0 L8 4 L0 8Z" fill="#9da8ff"/></marker></defs>',
    rect(view, "#0c0f13", "#0c0f13", 0),
  ];
  for (const group of groups) {
    parts.push(rect(group, group.collapsed ? "#171927" : "#181c26", "#64708e", 10));
    parts.push(rect({ x: group.x + 4, y: group.y + 4, width: group.width - 8,
      height: Math.min(45, group.height - 8) }, "#222938", "#222938", 8));
    const summary = summaries.get(key(group));
    if (detail === "overview" && summary) {
      parts.push(textSvg(group.x+16,group.y+34,elide(group.title,group.width-32,28),28,"#e1e7f6",700));
      parts.push(textSvg(group.x+16,group.y+67,elide(group.goal ?? "",group.width-32,22),22,"#9eabc1"));
      parts.push(textSvg(group.x+16,group.y+100,summary.cards+" cards · in "+summary.incoming+" · out "+summary.outgoing,22,"#e1e7f6"));
      const total = summary.planned+summary.active+summary.done;
      if (total) {
        parts.push(textSvg(group.x+16,group.y+133,summary.done+"/"+total+" done",22,"#e1e7f6"));
        let x = group.x+16;
        for (const [count,color] of [[summary.planned,"#64748b"],[summary.active,"#d6a44c"],[summary.done,"#45b881"]] as const) {
          const w=(group.width-32)*count/total;
          if(w) parts.push(rect({x,y:group.y+150,width:w,height:10},color,color,0));
          x+=w;
        }
      }
    } else {
      parts.push(textSvg(group.x + 17, group.y + 21, "GROUP", 9, "#9eabc1", 700));
      parts.push(textSvg(group.x + 17, group.y + 38, elide(group.title, group.width - 48, 13), 13, "#e1e7f6", 700));
      if(summary) parts.push(textSvg(group.x+17,group.y+51,summary.cards+" cards · in "+summary.incoming+" · out "+summary.outgoing+" · "+summary.done+"/"+(summary.done+summary.active+summary.planned)+" done",9,"#9eabc1"));
    }
  }
  const connections: RenderedFlowSvg["connections"] = [];
  const directions = new Set(edges.filter(e=>e.aggregate).map(e=>JSON.stringify([e.from,e.to])));
  for (const edge of edges) {
    const from = geometry.get(edge.from), to = geometry.get(edge.to);
    if (!from || !to) continue;
    const sourceRow = !edge.aggregate ? layouts.get(edge.from)?.rows.find(r => r.id === edge.item) : undefined;
    const centerFrom = from.x + from.width / 2;
    const centerTo = to.x + to.width / 2;
    const forward = centerTo >= centerFrom;
    const offset = edge.aggregate && directions.has(JSON.stringify([edge.to,edge.from])) ? (forward ? -7 : 7) : 0;
    const start = { x: forward ? from.x + from.width : from.x,
      y: from.y + (sourceRow ? sourceRow.y + sourceRow.height / 2 : from.height / 2) + offset };
    const end = { x: forward ? to.x : to.x + to.width,
      y: to.y + Math.min(to.height / 2, 65) + offset };
    const viaX = round((start.x + end.x) / 2);
    const path = "M " + round(start.x) + " " + round(start.y) +
      " L " + viaX + " " + round(start.y) + " L " + viaX + " " +
      round(end.y) + " L " + round(end.x) + " " + round(end.y);
    parts.push('<path d="' + path + '" stroke="#8594ff" stroke-width="' + (edge.aggregate ? Math.min(9,2.6+Math.log2(edge.count)) : 1.8) + '" fill="none" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#flow-generated-arrow)"/>');
    if(edge.aggregate) parts.push(textSvg(viaX+4,(start.y+end.y)/2+(offset>0?24:-8),"→ "+edge.count+(detail==="full"?"":" · "+Object.entries(edge.kinds).map(([kind,n])=>kind+" "+n).join(" · ")),detail==="full"?12:18,"#c7d2fe",700));
    const {item,...display} = edge;
    connections.push({ ...display, fromNodeId: edge.from.slice(edge.from.indexOf(":")+1), toNodeId: edge.to.slice(edge.to.indexOf(":")+1),
      fromItemId: item, path, start, end });
  }
  for (const card of nodes) {
    const bounds = geometry.get(key(card))!;
    const { rows } = layouts.get(key(card))!;
    parts.push(rect(bounds, "#11151b", "#354052"));
    parts.push(rect({ x: card.x + 1, y: card.y + 1, width: card.width - 2, height: 46 }, "#191e27", "#191e27", 7));
    const font = detail==="full"?12:24;
    parts.push(textSvg(card.x + 12, card.y + 29, elide(card.title, card.width - 48, font), font, "#e5eaf2", 700));
    if(detail!=="full") continue;
    for (const row of rows) {
      parts.push('<line x1="' + card.x + '" x2="' + (card.x + card.width) + '" y1="' +
        (card.y + row.y) + '" y2="' + (card.y + row.y) + '" stroke="#252c35"/>');
      row.lines.forEach((line, index) => parts.push(
        textSvg(card.x + 12, card.y + row.y + 16 + index * 15.4, line, 11, "#cbd2de")));
      if (row.links) parts.push(textSvg(card.x + 14, card.y + row.y + row.height - 5, "→ " + row.links + " link", 8, "#9da8ff"));
    }
    const itemEnd = rows.length ? rows.at(-1)!.y + rows.at(-1)!.height : 47;
    if ((card.itemCount ?? 0) > rows.length) parts.push(textSvg(card.x + 12, card.y + itemEnd + 20,
      "+" + ((card.itemCount ?? 0) - rows.length) + " more items", 10, "#9cabe9"));
    parts.push(textSvg(card.x + 12, card.y + bounds.height - 12, "+ Add item", 9, "#8791a3"));
  }
  parts.push("</svg>");
  return {
    kind: "flow_generated_svg", svg: parts.join(""), width, height, detail,
    geometry: { source: "svg_layout", unit: "unscaled_canvas_css_px", exactDomMatch: false },
    cards: nodes.map(card => {
      const bounds = geometry.get(key(card))!;
      const layout = layouts.get(key(card))!;
      return { entityId: card.entityId, ...bounds, titleLines: 1, itemLineCounts: layout.rows.map(r => r.lines.length) };
    }),
    groups: groups.map(g => ({ entityId: g.entityId, x: g.x, y: g.y, width: g.width, height: g.height })),
    connections,
  };
}
