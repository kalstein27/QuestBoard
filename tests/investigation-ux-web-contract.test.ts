import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const html = readFileSync(resolve("web/index.html"), "utf8");
const app = readFileSync(resolve("web/app.js"), "utf8");
const css = readFileSync(resolve("web/styles.css"), "utf8");

test("Investigation exposes node selection, inspector, and fit-to-content controls", () => {
  assert.match(html, /id="investigation-fit"[^>]*>Fit</);
  assert.match(html, /id="investigation-inspector"/);
  assert.match(html, /id="investigation-inspector-title"/);
  assert.match(html, /id="investigation-inspector-body"/);
  assert.match(app, /selectedInvestigationNodeId/);
  assert.match(app, /function selectInvestigationNode\(nodeId\)/);
  assert.match(app, /function renderInvestigationInspector\(\)/);
  assert.match(app, /function focusInvestigationNode\(nodeId\)/);
  assert.match(app, /function fitInvestigationContent\(\)/);
  assert.match(app, /contentWidth/);
  assert.match(app, /contentHeight/);
});

test("single-linked Flow Items open their Task directly without selecting the Node first", () => {
  assert.match(app, /const directTask = linkedTasks\.length === 1 \? linkedTasks\[0\] : null/);
  assert.match(app, /wrapper\.classList\.add\("investigation-item-single-task"\)/);
  assert.match(app, /event\.stopPropagation\(\)[\s\S]*openTask\(directTask\.id\)/);
  assert.match(app, /open\.blur\(\)[\s\S]*openTask\(linkedTask\.id\)/);
  assert.match(css, /\.investigation-item-single-task \{[^}]*touch-action: manipulation/);
});

test("Investigation inspector preserves node data ownership and only changes viewport on focus or fit", () => {
  assert.match(app, /editInvestigationNodeFromPrompt\(graphNode\)/);
  assert.match(app, /persistInvestigationViewport\(\)/);
  assert.match(app, /applyInvestigationViewport\(\)/);
  assert.doesNotMatch(app, /fitInvestigationContent[\s\S]{0,1600}persistInvestigationPosition/);
  assert.match(app, /state\.investigationItemTaskLinks\.filter/);
  assert.match(app, /state\.investigationItemLinks\.filter/);
});

test("Investigation inspector stays readable on desktop and becomes a bottom sheet on mobile", () => {
  assert.match(css, /\.investigation-graph-node\.selected/);
  assert.match(css, /\.investigation-inspector \{/);
  assert.match(css, /width: min\(370px, calc\(100vw - 24px\)\)/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.investigation-inspector \{[\s\S]*top: auto; left: 8px; right: 8px; bottom: 8px/);
  assert.match(css, /\.investigation-item-title \{[^}]*font-size: 11px/);
  assert.match(css, /\.investigation-item-description \{[^}]*font-size: 10px/);
});

test("Selected Node inspector prioritizes readable item titles and links over repeated metadata", () => {
  assert.match(app, /body\.replaceChildren\(actions\)/);
  assert.match(app, /"Items \(" \+ items\.length \+ "\)"/);
  assert.doesNotMatch(app, /inspectorMetric\(/);
  assert.doesNotMatch(app, /"investigation-inspector-item-meta"/);
  assert.match(app, /node\("details", "investigation-inspector-node-detail"\)/);
  assert.match(app, /node\("details", "investigation-inspector-item-detail"\)/);
  assert.match(app, /node\("details", "investigation-inspector-extra"\)/);
  assert.match(css, /#investigation-inspector-title \{[^}]*font-size: 17px/);
  assert.match(css, /\.investigation-inspector-item-title \{[^}]*font-size: 14px/);
  assert.match(css, /\.investigation-target-jump \{[^}]*font-size: 12px/);
});

test("Flow layout changes require an explicit edit mode while wheel zoom and inspector scrolling are independent", () => {
  assert.match(html, /id="investigation-edit-mode"[^>]*aria-pressed="false"/);
  assert.match(app, /flowEditMode: false/);
  assert.match(app, /if \(!state\.flowEditMode \|\| event\.button !== 0 \|\| state\.investigationHistoryBusy\) return/);
  assert.match(app, /if \(!state\.flowEditMode \|\| state\.investigationHistoryBusy \|\| event\.button !== 0\) return/);
  assert.match(app, /function attachFlowWorkGroupResize\(/);
  assert.match(app, /body: \{ \.\.\.size, expectedRevision: group\.revision \}/);
  assert.match(app, /items\.slice\(0, 4\)/);
  assert.doesNotMatch(app, /if \(item\.description\) wrapper\.append\(node\("p", "investigation-item-description"/);
  assert.match(app, /const nonMap = "#investigation-inspector, #investigation-controls, #flow-minimap[^"]*"/);
  assert.match(app, /board\.addEventListener\("wheel",[\s\S]{0,160}event\.target\.closest\(nonMap\)/);
  assert.match(app, /state\.investigationZoom \* Math\.exp\(-delta/);
  assert.match(css, /\.investigation-inspector-body \{[^}]*overflow-y: auto;[^}]*touch-action: pan-y/);
  assert.match(css, /\.investigation-inspector-item-description \{[^}]*white-space: pre-wrap/);
});

test("Flow cards hide node descriptions while linked items expose destination navigation", () => {
  assert.doesNotMatch(app, /if \(graphNode\.description\) card\.append\(node\("p", "investigation-graph-description"/);
  assert.match(app, /node\("p", "investigation-inspector-description", graphNode\.description/);
  assert.match(app, /function navigateToInvestigationNode\(nodeId, itemId = null\)/);
  assert.match(app, /const go = node\("button", "investigation-target-jump"/);
  assert.match(app, /navigateToInvestigationNode\(target\.id\)/);
  assert.match(app, /navigateToInvestigationNode\(sourceNode\.id, sourceItem\.id\)/);
  assert.match(app, /"investigation-item-link-jump"/);
  assert.match(app, /outgoing\.slice\(0, 2\)/);
  assert.match(app, /inspectorBody\.scrollTop \+= itemRect\.top - bodyRect\.top/);
  assert.match(css, /\.investigation-target-jump \{/);
});
