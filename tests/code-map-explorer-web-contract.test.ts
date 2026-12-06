import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(resolve("web/index.html"), "utf8");
const app = readFileSync(resolve("web/app.js"), "utf8");
const css = readFileSync(resolve("web/styles.css"), "utf8");

test("Code Map defaults to a technical source explorer instead of the architecture projection", () => {
  assert.match(html, />Source explorer</);
  assert.match(html, /id="code-map-search"/);
  assert.match(html, /id="code-map-kind-filter"/);
  assert.match(html, /id="code-map-language-filter"/);
  assert.match(html, /id="code-map-back"/);
  assert.match(app, /renderCodeMapSourceTree\(map\)/);
  assert.match(app, /graph\.nodes\.filter\(\(item\) => item\.kind === "file"\)/);
  assert.match(app, /codeMapContainsChildren\(graph\)/);
  assert.match(app, /if \(!expanded\) return shell/);
  assert.match(app, /row\.dataset\.codeMapNodeId = item\.id/);
  assert.match(css, /\.code-map-tree-row/);
});

test("Code Map tree expansion is page-bounded even with thousands of direct children", () => {
  const sandbox: any = {
    window: { addEventListener() {} },
    location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
  };
  runInNewContext(`${app}\n;globalThis.__firstPage = codeMapTreePage(Array.from({ length: 5000 }, (_, index) => index));\n;globalThis.__secondPage = codeMapTreePage(Array.from({ length: 5000 }, (_, index) => index), 160);`, sandbox);
  assert.equal(sandbox.__firstPage.visible.length, 80);
  assert.equal(sandbox.__firstPage.remaining, 4920);
  assert.equal(sandbox.__secondPage.visible.length, 160);
  assert.equal(sandbox.__secondPage.remaining, 4840);
  assert.match(app, /const CODE_MAP_TREE_PAGE_SIZE = 80/);
  assert.match(app, /entries\.slice\(0, limit\)/);
  assert.match(app, /Load \$\{nextCount\} more · \$\{page\.remaining\} remaining/);
  assert.match(app, /appendCodeMapTreeChildren\(shell, key, codeMapDirectoryEntries\(directory\), depth \+ 1, childrenByNode\)/);
  assert.match(app, /children\.map\(\(value\) => \(\{ type: "node", value \}\)\)/);
});

test("Code Map search uses the same bounded raw query surface for symbol, path, kind, and language", () => {
  assert.match(app, /code-map\/query/);
  assert.match(app, /operation: "find_nodes"/);
  assert.match(app, /codeMapQuery\(\{ \.\.\.base, query \}, cancellation\.signal\)/);
  assert.match(app, /codeMapQuery\(\{ \.\.\.base, path: query \}, cancellation\.signal\)/);
  assert.match(app, /state\.codeMapSearchAbort\?\.abort\(\)/);
  assert.match(app, /kind \? \{ kinds: \[kind\] \}/);
  assert.match(app, /language \? \{ language \}/);
  assert.match(app, /limit: 50/);
});

test("selected raw nodes load bounded identity, hierarchy, and relation queries into the technical inspector", () => {
  assert.match(html, /id="code-map-inspector"/);
  assert.match(app, /operation: "get_node", nodeId/);
  assert.match(app, /operation: "hierarchy", nodeId, direction: "parents", depth: 4, limit: 20/);
  assert.match(app, /operation: "hierarchy", nodeId, direction: "children", depth: 1, limit: 60/);
  assert.match(app, /operation: "relations", nodeId, direction: "both", limit: 100/);
  assert.match(app, /codeMapBreadcrumb/);
  assert.match(app, /codeMapRelationSections/);
  assert.match(app, /button\.dataset\.codeMapRelationId = relation\.id/);
  assert.match(app, /selectCodeMapDetail\("node", target\.id\)/);
});

test("technical inspector keeps source identity and provider/manual provenance visible", () => {
  assert.match(app, /Defined at/);
  assert.match(app, /Advanced identity & provenance/);
  assert.match(app, /\["Node ID", item\.id\]/);
  assert.match(app, /\["Canonical", item\.canonicalIdentity\]/);
  assert.match(app, /entry\.providerId === "manual"/);
  assert.match(app, /codeMapManualInspectorSection/);
  assert.match(app, /createCodeMapManualRelationFromSelection/);
  assert.match(css, /\.code-map-provenance-badge\.manual/);
  assert.match(css, /\.code-map-manual-inspector-row\.stale/);
});

