import type { FlowLayoutScene, FlowLayoutElement } from "../../application/flow-visual-layout.js";

/** A deterministic, browser-free diagram. It is NOT a pixel-identical HTML screenshot. */
export interface RenderedFlowSvg {
  kind: "flow_generated_svg";
  svg: string;
  width: number;
  height: number;
  geometry: { source: "svg_layout"; unit: "unscaled_canvas_css_px"; exactDomMatch: false };
  cards: Array<{ entityId: string; x: number; y: number; width: number; height: number; titleLines: number; itemLineCounts: number[] }>;
  groups: Array<{ entityId: string; x: number; y: number; width: number; height: number }>;
  connections: Array<{ fromNodeId: string; toNodeId: string; fromItemId: string; path: string; start: { x: number; y: number }; end: { x: number; y: number } }>;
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
export function renderFlowSvg(scene: FlowLayoutScene, viewport?: { width?: number; height?: number }): RenderedFlowSvg {
  const width = viewport?.width ?? Math.ceil(Math.max(640, scene.bounds.x + scene.bounds.width + 40));
  const height = viewport?.height ?? Math.ceil(Math.max(480, scene.bounds.y + scene.bounds.height + 40));
  if (![width, height].every(v => Number.isInteger(v) && v >= 320 && v <= 8192)) {
    throw new TypeError("Generated Flow dimensions must be integers within 320..8192");
  }
  if (scene.elements.length > 3000 || scene.connections.length > 6000) {
    throw new TypeError("Generated Flow exceeds the bounded PoC scene budget");
  }
  const linkCounts = new Map<string, number>();
  for (const c of scene.connections) linkCounts.set(c.fromItemId, (linkCounts.get(c.fromItemId) ?? 0) + 1);
  const groups = scene.elements.filter(e => e.entityType === "flow_work_group");
  const nodes = scene.elements.filter(e => e.entityType !== "flow_work_group");
  const layouts = new Map(nodes.map(node => [node.entityId, cardLayout(node, linkCounts)]));
  const geometry = new Map(nodes.map(node => [node.entityId, {
    x: node.x, y: node.y, width: node.width, height: layouts.get(node.entityId)!.height,
  }]));
  const parts: string[] = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" viewBox="0 0 ' + width + ' ' + height + '">',
    '<defs><marker id="flow-generated-arrow" markerWidth="6" markerHeight="6" refX="7" refY="4" orient="auto" viewBox="0 0 8 8"><path d="M0 0 L8 4 L0 8Z" fill="#9da8ff"/></marker></defs>',
    rect({x:0,y:0,width,height}, "#0c0f13", "#0c0f13", 0),
  ];
  for (const group of groups) {
    parts.push(rect(group, group.collapsed ? "#171927" : "#181c26", "#64708e", 10));
    parts.push(rect({ x: group.x + 4, y: group.y + 4, width: group.width - 8,
      height: Math.min(45, group.height - 8) }, "#222938", "#222938", 8));
    parts.push(textSvg(group.x + 17, group.y + 21, "GROUP", 9, "#9eabc1", 700));
    parts.push(textSvg(group.x + 17, group.y + 38, elide(group.title, group.width - 48, 13), 13, "#e1e7f6", 700));
  }
  const connections: RenderedFlowSvg["connections"] = [];
  if (scene.graphMode) for (const edge of scene.connections) {
    const from = geometry.get(edge.fromNodeId), to = geometry.get(edge.toNodeId);
    if (!from || !to) continue;
    const sourceRow = layouts.get(edge.fromNodeId)?.rows.find(r => r.id === edge.fromItemId);
    const centerFrom = from.x + from.width / 2;
    const centerTo = to.x + to.width / 2;
    const forward = centerTo >= centerFrom;
    const start = { x: forward ? from.x + from.width : from.x,
      y: from.y + (sourceRow ? sourceRow.y + sourceRow.height / 2 : from.height / 2) };
    const end = { x: forward ? to.x : to.x + to.width,
      y: to.y + Math.min(to.height / 2, 65) };
    const viaX = round((start.x + end.x) / 2);
    const path = "M " + round(start.x) + " " + round(start.y) +
      " L " + viaX + " " + round(start.y) + " L " + viaX + " " +
      round(end.y) + " L " + round(end.x) + " " + round(end.y);
    parts.push('<path d="' + path + '" stroke="#8594ff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#flow-generated-arrow)"/>');
    connections.push({ fromNodeId: edge.fromNodeId, toNodeId: edge.toNodeId,
      fromItemId: edge.fromItemId, path, start, end });
  }
  for (const card of nodes) {
    const bounds = geometry.get(card.entityId)!;
    const { rows } = layouts.get(card.entityId)!;
    parts.push(rect(bounds, "#11151b", "#354052"));
    parts.push(rect({ x: card.x + 1, y: card.y + 1, width: card.width - 2, height: 46 }, "#191e27", "#191e27", 7));
    parts.push(textSvg(card.x + 12, card.y + 29, elide(card.title, card.width - 48, 12), 12, "#e5eaf2", 700));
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
    kind: "flow_generated_svg", svg: parts.join(""), width, height,
    geometry: { source: "svg_layout", unit: "unscaled_canvas_css_px", exactDomMatch: false },
    cards: nodes.map(card => {
      const bounds = geometry.get(card.entityId)!;
      const layout = layouts.get(card.entityId)!;
      return { entityId: card.entityId, ...bounds, titleLines: 1, itemLineCounts: layout.rows.map(r => r.lines.length) };
    }),
    groups: groups.map(g => ({ entityId: g.entityId, x: g.x, y: g.y, width: g.width, height: g.height })),
    connections,
  };
}