test("coverage health and semantic capability stay distinct while architecture remains optional", () => {
  assert.match(app, /codeMapProviderPanel/);
  assert.match(app, /Language coverage/);
  assert.match(app, /Health:/);
  assert.match(app, /Semantic coverage:/);
  assert.match(app, /semantic analysis not applicable/);
  assert.match(app, /codeMapArchitectureLens/);
  assert.match(app, /Source architecture/);
  assert.match(app, /Compatibility roles/);
  assert.match(app, /document\.createElement\("details"\)/);
  assert.match(css, /\.code-map-architecture-lens/);
});

test("Web separates compatibility roles from the bounded Source subsystems / Calls contract", () => {
  assert.match(app, /quality\?\.reason === "overcompressed"/);
  assert.match(app, /code-map\/subsystems/);
  assert.match(app, /state\.codeMapSubsystems/);
  assert.match(app, /const subsystemRead = loadCodeMapSubsystems\(\);\s*try \{\s*const map = await api/);
  assert.match(app, /Source subsystems \/ Calls/);
  assert.match(app, /Compatibility roles · six-role Investigation sync lens/);
  assert.doesNotMatch(app, /projection\.subsystems\?\.nodes/);
  assert.match(app, /notable\.rawNodeId/);
  assert.match(app, /notable\.selectionReasons/);
  assert.match(app, /sourceRelationCount/);
  assert.match(app, /sourceRelationIds/);
  assert.match(app, /evidenceTruncated/);
  assert.match(app, /Broad depends_on, external SCIP targets, name similarity, and path-only inference are excluded/);
  assert.match(app, /Registration context never reassigns the raw relation owner/);
  assert.match(app, /code-subsystem:\*/);
  assert.match(app, /raw code:node:\*/);
  assert.match(css, /\.code-map-subsystems-list/);
  assert.match(css, /\.code-map-compatibility-roles/);
});

test("Source architecture paginates all groups and raw-evidenced edges using pinned snapshot IDs", async () => {
  const sandbox: any = {
    window: { addEventListener() {} },
    location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
  };
  await runInNewContext(`${app}
    (async () => {
      const sent = [];
      renderCodeMapBoard = () => {};
      state.projectId = "chatgpt2codex";
      state.codeMap = { snapshotId: "pinned-snapshot" };
      state.codeMapSubsystems = {
        sourceIndexedAt: "indexed-at",
        nodes: Array.from({ length: 12 }, (_, n) => ({ id: "group-" + n })),
        relations: Array.from({ length: 24 }, (_, n) => ({
          id: "edge-" + n, sourceRelationIds: ["raw-edge-" + n],
        })),
        truncation: {
          subsystems: { candidateCount: 20 },
          relations: { candidateCount: 71 },
        },
      };
      api = async (path, options) => {
        sent.push({ path, ...options.body });
        const body = options.body;
        const total = body.operation === "list_subsystems" ? 20 : 71;
        const length = Math.min(body.limit, total - body.offset);
        return { query: {
          offset: body.offset, snapshotId: "pinned-snapshot", sourceIndexedAt: "indexed-at",
          ...(body.operation === "list_subsystems"
            ? { nodes: Array.from({ length }, (_, n) => ({ id: "group-" + (body.offset + n) })) }
            : { relations: Array.from({ length }, (_, n) => ({
              id: "edge-" + (body.offset + n),
              sourceRelationIds: ["raw-edge-" + (body.offset + n)],
            })) }),
        } };
      };
      await loadMoreCodeMapSubsystems("list_subsystems");
      await loadMoreCodeMapSubsystems("list_relations");
      await loadMoreCodeMapSubsystems("list_relations");
      globalThis.__paged = {
        nodeCount: state.codeMapSubsystems.nodes.length,
        edgeCount: state.codeMapSubsystems.relations.length,
        lastEvidence: state.codeMapSubsystems.relations.at(-1).sourceRelationIds[0],
        sent,
        pinned: state.codeMap.snapshotId,
      };
    })()
  `, sandbox);
  assert.equal(sandbox.__paged.nodeCount, 20);
  assert.equal(sandbox.__paged.edgeCount, 71);
  assert.equal(sandbox.__paged.lastEvidence, "raw-edge-70");
  assert.deepEqual(Array.from(sandbox.__paged.sent, (item: any) => item.offset), [12, 24, 48]);
  assert.ok(sandbox.__paged.sent.every((item: any) =>
    item.expectedSnapshotId === "pinned-snapshot" && item.expectedSourceIndexedAt === "indexed-at"));
  assert.ok(sandbox.__paged.sent.every((item: any) =>
    item.path.endsWith("/code-map/subsystems/query")));
  assert.match(app, /selectCodeMapDetail\("node", evidence\.fromNodeId\)/);
  assert.match(app, /item\.sourceRelationCount/);
  assert.match(app, /Compatibility roles · six-role Investigation sync lens/);
});

test("sparse Architecture lens exposes bounded raw call-root entrypoints without mixing ID spaces", () => {
  const sandbox: any = {
    window: { addEventListener() {} },
    location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
  };
  runInNewContext(`${app}\n;globalThis.__entrypoints = codeMapRawEntrypoints({ nodes: [
    { id: "root", kind: "function", name: "boot", canonicalIdentity: "pkg:boot", location: { path: "src/boot.ts" } },
    { id: "service", kind: "function", name: "runService", canonicalIdentity: "pkg:runService", location: { path: "src/service.ts" } },
    { id: "leaf", kind: "function", name: "persist", canonicalIdentity: "pkg:persist", location: { path: "src/storage.ts" } },
    { id: "local-root", kind: "function", name: "localRoot", canonicalIdentity: "scip:src/local.ts:local 1", location: { path: "src/local.ts" } }
  ], relations: [
    { id: "root-service", from: "root", to: "service", kind: "calls" },
    { id: "service-leaf", from: "service", to: "leaf", kind: "calls" },
    { id: "local-leaf", from: "local-root", to: "leaf", kind: "calls" }
  ] }, 8);`, sandbox);
  assert.equal(sandbox.__entrypoints.length, 1);
  assert.equal(sandbox.__entrypoints[0]?.id, "root");
  assert.match(app, /projection\.quality\?\.status === "sparse"/);
  assert.match(app, /Raw entrypoints/);
  assert.match(app, /Raw source nodes use code:node:\* IDs/);
  assert.match(app, /Investigation sync uses code-map:node:\* architecture IDs/);
  assert.match(css, /\.code-map-architecture-fallback/);
});

test("Code Map indexing failure preserves a visible last-good raw source snapshot state", () => {
  assert.match(app, /codeMapIndexError/);
  assert.match(app, /last-good snapshot/);
  assert.match(app, /Showing the last good snapshot/);
  assert.match(css, /\.code-map-banner\.warning/);
  assert.match(app, /map\.freshness === "stale"/);
  assert.match(app, /Existing results remain available/);
  assert.match(app, /Refresh \/ Re-index/);
});

test("Code Map inspector remains a desktop side panel and mobile bottom sheet", () => {
  assert.match(css, /\.code-map-inspector \{/);
  assert.match(css, /width: 330px/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.code-map-inspector \{ top: auto; left: 8px; right: 8px; bottom: 8px/);
});

test("Phase 4 exposes durable CodeScope Task context from both Code and Quest surfaces", () => {
  assert.match(app, /Related Tasks/);
  assert.match(app, /createTaskForCodeScope/);
  assert.match(app, /\/code-scope-tasks/);
  assert.match(app, /Code scopes/);
  assert.match(app, /attachTaskCodeScope/);
  assert.match(app, /detachTaskCodeScope/);
  assert.match(app, /No CodeScope attached\. This Task remains valid without one\./);
  assert.match(app, /codeScopeBindings/);
  assert.match(app, /nearestWorkGroup/);
  assert.match(app, /parentByChild/);
  assert.match(app, /Work Group/);
  assert.match(app, /descendantTaskIds\(task\.id\)/);
  assert.match(app, /uniqueScopeCount/);
  assert.match(app, /descendant binding/);
  assert.match(css, /\.code-scope-task-row/);
  assert.match(css, /\.code-scope-task-group/);
  assert.match(css, /\.task-code-scope-row\.stale/);
});

test("a late Code Map response cannot overwrite the newer relinked binding", async () => {
  const sandbox: any = {
    window: { addEventListener() {} },
    location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
  };
  await runInNewContext(`${app}
    ;(async () => {
      const pending = [];
      state.projectId = "project-a";
      renderCodeMapBoard = () => {};
      resetSourceStructure = () => {};
      loadCodeMapSubsystems = async () => null;
      api = () => new Promise(resolve => pending.push(resolve));
      const older = loadCodeMap();
      const newer = loadCodeMap();
      pending[1]({codeScopeBindings:[{id:"binding",revision:3,state:"active",codeNodeId:"new-node"}]});
      await newer;
      pending[0]({codeScopeBindings:[{id:"binding",revision:2,state:"relinkable",codeNodeId:"old-node"}]});
      await older;
      globalThis.__binding = state.codeMap.codeScopeBindings[0];
      globalThis.__loading = state.codeMapLoading;
    })()
  `, sandbox);
  assert.equal(sandbox.__binding.codeNodeId, "new-node");
  assert.equal(sandbox.__binding.state, "active");
  assert.equal(sandbox.__loading, false);
});

test("late task drawer reads cannot replace a newer Work Group or reopen a closed drawer", async () => {
  const sandbox: any = { window: { addEventListener() {} }, location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} }, URLSearchParams };
  await runInNewContext(`${app}\n
    ;(async () => {
      const pending = [], rendered = [];
      state.projectId = "project-a";
      api = () => new Promise(resolve => pending.push(resolve));
      renderBoard = () => {};
      renderDrawer = task => rendered.push(task.id);
      const element = { classList: {add(){},remove(){}}, setAttribute(){} };
      el["task-drawer"] = element; el["drawer-scrim"] = element;
      const finish = (offset,id) => [{task:{id}},{claim:null},{activities:[]},{artifacts:[]},{relations:[]},{codeScopeBindings:[]}]
        .forEach((value,i)=>pending[offset+i](value));
      const older = openTask("child"), newer = openTask("group");
      finish(6,"group"); await newer;
      finish(0,"child"); await older;
      const closing = openTask("child"); closeDrawer();
      finish(12,"child"); await closing;
      globalThis.__rendered = rendered.join(",");
      globalThis.__selected = state.selectedTaskId;
    })()
  `, sandbox);
  assert.equal(sandbox.__rendered, "group");
  assert.equal(sandbox.__selected, null);
});

test("Phase 5 Flow Code lens is derived from canonical bindings and stays hard bounded for large groups", () => {
  const sandbox: any = {
    window: { addEventListener() {} },
    location: { search: "" },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
  };
  runInNewContext(`${app}\n;
    const __bindings = Array.from({ length: 5000 }, (_, index) => ({
      taskId: 'task-' + index,
      codeNodeId: 'node-' + index,
      codeCanonicalIdentity: 'symbol:' + index,
      state: 'active',
      kind: 'targets',
      codeNode: { id: 'node-' + index, name: 'symbol' + index, kind: 'function' },
    }));
    state.codeMap = { codeScopeBindings: __bindings };
    globalThis.__flowLens = flowCodeScopeLensForTaskIds(new Set(__bindings.map((binding) => binding.taskId)), 40);
  `, sandbox);
  assert.equal(sandbox.__flowLens.total, 5000);
  assert.equal(sandbox.__flowLens.entries.length, 40);
  assert.equal(sandbox.__flowLens.truncated, true);
  assert.match(app, /const FLOW_CODE_LENS_SCOPE_LIMIT = 40/);
  assert.match(app, /const FLOW_CODE_LENS_INLINE_LIMIT = 6/);
  assert.match(app, /flowWorkGroupTaskIds/);
  assert.match(app, /flowCodeScopeLensForTaskIds/);
  assert.match(app, /flowWorkGroupCodeLens/);
  assert.doesNotMatch(app, /flowCodeGraphCopy|investigationCodeGraph/);
});

test("Phase 5 provides bounded Group↔Flow↔Code navigation without merging the three topologies", () => {
  assert.match(html, /id="investigation-code-lens"[^>]*>Show code</);
  assert.match(app, /relatedFlowContextForCodeScope/);
  assert.match(app, /codeMapRelatedFlowSection/);
  assert.match(app, /Show in Flow/);
  assert.match(app, /jumpToCodeScope/);
  assert.match(app, /Open Code/);
  assert.match(app, /flowCodeFocus/);
  assert.match(app, /code-focus-related/);
  assert.match(css, /\.flow-code-lens/);
  assert.match(css, /\.flow-code-scope-list[^}]*overflow-x: auto/);
  assert.match(css, /@media \(max-width: 1024px\) and \(min-width: 721px\)[\s\S]*\.flow-code-lens \{ max-height: 82px/);
});

test("Phase 6 exposes conservative relink and ephemeral Agent Follow controls", () => {
  assert.match(html, /id="agent-focus-control"/);
  assert.match(html, />Follow</);
  assert.match(html, />Pause</);
  assert.match(html, />Return to agent</);
  assert.match(app, /refreshAgentFocus/);
  assert.match(app, /agentFocusMode/);
  assert.match(app, /focus\?\.navigationIntent === "navigate"/);
  assert.match(app, /focus\.navigationIntent !== "inspect"/);
  assert.match(app, /focus\.sequence !== state\.agentFocus\?\.sequence/);
  assert.match(app, /applyLatestAgentFocus/);
  assert.match(app, /1500/);
  assert.match(app, /relinkTaskCodeScope/);
  assert.match(app, /binding\.state !== "relinkable"/);
  assert.match(css, /\.code-scope-state\.relinkable/);
  assert.match(css, /\.agent-focus-control/);
  assert.match(css, /@media \(max-width: 1024px\)[^\n]*\.agent-focus-status/);
});

test("Agent Follow presence markers stay separate from user selection and ignore background presence", () => {
  assert.match(app, /function renderAgentFocusMarkers\(\)/);
  assert.match(app, /\["focus", "navigate"\]\.includes\(focus\.navigationIntent\)/);
  assert.match(app, /data-agent-focus-session|agentFocusSession/);
  assert.match(app, /focus\.activeSurface === "quest"/);
  assert.match(app, /focus\.activeSurface === "flow"/);
  assert.match(app, /focus\.activeSurface === "code"/);
  assert.match(app, /Agent viewing/);
  assert.match(css, /\.task-card\.agent-focus-target/);
  assert.match(css, /\.investigation-node\.agent-focus-target/);
  assert.match(css, /\.investigation-group\.agent-focus-target/);
  assert.match(css, /\.code-map-tree-row\.agent-focus-target/);
  assert.match(css, /outline: 1px dashed/);
});

test("Agent Follow pauses on direct user navigation and protects active user editing context", () => {
  assert.match(app, /function pauseAgentFollow\(/);
  assert.match(app, /agentFocusMode = "paused"/);
  assert.match(app, /function resumeAgentFollow\(\)/);
  assert.match(app, /applyLatestAgentFocus\(true\)/);
  assert.match(app, /function installAgentFollowManualOverride\(\)/);
  assert.match(app, /pointerdown/);
  assert.match(app, /beforeinput/);
  assert.match(app, /wheel/);
  assert.match(app, /hasActiveUserNavigationContext/);
  assert.match(app, /taskDrawerOwner === "user"/);
  assert.match(app, /state\.agentFocusApplying = true/);
  assert.match(app, /state\.taskDrawerOwner = drawerOwner/);
  assert.match(app, /Paused/);
});

test("Agent Follow presence loss is fail-soft and cannot take down workspace navigation", () => {
  assert.match(app, /async function refreshAgentFocus\(\)/);
  assert.match(app, /if \(focus\?\.navigationIntent === "inspect"\) \{\s*renderAgentFocusControls\(\);\s*return;\s*\}/);
  assert.match(app, /catch \{\s*state\.agentFocus = null;\s*renderAgentFocusControls\(\);\s*\}/);
  assert.match(app, /setInterval\(\(\) => void refreshAgentFocus\(\), 1500\)/);
});