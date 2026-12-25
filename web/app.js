const STATUSES = [
  ["inbox", "Inbox"],
  ["planned", "Planned"],
  ["ready", "Ready"],
  ["in_progress", "In Progress"],
  ["blocked", "Blocked"],
  ["review", "Review"],
  ["done", "Done"],
];

const PRIORITIES = ["low", "normal", "high", "urgent"];
const ARTIFACT_TYPES = ["file", "url", "commit", "screenshot", "operation", "log", "other"];
const CODE_MAP_TREE_PAGE_SIZE = 80;
const FLOW_CODE_LENS_SCOPE_LIMIT = 40;
const FLOW_CODE_LENS_INLINE_LIMIT = 6;
const FLOW_MEMBER_PAGE_SIZE = 24;

const state = {
  projects: [],
  projectId: null,
  viewMode: loadViewMode(),
  hideCompleted: loadHideCompleted(),
  seenDoneTaskIds: new Set(),
  seenDoneProjectId: null,
  taskHierarchy: null,
  tasks: [],
  claims: new Map(),
  selectedTaskId: null,
  activities: [],
  artifacts: [],
  relations: [],
  projectArtifacts: [],
  projectRelations: [],
  investigationGraphNodes: [],
  investigationGraphItems: [],
  investigationItemLinks: [],
  investigationItemTaskLinks: [],
  flowWorkGroups: [],
  flowWorkGroupMemberships: [],
  flowPresentation: null,
  flowMapLod: null,
  flowMapScale: null,
  flowMapLabelCandidates: null,
  flowLabelContinuity: null,
  flowMapLabelNodes: new Map(),
  flowMapLabelFrame: 0,
  flowMapLabelContext: null,
  flowFoldDepth: "saved",
  flowMiniMap: null,
  flowTraceDepth: 1,
  flowTraceCardKey: null,
  flowTraceCache: null,
  flowDrillStack: [],
  flowIsolated: false,
  flowZoomPreset: loadFlowZoomPreset(),
  flowDetailOverride: typeof location !== "undefined" ? (["overview", "cards", "full", "map"].includes(new URLSearchParams(location.search).get("flowDetail")) ? new URLSearchParams(location.search).get("flowDetail") : null) : null,
  boardPositions: new Map(),
  displayPositions: new Map(),
  investigationZoom: loadInvestigationZoom(),
  investigationPan: loadInvestigationPan(),
  investigationViewportMeta: loadInvestigationViewportMeta(),
  investigationPointers: new Map(),
  investigationGesture: null,
  flowInput: null,
  flowRenderGeneration: 0,
  investigationUndo: [],
  investigationRedo: [],
  investigationHistoryBusy: false,
  flowEditMode: false,
  selectedInvestigationNodeId: null,
  selectedFlowGroupId: null,
  flowMemberView: null,
  flowReader: null,
  flowReaderFocusVersion: 0,
  flowReaderLocating: false,
  flowCodeLensEnabled: false,
  flowCodeFocus: { groupId: null, taskId: null, codeNodeId: null },
  agentFocus: null,
  agentFocusMode: "paused",
  agentFocusLastAppliedAt: null,
  agentFocusPollTimer: null,
  agentFocusApplying: false,
  taskDrawerOwner: null,
  codeMap: { enabled: false, available: false, indexed: false, graph: null, projection: null, mode: null },
  codeMapSubsystems: null,
  codeMapSubsystemPaging: { subsystems: false, relations: false },
  codeMapSubsystemSelected: null,
  codeMapSubsystemEvidence: null,
  codeMapSubsystemError: null,
  codeMapLoading: false,
  codeMapRequestVersion: 0,
  codeMapIndexError: null,
  selectedCodeMapDetail: null,
  codeMapInspectorData: null,
  codeMapInspectorLoading: false,
  codeMapNavigationHistory: [],
  codeMapExpandedTreeKeys: new Set(),
  codeMapTreeVisibleCounts: new Map(),
  codeMapLazyTreePages: new Map(),
  codeMapLazyTreeLoading: new Set(),
  codeMapLazyTreeChildren: new Map(),
  codeMapLazyTreeError: null,
  codeMapSearchResults: null,
  codeMapSearchLoading: false,
  codeMapSearchTimer: null,
  codeMapSearchAbort: null,
  codeMapSyncPreview: null,
  codeMapSyncResult: null,
  codeMapSyncLoading: false,
  codeMapSyncFocusNodeIds: [],
  codeMapSyncFocusDeadline: 0,
  codeMapSyncFocusCentered: false,
  sourceStructure: { projectId: null, page: null, offset: 0, pathPrefix: "", selected: new Set(),
    preview: null, loading: false, error: null, requestVersion: 0, readAbort: null },
  actor: loadActor(),
  busy: false,
  boardError: null,
  boardLoadedProjectId: null,
  boardLoadVersion: 0,
};

const el = {};

window.addEventListener("DOMContentLoaded", () => {
  collectElements();
  populateStaticOptions();
  bindEvents();
  renderActor();
  void boot();
});

function collectElements() {
  [
    "project-select", "new-project-button", "new-task-button", "refresh-button", "hide-completed-control", "hide-completed-toggle", "unseen-done-count",
    "actor-id", "actor-provider", "save-actor-button", "board-loading", "board-empty", "board-error", "board-error-message", "board-error-retry",
    "project-empty", "quest-board", "kanban-board", "empty-new-task-button", "empty-new-project-button",
    "investigation-board", "investigation-canvas", "investigation-groups", "investigation-edges", "investigation-nodes",
    "investigation-controls", "investigation-edit-mode", "investigation-undo", "investigation-redo", "investigation-zoom-out", "investigation-code-lens",
    "investigation-zoom-reset", "investigation-zoom-in", "investigation-fit", "investigation-add-node", "investigation-add-group",
    "investigation-inspector", "investigation-inspector-title", "investigation-inspector-body", "investigation-inspector-close",
    "code-map-board", "code-map-status", "code-map-refresh", "code-map-scope", "code-map-scope-dialog", "code-map-scope-form", "code-map-excluded-paths", "code-map-sync", "source-structure-open", "code-map-content",
    "code-map-search", "code-map-kind-filter", "code-map-language-filter", "code-map-back",
    "code-map-inspector", "code-map-inspector-kicker", "code-map-inspector-title", "code-map-inspector-body", "code-map-inspector-close",
    "code-map-sync-dialog", "code-map-sync-close", "code-map-sync-body", "code-map-sync-recreate-row",
    "code-map-sync-recreate-detached", "code-map-sync-open-investigation", "code-map-sync-apply",
    "source-structure-dialog", "source-structure-close", "source-structure-path", "source-structure-search",
    "source-structure-status", "source-structure-candidates", "source-structure-prev",
    "source-structure-page", "source-structure-next", "source-structure-preview",
    "source-structure-result", "source-structure-apply",
    "workspace-title", "workspace-context", "workspace-nav", "agent-focus-control", "agent-focus-status",
    "agent-focus-follow", "agent-focus-free", "agent-focus-return",
    "task-drawer", "drawer-status", "drawer-title", "drawer-body", "close-drawer-button",
    "drawer-scrim", "task-dialog", "task-form", "task-dialog-title", "task-id", "task-title",
    "task-description", "task-goal", "task-status", "task-priority", "task-tags", "task-more", "project-dialog",
    "project-form", "project-name", "project-description", "toast", "connection-label",
  ].forEach((id) => { el[id] = document.getElementById(id); });
}

function populateStaticOptions() {
  el["task-status"].replaceChildren(...STATUSES.map(([value, label]) => option(value, label)));
  el["task-priority"].replaceChildren(...PRIORITIES.map((value) => option(value, capitalize(value))));
}

function bindEvents() {
  window.addEventListener("resize", () => {
    if (resizeFlowInput()) return;
    cancelFlowInput();
    const old=state.flowMiniMap?.viewportCenter;
    if(state.viewMode==="investigation"&&currentFlowDetail()==="map"&&old){
      const next=flowResizeCenter(flowEffectiveViewport());
      state.investigationPan.x+=next.x-old.x;
      state.investigationPan.y+=next.y-old.y;
      if (state.flowReader && window.innerWidth <= 1024) {
        state.flowReader.camera = flowReaderCamera();
      }
      applyInvestigationViewport();
      keepFlowSelectionVisible();
    }else updateFlowMiniMapViewport();
    scheduleFlowMapLabels(true);
  });
  el["project-select"].addEventListener("change", () => {
    pauseAgentFollow("project-change");
    state.projectId = el["project-select"].value || null;
    state.flowEditMode = false;
    localStorage.setItem("questboard.projectId", state.projectId ?? "");
    closeDrawer();
    resetCodeMapExplorerState();
    resetSourceStructure();
    void loadBoard();
  });
  el["new-project-button"].addEventListener("click", openProjectDialog);
  el["empty-new-project-button"].addEventListener("click", openProjectDialog);
  el["new-task-button"].addEventListener("click", () => openTaskDialog());
  el["empty-new-task-button"].addEventListener("click", () => openTaskDialog());
  el["refresh-button"].addEventListener("click", () => void refreshAll());
  el["agent-focus-follow"].addEventListener("click", resumeAgentFollow);
  el["agent-focus-free"].addEventListener("click", () => pauseAgentFollow("explicit-pause"));
  el["agent-focus-return"].addEventListener("click", () => void applyLatestAgentFocus(true));
  el["hide-completed-toggle"].addEventListener("change", () => {
    pauseAgentFollow("quest-filter");
    state.hideCompleted = el["hide-completed-toggle"].checked;
    localStorage.setItem("questboard.hideCompleted", String(state.hideCompleted));
    renderBoard();
  });
  el["board-error-retry"].addEventListener("click", () => void refreshAll());
  el["code-map-refresh"].addEventListener("click", () => void refreshCodeMap());
  el["code-map-scope"].addEventListener("click", openCodeMapScope);
  el["code-map-scope-form"].addEventListener("submit", (event) => void saveCodeMapScope(event));
  el["code-map-sync"].addEventListener("click", () => { pauseAgentFollow("code-sync"); void openCodeMapSyncPreview(); });
  el["source-structure-open"].addEventListener("click", () => { pauseAgentFollow("source-structure"); void openSourceStructure(); });
  el["source-structure-close"].addEventListener("click", () => el["source-structure-dialog"].close());
  el["source-structure-dialog"].addEventListener("close", () => {
    state.sourceStructure.readAbort?.abort();
    state.sourceStructure.readAbort = null;
    state.sourceStructure.requestVersion += 1;
    state.sourceStructure.loading = false;
  });
  el["source-structure-search"].addEventListener("click", () => void loadSourceStructurePage(0,
    el["source-structure-path"].value.trim()));
  el["source-structure-path"].addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void loadSourceStructurePage(0,
      el["source-structure-path"].value.trim()); }
  });
  el["source-structure-prev"].addEventListener("click", () => void loadSourceStructurePage(
    Math.max(0, state.sourceStructure.offset - 12), state.sourceStructure.pathPrefix));
  el["source-structure-next"].addEventListener("click", () => {
    const page = state.sourceStructure.page;
    if (page?.hasMore) void loadSourceStructurePage(page.nextOffset, state.sourceStructure.pathPrefix);
  });
  el["source-structure-preview"].addEventListener("click", () => void previewSourceStructure());
  // No Apply event handler by design: actor headers and UI confirmation cannot grant server permission.
  el["code-map-search"].addEventListener("input", () => { pauseAgentFollow("code-search"); scheduleCodeMapSearch(); });
  el["code-map-kind-filter"].addEventListener("change", () => { pauseAgentFollow("code-filter"); void runCodeMapSearch(); });
  el["code-map-language-filter"].addEventListener("change", () => { pauseAgentFollow("code-filter"); void runCodeMapSearch(); });
  el["code-map-back"].addEventListener("click", () => { pauseAgentFollow("code-history"); navigateCodeMapBack(); });
  el["code-map-inspector-close"].addEventListener("click", () => { pauseAgentFollow("code-selection"); clearCodeMapSelection(); });
  el["code-map-sync-close"].addEventListener("click", () => el["code-map-sync-dialog"].close());
  el["code-map-sync-recreate-detached"].addEventListener("change", renderCodeMapSyncDialog);
  el["code-map-sync-apply"].addEventListener("click", () => void applyCodeMapSync());
  el["code-map-sync-open-investigation"].addEventListener("click", () => void openInvestigationFromCodeMapSync());
  el["workspace-nav"].querySelectorAll("[data-board-view]").forEach((button) => {
    button.addEventListener("click", () => {
      pauseAgentFollow("surface-navigation");
      setViewMode(button.dataset.boardView);
    });
  });
  el["investigation-edit-mode"].addEventListener("click", () => {
    if (state.investigationHistoryBusy || state.flowDrillStack.length) return;
    cancelFlowInput();
    resetFlowReader();
    state.flowEditMode = !state.flowEditMode;
    syncFlowPaperToolbar();
    document.getElementById("flow-display-settings").open = false;
    if (state.flowPresentation) redrawFlowDrill();
    else renderInvestigationControls();
  });
  el["investigation-undo"].addEventListener("click", () => void undoInvestigationMove());
  el["investigation-redo"].addEventListener("click", () => void redoInvestigationMove());
  el["investigation-zoom-out"].addEventListener("click", () => setInvestigationZoom(state.investigationZoom / 1.2));
  el["investigation-zoom-reset"].addEventListener("click", resetInvestigationViewport);
  el["investigation-zoom-in"].addEventListener("click", () => setInvestigationZoom(state.investigationZoom * 1.2));
  el["investigation-fit"].addEventListener("click", fitInvestigationContent);
  document.getElementById("flow-fit-roots").addEventListener("click", fitFlowRoots);
  document.getElementById("flow-fold-depth").addEventListener("change", event => {
    cancelFlowInput();
    state.flowFoldDepth = event.target.value;
    redrawFlowDrill();
  });
  bindFlowMiniMap();
  document.getElementById("flow-zoom-detail").addEventListener("change", event => {
    cancelFlowInput();
    resetFlowReader();
    state.flowZoomPreset = event.target.value;
    syncFlowPaperToolbar();
    localStorage.setItem("questboard.flowZoomPreset", state.flowZoomPreset);
    refreshFlowDetail();
    renderInvestigationControls();
  });
  el["investigation-code-lens"].addEventListener("click", toggleFlowCodeLens);
  const displaySettings=document.getElementById("flow-display-settings");
  document.addEventListener("pointerdown",event=>{
    if(displaySettings.open&&!displaySettings.contains(event.target))displaySettings.open=false;
  });
  displaySettings.addEventListener("keydown",event=>{
    if(event.key==="Escape"&&displaySettings.open){
      event.preventDefault();event.stopPropagation();displaySettings.open=false;
      displaySettings.querySelector("summary").focus();
    }
  });
  displaySettings.addEventListener("toggle",()=>scheduleFlowMapLabels());
  el["investigation-inspector-close"].addEventListener("click", () => {
    if (!closeFlowBundle() && !closeFlowReader()) clearInvestigationSelection();
  });
  document.getElementById("investigation-inspector-toggle").addEventListener("click", () => {
    setFlowInspectorCollapsed(!el["investigation-inspector"].classList.contains("inspector-collapsed"));
    keepFlowSelectionVisible();
  });
  el["investigation-add-node"].addEventListener("click", () => void createInvestigationNodeFromPrompt());
  el["investigation-add-group"].addEventListener("click", () => void createFlowWorkGroupFromPrompt());
  bindFlowPaperToolbar();
  bindInvestigationViewportGestures();
  installAgentFollowManualOverride();
  el["save-actor-button"].addEventListener("click", saveActor);
  el["task-form"].addEventListener("submit", (event) => void saveTask(event));
  el["project-form"].addEventListener("submit", (event) => void saveProject(event));
  el["close-drawer-button"].addEventListener("click", closeDrawer);
  el["drawer-scrim"].addEventListener("click", closeDrawer);
  document.querySelectorAll("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => document.getElementById(button.dataset.closeDialog)?.close());
  });
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || (event.key === "Escape" && event.repeat)) return;
    if (event.key === "Escape" && state.viewMode === "investigation" &&
        !isEditingTarget(event.target) && !document.querySelector("dialog[open]") && !state.selectedTaskId && closeFlowBundle()) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape" && state.viewMode === "investigation" && state.flowReader &&
        !isEditingTarget(event.target) && !document.querySelector("dialog[open]") && !state.selectedTaskId) {
      event.preventDefault();
      backFlowReader();
      return;
    }
    if (event.key === "Escape" && state.viewMode === "investigation" &&
        state.flowDrillStack.length && !isEditingTarget(event.target) &&
        !document.querySelector("dialog[open]") && !state.selectedTaskId) {
      event.preventDefault();
      leaveFlowGroup(state.flowDrillStack.length - 1);
      return;
    }
    if (event.key === "Escape") closeDrawer();
    if (state.viewMode !== "investigation" || isEditingTarget(event.target)) return;
    const modifier = event.metaKey || event.ctrlKey;
    if (!state.flowEditMode) return;
    if (modifier && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) void redoInvestigationMove();
      else void undoInvestigationMove();
    } else if (modifier && event.key.toLowerCase() === "y") {
      event.preventDefault();
      void redoInvestigationMove();
    }
  });
}

// Keep a single owner for each command. Only move the live controls on a
// surface change, never copy their values or run this on a pan/zoom frame.
let flowPaperToolbar = null;
function bindFlowPaperToolbar() {
  const byId = id => document.getElementById(id);
  const shell = document.querySelector(".app-shell");
  const menu = byId("flow-display-settings");
  const more = menu.querySelector("summary");
  const fit = el["investigation-fit"];
  const theme = byId("flow-paper-theme");
  const mini = byId("flow-paper-minimap");
  const placements = [];
  const place = (destination, ...elements) => {
    for (const control of elements) {
      const home = document.createComment("Flow toolbar return point");
      control.before(home);
      placements.push({ control, home, host:byId(destination) });
    }
  };
  place("flow-paper-project", el["project-select"]);
  place("flow-paper-navigation", el["workspace-nav"]);
  place("flow-paper-zoom", document.querySelector(".flow-zoom-controls"));
  place("flow-paper-actions", el["investigation-edit-mode"], el["investigation-add-node"], el["investigation-add-group"]);
  place("flow-paper-workspace", el["refresh-button"], el["new-project-button"], el["agent-focus-control"], document.querySelector(".identity-settings"));
  const stored = localStorage.getItem("questboard.flowMapTheme");
  theme.value = ["light", "dark"].includes(stored) ? stored : "system";
  shell.dataset.flowTheme = theme.value;
  theme.addEventListener("change", () => {
    shell.dataset.flowTheme = theme.value;
    localStorage.setItem("questboard.flowMapTheme", theme.value);
  });
  mini.addEventListener("change", () => {
    shell.classList.toggle("flow-show-minimap", mini.checked);
    updateFlowMiniMapViewport();
    scheduleFlowMapLabels();
  });
  const closeSearch = bindFlowPaperSearch(byId("flow-paper-search"), byId("flow-paper-results"));
  // These live in the toolbar, independent of label collision slots.
  for (const key of ["map:outside","map:overlap"]) {
    const button=node("button","flow-map-overflow");
    button.hidden=true;
    button.type="button";
    button.dataset.flowPlaceMenu=key;
    button.addEventListener("click",()=>{
      menu.open=false;
      openFlowPlaceList(button);
    });
    byId("flow-display-options").prepend(button);
  }
  flowPaperToolbar = { shell, placements, menu, more, fit, closeSearch, active:false };
}

function syncFlowPaperToolbar() {
  const bar = flowPaperToolbar;
  if (!bar) return;
  const active = state.viewMode === "investigation" && Boolean(state.projectId) && !state.boardError
    && !state.flowEditMode && currentFlowDetail() === "map";
  if (bar.active === active) return;
  bar.active = active;
  const editing = document.activeElement === el["investigation-edit-mode"];
  const detailFocused = document.activeElement === document.getElementById("flow-zoom-detail");
  bar.menu.open = false;
  bar.closeSearch();
  for (const {control, home, host} of bar.placements) {
    if (active) host.append(control);
    else home.after(control);
  }
  bar.more.textContent = active ? "⋯" : "View";
  if (active) bar.more.setAttribute("aria-label", "지도 도구 더보기");
  else bar.more.removeAttribute("aria-label");
  bar.fit.textContent = active ? "전체" : "Fit";
  bar.fit.title = active ? "전체 지도 보기" : "Fit nodes to view";
  bar.shell.classList.toggle("flow-paper-mode", active);
  if (editing) (active ? bar.more : el["investigation-edit-mode"]).focus({ preventScroll:true });
  else if (detailFocused) bar.more.focus({ preventScroll:true });
}

// Search the loaded project, including children hidden by a folded group.
// Clicking a result starts a reading session; locating it is a separate act.
function bindFlowPaperSearch(input, results) {
  const search = input.parentElement;
  function close() {
    input.value = "";
    if (results.classList.contains("hidden")) return;
    results.classList.add("hidden");
    results.replaceChildren();
    scheduleFlowMapLabels();
  }
  function showResults() {
    const term = input.value.trim().normalize().toLowerCase();
    if (!term) { close(); return; }
    const sources = [["flow_work_group", state.flowWorkGroups, "그룹"]];
    if (state.investigationGraphNodes.length) sources.push(["investigation_node", state.investigationGraphNodes, "카드"]);
    else sources.push(["task", state.tasks, "할 일"], ["artifact", state.projectArtifacts, "자료"]);
    const rows = [];
    outer: for (const [type, entries, kind] of sources) {
      for (const entry of entries) {
        if (!entry.title.normalize().toLowerCase().includes(term)) continue;
        if (rows.length === FLOW_MEMBER_PAGE_SIZE) {
          rows.push(node("p", "", "결과가 더 있습니다. 검색어를 좁혀 주세요."));
          break outer;
        }
        const key = boardNodeKey(type, entry.id);
        const owner = type === "flow_work_group" ? entry.parentGroupId : state.flowPresentation?.members.get(key);
        const group = owner && flowWorkGroupById(owner);
        const button = node("button", "flow-search-result");
        button.type = "button";
        button.dataset.flowSearchKey = key;
        button.append(node("strong", "", entry.title), node("small", "", group ? kind + " · " + flowWorkGroupPathLabel(group) : kind));
        rows.push(button);
      }
    }
    if (!rows.length) rows.push(node("p", "", "일치하는 그룹이나 카드가 없습니다."));
    results.replaceChildren(...rows);
    results.scrollTop = 0;
    results.classList.remove("hidden");
    scheduleFlowMapLabels();
  }
  input.addEventListener("input", showResults);
  results.addEventListener("click", event => {
    const button = event.target.closest("[data-flow-search-key]");
    if (!button) return;
    const key = button.dataset.flowSearchKey;
    input.blur();
    close();
    openFlowReadTarget(key, "search");
  });
  search.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      input.focus({ preventScroll:true });
      return;
    }
    if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      results.querySelector("button")?.click();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const down = event.key === "ArrowDown";
    const target = event.target === input ? (down ? results.querySelector("button") : null)
      : down ? event.target.nextElementSibling : event.target.previousElementSibling ?? input;
    if (target === input || target instanceof HTMLButtonElement) {
      event.preventDefault();
      target.focus();
    }
  });
  document.addEventListener("pointerdown", event => {
    if (!results.classList.contains("hidden") && !search.contains(event.target)) close();
  }, true);
  document.addEventListener("focusin", event => {
    if (!results.classList.contains("hidden") && !search.contains(event.target)) close();
  });
  return close;
}

function isEditingTarget(target) {
  return target instanceof HTMLElement
    && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

async function boot() {
  try {
    await loadProjects();
    await loadBoard();
    startAgentFocusPolling();
    setConnection("Local board · connected");
  } catch (error) {
    fail(error);
  }
}

function startAgentFocusPolling() {
  if (state.agentFocusPollTimer) return;
  void refreshAgentFocus();
  state.agentFocusPollTimer = window.setInterval(() => void refreshAgentFocus(), 1500);
}

async function refreshAgentFocus() {
  if (!state.projectId) {
    state.agentFocus = null;
    renderAgentFocusControls();
    return;
  }
  try {
    const { focus } = await api(`/projects/${encodeURIComponent(state.projectId)}/agent-focus`);
    if (focus?.navigationIntent === "inspect") {
      renderAgentFocusControls();
      return;
    }
    const changed = Boolean(focus && (
      focus.sessionId !== state.agentFocus?.sessionId
      || focus.sequence !== state.agentFocus?.sequence
      || focus.updatedAt !== state.agentFocus?.updatedAt
    ));
    state.agentFocus = focus || null;
    renderAgentFocusControls();
    if (changed && state.agentFocusMode === "follow" && focus?.navigationIntent === "navigate") {
      await applyLatestAgentFocus();
    }
  } catch {
    state.agentFocus = null;
    renderAgentFocusControls();
  }
}

function renderAgentFocusControls() {
  const control = el["agent-focus-control"];
  if (!control) return;
  const focus = state.agentFocus;
  const visible = Boolean(focus && focus.navigationIntent !== "inspect" && focus.navigationIntent !== "idle");
  control.classList.toggle("hidden", !visible);
  renderAgentFocusMarkers();
  if (!visible) return;
  const surface = focus.activeSurface || "work";
  const paused = state.agentFocusMode === "paused";
  el["agent-focus-status"].textContent = `Agent viewing · ${surface} · ${focus.sessionId}${paused ? " · Paused" : ""}`;
  el["agent-focus-follow"].classList.toggle("active", state.agentFocusMode === "follow");
  el["agent-focus-free"].classList.toggle("active", paused);
  el["agent-focus-free"].textContent = paused ? "Paused" : "Pause";
  el["agent-focus-return"].classList.toggle("hidden", state.agentFocusMode === "follow");
  el["agent-focus-return"].textContent = "Return to agent";
}

function pauseAgentFollow(reason = "manual") {
  if (state.agentFocusMode !== "follow") return false;
  state.agentFocusMode = "paused";
  if (reason === "drawer-interaction") state.taskDrawerOwner = "user";
  renderAgentFocusControls();
  return true;
}

function resumeAgentFollow() {
  state.agentFocusMode = "follow";
  renderAgentFocusControls();
  void applyLatestAgentFocus(true);
}

function hasActiveUserNavigationContext() {
  if (el["task-dialog"]?.open || el["project-dialog"]?.open || el["code-map-scope-dialog"]?.open || el["code-map-sync-dialog"]?.open || el["source-structure-dialog"]?.open) return true;
  return Boolean(el["task-drawer"]?.classList.contains("open") && state.taskDrawerOwner === "user");
}

function installAgentFollowManualOverride() {
  const manualRootSelector = "#board-shell, #task-drawer, #task-dialog, #project-dialog, #code-map-scope-dialog, #code-map-sync-dialog, #source-structure-dialog";
  const manualTarget = (target) => target instanceof Element && Boolean(target.closest(manualRootSelector)) && !target.closest("#agent-focus-control");
  const markDrawerUserOwned = (target) => {
    if (target instanceof Element && target.closest("#task-drawer")) state.taskDrawerOwner = "user";
  };
  document.addEventListener("pointerdown", (event) => {
    if (!manualTarget(event.target)) return;
    markDrawerUserOwned(event.target);
    pauseAgentFollow(event.target instanceof Element && event.target.closest("#task-drawer") ? "drawer-interaction" : "pointer-navigation");
  }, true);
  document.addEventListener("wheel", (event) => {
    if (!manualTarget(event.target)) return;
    markDrawerUserOwned(event.target);
    pauseAgentFollow(event.target instanceof Element && event.target.closest("#task-drawer") ? "drawer-interaction" : "scroll-navigation");
  }, { capture: true, passive: true });
  document.addEventListener("beforeinput", (event) => {
    if (!manualTarget(event.target)) return;
    markDrawerUserOwned(event.target);
    pauseAgentFollow(event.target instanceof Element && event.target.closest("#task-drawer") ? "drawer-interaction" : "edit-navigation");
  }, true);
  document.addEventListener("keydown", (event) => {
    if (!manualTarget(event.target)) return;
    if (!["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"].includes(event.key)) return;
    markDrawerUserOwned(event.target);
    pauseAgentFollow(event.target instanceof Element && event.target.closest("#task-drawer") ? "drawer-interaction" : "keyboard-navigation");
  }, true);
}

function renderAgentFocusMarkers() {
  document.querySelectorAll(".agent-focus-target").forEach((target) => {
    target.classList.remove("agent-focus-target");
    delete target.dataset.agentFocusSession;
  });
  const focus = state.agentFocus;
  if (!focus || focus.projectId !== state.projectId || !["focus", "navigate"].includes(focus.navigationIntent)) return;
  const mark = (target) => {
    if (!(target instanceof HTMLElement)) return;
    target.classList.add("agent-focus-target");
    target.dataset.agentFocusSession = focus.sessionId;
  };

  if (focus.activeSurface === "quest" && focus.taskId) {
    mark(el["kanban-board"]?.querySelector(`[data-task-id="${CSS.escape(focus.taskId)}"]`));
    return;
  }
  if (focus.activeSurface === "flow") {
    if (focus.focusedEntityType === "flow_node" && focus.flowNodeId) {
      mark([...el["investigation-nodes"].children].find((target) => target.dataset.entityType === "investigation_node" && target.dataset.entityId === focus.flowNodeId));
      return;
    }
    if (focus.focusedEntityType === "work_group" && focus.workGroupId) {
      mark(flowWorkGroupShell(focus.workGroupId));
      return;
    }
    if (focus.taskId) {
      mark([...el["investigation-nodes"].children].find((target) => target.dataset.entityType === "task" && target.dataset.entityId === focus.taskId));
      el["investigation-groups"].querySelectorAll(`[data-flow-task-id="${CSS.escape(focus.taskId)}"]`).forEach(mark);
    }
    return;
  }
  if (focus.activeSurface === "code" && focus.codeScopeId) {
    el["code-map-content"].querySelectorAll(`[data-code-map-node-id="${CSS.escape(focus.codeScopeId)}"]`).forEach(mark);
    if (state.selectedCodeMapDetail?.type === "node" && state.selectedCodeMapDetail.id === focus.codeScopeId) mark(el["code-map-inspector"]);
  }
}

async function applyLatestAgentFocus(force = false) {
  const focus = state.agentFocus;
  if (!focus || focus.projectId !== state.projectId) return;
  if (!force && focus.navigationIntent !== "navigate") return;
  if (!force && hasActiveUserNavigationContext()) {
    pauseAgentFollow("active-user-context");
    return;
  }
  state.agentFocusLastAppliedAt = `${focus.sessionId}:${focus.sequence ?? focus.updatedAt}`;
  state.agentFocusApplying = true;
  try {
    if (focus.codeScopeId) {
      await jumpToCodeScope(focus.codeScopeId);
      return;
    }
    if (focus.workGroupId || focus.flowNodeId) {
      setViewMode("investigation");
      await loadBoard();
      if (focus.workGroupId) {
        state.flowCodeLensEnabled = true;
        state.flowCodeFocus = { groupId: focus.workGroupId, taskId: focus.taskId || null, codeNodeId: null };
        renderInvestigationBoard();
        requestAnimationFrame(() => flowWorkGroupShell(focus.workGroupId)?.scrollIntoView({ block: "center", inline: "center" }));
      }
      if (focus.flowNodeId && state.investigationGraphNodes.some((entry) => entry.id === focus.flowNodeId)) {
        selectInvestigationNode(focus.flowNodeId);
      }
      return;
    }
    if (focus.taskId) {
      setViewMode("quest");
      await openTask(focus.taskId);
    }
  } finally {
    state.agentFocusApplying = false;
    renderAgentFocusMarkers();
  }
}

async function refreshAll() {
  if (state.busy) return;
  try {
    setBusy(true);
    await loadProjects();
    await loadBoard();
    if (state.selectedTaskId) await openTask(state.selectedTaskId);
    toast("Board refreshed");
  } catch (error) {
    fail(error);
    await loadCodeMap().catch(() => {});
  } finally {
    setBusy(false);
  }
}

async function loadProjects() {
  const { projects } = await api("/projects");
  state.projects = projects;
  const remembered = localStorage.getItem("questboard.projectId");
  const currentStillExists = projects.some((project) => project.id === state.projectId);
  const rememberedExists = projects.some((project) => project.id === remembered);
  if (!currentStillExists) {
    state.projectId = rememberedExists ? remembered : projects[0]?.id ?? null;
  }
  renderProjectSelect();
}

function renderProjectSelect() {
  el["project-select"].replaceChildren(
    ...state.projects.map((project) => option(project.id, project.name)),
  );
  el["project-select"].disabled = state.projects.length === 0;
  el["new-task-button"].disabled = !state.projectId;
  if (state.projectId) el["project-select"].value = state.projectId;
}

async function loadBoard() {
  resetFlowReader();
  const projectId = state.projectId;
  if (state.boardLoadedProjectId !== projectId) {
    resetFlowDrill();
    state.flowMapLod = null;
    state.flowMemberView = null;
    state.flowFoldDepth = "saved";
    state.flowTraceCardKey = null;
    state.selectedInvestigationNodeId = null;
    state.selectedFlowGroupId = null;
  }
  cancelFlowInput();
  const loadVersion = ++state.boardLoadVersion;
  if (!state.projectId) {
    state.boardLoadedProjectId = null;
    state.boardError = null;
    state.taskHierarchy = null;
    state.tasks = [];
    state.claims.clear();
    state.projectArtifacts = [];
    state.projectRelations = [];
    state.investigationGraphNodes = [];
    state.investigationGraphItems = [];
    state.investigationItemLinks = [];
    state.investigationItemTaskLinks = [];
    state.flowWorkGroups = [];
    state.flowWorkGroupMemberships = [];
    state.agentFocus = null;
    state.boardPositions.clear();
    state.displayPositions.clear();
    state.codeMap = { enabled: false, available: false, indexed: false, graph: null, projection: null, mode: null };
    state.codeMapSubsystems = null;
    state.codeMapIndexError = null;
    resetCodeMapExplorerState();
    state.codeMapSyncPreview = null;
    state.codeMapSyncResult = null;
    state.codeMapSyncFocusNodeIds = [];
    resetInvestigationHistory();
    renderBoard();
    return;
  }
  if (state.boardLoadedProjectId !== projectId || state.boardError) {
    showBoardLoading(true);
    state.codeMapSyncPreview = null;
  }
  try {
    const [graph, hierarchyResponse] = await Promise.all([
      api(`/projects/${encodeURIComponent(projectId)}/investigation/graph`),
      api(`/projects/${encodeURIComponent(projectId)}/task-hierarchy`),
    ]);
    if (state.projectId !== projectId || state.boardLoadVersion !== loadVersion) return;
    // A reader can open on the previous graph while this request is pending.
    resetFlowReader();
    const { tasks, claims, artifacts, relations, positions, nodes, items, itemLinks, itemTaskLinks, flowWorkGroups, flowWorkGroupMemberships } = graph;
    state.tasks = tasks;
    state.taskHierarchy = hierarchyResponse.hierarchy;
    syncSeenDoneTasks();
    state.projectArtifacts = artifacts;
    state.projectRelations = relations;
    state.investigationGraphNodes = nodes;
    state.investigationGraphItems = items;
    state.investigationItemLinks = itemLinks;
    state.investigationItemTaskLinks = itemTaskLinks;
    state.flowWorkGroups = flowWorkGroups || [];
    state.flowWorkGroupMemberships = flowWorkGroupMemberships || [];
    reconcileFlowDrill();
    state.boardPositions = new Map(positions.map((position) => [boardNodeKey(position.entityType, position.entityId), position]));
    resetInvestigationHistory();
    state.claims = new Map(claims.map((claim) => [claim.taskId, claim]));
    state.boardError = null;
    state.boardLoadedProjectId = projectId;
    void refreshAgentFocus();
    renderBoard();
    if (state.viewMode === "code-map" || state.viewMode === "investigation") {
      void loadCodeMapContext().catch(fail);
    }
  } catch (error) {
    if (state.projectId !== projectId || state.boardLoadVersion !== loadVersion) return;
    state.boardError = error instanceof Error ? error.message : String(error);
    renderBoard();
    throw error;
  }
}

function renderBoard() {
  showBoardLoading(false);
  const noProject = !state.projectId;
  const hasQuestContent = state.tasks.length > 0;
  const hasCurrentContent = state.viewMode === "quest" ? hasQuestContent : Boolean(state.projectId);
  const hasError = Boolean(state.boardError);
  el["board-error"].classList.toggle("hidden", !hasError);
  el["board-error-message"].textContent = state.boardError || "QuestBoard could not load this project.";
  el["project-empty"].classList.toggle("hidden", hasError || !noProject);
  el["board-empty"].classList.toggle("hidden", hasError || noProject || hasCurrentContent);
  el["quest-board"].classList.toggle("hidden", hasError || noProject || !hasQuestContent || state.viewMode !== "quest");
  el["investigation-board"].classList.toggle("hidden", hasError || noProject || state.viewMode !== "investigation");
  el["code-map-board"].classList.toggle("hidden", hasError || noProject || state.viewMode !== "code-map");
  renderViewSwitch();
  if (hasError) return;
  if (noProject || !hasCurrentContent) {
    if (state.viewMode === "quest") {
      el["kanban-board"].replaceChildren();
    }
    else if (state.viewMode === "investigation") clearInvestigationBoard();
    else el["code-map-content"].replaceChildren();
    return;
  }

  if (state.viewMode === "investigation") {
    renderInvestigationBoard();
    return;
  }

  if (state.viewMode === "code-map") {
    renderCodeMapBoard();
    return;
  }

  const columns = STATUSES.flatMap(([status, label]) => {
    const column = node("section", "kanban-column");
    column.dataset.status = status;
    const statusTasks = state.tasks.filter((task) => task.status === status);
    const tasks = statusTasks.filter(shouldShowQuestTask);
    if (status === "done" && state.hideCompleted && tasks.length === 0) return [];
    const heading = node("header", "column-header");
    const title = node("div", "column-title");
    title.append(node("span", `status-dot status-${status}`), text(label));
    const count = node("span", "column-count", String(tasks.length));
    heading.append(title, count);
    const list = node("div", "card-list");
    list.dataset.status = status;
    list.addEventListener("dragover", (event) => {
      event.preventDefault();
      list.classList.add("drop-target");
    });
    list.addEventListener("dragleave", () => list.classList.remove("drop-target"));
    list.addEventListener("drop", (event) => {
      event.preventDefault();
      list.classList.remove("drop-target");
      const taskId = event.dataTransfer?.getData("text/questboard-task");
      if (taskId) void moveTask(taskId, status);
    });
    tasks.forEach((task) => list.append(renderTaskCard(task)));
    column.append(heading, list);
    return [column];
  });
  el["kanban-board"].replaceChildren(...columns);
}

function setViewMode(mode) {
  if (!["quest", "investigation", "code-map"].includes(mode)) return;
  cancelFlowInput();
  if (mode !== state.viewMode) resetFlowReader();
  if (mode !== "investigation") state.flowEditMode = false;
  state.viewMode = mode;
  localStorage.setItem("questboard.viewMode", mode);
  closeDrawer();
  if ((mode === "code-map" || mode === "investigation") && state.projectId) {
    void loadCodeMapContext().catch(fail);
  }
  renderBoard();
}

function loadViewMode() {
  const requested = new URLSearchParams(globalThis.location?.search ?? "").get("view");
  if (["quest", "investigation", "code-map"].includes(requested)) return requested;
  const stored = localStorage.getItem("questboard.viewMode");
  return ["quest", "investigation", "code-map"].includes(stored) ? stored : "quest";
}

function loadHideCompleted() {
  const stored = localStorage.getItem("questboard.hideCompleted");
  return stored === null ? true : stored === "true";
}

function seenDoneStorageKey(projectId) {
  return `questboard.seenDoneTasks.${projectId}`;
}

function seenDoneInitKey(projectId) {
  return `questboard.seenDoneTasksInitialized.${projectId}`;
}

function persistSeenDoneTasks() {
  if (!state.projectId) return;
  localStorage.setItem(seenDoneStorageKey(state.projectId), JSON.stringify([...state.seenDoneTaskIds]));
}

function syncSeenDoneTasks() {
  if (!state.projectId) {
    state.seenDoneTaskIds = new Set();
    state.seenDoneProjectId = null;
    return;
  }
  if (state.seenDoneProjectId !== state.projectId) {
    try {
      const stored = JSON.parse(localStorage.getItem(seenDoneStorageKey(state.projectId)) || "[]");
      state.seenDoneTaskIds = new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
    } catch {
      state.seenDoneTaskIds = new Set();
    }
    state.seenDoneProjectId = state.projectId;
  }
  const initKey = seenDoneInitKey(state.projectId);
  if (localStorage.getItem(initKey) !== "1") {
    state.seenDoneTaskIds = new Set(state.tasks.filter((task) => task.status === "done").map((task) => task.id));
    localStorage.setItem(initKey, "1");
    persistSeenDoneTasks();
    return;
  }
  let changed = false;
  state.tasks.forEach((task) => {
    if (task.status !== "done" && state.seenDoneTaskIds.delete(task.id)) changed = true;
  });
  if (changed) persistSeenDoneTasks();
}

function markDoneTaskSeen(taskId) {
  if (!state.projectId || state.seenDoneTaskIds.has(taskId)) return;
  state.seenDoneTaskIds.add(taskId);
  persistSeenDoneTasks();
}

function taskById(taskId) {
  return taskId ? state.tasks.find((task) => task.id === taskId) ?? null : null;
}

function hierarchyChildren(taskId) {
  return state.taskHierarchy?.childrenByParent?.[taskId] ?? [];
}

function isGroupTask(taskId) {
  return hierarchyChildren(taskId).length > 0;
}

function descendantTaskIds(taskId) {
  const descendants = [];
  const pending = [...hierarchyChildren(taskId)];
  const visited = new Set();
  while (pending.length > 0) {
    const current = pending.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    descendants.push(current);
    pending.push(...hierarchyChildren(current));
  }
  return descendants;
}

function nearestWorkGroup(taskId) {
  if (isGroupTask(taskId)) return taskById(taskId);
  const visited = new Set();
  let current = state.taskHierarchy?.parentByChild?.[taskId];
  while (current && !visited.has(current)) {
    visited.add(current);
    if (isGroupTask(current)) return taskById(current);
    current = state.taskHierarchy?.parentByChild?.[current];
  }
  return null;
}

function shouldShowQuestTask(task) {
  if (!state.hideCompleted || task.id === state.selectedTaskId) return true;
  if (task.status !== "done") return true;
  return !state.seenDoneTaskIds.has(task.id);
}

function renderDoneFilterControl() {
  if (!el["hide-completed-toggle"]) return;
  el["hide-completed-toggle"].checked = state.hideCompleted;
  const unseen = state.tasks.filter((task) => task.status === "done" && !state.seenDoneTaskIds.has(task.id)).length;
  el["unseen-done-count"].textContent = unseen > 0 ? `${unseen} new` : "";
  el["unseen-done-count"].classList.toggle("hidden", unseen === 0);
}

function loadFlowZoomPreset() {
  const stored = localStorage.getItem("questboard.flowZoomPreset");
  return stored === "full" ? "full" : "map";
}

function currentFlowDetail() {
  if (state.flowDetailOverride && !(state.flowEditMode && state.flowDetailOverride === "map")) return state.flowDetailOverride;
  if (state.flowEditMode || state.flowZoomPreset === "full") return "full";
  if (state.flowZoomPreset === "map") return "map";
  if (state.flowDrillStack.length) return "full";
  const [overview, full] = state.flowZoomPreset.split(",").map(Number);
  const zoom = state.investigationZoom * 100;
  return zoom < overview ? "overview" : zoom < full ? "cards" : "full";
}

// Stored, unclipped widths determine *one* semantic state. Cache
// preparation and route emphasis still use the 216–264px band.
const FLOW_REVEAL = 232;
// Paint only: the same ramp on either side of the ownership change.
const FLOW_SURFACE_START = 157, FLOW_SURFACE_END = 348;
function computeFlowMapLod() {
  const groups = new Map(state.flowWorkGroups.map(g => [g.id,g]));
  const opened = new Set(state.flowDrillStack.map(entry => entry.groupId));
  const widths = new Map();
  const widthOf = group => {
    if (widths.has(group.id)) return widths.get(group.id);
    const parent=groups.get(group.parentGroupId);
    const width=Math.min(Math.max(1,group.width),
      parent && !opened.has(parent.id) ? widthOf(parent)/1.25 : Infinity);
    widths.set(group.id,width);
    return width;
  };
  for (const group of groups.values()) widthOf(group);
  // The paper map always shows the compact card. Full and Fixed keep
  // their independent body presets; there is no second map threshold.
  const cards=new Set([...el["investigation-nodes"].children].map(card=>
    boardNodeKey(card.dataset.entityType,card.dataset.entityId)));
  return flowMapLevelAt({widths,groupIds:new Set(groups.keys()),cardKeys:cards,
    compactCards:cards},state.investigationZoom);
}

function flowMapLevelAt(base,z) {
  const summarized=new Set();
  let low=0, high=Infinity;
  for (const [id,width] of base.widths) {
    const threshold=FLOW_REVEAL/width;
    if (z<threshold) { summarized.add(id); high=Math.min(high,threshold); }
    else low=Math.max(low,threshold);
  }
  return {...base,summarized,low,high};
}

function refreshFlowDetail() {
  if (!state.flowPresentation || state.viewMode !== "investigation") return;
  const detail=currentFlowDetail();
  if (detail===state.flowPresentation.detail) {
    if (detail==="map" && state.flowMapScale) return advanceFlowMapScale(state.flowMapScale);
    return;
  }
  renderInvestigationGroups();
  syncInvestigationCanvasBounds();
  drawInvestigationEdges();
}

// A scene owns its measured world and at most one neighbour. Only the
// committed stage is attached to the board, used by hit testing and read
// by assistive technology. Neither a preview nor a cache can own a link.
function beginFlowMapScale(presentation,nodes) {
  const world=presentation.mapWorld, base=state.flowMapLod;
  if (!world || !base?.widths || !base.widths.size) return;
  const widths=new Map(), groups=new Map(state.flowWorkGroups.map(g=>[g.id,g]));
  for (const [id,width] of base.widths) {
    if (presentation.opened.has(id) || !world.groups.has(id)) continue;
    let parent=id;
    while (parent && !presentation.folded.has(parent)) parent=groups.get(parent)?.parentGroupId;
    if (!parent) widths.set(id,width);
  }
  if (!widths.size) return;
  const lod=state.flowMapLod=flowMapLevelAt({...base,widths},state.investigationZoom);
  const rows=new Map([...widths].map(([id,width])=>[id,{id,width,children:[]}]));
  for (const [key,rect] of world.cards)
    rows.get(presentation.members.get(key))?.children.push({rect,card:rect.owner});
  for (const [id,rect] of world.groups)
    rows.get(groups.get(id)?.parentGroupId)?.children.push({rect,id});
  const scene=state.flowMapScale={
    active:{presentation,nodes,lod}, adjacent:null, world, rows, groups, frame:0,
    generation:state.flowRenderGeneration, project:state.projectId, load:state.boardLoadVersion,
    reduced:matchMedia("(prefers-reduced-motion: reduce)").matches,
    paintAlpha:CSS.supports("fill","context-stroke") && CSS.supports("stroke","color-mix(in srgb, red 50%, transparent)"),
    ink:new Set(), preview:[], lastZoom:state.investigationZoom
  };
  indexFlowMapInk(scene);
}

function indexFlowMapInk(scene) {
  for (const element of scene.ink) element.style.removeProperty("--flow-surface-ink");
  scene.ink.clear();
  const p=scene.active.presentation;
  const shells=new Map([...el["investigation-groups"].children].map(e=>[e.dataset.flowWorkGroupId,e]));
  for (const row of scene.rows.values()) {
    row.opacity=row.strength=row.wireInk=null;
    row.edges=[];
    row.internal=[];
    row.gates=[];
    for (const item of row.children) item.owner=item.card ?? shells.get(item.id);
  }
  const parent=key=>{
    if (!key.startsWith("flow_work_group:")) return p.members.get(key);
    const id=key.slice("flow_work_group:".length);
    return p.summarized.has(id) ? id : scene.groups.get(id)?.parentGroupId;
  };
  for (const edge of p.edges) {
    if (!edge.readerPath) continue;
    const a=parent(edge.from), b=parent(edge.to);
    if (a && a===b) scene.rows.get(a)?.internal.push(edge.readerPath);
    else scene.rows.get(a)?.edges.push(edge.readerPath);
    if (a!==b) scene.rows.get(b)?.edges.push(edge.readerPath);
  }
  for (const gate of p.routeGates ?? []) scene.rows.get(gate.id)?.gates.push(gate);
  scene.inkZoom=null;
}

function paintFlowMapScale(scene,layout) {
  const z=state.investigationZoom, p=scene.active.presentation, pan=state.investigationPan;
  if (scene.reduced) {
    if (scene.inkZoom===null) for (const gate of p.routeGates ?? []) paintFlowMapGate(gate,0);
    scene.inkZoom=z;
    return;
  }
  if (scene.inkZoom===z && !scene.showingPreview) return;
  scene.showingPreview=false;
  let count=0;
  const fade=t=>t*t*(3-2*t);
  for (const row of scene.rows.values()) {
    if (p.hiddenGroups.has(row.id)) continue;
    const w=row.width*z, closed=p.summarized.has(row.id);
    // During a large reversal a dense adjacent graph can take several
    // frames to prepare. Keep the old, still-operable surface visible.
    const at=closed ? w : Math.max(w,FLOW_REVEAL-2);
    const mix=fade(clamp((at-FLOW_SURFACE_START)/(FLOW_SURFACE_END-FLOW_SURFACE_START),0,1));
    // Real incoming and outgoing directions stay legible on both sides
    // of the boundary. No duplicate path, marker or focusable ghost.
    if (scene.inkZoom!==z) {
      const strength=.87+.13*fade(clamp(Math.abs(w-FLOW_REVEAL)/(w<FLOW_REVEAL?16:32),0,1));
      if (row.gates.length) {
        const reach=fade(clamp((w-FLOW_SURFACE_START)/(FLOW_REVEAL-2-FLOW_SURFACE_START),0,1));
        for (const gate of row.gates) paintFlowMapGate(gate,reach);
      }
      if (row.internal.length) {
        // A newly disclosed connection has no owner below the handoff.
        // Fade the whole SVG path (including its marker), not the shaft alone.
        const ink=fade(clamp((w-FLOW_REVEAL)/64,0,1));
        if (ink!==row.wireInk) {
          // Paint the shaft and its context-stroke marker together; applying
          // SVG opacity to hundreds of paths creates an offscreen layer each.
          const paint=ink===1 ? "" : "color-mix(in srgb, var(--flow-wire) "+(ink*100)+"%, transparent)";
          const toggle=row.wireInk==null || (ink<.01)!==(row.wireInk<.01);
          for (const path of row.internal) {
            if (scene.paintAlpha) path.style.setProperty("--flow-road-ink",paint);
            else path.style.opacity=ink===1?"":String(ink);
            if (toggle) {
              path.style.visibility=ink<.01?"hidden":"";
              path.style.pointerEvents=ink<.01?"none":"";
            }
          }
          row.wireInk=ink;
        }
      }
      const opacity=closed ? 1 : mix;
      if (row.opacity!==opacity) {
        for (const {owner} of row.children) {
          if (opacity===1) { owner.style.removeProperty("--flow-surface-ink"); scene.ink.delete(owner); }
          else { owner.style.setProperty("--flow-surface-ink",String(opacity)); scene.ink.add(owner); }
        }
        row.opacity=opacity;
      }
      if (row.strength!==strength) {
        for (const edge of row.edges) edge.style.strokeOpacity=strength===1?"":String(strength);
        row.strength=strength;
      }
    }
    if (!closed || !mix || count>=96) continue;
    scene.showingPreview=true;
    // The only pre-handoff paint: direct children's stored rectangles.
    // Budget limits affect this inert decoration, never the actual graph.
    for (const item of row.children) {
      if (count>=96) break;
      const {rect,id}=item;
      const bleed=item.sample?.folded ? Math.max(0,(item.sample.width-(rect.right-rect.left)*z)/2) : 0;
      if (rect.right*z+pan.x+bleed< -64 || rect.left*z+pan.x-bleed>layout.frame.width+64 ||
          rect.bottom*z+pan.y< -64 || rect.top*z+pan.y>layout.frame.height+64) continue;
      if (!scene.footprints) {
        const layer=scene.footprints=node("div","flow-map-footprints");
        layer.inert=true;
        layer.setAttribute("aria-hidden","true");
        el["investigation-canvas"].append(layer);
      }
      if (!count && scene.previewZoom!==z) {
        scene.footprints.style.setProperty("--flow-map-zoom",String(z));
        scene.previewZoom=z;
      }
      let tile=scene.preview[count++];
      if (!tile) {
        tile=node("i","");
        scene.footprints.append(tile);
        scene.preview.push(tile);
      }
      if (tile._box!==rect) {
        tile._box=rect;
        tile._item=item;
        tile.dataset.surface=id==null ? "card" : p.folded.has(id) ? "folded" : "group";
        tile.style.left=rect.left+"px"; tile.style.top=rect.top+"px";
        tile.style.width=(rect.right-rect.left)+"px"; tile.style.height=(rect.bottom-rect.top)+"px";
      }
      if (tile._ink!==mix) { tile.style.opacity=String(mix); tile._ink=mix; }
    }
  }
  while (scene.preview.length>count) scene.preview.pop().remove();
  scene.inkZoom=z;
}

function queueFlowMapScale(scene) {
  if (scene.frame) return;
  scene.frame=requestAnimationFrame(()=>{
    scene.frame=0;
    if (scene!==state.flowMapScale || state.flowInput?.frame || state.viewMode!=="investigation" ||
        state.flowPresentation!==scene.active.presentation || state.flowRenderGeneration!==scene.generation ||
        state.projectId!==scene.project || state.boardLoadVersion!==scene.load) return;
    if (advanceFlowMapScale(scene)) renderFlowMapLabels();
  });
}

function prepareFlowMapLevel(scene,z) {
  const lod=flowMapLevelAt(scene.active.lod,z);
  const presentation=buildFlowPresentation("map",lod);
  presentation.mapWorld=scene.world;
  const rects=new Map();
  const include=(key,r)=>{
    const {left,top,right,bottom}=r;
    rects.set(key,{left,top,right,bottom,width:right-left,height:bottom-top,
      centerX:(left+right)/2,centerY:(top+bottom)/2});
  };
  for (const [key,r] of scene.world.cards)
    if (presentation.representatives.get(key)===key) include(key,r);
  for (const [id,r] of scene.world.groups)
    if (!presentation.hiddenGroups.has(id) && (presentation.summarized.has(id) || presentation.folded.has(id)))
      include(boardNodeKey("flow_work_group",id),r);
  return {lod,presentation,build:flowEdgeBatch(presentation,rects,null,true,z)};
}

function publishFlowMapLevel(scene,next) {
  const svg=el["investigation-edges"], old=scene.active;
  const focused=document.activeElement;
  // A count button owns the existing SVG label. Its ordinal can mean
  // a different bundle in the next projection; follow the old raw link.
  const index=focused?.dataset?.flowEdgeIndex ?? focused?._entry?.owner?.dataset?.flowEdgeIndex;
  const first=index!=null && old.presentation.edges[index]?.links[0]?.id;
  scene.active=next;
  scene.adjacent=old;
  scene.dwell=null;
  renderInvestigationGroups(next.lod,next.presentation);
  // The parent bounds include the complete authored subtree at either
  // scale. Only the minimap's *visible* membership needs to change.
  // A trace cleared on one level cannot clear its detached neighbour.
  // Let the same painter reset cached classes on reattachment.
  old.hasTrace=state.flowTracePainted;
  svg.replaceChildren(...next.nodes);
  for (const id of ["flow-map-arrow","flow-pin-arrow"]) {
    const marker=document.getElementById(id);
    if (marker) sizeFlowMapArrow(marker);
  }
  svg.style.setProperty("--flow-map-zoom",String(state.investigationZoom));
  state.flowTracePainted=Boolean(state.flowTracePainted || next.hasTrace);
  applyFlowTrace();
  indexFlowMapInk(scene);
  renderFlowMiniMap();
  if (first) {
    const path=next.presentation.reader.byLink.get(first)?.readerPath;
    (path?.isConnected ? path : el["investigation-fit"])?.focus({preventScroll:true});
  }
  if (state.flowMapLabelFrame) cancelAnimationFrame(state.flowMapLabelFrame);
  state.flowMapLabelFrame=0;
  state.flowMapLabelCandidates=null;
  state.flowLabelContinuity=null;
  return true;
}

function advanceFlowMapScale(scene) {
  const z=state.investigationZoom, {low,high}=scene.active.lod;
  const crossed=z<low || z>=high;
  const direction=Math.sign(z-scene.lastZoom);
  scene.lastZoom=z;
  let desired=z;
  if (!crossed) {
    scene.dwell=null;
    // Prime only the adjacent step in the direction of travel.
    if (direction>0 && z>=high*216/FLOW_REVEAL) desired=high;
    else if (direction<0 && z<=low*264/FLOW_REVEAL) desired=low*(1-1e-8);
    else if (scene.adjacent?.build) desired=scene.adjacent.zoom;
    else return false;
  }
  let next=scene.adjacent;
  if (!next || desired<next.lod.low || desired>=next.lod.high) {
    next=scene.adjacent=prepareFlowMapLevel(scene,desired);
    next.zoom=desired;
  }
  // Keep the last complete frame while a dense adjacent graph is built.
  if (next.build) {
    const part=next.build.next();
    if (part.done) { next.nodes=part.value; next.build=null; }
    else queueFlowMapScale(scene);
  }
  if (!crossed) return false;
  const now=performance.now();
  // A second sibling can cross within the first one's dwell. Count
  // samples only for the intended interval, at the last boundary crossed.
  const boundary=z<low ? next.lod.high : next.lod.low;
  if (scene.dwell?.lod!==next.lod || scene.dwell.boundary!==boundary)
    scene.dwell={lod:next.lod,boundary,start:now,samples:0};
  const dwell=scene.dwell;
  dwell.samples++;
  if (Math.abs(z/boundary-1)*FLOW_REVEAL<=2 && (dwell.samples<2 || now-dwell.start<48)) {
    queueFlowMapScale(scene);
    return false;
  }
  if (!next.nodes) return false;
  // A down awaiting the original tap keeps its owner. A real move or
  // second contact clears tap; a paused pinch needs no pointerup at all.
  scene.deferredTap=!!state.flowInput?.tap;
  if (scene.deferredTap) return false;
  return publishFlowMapLevel(scene,next);
}

function loadInvestigationZoom() {
  const stored = Number(localStorage.getItem("questboard.investigationZoom"));
  return Number.isFinite(stored) && stored > 0 ? clamp(stored, 0.001, 2.5) : 1;
}

function loadInvestigationPan() {
  try {
    const stored = JSON.parse(localStorage.getItem("questboard.investigationPan") || "null");
    return Number.isFinite(stored?.x) && Number.isFinite(stored?.y) ? stored : { x: 0, y: 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

function loadInvestigationViewportMeta() {
  try {
    const stored = JSON.parse(localStorage.getItem("questboard.investigationViewportMeta") || "null");
    if (!stored || typeof stored.projectId !== "string") return null;
    if (!Number.isFinite(stored.width) || !Number.isFinite(stored.height)) return null;
    return stored;
  } catch {
    return null;
  }
}

function renderViewSwitch() {
  syncFlowPaperToolbar();
  el["workspace-nav"].querySelectorAll("[data-board-view]").forEach((button) => {
    const active = button.dataset.boardView === state.viewMode;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  const quest = state.viewMode === "quest";
  const investigation = state.viewMode === "investigation";
  const codeMap = state.viewMode === "code-map";
  el["investigation-controls"].classList.toggle("hidden", !investigation);
  if(!investigation)document.getElementById("flow-display-settings").open=false;
  el["new-task-button"].classList.toggle("hidden", !quest);
  el["hide-completed-control"].classList.toggle("hidden", !quest);
  el["investigation-add-node"].classList.toggle("hidden", !investigation);
  el["investigation-add-group"].classList.toggle("hidden", !investigation);
  el["code-map-refresh"].classList.toggle("hidden", !codeMap);
  el["code-map-scope"].classList.toggle("hidden", !codeMap || !state.projectId);
  if (!codeMap) el["code-map-sync"].classList.add("hidden");
  if (!codeMap) el["source-structure-open"].classList.add("hidden");
  const title = codeMap ? "Code" : investigation ? "Flow" : "Quest";
  const role = codeMap ? "Code context" : investigation ? "Work map" : "Work queue";
  const projectName = state.projects.find((project) => project.id === state.projectId)?.name;
  el["workspace-title"].textContent = title;
  el["workspace-context"].textContent = projectName ? `${projectName} · ${role}` : role;
  renderDoneFilterControl();
  renderInvestigationControls();
}

async function loadCodeMap() {
  if (!state.projectId) return;
  const projectId = state.projectId;
  const requestVersion = ++state.codeMapRequestVersion;
  const isCurrent = () => state.projectId === projectId && state.codeMapRequestVersion === requestVersion;
  state.codeMapLoading = true;
  resetSourceStructure();
  renderCodeMapBoard();
  const subsystemRead = loadCodeMapSubsystems();
  try {
    const map = await api(`/projects/${encodeURIComponent(projectId)}/code-map`);
    // Concurrent navigation or a post-mutation reload may already have
    // installed newer CodeScope bindings. Never publish an older response.
    if (!isCurrent()) return;
    state.codeMap = map;
    if (state.codeMap.boundedSourceTree) await loadCodeMapSourceTreePage("", 0);
    await subsystemRead;
    if (isCurrent()) state.codeMapIndexError = null;
  } catch (error) {
    if (isCurrent()) throw error;
  } finally {
    if (isCurrent()) {
      state.codeMapLoading = false;
      renderCodeMapBoard();
    }
  }
}

async function loadCodeMapSubsystems() {
  state.codeMapSubsystemPaging = { subsystems: false, relations: false };
  state.codeMapSubsystemSelected = null;
  state.codeMapSubsystemEvidence = null;
  state.codeMapSubsystemError = null;
  if (!state.projectId) {
    state.codeMapSubsystems = null;
    return null;
  }
  const projectId = state.projectId;
  try {
    const result = await api(`/projects/${encodeURIComponent(projectId)}/code-map/subsystems`);
    if (state.projectId === projectId) state.codeMapSubsystems = result.subsystems || null;
  } catch {
    if (state.projectId === projectId) state.codeMapSubsystems = null;
  }
  return state.codeMapSubsystems;
}

async function loadMoreCodeMapSubsystems(operation) {
  const kind = operation === "list_subsystems" ? "subsystems" : "relations";
  const current = state.codeMapSubsystems;
  const projectId = state.projectId;
  const snapshotId = state.codeMap.snapshotId;
  if (!current || !projectId || !snapshotId || state.codeMapSubsystemPaging[kind]) return;
  const previous = kind === "subsystems" ? current.nodes : current.relations;
  const candidateCount = current.truncation[kind].candidateCount;
  if (previous.length >= candidateCount) return;
  state.codeMapSubsystemPaging[kind] = true;
  state.codeMapSubsystemError = null;
  renderCodeMapBoard();
  try {
    const { query } = await api(`/projects/${encodeURIComponent(projectId)}/code-map/subsystems/query`, {
      method: "POST",
      body: {
        operation,
        offset: previous.length,
        limit: kind === "subsystems" ? 12 : 24,
        expectedSnapshotId: snapshotId,
        expectedSourceIndexedAt: current.sourceIndexedAt,
        expectedQueryId: current.queryIds?.[kind],
      },
    });
    if (state.projectId !== projectId || state.codeMap.snapshotId !== snapshotId
        || state.codeMapSubsystems !== current) return;
    if (query.snapshotId !== snapshotId || query.sourceIndexedAt !== current.sourceIndexedAt) {
      throw new Error("Source subsystem snapshot changed during pagination");
    }
    if (query.queryId !== current.queryIds?.[kind]) throw new Error("Source subsystem query changed during pagination");
    const next = kind === "subsystems" ? query.nodes : query.relations;
    if (!Array.isArray(next) || query.offset !== previous.length) throw new Error("Unexpected subsystem page");
    const seen = new Set(previous.map((item) => item.id));
    current[kind === "subsystems" ? "nodes" : "relations"] = [
      ...previous, ...next.filter((item) => !seen.has(item.id)),
    ];
  } catch (error) {
    if (state.projectId === projectId && state.codeMapSubsystems === current) {
      state.codeMapSubsystemError = `Source subsystem page unavailable: ${error.message || error}. Reload Code if the snapshot changed.`;
    }
  } finally {
    state.codeMapSubsystemPaging[kind] = false;
    renderCodeMapBoard();
  }
}

async function loadCodeMapContext() {
  const projectId = state.projectId;
  if (!projectId) return;
  const requestVersion = state.codeMapRequestVersion + 1;
  const previousPreview = state.codeMapSyncPreview;
  await loadCodeMap();
  if (state.projectId !== projectId || state.codeMapRequestVersion !== requestVersion) return;
  if (!state.codeMap.indexed || !state.codeMap.projection) {
    state.codeMapSyncPreview = null;
  } else {
    try {
      await loadCodeMapSyncPreview();
    } catch {
      if (state.projectId === projectId && state.codeMapRequestVersion === requestVersion) {
        state.codeMapSyncPreview = null;
      }
    }
  }
  if (state.projectId !== projectId || state.codeMapRequestVersion !== requestVersion) return;
  if (state.viewMode === "investigation" && state.codeMapSyncPreview !== previousPreview) {
    renderInvestigationBoard();
  } else if (state.viewMode === "code-map") {
    renderCodeMapBoard();
  }
}

async function loadCodeMapSyncPreview(selection = {}) {
  if (!state.projectId || !state.codeMap.indexed) return null;
  const projectId = state.projectId;
  const requestVersion = state.codeMapRequestVersion;
  const { preview } = await api(
    `/projects/${encodeURIComponent(projectId)}/code-map/investigation-sync/preview`,
    { method: "POST", body: selection },
  );
  if (state.projectId === projectId && state.codeMapRequestVersion === requestVersion) {
    state.codeMapSyncPreview = preview;
  }
  return preview;
}

async function refreshCodeMap() {
  if (!state.projectId || state.codeMapLoading) return;
  resetSourceStructure();
  try {
    state.codeMapLoading = true;
    setBusy(true);
    renderCodeMapBoard();
    const refreshPath = `/projects/${encodeURIComponent(state.projectId)}/code-map/refresh`;
    const started = await api(refreshPath, { method: "POST" });
    let receipt = started.refresh;
    while (receipt?.state === "running") {
      await new Promise((resolve) => setTimeout(resolve, 500));
      receipt = (await api(refreshPath)).refresh;
    }
    if (!receipt || receipt.state !== "succeeded") {
      throw new Error(receipt?.error?.message || "Code indexing failed");
    }
    state.codeMap = await api(`/projects/${encodeURIComponent(state.projectId)}/code-map`);
    if (state.codeMap.boundedSourceTree) {
      state.codeMapLazyTreePages = new Map();
      await loadCodeMapSourceTreePage("", 0);
    }
    await loadCodeMapSubsystems();
    state.codeMapIndexError = null;
    toast(receipt.mode === "cache-hit" ? "Code is current" : "Code indexed");
  } catch (error) {
    state.codeMapIndexError = error.message || "Code indexing failed";
    try {
      state.codeMap = await api(`/projects/${encodeURIComponent(state.projectId)}/code-map`);
      if (state.codeMap.boundedSourceTree) {
        state.codeMapLazyTreePages = new Map();
        await loadCodeMapSourceTreePage("", 0);
      }
      await loadCodeMapSubsystems();
    } catch {}
    fail(error);
  } finally {
    state.codeMapLoading = false;
    setBusy(false);
    renderCodeMapBoard();
  }
}

function renderCodeMapBoard() {
  if (!el["code-map-content"] || state.viewMode !== "code-map") return;
  const map = state.codeMap;
  const action = el["code-map-refresh"];
  const syncAction = el["code-map-sync"];
  const sourceAction = el["source-structure-open"];
  action.classList.toggle("hidden", state.viewMode !== "code-map");
  action.disabled = state.codeMapLoading || !map.available;
  action.textContent = state.codeMapLoading ? "Indexing…" : map.indexed ? "Re-index" : "Index code";
  action.classList.toggle("primary", !map.indexed);
  action.classList.toggle("secondary", Boolean(map.indexed));
  syncAction.classList.toggle("hidden", state.viewMode !== "code-map" || !map.indexed || !map.projection);
  syncAction.disabled = state.codeMapLoading || state.codeMapSyncLoading;
  syncAction.classList.toggle("primary", Boolean(map.indexed && map.projection));
  syncAction.classList.toggle("secondary", !map.indexed || !map.projection);
  sourceAction.classList.toggle("hidden", state.viewMode !== "code-map" || !map.indexed);
  sourceAction.disabled = state.codeMapLoading;

  if (state.codeMapLoading && !map.graph && !map.boundedSourceTree) {
    el["code-map-status"].textContent = "Indexing source graph…";
    el["code-map-content"].replaceChildren(node("div", "code-map-state", "Building the raw Code Map…"));
    return;
  }
  if (!map.available) {
    state.selectedCodeMapDetail = null;
    state.codeMapInspectorData = null;
    renderCodeMapInspector();
    if (map.enabled) {
      const provider = map.provider && map.provider !== "unknown" ? map.provider : "Code";
      el["code-map-status"].textContent = `${provider} unavailable`;
      el["code-map-content"].replaceChildren(node("div", "code-map-state", map.message || "The configured Code provider is unavailable."));
    } else {
      el["code-map-status"].textContent = "Disabled";
      el["code-map-content"].replaceChildren(node("div", "code-map-state", "Code is not enabled for this QuestBoard runtime."));
    }
    return;
  }
  if (!map.indexed || (!map.graph && !map.boundedSourceTree)) {
    state.selectedCodeMapDetail = null;
    state.codeMapInspectorData = null;
    renderCodeMapInspector();
    el["code-map-status"].textContent = "Not indexed";
    el["code-map-content"].replaceChildren(node("div", "code-map-state", "Index this project to build its source map."));
    return;
  }

  syncCodeMapSearchControls(map);
  const indexedAt = map.graph?.indexedAt ?? map.indexedAt;
  const timestamp = indexedAt ? new Date(indexedAt).toLocaleString() : "Indexed";
  const provider = map.provider && map.provider !== "unknown" ? `${map.provider} · ` : "";
  const indexFailed = Boolean(state.codeMapIndexError);
  const sourceStale = map.freshness === "stale";
  const snapshotSource = map.snapshotSource === "persisted" ? "persisted snapshot" : (map.mode || "cached");
  el["code-map-status"].textContent = indexFailed
    ? `${provider}last-good snapshot · ${timestamp} · indexing failed`
    : sourceStale
      ? `${provider}${snapshotSource} · stale · ${timestamp}`
      : `${provider}${snapshotSource} · ${timestamp}`;
  el["code-map-back"].disabled = state.codeMapNavigationHistory.length === 0;
  const shell = node("div", "code-map-explorer-shell");
  if (indexFailed) {
    shell.append(node("div", "code-map-banner warning", `Showing the last good snapshot. ${state.codeMapIndexError}`));
  } else if (sourceStale) {
    shell.append(node("div", "code-map-banner warning", "Source files changed after this Code Map snapshot. Existing results remain available; use Refresh / Re-index when you want a fresh index."));
  }
  const providerPanel = codeMapProviderPanel(map);
  if (providerPanel) shell.append(providerPanel);
  const manualRelationsPanel = codeMapManualRelationsPanel(map);
  if (manualRelationsPanel) shell.append(manualRelationsPanel);
  const searchPanel = codeMapSearchPanel();
  if (searchPanel) shell.append(searchPanel);
  const architectureLens = codeMapArchitectureLens(map);
  if (architectureLens) shell.append(architectureLens);
  if (map.boundedSourceTree) shell.append(renderCodeMapLazySourceTree(map));
  else shell.append(renderCodeMapSourceTree(map));
  el["code-map-content"].replaceChildren(shell);
  renderCodeMapInspector();
}

function resetCodeMapExplorerState() {
  if (state.codeMapSearchTimer) clearTimeout(state.codeMapSearchTimer);
  state.codeMapSearchAbort?.abort();
  state.codeMapSearchAbort = null;
  state.codeMapSearchTimer = null;
  state.selectedCodeMapDetail = null;
  state.codeMapInspectorData = null;
  state.codeMapInspectorLoading = false;
  state.codeMapNavigationHistory = [];
  state.codeMapExpandedTreeKeys = new Set();
  state.codeMapTreeVisibleCounts = new Map();
  state.codeMapLazyTreePages = new Map();
  state.codeMapLazyTreeLoading = new Set();
  state.codeMapLazyTreeChildren = new Map();
  state.codeMapLazyTreeError = null;
  state.codeMapSearchResults = null;
  state.codeMapSearchLoading = false;
  if (el["code-map-search"]) el["code-map-search"].value = "";
  if (el["code-map-kind-filter"]) el["code-map-kind-filter"].value = "";
  if (el["code-map-language-filter"]) el["code-map-language-filter"].value = "";
}

function scheduleCodeMapSearch() {
  if (state.codeMapSearchTimer) clearTimeout(state.codeMapSearchTimer);
  state.codeMapSearchAbort?.abort();
  state.codeMapSearchTimer = setTimeout(() => void runCodeMapSearch(), 180);
}

async function codeMapQuery(input, signal) {
  if (!state.projectId) throw new Error("Select a project before querying Code Map");
  const result = await api(`/projects/${encodeURIComponent(state.projectId)}/code-map/query`, {
    method: "POST",
    body: input,
    signal,
  });
  return result.query;
}

async function runCodeMapSearch() {
  if (!state.projectId || !state.codeMap.indexed) return;
  state.codeMapSearchAbort?.abort();
  const cancellation = new AbortController();
  state.codeMapSearchAbort = cancellation;
  const query = el["code-map-search"].value.trim();
  const kind = el["code-map-kind-filter"].value;
  const language = el["code-map-language-filter"].value;
  if (!query && !kind && !language) {
    state.codeMapSearchAbort = null;
    state.codeMapSearchResults = null;
    state.codeMapSearchLoading = false;
    renderCodeMapBoard();
    return;
  }

  const signature = `${query}\u0000${kind}\u0000${language}`;
  const base = {
    operation: "find_nodes",
    limit: 50,
    ...(kind ? { kinds: [kind] } : {}),
    ...(language ? { language } : {}),
  };
  state.codeMapSearchLoading = true;
  renderCodeMapBoard();
  try {
    const responses = query
      ? await Promise.all([
          codeMapQuery({ ...base, query }, cancellation.signal),
          codeMapQuery({ ...base, path: query }, cancellation.signal),
        ])
      : [await codeMapQuery(base, cancellation.signal)];
    if (cancellation.signal.aborted) return;
    if (`${el["code-map-search"].value.trim()}\u0000${el["code-map-kind-filter"].value}\u0000${el["code-map-language-filter"].value}` !== signature) return;
    const merged = new Map();
    responses.flatMap((response) => response.nodes || []).forEach((item) => merged.set(item.id, item));
    state.codeMapSearchResults = [...merged.values()].sort((left, right) =>
      (left.location?.path || "").localeCompare(right.location?.path || "")
      || (left.location?.startLine || 0) - (right.location?.startLine || 0)
      || left.name.localeCompare(right.name));
  } catch (error) {
    if (error.name !== "AbortError") fail(error);
  } finally {
    if (state.codeMapSearchAbort === cancellation) {
      state.codeMapSearchAbort = null;
      state.codeMapSearchLoading = false;
      renderCodeMapBoard();
    }
  }
}

function syncCodeMapSearchControls(map) {
  const graph = map.graph;
  const currentKind = el["code-map-kind-filter"].value;
  const currentLanguage = el["code-map-language-filter"].value;
  const kinds = [...new Set(graph ? graph.nodes.map((item) => item.kind) : (map.nodeKinds || []))].sort();
  const languages = [...new Set(graph
    ? graph.nodes.map((item) => item.language).filter(Boolean)
    : (map.providerCapabilities?.languages || []).map((item) => item.language).filter(Boolean))].sort();
  el["code-map-kind-filter"].replaceChildren(option("", "All kinds"), ...kinds.map((item) => option(item, item)));
  el["code-map-language-filter"].replaceChildren(option("", "All languages"), ...languages.map((item) => option(item, item)));
  if (kinds.includes(currentKind)) el["code-map-kind-filter"].value = currentKind;
  if (languages.includes(currentLanguage)) el["code-map-language-filter"].value = currentLanguage;
}

function codeMapSearchPanel() {
  if (!state.codeMapSearchLoading && state.codeMapSearchResults === null) return null;
  const panel = node("section", "code-map-search-results");
  if (state.codeMapSearchLoading) {
    panel.append(node("span", "code-map-search-state", "Searching raw Code Map…"));
    return panel;
  }
  const results = state.codeMapSearchResults || [];
  panel.append(node("strong", "code-map-search-title", `${results.length} search result${results.length === 1 ? "" : "s"}`));
  if (results.length === 0) {
    panel.append(node("span", "code-map-search-state", "No symbol or path matched these filters."));
    return panel;
  }
  const list = node("div", "code-map-search-list");
  results.forEach((item) => {
    const button = node("button", "code-map-search-result");
    button.type = "button";
    button.dataset.codeMapNodeId = item.id;
    button.append(
      node("strong", "code-map-search-result-title", item.name),
      node("span", "code-map-search-result-meta", `${item.kind}${item.language ? ` · ${item.language}` : ""}${item.location?.path ? ` · ${item.location.path}` : ""}`),
    );
    button.addEventListener("click", () => selectCodeMapDetail("node", item.id));
    list.append(button);
  });
  panel.append(list);
  return panel;
}

// Server-side source pages keep all raw graph nodes/relations out of the
// daemon and the browser. Folder expansion requests the next pinned page.
async function loadCodeMapSourceTreePage(pathPrefix, offset = 0) {
  if (!state.projectId || !state.codeMap.boundedSourceTree) return;
  const projectId = state.projectId;
  const pin = state.codeMap.snapshotId;
  const key = `folder:${pathPrefix}`;
  if (state.codeMapLazyTreeLoading.has(key)) return;
  state.codeMapLazyTreeLoading.add(key);
  state.codeMapLazyTreeError = null;
  renderCodeMapBoard();
  try {
    const search = new URLSearchParams({ offset: String(offset), limit: "40" });
    if (pathPrefix) search.set("pathPrefix", pathPrefix);
    if (pin) search.set("expectedSnapshotId", pin);
    const { page } = await api(`/projects/${encodeURIComponent(projectId)}/code-map/source-tree?${search}`);
    if (state.projectId !== projectId || state.codeMap.snapshotId !== pin) return;
    if (page?.pathPrefix !== pathPrefix || page?.offset !== offset || (pin && page.snapshotId !== pin)) {
      throw new Error("Source tree page changed during navigation; refresh Code Map");
    }
    const previous = offset ? state.codeMapLazyTreePages.get(pathPrefix) : null;
    if (offset && (!previous || previous.entries.length !== offset)) {
      throw new Error("Source tree pagination changed; restart from the first page");
    }
    state.codeMapLazyTreePages.set(pathPrefix, {
      ...page, entries: [...(previous?.entries || []), ...page.entries],
    });
  } catch (error) {
    if (state.projectId === projectId) state.codeMapLazyTreeError = error.message || "Source tree unavailable";
  } finally {
    state.codeMapLazyTreeLoading.delete(key);
    if (state.projectId === projectId) renderCodeMapBoard();
  }
}

async function loadCodeMapLazySymbolChildren(nodeId) {
  const key = `file:${nodeId}`;
  if (state.codeMapLazyTreeLoading.has(key) || state.codeMapLazyTreeChildren.has(nodeId)) return;
  const projectId = state.projectId;
  state.codeMapLazyTreeLoading.add(key);
  renderCodeMapBoard();
  try {
    const result = await codeMapQuery({
      operation: "hierarchy", nodeId, direction: "children", depth: 1, limit: 80,
      ...(state.codeMap.snapshotId ? { expectedSnapshotId: state.codeMap.snapshotId } : {}),
    });
    if (state.projectId === projectId) {
      state.codeMapLazyTreeChildren.set(nodeId, {
        entries: result.entries || [], truncated: result.truncated,
      });
    }
  } catch (error) {
    if (state.projectId === projectId) state.codeMapLazyTreeError = error.message || "Symbol lookup unavailable";
  } finally {
    state.codeMapLazyTreeLoading.delete(key);
    if (state.projectId === projectId) renderCodeMapBoard();
  }
}

function renderCodeMapLazySourceTree(map) {
  const panel = node("section", "code-map-source-panel");
  const heading = node("div", "code-map-source-heading");
  heading.append(
    node("strong", "code-map-source-title", "Repository source · loaded on demand"),
    node("span", "code-map-source-count", `${(map.nodeCount ?? 0).toLocaleString()} nodes · ${(map.relationCount ?? 0).toLocaleString()} relations`),
  );
  panel.append(heading);
  if (state.codeMapLazyTreeError) panel.append(node("span", "code-map-tree-empty", state.codeMapLazyTreeError));
  const tree = node("div", "code-map-tree");
  appendLazyCodeMapFolder(tree, "", 0);
  panel.append(tree);
  return panel;
}

function appendLazyCodeMapFolder(shell, pathPrefix, depth) {
  const page = state.codeMapLazyTreePages.get(pathPrefix);
  if (!page) {
    shell.append(node("span", "code-map-tree-empty",
      state.codeMapLazyTreeLoading.has(`folder:${pathPrefix}`) ? "Reading source directory…" : "Source directory not loaded"));
    return;
  }
  for (const entry of page.entries) {
    if (entry.type === "directory") {
      const expandedKey = `dir:${entry.path}`;
      const expanded = state.codeMapExpandedTreeKeys.has(expandedKey);
      const branch = node("div", "code-map-tree-branch");
      const row = node("div", "code-map-tree-row code-map-tree-directory");
      row.style.setProperty("--code-tree-depth", String(depth));
      const toggle = node("button", "code-map-tree-toggle", expanded ? "▾" : "▸");
      toggle.type = "button";
      const label = node("button", "code-map-tree-label");
      label.type = "button";
      label.append(node("span", "code-map-tree-icon", "▸"), node("strong", "code-map-tree-name", entry.name));
      const expand = () => {
        toggleCodeMapTreeKey(expandedKey);
        if (state.codeMapExpandedTreeKeys.has(expandedKey)
          && !state.codeMapLazyTreePages.has(entry.path)) void loadCodeMapSourceTreePage(entry.path);
        renderCodeMapBoard();
      };
      toggle.addEventListener("click", expand);
      label.addEventListener("click", expand);
      row.append(toggle, label);
      branch.append(row);
      if (expanded) appendLazyCodeMapFolder(branch, entry.path, depth + 1);
      shell.append(branch);
    } else if (entry.node) {
      const item = entry.node;
      const key = `node:${item.id}`;
      const expanded = state.codeMapExpandedTreeKeys.has(key);
      const row = node("div", "code-map-tree-row code-map-node code-map-node-file");
      row.style.setProperty("--code-tree-depth", String(depth));
      row.dataset.codeMapNodeId = item.id;
      const toggle = node("button", "code-map-tree-toggle", expanded ? "▾" : "▸");
      toggle.type = "button";
      toggle.addEventListener("click", () => {
        toggleCodeMapTreeKey(key);
        if (state.codeMapExpandedTreeKeys.has(key)) void loadCodeMapLazySymbolChildren(item.id);
        renderCodeMapBoard();
      });
      const label = node("button", "code-map-tree-label");
      label.type = "button";
      label.append(node("span", "code-map-tree-icon", "▤"), node("strong", "code-map-tree-name", item.name),
        node("span", "code-map-tree-meta", item.language || "file"));
      label.addEventListener("click", () => selectCodeMapDetail("node", item.id));
      row.append(toggle, label);
      shell.append(row);
      if (expanded) {
        const children = state.codeMapLazyTreeChildren.get(item.id);
        if (!children) {
          shell.append(node("span", "code-map-tree-empty", "Reading file symbols…"));
        } else {
          for (const child of children.entries) {
            const sub = child.node;
            const button = node("button", "code-map-tree-row code-map-tree-label");
            button.type = "button";
            button.style.setProperty("--code-tree-depth", String(depth + 1));
            button.dataset.codeMapNodeId = sub.id;
            button.append(node("span", "code-map-tree-icon", "•"),
              node("strong", "code-map-tree-name", sub.name),
              node("span", "code-map-tree-meta", sub.kind));
            button.addEventListener("click", () => selectCodeMapDetail("node", sub.id));
            shell.append(button);
          }
          if (children.truncated) shell.append(node("span", "code-map-tree-empty",
            "More symbols exist. Use bounded search or the selected node inspector."));
        }
      }
    }
  }
  if (page.hasMore) {
    const more = node("button", "code-map-tree-load-more-button",
      `Load 40 more · ${page.candidateCount - page.entries.length} remaining`);
    more.type = "button";
    more.disabled = state.codeMapLazyTreeLoading.has(`folder:${pathPrefix}`);
    more.addEventListener("click", () => void loadCodeMapSourceTreePage(pathPrefix, page.entries.length));
    shell.append(more);
  }
}

function renderCodeMapSourceTree(map) {
  const graph = map.graph;
  const panel = node("section", "code-map-source-panel");
  const fileNodes = graph.nodes.filter((item) => item.kind === "file");
  const heading = node("div", "code-map-source-heading");
  heading.append(
    node("strong", "code-map-source-title", "Repository source"),
    node("span", "code-map-source-count", `${fileNodes.length} files · ${graph.nodes.length} nodes · ${graph.relations.length} relations`),
  );
  panel.append(heading);

  const childrenByNode = codeMapContainsChildren(graph);
  const containedIds = new Set(graph.relations.filter((relation) => relation.kind === "contains").map((relation) => relation.to));
  const tree = buildCodeMapDirectoryTree(fileNodes);
  const unparented = graph.nodes
    .filter((item) => item.kind !== "file" && !containedIds.has(item.id))
    .sort(codeMapTreeNodeSort);
  const rootEntries = codeMapDirectoryEntries(tree);
  if (unparented.length) {
    const orphanDirectory = {
      name: "Unparented symbols",
      path: "@unparented",
      directories: new Map(),
      files: unparented,
      synthetic: true,
    };
    rootEntries.push({ type: "directory", value: orphanDirectory });
  }
  const body = node("div", "code-map-tree");
  appendCodeMapTreeChildren(body, "dir:@root", rootEntries, 0, childrenByNode);
  if (!body.childElementCount) body.append(node("span", "code-map-tree-empty", "No source nodes are available in this snapshot."));
  panel.append(body);
  return panel;
}

function buildCodeMapDirectoryTree(fileNodes) {
  const root = { name: "", path: "", directories: new Map(), files: [] };
  fileNodes.forEach((fileNode) => {
    const path = codeMapNodePath(fileNode).replace(/^\.\//, "");
    const segments = path.split("/").filter(Boolean);
    segments.pop();
    let current = root;
    let currentPath = "";
    segments.forEach((segment) => {
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      if (!current.directories.has(segment)) {
        current.directories.set(segment, { name: segment, path: currentPath, directories: new Map(), files: [] });
      }
      current = current.directories.get(segment);
    });
    current.files.push(fileNode);
  });
  return root;
}

function codeMapContainsChildren(graph) {
  const nodeById = new Map(graph.nodes.map((item) => [item.id, item]));
  const result = new Map();
  graph.relations.filter((relation) => relation.kind === "contains").forEach((relation) => {
    const child = nodeById.get(relation.to);
    if (!child) return;
    const children = result.get(relation.from) || [];
    children.push(child);
    result.set(relation.from, children);
  });
  result.forEach((items) => items.sort(codeMapTreeNodeSort));
  return result;
}

function codeMapTreeNodeSort(left, right) {
  return (left.location?.path || "").localeCompare(right.location?.path || "")
    || (left.location?.startLine || 0) - (right.location?.startLine || 0)
    || left.kind.localeCompare(right.kind)
    || left.name.localeCompare(right.name);
}

function codeMapNodePath(item) {
  if (item.location?.path) return item.location.path;
  return item.canonicalIdentity.replace(/^file:/, "");
}

function codeMapDirectoryEntries(directory) {
  return [
    ...[...directory.directories.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((value) => ({ type: "directory", value })),
    ...[...directory.files]
      .sort(codeMapTreeNodeSort)
      .map((value) => ({ type: "node", value })),
  ];
}

function codeMapTreePage(entries, visibleCount = CODE_MAP_TREE_PAGE_SIZE) {
  const normalized = Number.isInteger(visibleCount) && visibleCount > 0 ? visibleCount : CODE_MAP_TREE_PAGE_SIZE;
  const limit = Math.min(normalized, entries.length);
  return {
    visible: entries.slice(0, limit),
    remaining: Math.max(0, entries.length - limit),
  };
}

function appendCodeMapTreeChildren(shell, key, entries, depth, childrenByNode) {
  const visibleCount = state.codeMapTreeVisibleCounts.get(key) || CODE_MAP_TREE_PAGE_SIZE;
  const page = codeMapTreePage(entries, visibleCount);
  page.visible.forEach((entry) => {
    shell.append(entry.type === "directory"
      ? renderCodeMapDirectoryBranch(entry.value, depth, childrenByNode)
      : renderCodeMapNodeBranch(entry.value, depth, childrenByNode));
  });
  if (page.remaining === 0) return;
  const row = node("div", "code-map-tree-load-more");
  row.style.setProperty("--code-tree-depth", String(depth));
  const nextCount = Math.min(CODE_MAP_TREE_PAGE_SIZE, page.remaining);
  const more = node("button", "code-map-tree-load-more-button", `Load ${nextCount} more · ${page.remaining} remaining`);
  more.type = "button";
  more.addEventListener("click", () => {
    state.codeMapTreeVisibleCounts.set(key, Math.min(entries.length, visibleCount + CODE_MAP_TREE_PAGE_SIZE));
    renderCodeMapBoard();
  });
  row.append(more);
  shell.append(row);
}

function renderCodeMapDirectoryBranch(directory, depth, childrenByNode) {
  const shell = node("div", "code-map-tree-branch");
  const key = `dir:${directory.path}`;
  const expanded = state.codeMapExpandedTreeKeys.has(key);
  const row = node("div", "code-map-tree-row code-map-tree-directory");
  row.style.setProperty("--code-tree-depth", String(depth));
  const toggle = node("button", "code-map-tree-toggle", expanded ? "▾" : "▸");
  toggle.type = "button";
  toggle.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${directory.name}`);
  const label = node("button", "code-map-tree-label");
  label.type = "button";
  label.append(node("span", "code-map-tree-icon", directory.synthetic ? "◇" : "▸"), node("strong", "code-map-tree-name", directory.name));
  const expand = () => {
    toggleCodeMapTreeKey(key);
    renderCodeMapBoard();
  };
  toggle.addEventListener("click", expand);
  label.addEventListener("click", expand);
  row.append(toggle, label);
  shell.append(row);
  if (!expanded) return shell;
  appendCodeMapTreeChildren(shell, key, codeMapDirectoryEntries(directory), depth + 1, childrenByNode);
  return shell;
}

function renderCodeMapNodeBranch(item, depth, childrenByNode) {
  const shell = node("div", "code-map-tree-branch");
  const children = childrenByNode.get(item.id) || [];
  const key = `node:${item.id}`;
  const expanded = state.codeMapExpandedTreeKeys.has(key);
  const row = node("div", `code-map-tree-row code-map-node code-map-node-${item.kind}`);
  row.dataset.codeMapNodeId = item.id;
  row.style.setProperty("--code-tree-depth", String(depth));
  row.classList.toggle("selected", state.selectedCodeMapDetail?.type === "node" && state.selectedCodeMapDetail.id === item.id);
  const toggle = node("button", `code-map-tree-toggle${children.length ? "" : " empty"}`, children.length ? (expanded ? "▾" : "▸") : "·");
  toggle.type = "button";
  toggle.disabled = children.length === 0;
  if (children.length) {
    toggle.addEventListener("click", () => {
      toggleCodeMapTreeKey(key);
      renderCodeMapBoard();
    });
  }
  const label = node("button", "code-map-tree-label");
  label.type = "button";
  label.append(
    node("span", "code-map-tree-icon", item.kind === "file" ? "▤" : "•"),
    node("strong", "code-map-tree-name", item.name),
    node("span", "code-map-tree-meta", `${item.kind}${item.language ? ` · ${item.language}` : ""}`),
  );
  label.addEventListener("click", () => selectCodeMapDetail("node", item.id));
  row.append(toggle, label);
  const providers = (item.provenance || []).map((entry) => entry.providerId);
  if (providers.length) row.append(node("span", "code-map-tree-provider", providers.join(" + ")));
  shell.append(row);
  if (expanded) {
    appendCodeMapTreeChildren(
      shell,
      key,
      children.map((value) => ({ type: "node", value })),
      depth + 1,
      childrenByNode,
    );
  }
  return shell;
}

function toggleCodeMapTreeKey(key) {
  if (state.codeMapExpandedTreeKeys.has(key)) {
    state.codeMapExpandedTreeKeys.delete(key);
    state.codeMapTreeVisibleCounts.delete(key);
  } else {
    state.codeMapExpandedTreeKeys.add(key);
  }
}

function revealCodeMapNode(nodeId) {
  const graph = state.codeMap.graph;
  if (!graph) return;
  const nodeById = new Map(graph.nodes.map((item) => [item.id, item]));
  let currentId = nodeId;
  const visited = new Set();
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const parentRelation = graph.relations.find((relation) => relation.kind === "contains" && relation.to === currentId);
    if (!parentRelation) break;
    state.codeMapExpandedTreeKeys.add(`node:${parentRelation.from}`);
    currentId = parentRelation.from;
  }
  const item = nodeById.get(nodeId);
  const path = item ? codeMapNodePath(item) : "";
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  let directory = "";
  segments.forEach((segment) => {
    directory = directory ? `${directory}/${segment}` : segment;
    state.codeMapExpandedTreeKeys.add(`dir:${directory}`);
  });
}

function codeMapRawEntrypoints(graph, limit = 8) {
  const eligibleKinds = new Set(["function", "method", "class", "constructor"]);
  const nodes = graph?.nodes || [];
  const nodeById = new Map(nodes.map((item) => [item.id, item]));
  const incomingCalls = new Map();
  const crossFileOutgoing = new Map();
  const stableSymbol = (item) => Boolean(
    item
    && eligibleKinds.has(item.kind)
    && !String(item.canonicalIdentity || "").includes(":local "),
  );

  (graph?.relations || []).forEach((relation) => {
    if (relation.kind !== "calls") return;
    incomingCalls.set(relation.to, (incomingCalls.get(relation.to) || 0) + 1);
    const from = nodeById.get(relation.from);
    const to = nodeById.get(relation.to);
    if (!stableSymbol(from) || !stableSymbol(to)) return;
    const fromPath = from.location?.path || "";
    const toPath = to.location?.path || "";
    if (!fromPath || !toPath || fromPath === toPath) return;
    crossFileOutgoing.set(from.id, (crossFileOutgoing.get(from.id) || 0) + 1);
  });

  return nodes
    .filter((item) => stableSymbol(item)
      && (incomingCalls.get(item.id) || 0) === 0
      && (crossFileOutgoing.get(item.id) || 0) > 0)
    .sort((left, right) =>
      (crossFileOutgoing.get(right.id) || 0) - (crossFileOutgoing.get(left.id) || 0)
      || (left.location?.path || "").localeCompare(right.location?.path || "")
      || left.name.localeCompare(right.name))
    .slice(0, Math.max(1, limit));
}

function codeMapSparseArchitectureFallback(map) {
  if (map.projection?.quality?.status !== "sparse") return null;
  const panel = node("section", "code-map-architecture-fallback");
  panel.append(
    node("strong", "code-map-architecture-fallback-title", "Raw entrypoints"),
    node("span", "code-map-architecture-fallback-copy", "Architecture projection is sparse. Start from raw call-root candidates instead of treating the Code Map as empty."),
  );
  const candidates = codeMapRawEntrypoints(map.graph, 8);
  if (candidates.length) {
    const list = node("div", "code-map-entrypoint-list");
    candidates.forEach((item) => {
      const button = node("button", "code-map-entrypoint");
      button.type = "button";
      button.dataset.codeMapNodeId = item.id;
      button.append(
        node("strong", "code-map-entrypoint-title", item.name),
        node("span", "code-map-entrypoint-meta", `${item.kind}${item.location?.path ? ` · ${item.location.path}` : ""}`),
      );
      button.addEventListener("click", () => selectCodeMapDetail("node", item.id));
      list.append(button);
    });
    panel.append(list);
  } else {
    panel.append(node("span", "code-map-architecture-fallback-empty", "No cross-file call-root candidate was found. Use raw Source explorer search and follow callers / callees from a matching symbol."));
  }
  panel.append(node("span", "code-map-architecture-id-note", "Raw source nodes use code:node:* IDs. Investigation sync uses code-map:node:* architecture IDs; they are not interchangeable."));
  return panel;
}

function codeMapArchitectureLens(map) {
  const projection = map.projection;
  if (!projection) return null;
  const subsystemRead = state.codeMapSubsystems;
  const subsystemCount = subsystemRead?.truncation?.subsystems?.candidateCount || subsystemRead?.nodes?.length || 0;
  const relationCount = subsystemRead?.truncation?.relations?.candidateCount || subsystemRead?.relations?.length || 0;
  const sparse = projection.quality?.status === "sparse";
  const details = document.createElement("details");
  details.className = `code-map-architecture-lens${sparse ? " sparse" : ""}`;
  details.open = true;
  details.append(node(
    "summary",
    "code-map-architecture-summary",
    `Source architecture · ${subsystemCount} subsystems / ${relationCount} aggregate relations · ${projection.nodes.length} compatibility roles${sparse ? " (overcompressed)" : ""}`,
  ));

  const quality = projection.quality;
  if (quality?.reason === "overcompressed" && quality.diagnostics) {
    const metrics = quality.diagnostics;
    details.append(node(
      "p",
      "code-map-architecture-quality",
      `Compatibility roles are overcompressed: ${metrics.sourceSymbolCount.toLocaleString()} local symbols → ${projection.nodes.length} role groups (${Math.round(metrics.symbolsPerGroup)} symbols/group). This compatibility lens is not the complete source structure; use Source subsystems / Calls or raw nodes for technical navigation.`,
    ));
  }

  if (sparse) {
    const fallback = node("section", "code-map-architecture-fallback");
    fallback.append(
      node("strong", "code-map-architecture-fallback-title", "Raw entrypoints"),
      node("span", "code-map-architecture-fallback-copy", "Compatibility roles are sparse. Start from raw call-root candidates instead of treating the Code Map as empty."),
    );
    const candidates = codeMapRawEntrypoints(map.graph, 8);
    if (candidates.length) {
      const list = node("div", "code-map-entrypoint-list");
      candidates.forEach((item) => {
        const button = node("button", "code-map-entrypoint");
        button.type = "button";
        button.dataset.codeMapNodeId = item.id;
        button.append(
          node("strong", "code-map-entrypoint-title", item.name),
          node("span", "code-map-entrypoint-meta", `${item.kind}${item.location?.path ? ` · ${item.location.path}` : ""}`),
        );
        button.addEventListener("click", () => selectCodeMapDetail("node", item.id));
        list.append(button);
      });
      fallback.append(list);
    } else {
      fallback.append(node("span", "code-map-architecture-fallback-empty", "No cross-file call-root candidate was found. Use raw Source explorer search and follow callers / callees from a matching symbol."));
    }
    fallback.append(node("span", "code-map-architecture-id-note", "Raw source nodes use code:node:* IDs. Investigation sync uses code-map:node:* architecture IDs; they are not interchangeable."));
    details.append(fallback);
  }

  if (subsystemRead?.nodes?.length) {
    const section = node("section", "code-map-subsystems");
    section.append(
      node("strong", "code-map-subsystems-title", "Source subsystems / Calls · primary architecture explorer"),
      node("span", "code-map-subsystem-note", "Calls are primary. Only actual raw instantiates / implements are auxiliary. Broad depends_on, external SCIP targets, name similarity, and path-only inference are excluded from structural edges."),
      node("span", "code-map-subsystem-note", "Subsystem IDs use code-subsystem:*; notable drill-down targets use raw code:node:*. Registration context never reassigns the raw relation owner."),
      node("span", "code-map-subsystem-quality",
        `Browsing ${subsystemRead.nodes.length}/${subsystemCount} subsystems · ${subsystemRead.relations.length}/${relationCount} aggregate relations. Each aggregate retains actual raw evidence; counts are not inferred call edges.`),
    );
    const metrics = subsystemRead.quality;
    if (metrics) {
      section.append(node(
        "span",
        "code-map-subsystem-quality",
        `Bounded Source subsystem sample · ${metrics.subsystemCallEvidenceCount}/${metrics.rawCallCount} raw calls (initial overview only). Separate compatibility lens: ${metrics.compatibilityRepresentedSymbols}/${metrics.eligibleProjectLocalSymbols} local symbols, ${metrics.compatibilityCallEvidenceCount}/${metrics.rawCallCount} raw calls · ${Math.round(metrics.compatibilitySymbolsPerGroup)} symbols/group.`,
      ));
      if (metrics.languageGaps?.length) {
        section.append(node(
          "span",
          "code-map-subsystem-note",
          `Semantic language gaps · ${metrics.languageGaps.map((gap) => `${gap.language}: ${gap.gapReason.replaceAll("_", " ")}`).join(" · ")}`,
        ));
      }
    }

    const list = node("div", "code-map-subsystems-list");
    subsystemRead.nodes.forEach((item) => {
      const card = node("article", "code-map-subsystem");
      if (state.codeMapSubsystemSelected === item.id) card.classList.add("selected");
      const focus = node("button", "code-map-subsystem-focus", item.pathPrefix);
      focus.type = "button";
      focus.setAttribute("aria-pressed", String(state.codeMapSubsystemSelected === item.id));
      focus.addEventListener("click", () => {
        state.codeMapSubsystemSelected = state.codeMapSubsystemSelected === item.id ? null : item.id;
        state.codeMapSubsystemEvidence = null;
        renderCodeMapBoard();
      });
      card.append(
        focus,
        node("span", "code-map-subsystem-meta", `${item.fileCount} files · ${item.symbolCount} symbols · ${item.outgoingCrossBoundaryCallCount} outgoing calls · ${item.incomingCrossBoundaryCallCount} incoming calls`),
        node("span", "code-map-subsystem-id", item.id),
      );
      if (item.notableNodes?.length) {
        const notableList = node("div", "code-map-subsystem-notables");
        item.notableNodes.forEach((notable) => {
          const button = node("button", "code-map-subsystem-notable");
          button.type = "button";
          button.dataset.codeMapNodeId = notable.rawNodeId;
          button.append(
            node("strong", "code-map-subsystem-notable-name", notable.name),
            node("span", "code-map-subsystem-notable-meta", `${notable.roles.join(" / ") || "boundary node"} · ${notable.selectionReasons.join(", ")}`),
            notable.registrationContext
              ? node("span", "code-map-subsystem-owner-note", "Registration context · raw relation owner preserved")
              : node("span", "code-map-subsystem-owner-note", `Raw node · ${notable.rawNodeId}`),
          );
          button.addEventListener("click", () => selectCodeMapDetail("node", notable.rawNodeId));
          notableList.append(button);
        });
        card.append(notableList);
      }
      if (item.notableNodesTruncated) {
        card.append(node("span", "code-map-subsystem-note", `Notable nodes bounded to ${subsystemRead.caps.notableNodesPerSubsystem}.`));
      }
      list.append(card);
    });
    section.append(list);
    if (subsystemRead.nodes.length < subsystemCount) {
      const more = node("button", "code-map-subsystem-more", state.codeMapSubsystemPaging.subsystems
        ? "Loading subsystems…" : `Load more subsystems (${subsystemCount - subsystemRead.nodes.length} remaining)`);
      more.type = "button";
      more.disabled = state.codeMapSubsystemPaging.subsystems;
      more.addEventListener("click", () => void loadMoreCodeMapSubsystems("list_subsystems"));
      section.append(more);
    }

    if (subsystemRead.relations?.length) {
      const relations = node("div", "code-map-subsystem-relations");
      if (state.codeMapSubsystemSelected) {
        const selected = subsystemRead.nodes.find((item) => item.id === state.codeMapSubsystemSelected);
        const clear = node("button", "code-map-subsystem-more",
          `Connections for ${selected?.pathPrefix || "subsystem"} · Show all`);
        clear.type = "button";
        clear.addEventListener("click", () => {
          state.codeMapSubsystemSelected = null;
          state.codeMapSubsystemEvidence = null;
          renderCodeMapBoard();
        });
        relations.append(clear);
      }
      const visibleRelations = subsystemRead.relations.filter((item) =>
        !state.codeMapSubsystemSelected
        || item.fromSubsystemId === state.codeMapSubsystemSelected
        || item.toSubsystemId === state.codeMapSubsystemSelected);
      visibleRelations.forEach((item) => {
        const evidenceCount = item.evidenceSample?.length || item.sourceRelationIds?.length || 0;
        const entry = node("div", "code-map-subsystem-relation-entry");
        const toggle = node("button", "code-map-subsystem-relation",
          `${item.fromPathPrefix} → ${item.toPathPrefix} · ${item.kind} · ${item.sourceRelationCount} raw facts (sample ${evidenceCount})`);
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", String(state.codeMapSubsystemEvidence === item.id));
        toggle.addEventListener("click", () => {
          state.codeMapSubsystemEvidence = state.codeMapSubsystemEvidence === item.id ? null : item.id;
          renderCodeMapBoard();
        });
        entry.append(toggle);
        if (state.codeMapSubsystemEvidence === item.id) {
          const samples = node("div", "code-map-subsystem-evidence");
          (item.evidenceSample || []).forEach((evidence) => {
            const location = evidence.sourceLocation;
            const source = location?.path ? `${location.path}:${location.startLine || "?"}` : "Source location unavailable";
            const link = node("button", "code-map-subsystem-evidence-link",
              `${source} · ${evidence.label || item.kind} · ${evidence.relationId}`);
            link.type = "button";
            link.dataset.codeMapNodeId = evidence.fromNodeId;
            link.addEventListener("click", () => selectCodeMapDetail("node", evidence.fromNodeId));
            samples.append(link);
          });
          if (item.evidenceTruncated) samples.append(node("span", "code-map-subsystem-note",
            `Showing ${evidenceCount}/${item.sourceRelationCount} source facts · ${item.evidenceTruncationReason}. Inspect a raw owner for its original provenance and relationships.`));
          entry.append(samples);
        }
        relations.append(entry);
      });
      if (!visibleRelations.length) relations.append(node("span", "code-map-subsystem-note",
        "No connections in loaded pages for this subsystem. Load more relationships to inspect additional edges."));
      section.append(relations);
    }
    if (subsystemRead.relations.length < relationCount) {
      const more = node("button", "code-map-subsystem-more", state.codeMapSubsystemPaging.relations
        ? "Loading relationships…" : `Load more relationships (${relationCount - subsystemRead.relations.length} remaining)`);
      more.type = "button";
      more.disabled = state.codeMapSubsystemPaging.relations;
      more.addEventListener("click", () => void loadMoreCodeMapSubsystems("list_relations"));
      section.append(more);
    }
    if (state.codeMapSubsystemError) section.append(node("span", "code-map-subsystem-error", state.codeMapSubsystemError));
    details.append(section);
  }

  const compatibility = node("section", "code-map-compatibility-roles");
  compatibility.append(
    node("strong", "code-map-compatibility-title", "Compatibility roles · six-role Investigation sync lens"),
    node("span", "code-map-compatibility-note", "This stable code-map:node:* projection is preserved for compatibility and Investigation sync. It is not a claim that these macro roles are the complete source architecture."),
  );
  const stage = node("div", "code-map-architecture-stage");
  projection.nodes.forEach((item) => {
    const card = node("article", "code-map-architecture-card");
    card.append(
      node("span", "code-map-node-kind", item.kind.replaceAll("_", " ")),
      node("strong", "code-map-node-title", item.title),
      node("span", "code-map-node-count", `${item.memberCount ?? item.memberNodeIds?.length ?? 0} symbols`),
    );
    stage.append(card);
  });
  const relations = node("div", "code-map-architecture-relations");
  const nodeById = new Map(projection.nodes.map((item) => [item.id, item]));
  projection.relations.forEach((relation) => {
    relations.append(node("div", "code-map-architecture-relation", `${nodeById.get(relation.from)?.title || relation.from} · ${relation.kind.replaceAll("_", " ")} → ${nodeById.get(relation.to)?.title || relation.to}`));
  });
  if (projection.nodes.length) compatibility.append(stage);
  if (projection.relations.length) compatibility.append(relations);
  details.append(compatibility);
  return details;
}

function codeMapProviderPanel(map) {
  const report = map.providerCapabilities;
  if (!report?.providers?.length) return null;
  const gaps = report.languages?.filter((entry) => entry.gapReason) || [];
  const scoped = report.languages?.filter((entry) => entry.excludedFileCount > 0 && !entry.gapReason) || [];
  const notApplicable = report.languages?.filter((entry) => entry.semanticCoverage === "not_applicable" && entry.discoveredFileCount > 0) || [];
  const missing = report.providers.filter((provider) => provider.configured && !provider.available);
  const health = report.health || (report.degraded ? "degraded" : "healthy");
  const semanticCoverage = report.semanticCoverage ?? (report.indexed ? "unknown" : "not indexed");
  if (!gaps.length && !scoped.length && !notApplicable.length && !missing.length && health === "healthy" && semanticCoverage === "complete") return null;

  const panel = node("section", "code-map-provider-panel");
  panel.append(node("strong", "code-map-provider-title", "Language coverage"));
  panel.append(node("span", "code-map-provider-health", `Health: ${health} · Semantic coverage: ${semanticCoverage.replaceAll("_", " ")}`));
  if (gaps.length) {
    const list = node("div", "code-map-provider-gaps");
    gaps.forEach((entry) => {
      const denominator = entry.eligibleFileCount ?? entry.discoveredFileCount;
      list.append(node(
        "span",
        "code-map-provider-gap",
        `${entry.language}: semantic ${entry.semanticCoverage || "unavailable"} · ${entry.indexedFileCount}/${denominator} files · ${entry.gapReason.replaceAll("_", " ")}`,
      ));
    });
    panel.append(list);
  }
  if (scoped.length) {
    const list = node("div", "code-map-provider-gaps");
    scoped.forEach((entry) => {
      list.append(node(
        "span",
        "code-map-provider-gap",
        `${entry.language}: ${entry.indexedFileCount}/${entry.eligibleFileCount} eligible files indexed · ${entry.excludedFileCount} outside provider project scope`,
      ));
    });
    panel.append(list);
  }
  if (notApplicable.length) {
    const list = node("div", "code-map-provider-gaps");
    notApplicable.forEach((entry) => {
      list.append(node(
        "span",
        "code-map-provider-gap",
        `${entry.language}: ${entry.discoveredFileCount} inventory files · semantic analysis not applicable`,
      ));
    });
    panel.append(list);
  }

  missing.forEach((provider) => {
    const row = node("div", "code-map-provider-row");
    const copy = node("div", "code-map-provider-copy");
    copy.append(
      node("strong", "code-map-provider-name", provider.providerId),
      node("span", "code-map-provider-health", provider.diagnostics?.[0] || provider.health),
    );
    row.append(copy);
    if (provider.installOption) {
      const install = node("button", "secondary small", "Install provider…");
      install.type = "button";
      install.addEventListener("click", () => void showCodeMapProviderInstallRequest(provider.providerId));
      row.append(install);
    }
    panel.append(row);
  });
  return panel;
}

async function showCodeMapProviderInstallRequest(providerId) {
  try {
    const result = await api(
      `/projects/${encodeURIComponent(state.projectId)}/code-map/providers/${encodeURIComponent(providerId)}/install-request`,
      { method: "POST" },
    );
    const request = result.installRequest;
    const install = request.install;
    window.alert([
      `Provider: ${providerId}`,
      `Source: ${install.source}@${install.version}`,
      `Permissions: ${(install.permissions || []).join(", ") || "none"}`,
      `Re-index: ${install.reindexMode}`,
      "",
      "Installation has not run. It requires explicit approval in the trusted external host before any package or executable is changed.",
    ].join("\n"));
  } catch (error) {
    fail(error);
  }
}

function codeMapManualRelationsPanel(map) {
  const manualRelations = map.manualRelations || [];
  if (!manualRelations.length) return null;
  const graphNodes = new Map((map.graph?.nodes || []).map((candidate) => [candidate.id, candidate]));
  const panel = node("section", "code-map-manual-panel");
  const heading = node("div", "code-map-manual-heading");
  heading.append(
    node("strong", "code-map-manual-title", "Manual wiring"),
    node("span", "code-map-manual-count", `${manualRelations.length} relation${manualRelations.length === 1 ? "" : "s"}`),
  );
  panel.append(heading);
  manualRelations.forEach((relation) => {
    const from = graphNodes.get(relation.fromCodeNodeId)?.name || relation.fromCanonicalIdentity;
    const to = graphNodes.get(relation.toCodeNodeId)?.name || relation.toCanonicalIdentity;
    const row = node("div", `code-map-manual-relation ${relation.state === "stale" ? "stale" : "active"}`);
    const badges = node("div", "code-map-manual-badges");
    badges.append(node("span", "code-map-manual-badge", "Manual"));
    if (relation.state === "stale") badges.append(node("span", "code-map-manual-badge stale", "Stale"));
    const copy = node("div", "code-map-manual-copy");
    copy.append(
      node("strong", "code-map-manual-edge", `${from} → ${to}`),
      node("span", "code-map-manual-kind", relation.relationKind.replaceAll("_", " ")),
    );
    if (relation.label) copy.append(node("span", "code-map-manual-label", relation.label));
    if (relation.rationale) copy.append(node("span", "code-map-manual-rationale", relation.rationale));
    if (relation.staleReason) copy.append(node("span", "code-map-manual-stale-reason", relation.staleReason.replaceAll("_", " ")));
    row.append(copy, badges);
    panel.append(row);
  });
  return panel;
}

function selectCodeMapDetail(type, id) {
  if (type !== "node") return;
  void openCodeMapNode(id, { pushHistory: true });
}

async function openCodeMapNode(id, { pushHistory = false } = {}) {
  const current = state.selectedCodeMapDetail?.type === "node" ? state.selectedCodeMapDetail.id : null;
  if (pushHistory && current && current !== id) state.codeMapNavigationHistory.push(current);
  state.selectedCodeMapDetail = { type: "node", id };
  state.codeMapInspectorData = null;
  state.codeMapInspectorLoading = true;
  revealCodeMapNode(id);
  renderCodeMapBoard();
  try {
    await loadCodeMapInspector(id);
  } catch (error) {
    if (state.selectedCodeMapDetail?.id === id) state.codeMapInspectorData = { error: error.message || String(error) };
  } finally {
    if (state.selectedCodeMapDetail?.id === id) {
      state.codeMapInspectorLoading = false;
      renderCodeMapBoard();
    }
  }
}

function navigateCodeMapBack() {
  const previous = state.codeMapNavigationHistory.pop();
  if (!previous) return;
  void openCodeMapNode(previous);
}

function clearCodeMapSelection() {
  state.selectedCodeMapDetail = null;
  state.codeMapInspectorData = null;
  state.codeMapInspectorLoading = false;
  renderCodeMapBoard();
}

async function loadCodeMapInspector(nodeId) {
  const [exact, parents, children, relations] = await Promise.all([
    codeMapQuery({ operation: "get_node", nodeId }),
    codeMapQuery({ operation: "hierarchy", nodeId, direction: "parents", depth: 4, limit: 20 }),
    codeMapQuery({ operation: "hierarchy", nodeId, direction: "children", depth: 1, limit: 60 }),
    codeMapQuery({ operation: "relations", nodeId, direction: "both", limit: 100 }),
  ]);
  if (state.selectedCodeMapDetail?.id !== nodeId) return;
  state.codeMapInspectorData = {
    node: exact.node,
    parents: parents.entries || [],
    children: children.entries || [],
    relations: relations.entries || [],
    truncated: Boolean(parents.truncated || children.truncated || relations.truncated),
  };
}

function renderCodeMapInspector() {
  const inspector = el["code-map-inspector"];
  if (!inspector) return;
  const selection = state.selectedCodeMapDetail;
  if (!selection || selection.type !== "node") {
    inspector.classList.add("hidden");
    el["code-map-inspector-body"].replaceChildren();
    return;
  }
  const fallback = state.codeMap.graph?.nodes?.find((candidate) => candidate.id === selection.id);
  const data = state.codeMapInspectorData;
  const selectedNode = data?.node || fallback || (state.codeMapInspectorLoading || data?.error
    ? { id: selection.id, kind: "unknown", name: "Source node" } : null);
  if (!selectedNode) return clearCodeMapSelection();
  el["code-map-inspector-kicker"].textContent = `${selectedNode.kind}${selectedNode.language ? ` · ${selectedNode.language}` : ""}`;
  el["code-map-inspector-title"].textContent = selectedNode.name;
  if (state.codeMapInspectorLoading && !data) {
    el["code-map-inspector-body"].replaceChildren(node("div", "code-map-inspector-empty", "Loading bounded source context…"));
    inspector.classList.remove("hidden");
    return;
  }
  if (data?.error) {
    el["code-map-inspector-body"].replaceChildren(node("div", "code-map-inspector-empty", data.error));
    inspector.classList.remove("hidden");
    return;
  }

  const relations = data?.relations || [];
  const directParents = (data?.parents || []).filter((entry) => entry.depth === 1);
  const directChildren = (data?.children || []).filter((entry) => entry.depth === 1);
  const body = document.createDocumentFragment();
  body.append(codeMapBreadcrumb(data?.parents || [], selectedNode));
  body.append(codeMapInspectorSummary([
    [selectedNode.kind, "Kind"],
    [selectedNode.language || "unknown", "Language"],
    [String(relations.length), data?.truncated ? "Relations +" : "Relations"],
  ]));
  const definition = node("section", "code-map-inspector-section");
  definition.append(node("span", "code-map-inspector-section-title", "Defined at"));
  if (selectedNode.location) definition.append(codeMapLocationRow(selectedNode.location));
  else definition.append(node("span", "code-map-inspector-empty", "No source range recorded."));
  if (selectedNode.signature) definition.append(node("code", "code-map-inspector-signature", selectedNode.signature));
  body.append(definition);
  if (directParents.length) body.append(codeMapHierarchySection("Parent", directParents));
  if (directChildren.length) body.append(codeMapHierarchySection("Children", directChildren));
  codeMapRelationSections(selection.id, relations).forEach((section) => body.append(section));
  body.append(codeMapRelatedTasksSection(selection.id));
  body.append(codeMapRelatedFlowSection(selection.id));
  body.append(codeMapManualInspectorSection(selection.id));
  body.append(codeMapAdvancedSection(selectedNode));
  el["code-map-inspector-body"].replaceChildren(body);
  inspector.classList.remove("hidden");
}

function codeMapBreadcrumb(parentEntries, selectedNode) {
  const breadcrumb = node("nav", "code-map-breadcrumb");
  breadcrumb.setAttribute("aria-label", "Code hierarchy path");
  const ordered = [...parentEntries]
    .filter((entry) => entry.depth > 0)
    .sort((left, right) => right.depth - left.depth);
  ordered.forEach((entry) => {
    const button = node("button", "code-map-breadcrumb-item", entry.node.name);
    button.type = "button";
    button.addEventListener("click", () => selectCodeMapDetail("node", entry.node.id));
    breadcrumb.append(button, node("span", "code-map-breadcrumb-separator", "›"));
  });
  breadcrumb.append(node("span", "code-map-breadcrumb-current", selectedNode.name));
  return breadcrumb;
}

function codeMapHierarchySection(title, entries) {
  const section = node("section", "code-map-inspector-section");
  section.append(node("span", "code-map-inspector-section-title", title));
  const list = node("div", "code-map-inspector-list");
  entries.forEach((entry) => list.append(codeMapNavigationRow(entry.node, entry.relation)));
  section.append(list);
  return section;
}

function codeMapRelationSections(nodeId, entries) {
  const labels = {
    calls: ["Calls", "Called by"],
    depends_on: ["Depends on", "Depended on by"],
    implements: ["Implements", "Implemented by"],
    overrides: ["Overrides", "Overridden by"],
    extends: ["Extends", "Extended by"],
    references_type: ["References", "Referenced by"],
    instantiates: ["Instantiates", "Instantiated by"],
    imports: ["Imports", "Imported by"],
    reads: ["Reads", "Read by"],
    writes: ["Writes", "Written by"],
    unknown: ["Outgoing", "Incoming"],
  };
  const grouped = new Map();
  entries.filter((entry) => entry.relation.kind !== "contains").forEach((entry) => {
    const outgoing = entry.relation.from === nodeId;
    const pair = labels[entry.relation.kind] || [entry.relation.kind, entry.relation.kind];
    const title = pair[outgoing ? 0 : 1];
    const values = grouped.get(title) || [];
    values.push(entry);
    grouped.set(title, values);
  });
  return [...grouped.entries()].map(([title, values]) => {
    const section = node("section", "code-map-inspector-section");
    section.append(node("span", "code-map-inspector-section-title", title));
    const list = node("div", "code-map-inspector-list");
    values.forEach((entry) => list.append(codeMapNavigationRow(entry.node, entry.relation)));
    section.append(list);
    return section;
  });
}

function codeMapNavigationRow(target, relation) {
  const button = node("button", "code-map-relation code-map-inspector-navigation");
  button.type = "button";
  button.dataset.codeMapNodeId = target.id;
  if (relation) button.dataset.codeMapRelationId = relation.id;
  const main = node("span", "code-map-inspector-navigation-main");
  main.append(
    node("strong", "code-map-inspector-navigation-title", target.name),
    node("span", "code-map-inspector-navigation-meta", `${target.kind}${target.location?.path ? ` · ${target.location.path}` : ""}`),
  );
  button.append(main);
  if (relation) button.append(codeMapProvenanceBadges(relation.provenance || [], relation.confidence));
  button.addEventListener("click", () => selectCodeMapDetail("node", target.id));
  return button;
}

function codeMapProvenanceBadges(provenance, confidence) {
  const badges = node("span", "code-map-provenance-badges");
  provenance.forEach((entry) => {
    const manual = entry.providerId === "manual";
    badges.append(node("span", `code-map-provenance-badge${manual ? " manual" : ""}`, manual ? "Manual" : entry.providerId));
  });
  if (Number.isFinite(confidence)) badges.append(node("span", "code-map-provenance-badge confidence", `${Math.round(confidence * 100)}%`));
  return badges;
}

function codeMapManualInspectorSection(nodeId) {
  const section = node("section", "code-map-inspector-section code-map-manual-inspector");
  const head = node("div", "code-map-inspector-section-head");
  head.append(node("span", "code-map-inspector-section-title", "Manual wiring"));
  const add = node("button", "secondary small", "+ Relation");
  add.type = "button";
  add.addEventListener("click", () => void createCodeMapManualRelationFromSelection());
  head.append(add);
  section.append(head);
  const relations = (state.codeMap.manualRelations || []).filter((relation) => relation.fromCodeNodeId === nodeId || relation.toCodeNodeId === nodeId);
  if (!relations.length) {
    section.append(node("span", "code-map-inspector-empty", "No manual wiring touches this node."));
    return section;
  }
  const graphNodes = new Map((state.codeMap.graph?.nodes || []).map((item) => [item.id, item]));
  const list = node("div", "code-map-inspector-list");
  relations.forEach((relation) => {
    const otherId = relation.fromCodeNodeId === nodeId ? relation.toCodeNodeId : relation.fromCodeNodeId;
    const row = node("div", `code-map-manual-inspector-row ${relation.state}`);
    row.append(
      node("strong", "code-map-manual-edge", `${relation.fromCodeNodeId === nodeId ? "→" : "←"} ${graphNodes.get(otherId)?.name || otherId}`),
      node("span", "code-map-manual-kind", relation.relationKind.replaceAll("_", " ")),
      node("span", "code-map-manual-badge", "Manual"),
    );
    if (relation.state === "stale") row.append(node("span", "code-map-manual-badge stale", "Stale"));
    list.append(row);
  });
  section.append(list);
  return section;
}

function codeMapRelatedTasksSection(nodeId) {
  const section = node("section", "code-map-inspector-section code-scope-related-tasks");
  const head = node("div", "code-map-inspector-section-head");
  head.append(node("span", "code-map-inspector-section-title", "Related Tasks"));
  const add = node("button", "secondary small", "+ Task");
  add.type = "button";
  add.addEventListener("click", () => void createTaskForCodeScope(nodeId));
  head.append(add);
  section.append(head);
  const bindings = (state.codeMap.codeScopeBindings || []).filter((binding) => binding.codeNodeId === nodeId);
  if (!bindings.length) {
    section.append(node("span", "code-map-inspector-empty", "No Tasks are bound to this CodeScope yet."));
    return section;
  }
  const list = node("div", "code-scope-task-list");
  const grouped = new Map();
  bindings.forEach((binding) => {
    const group = nearestWorkGroup(binding.taskId);
    const key = group?.id || "__ungrouped__";
    const entry = grouped.get(key) || { group, bindings: [] };
    entry.bindings.push(binding);
    grouped.set(key, entry);
  });
  [...grouped.values()]
    .sort((left, right) => (left.group?.title || "Ungrouped").localeCompare(right.group?.title || "Ungrouped"))
    .forEach(({ group, bindings: groupBindings }) => {
      const shell = node("div", "code-scope-task-group");
      const groupHead = node("div", "code-scope-task-group-head");
      const copy = node("div", "code-scope-task-group-copy");
      copy.append(
        node("span", "code-scope-task-group-kicker", group ? "Work Group" : "Ungrouped"),
        node("strong", "code-scope-task-group-title", group?.title || "Independent Tasks"),
        node("span", "code-scope-task-group-count", `${groupBindings.length} linked Task${groupBindings.length === 1 ? "" : "s"}`),
      );
      groupHead.append(copy);
      if (group) {
        const openGroup = node("button", "button ghost compact", "Open Group");
        openGroup.type = "button";
        openGroup.addEventListener("click", () => void openTask(group.id));
        groupHead.append(openGroup);
      }
      shell.append(groupHead);
      groupBindings
        .sort((left, right) => left.task.title.localeCompare(right.task.title))
        .forEach((binding) => {
          const stateLabel = binding.state || "unverified";
          const row = node("button", `code-scope-task-row ${stateLabel}`);
          row.type = "button";
          row.append(
            node("strong", "code-scope-task-title", binding.task.title),
            node("span", "code-scope-task-meta", `${binding.kind.replaceAll("_", " ")} · ${binding.task.status}`),
            node("span", `code-scope-state ${stateLabel}`, stateLabel),
          );
          row.addEventListener("click", () => void openTask(binding.taskId));
          shell.append(row);
        });
      list.append(shell);
    });
  section.append(list);
  return section;
}

function codeMapRelatedFlowSection(nodeId) {
  const section = node("section", "code-map-inspector-section code-map-related-flow");
  const context = relatedFlowContextForCodeScope(nodeId);
  const head = node("div", "code-map-inspector-section-head");
  head.append(node("span", "code-map-inspector-section-title", "Related Flow"));
  const show = node("button", "secondary small", "Show in Flow");
  show.type = "button";
  show.disabled = context.taskIds.size === 0 && context.itemIds.size === 0 && context.groupIds.size === 0;
  show.addEventListener("click", () => void showCodeScopeInFlow(nodeId));
  head.append(show);
  section.append(head);
  if (show.disabled) {
    section.append(node("span", "code-map-inspector-empty", "No Flow work is linked through Tasks for this CodeScope."));
    return section;
  }
  const summary = node("div", "code-map-flow-summary");
  summary.append(
    node("span", "code-map-flow-stat", `${context.groupIds.size} groups`),
    node("span", "code-map-flow-stat", `${context.taskIds.size} tasks`),
    node("span", "code-map-flow-stat", `${context.itemIds.size} items`),
  );
  section.append(summary);
  const groupList = node("div", "code-map-flow-groups");
  [...context.groupIds].slice(0, 8).forEach((groupId) => {
    const group = flowWorkGroupById(groupId);
    if (group) groupList.append(node("span", "code-map-flow-group", flowWorkGroupPathLabel(group)));
  });
  if (context.groupIds.size > 8) groupList.append(node("span", "code-map-flow-group more", `+${context.groupIds.size - 8} more`));
  section.append(groupList);
  return section;
}

async function createTaskForCodeScope(codeNodeId) {
  if (!state.projectId) return;
  const title = window.prompt("Task title for this CodeScope");
  if (!title?.trim()) return;
  const goal = window.prompt("Goal (optional)", "")?.trim();
  try {
    const created = await api(`/projects/${encodeURIComponent(state.projectId)}/code-scope-tasks`, {
      method: "POST",
      actor: true,
      body: {
        codeNodeId,
        kind: "targets",
        title: title.trim(),
        ...(goal ? { goal } : {}),
      },
    });
    await loadBoard();
    if (state.viewMode === "code-map") await openCodeMapNode(codeNodeId);
    toast(`Task created for ${created.binding?.codeNode?.name || "CodeScope"}`);
  } catch (error) {
    fail(error);
  }
}

async function createCodeMapManualRelationFromSelection() {
  const fromCodeNodeId = state.selectedCodeMapDetail?.type === "node" ? state.selectedCodeMapDetail.id : null;
  if (!fromCodeNodeId || !state.projectId) return;
  const toCodeNodeId = window.prompt("Target Code node ID");
  if (!toCodeNodeId?.trim()) return;
  const relationKind = window.prompt("Relation kind (for example calls, depends_on, references_type)", "depends_on");
  if (!relationKind?.trim()) return;
  const rationale = window.prompt("Why is this manual relation known to be real?", "Verified during implementation") || undefined;
  try {
    await api(`/projects/${encodeURIComponent(state.projectId)}/code-map/manual-relations`, {
      method: "POST",
      actor: true,
      body: {
        fromCodeNodeId,
        toCodeNodeId: toCodeNodeId.trim(),
        relationKind: relationKind.trim(),
        ...(rationale ? { rationale } : {}),
      },
    });
    state.codeMap = await api(`/projects/${encodeURIComponent(state.projectId)}/code-map`);
    await loadCodeMapInspector(fromCodeNodeId);
    toast("Manual Code relation added");
  } catch (error) {
    fail(error);
  } finally {
    renderCodeMapBoard();
  }
}

function codeMapAdvancedSection(item) {
  const details = document.createElement("details");
  details.className = "code-map-advanced";
  details.append(node("summary", "code-map-advanced-summary", "Advanced identity & provenance"));
  const body = node("div", "code-map-advanced-body");
  [
    ["Node ID", item.id],
    ["Canonical", item.canonicalIdentity],
    ["Kind", item.kind],
    ["Language", item.language || "unknown"],
    ["Exported", item.exported === undefined ? "unknown" : String(item.exported)],
  ].forEach(([label, value]) => {
    const row = node("div", "code-map-advanced-row");
    row.append(node("span", "code-map-advanced-label", label), node("code", "code-map-advanced-value", value));
    body.append(row);
  });
  if (item.provenance?.length) body.append(codeMapProvenanceBadges(item.provenance));
  details.append(body);
  return details;
}

function codeMapInspectorSummary(metrics) {
  const summary = node("div", "code-map-inspector-summary");
  metrics.forEach(([value, label]) => {
    const metric = node("span", "code-map-inspector-metric");
    metric.append(node("strong", "", value), node("span", "", label));
    summary.append(metric);
  });
  return summary;
}

function codeMapLocationRow(location, label = "") {
  const row = node("div", "code-map-location");
  const line = location.startLine ? `:${location.startLine}${location.startColumn ? `:${location.startColumn}` : ""}` : "";
  row.append(node("code", "code-map-location-path", `${location.path}${line}`));
  if (label) row.append(node("span", "code-map-location-label", label));
  return row;
}

function resetSourceStructure() {
  const current = state.sourceStructure;
  current.readAbort?.abort();
  current.readAbort = null;
  current.requestVersion += 1;
  current.projectId = null;
  current.page = null;
  current.offset = 0;
  current.pathPrefix = "";
  current.selected = new Set();
  current.preview = null;
  current.loading = false;
  current.error = null;
  if (el["source-structure-dialog"]?.open) el["source-structure-dialog"].close();
}

async function openSourceStructure() {
  if (!state.projectId || !state.codeMap.indexed || state.codeMapLoading) return;
  resetSourceStructure();
  state.sourceStructure.projectId = state.projectId;
  el["source-structure-path"].value = "";
  el["source-structure-dialog"].showModal();
  await loadSourceStructurePage(0, "");
}

function sourceStructureEndpoint(action) {
  return `/projects/${encodeURIComponent(state.projectId)}/source-structure/flow-sync/${action}`;
}

async function loadSourceStructurePage(offset, pathPrefix) {
  const current = state.sourceStructure;
  if (!state.projectId || current.projectId !== state.projectId) return;
  current.readAbort?.abort();
  const cancellation = new AbortController();
  current.readAbort = cancellation;
  const sequence = ++current.requestVersion;
  const priorPage = current.page;
  const sameFilter = current.pathPrefix === pathPrefix;
  current.preview = null;
  if (!sameFilter || !priorPage) current.selected = new Set();
  current.page = null;
  current.error = null;
  current.loading = true;
  renderSourceStructure();
  try {
    if (pathPrefix.startsWith("/") || pathPrefix.includes("\\") || pathPrefix.split("/").includes("..")) {
      throw new Error("Choose a project-relative path without parent directory traversal.");
    }
    const search = new URLSearchParams({ offset: String(offset), limit: "12" });
    if (pathPrefix) search.set("pathPrefix", pathPrefix);
    if (sameFilter && priorPage?.snapshotId && priorPage.sourceIndexedAt) {
      search.set("expectedSnapshotId", priorPage.snapshotId);
      search.set("expectedSourceIndexedAt", priorPage.sourceIndexedAt);
      if (priorPage.queryId) search.set("expectedQueryId", priorPage.queryId);
    }
    const { candidates } = await api(`${sourceStructureEndpoint("candidates")}?${search}`, { signal: cancellation.signal });
    if (sequence !== current.requestVersion || current.projectId !== state.projectId) return;
    if (!candidates?.snapshotId) throw new Error("A pinned Code Map snapshot is required.");
    if (sameFilter && priorPage && (candidates.snapshotId !== priorPage.snapshotId
      || candidates.sourceIndexedAt !== priorPage.sourceIndexedAt
      || candidates.queryId !== priorPage.queryId)) current.selected = new Set();
    current.page = candidates;
    current.offset = offset;
    current.pathPrefix = pathPrefix;
  } catch (error) {
    if (sequence !== current.requestVersion) return;
    if (error.name !== "AbortError") current.error = error.message || "Source Structure candidates unavailable";
  } finally {
    if (current.readAbort === cancellation) current.readAbort = null;
    if (sequence === current.requestVersion) {
      current.loading = false;
      renderSourceStructure();
    }
  }
}

async function previewSourceStructure() {
  const current = state.sourceStructure;
  const page = current.page;
  if (!page || current.loading || !state.projectId || current.projectId !== state.projectId) return;
  const selectedSubsystemIds = [...current.selected];
  if (!selectedSubsystemIds.length || selectedSubsystemIds.length > 12) return;
  current.readAbort?.abort();
  const cancellation = new AbortController();
  current.readAbort = cancellation;
  current.preview = null;
  current.error = null;
  current.loading = true;
  const sequence = ++current.requestVersion;
  renderSourceStructure();
  try {
    const { preview } = await api(sourceStructureEndpoint("preview"), {
      method: "POST",
      signal: cancellation.signal,
      body: {
        selectionKey: "web-source-structure",
        selectedSubsystemIds,
        offset: page.offset, limit: page.limit,
        ...(current.pathPrefix ? { pathPrefix: current.pathPrefix } : {}),
        expectedSnapshotId: page.snapshotId,
        expectedSourceIndexedAt: page.sourceIndexedAt,
        expectedQueryId: page.queryId,
      },
    });
    if (sequence !== current.requestVersion || current.projectId !== state.projectId) return;
    current.preview = preview;
  } catch (error) {
    if (sequence !== current.requestVersion) return;
    if (error.name !== "AbortError") current.error = error.message || "Source Structure preview unavailable";
  } finally {
    if (current.readAbort === cancellation) current.readAbort = null;
    if (sequence === current.requestVersion) {
      current.loading = false;
      renderSourceStructure();
    }
  }
}

function renderSourceStructure() {
  const current = state.sourceStructure;
  const page = current.page;
  const candidates = el["source-structure-candidates"];
  if (!candidates) return;
  const lockedApply = el["source-structure-apply"];
  lockedApply.disabled = true;
  lockedApply.setAttribute("aria-disabled", "true");
  el["source-structure-prev"].disabled = current.loading || !page || current.offset === 0;
  el["source-structure-next"].disabled = current.loading || !page?.hasMore;
  el["source-structure-preview"].disabled = current.loading || current.selected.size === 0 || !page;
  el["source-structure-search"].disabled = current.loading;
  el["source-structure-page"].textContent = page
    ? `${page.offset + 1}–${page.offset + page.returnedCount} / ${page.candidateCount} · 12 per page`
    : "";
  el["source-structure-status"].textContent = current.loading
    ? "Reading a pinned source page…"
    : current.error || (page ? `${current.selected.size} selected across pinned pages · up to 12 nodes / 24 relations / 16 evidence samples.` : "");
  candidates.replaceChildren();
  if (page) {
    for (const item of page.nodes) {
      const label = node("label", "source-structure-choice");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = current.selected.has(item.id);
      checkbox.disabled = current.loading;
      checkbox.addEventListener("change", () => {
        current.preview = null;
        if (checkbox.checked) {
          if (current.selected.size >= 12) { checkbox.checked = false; return; }
          current.selected.add(item.id);
        } else current.selected.delete(item.id);
        renderSourceStructure();
      });
      const details = node("span", "source-structure-choice-text");
      details.append(node("strong", "", item.pathPrefix),
        node("small", "", `${item.fileCount ?? 0} files · ${item.symbolCount ?? 0} symbols`));
      label.append(checkbox, details);
      candidates.append(label);
    }
    if (!page.nodes.length) candidates.append(node("p", "source-structure-status", "No source directories in this page."));
  }
  const result = el["source-structure-result"];
  result.replaceChildren();
  const preview = current.preview;
  if (!preview) {
    result.append(node("p", "source-structure-status", "Select source directories and choose Preview selected. No Flow changes will be made."));
    return;
  }
  const heading = node("h3", "", "Flow change preview");
  const counts = codeMapSyncSummary([
    ["Create", preview.counts.create], ["Recreate", preview.counts.recreate ?? 0],
    ["Unchanged", preview.counts.unchanged],
    ["Evidence changed", preview.counts.evidence_changed], ["Stale", preview.counts.stale],
    ["Detached", preview.counts.detached], ["Blocked", preview.counts.blocked],
  ]);
  result.append(heading, counts);
  const diagnostics = preview.diagnostics || {};
  const selection = preview.selection || {};
  const notices = node("div", "source-structure-warnings");
  const warnings = [...(preview.warnings || [])];
  if (diagnostics.noSelectedRelationsReason) warnings.unshift(`No relations: ${diagnostics.noSelectedRelationsReason}`);
  if (selection.omittedEligibleRelationCount) warnings.push(`${selection.omittedEligibleRelationCount} eligible relations omitted by selection or the 24-relation cap`);
  if (selection.subsystemPage?.truncated) warnings.push("More source directories exist on other pages of this snapshot.");
  if (preview.placement) warnings.push(
    `Existing Flow: ${preview.placement.existingPlacedNodes ?? 0} positioned nodes, ${preview.placement.existingFlowGroups ?? 0} groups. `
    + `${preview.placement.newNodesUnplaced ?? 0} new cards will be placed to the right starting near (${preview.placement.estimatedFirstNode?.x ?? "?"}, ${preview.placement.estimatedFirstNode?.y ?? "?"}); browser overlap is not verified.`);
  for (const warning of new Set(warnings)) notices.append(node("p", "source-structure-warning", warning));
  result.append(notices);
  const rows = node("div", "code-map-sync-list");
  for (const item of preview.nodes || []) {
    rows.append(codeMapSyncRow("Node", item.pathPrefix || item.title || item.sourceId, item.state,
      `${item.fileCount ?? "?"} files · ${item.symbolCount ?? "?"} symbols${item.reason ? " · " + item.reason : ""}`));
  }
  for (const item of preview.relations || []) {
    const summary = `${item.fromPathPrefix || item.fromBindingId} → ${item.toPathPrefix || item.toBindingId}`;
    const row = codeMapSyncRow("Relation", summary, item.state,
      `${item.relationKind || "relation"} · ${item.evidenceCount ?? 0} raw facts${item.evidenceTruncated ? " (samples truncated)" : ""}${item.reason ? " · " + item.reason : ""}`);
    rows.append(row);
    if (item.rawRelationIds?.length) {
      const facts = node("small", "source-structure-evidence", `Evidence IDs: ${item.rawRelationIds.join(", ")}`);
      rows.append(facts);
    }
    for (const sample of item.evidenceSample || []) {
      const location = sample.sourceLocation?.path
        ? `${sample.sourceLocation.path}:${sample.sourceLocation.startLine ?? "?"}` : "location unavailable";
      rows.append(node("small", "source-structure-evidence",
        `${sample.fromSymbolName || sample.fromRawNodeId} → ${sample.toSymbolName || sample.toRawNodeId} · ${location} · ${sample.rawRelationId}`));
    }
  }
  if (!preview.relations?.length) rows.append(node("p", "source-structure-status", "No evidence-backed relations within the selection. None will be invented."));
  result.append(rows);
}

async function openCodeMapSyncPreview() {
  if (!state.projectId || !state.codeMap.indexed || state.codeMapSyncLoading) return;
  state.codeMapSyncResult = null;
  el["code-map-sync-recreate-detached"].checked = false;
  if (!el["code-map-sync-dialog"].open) el["code-map-sync-dialog"].showModal();
  try {
    state.codeMapSyncLoading = true;
    renderCodeMapSyncDialog();
    await loadCodeMapSyncPreview({ includeRelations: true, recreateDetached: false });
  } catch (error) {
    fail(error);
  } finally {
    state.codeMapSyncLoading = false;
    renderCodeMapSyncDialog();
    renderCodeMapBoard();
  }
}

function renderCodeMapSyncDialog() {
  if (!el["code-map-sync-body"]) return;
  const preview = state.codeMapSyncPreview;
  const result = state.codeMapSyncResult;
  const apply = el["code-map-sync-apply"];
  const openInvestigation = el["code-map-sync-open-investigation"];
  const recreateRow = el["code-map-sync-recreate-row"];

  if (state.codeMapSyncLoading) {
    el["code-map-sync-body"].replaceChildren(node("div", "code-map-sync-loading", result ? "Applying sync…" : "Building sync preview…"));
    apply.disabled = true;
    recreateRow.classList.add("hidden");
    openInvestigation.classList.add("hidden");
    return;
  }

  if (result) {
    const counts = result.counts;
    const summary = codeMapSyncSummary([
      ["Created nodes", counts.createdNodes],
      ["Created relations", counts.createdRelationLinks],
      ["Updated bindings", counts.updatedBindings],
      ["Unchanged", counts.unchangedNodes + counts.unchangedRelations],
      ["Stale", counts.staleBindings],
      ["Detached", counts.detachedBindings],
      ["Blocked", counts.blockedRelations],
    ]);
    const copy = node("p", "code-map-sync-result-copy", "Sync completed. Generated Flow content remains editable and future syncs preserve user fields.");
    el["code-map-sync-body"].replaceChildren(summary, copy);
    recreateRow.classList.add("hidden");
    openInvestigation.classList.remove("hidden");
    apply.textContent = "Preview again";
    apply.disabled = false;
    return;
  }

  apply.textContent = "Apply sync";
  openInvestigation.classList.add("hidden");
  if (!preview) {
    el["code-map-sync-body"].replaceChildren(node("div", "code-map-sync-loading", "No sync preview available."));
    apply.disabled = true;
    recreateRow.classList.add("hidden");
    return;
  }

  const changed = preview.counts.nodes.evidence_changed + preview.counts.relations.evidence_changed;
  const stale = preview.counts.nodes.stale + preview.counts.relations.stale;
  const detached = preview.counts.nodes.detached + preview.counts.relations.detached;
  const conflicts = detached + preview.counts.relations.blocked;
  const summary = codeMapSyncSummary([
    ["New nodes", preview.counts.nodes.create],
    ["New relations", preview.counts.relations.create],
    ["Evidence changed", changed],
    ["Stale", stale],
    ["Detached / blocked", conflicts],
  ]);

  const notices = node("div", "code-map-sync-notices");
  if (stale > 0) notices.append(node("div", "code-map-sync-notice", `${stale} stale binding${stale === 1 ? "" : "s"} will be preserved, not deleted.`));
  if (detached > 0) notices.append(node("div", "code-map-sync-notice warning", `${detached} detached target${detached === 1 ? "" : "s"} require explicit recreation confirmation.`));

  const rows = node("div", "code-map-sync-list");
  preview.nodes.forEach((entry) => rows.append(codeMapSyncRow("Node", entry.sourceTitle, entry.state)));
  const projectionNodes = new Map((state.codeMap.projection?.nodes || []).map((entry) => [entry.id, entry.title]));
  preview.relations.forEach((entry) => {
    const from = projectionNodes.get(entry.fromCodeNodeId) || "Previous source";
    const to = projectionNodes.get(entry.toCodeNodeId) || "Previous target";
    rows.append(codeMapSyncRow("Relation", `${from} → ${to}`, entry.state, entry.relationKind));
  });

  el["code-map-sync-body"].replaceChildren(summary, notices, rows);
  recreateRow.classList.toggle("hidden", detached === 0);
  apply.disabled = detached > 0 && !el["code-map-sync-recreate-detached"].checked;
}

function codeMapSyncSummary(entries) {
  const summary = node("div", "code-map-sync-summary");
  entries.forEach(([label, value]) => {
    const item = node("div", "code-map-sync-stat");
    item.append(node("strong", "code-map-sync-stat-value", String(value)), node("span", "code-map-sync-stat-label", label));
    summary.append(item);
  });
  return summary;
}

function codeMapSyncRow(type, title, status, detail = "") {
  const row = node("div", "code-map-sync-row");
  const copy = node("div", "code-map-sync-row-copy");
  copy.append(node("span", "code-map-sync-row-type", type), node("strong", "code-map-sync-row-title", title));
  if (detail) copy.append(node("span", "code-map-sync-row-detail", detail.replaceAll("_", " ")));
  row.append(copy, node("span", `code-map-sync-state code-map-sync-state-${status}`, status.replaceAll("_", " ")));
  return row;
}

async function applyCodeMapSync() {
  if (state.codeMapSyncResult) {
    state.codeMapSyncResult = null;
    await openCodeMapSyncPreview();
    return;
  }
  const preview = state.codeMapSyncPreview;
  if (!state.projectId || !preview || state.codeMapSyncLoading) return;
  const recreateDetached = el["code-map-sync-recreate-detached"].checked;
  try {
    state.codeMapSyncLoading = true;
    renderCodeMapSyncDialog();
    const { result } = await api(
      `/projects/${encodeURIComponent(state.projectId)}/code-map/investigation-sync/apply`,
      {
        method: "POST",
        actor: true,
        body: {
          includeRelations: true,
          recreateDetached,
          expectedProjectionFingerprint: preview.projectionFingerprint,
        },
      },
    );
    state.codeMapSyncResult = result;
    state.codeMapSyncFocusNodeIds = result.investigationNodeIds || [];
    state.codeMapSyncFocusDeadline = 0;
    state.codeMapSyncFocusCentered = false;
    await loadBoard();
    toast("Code synced to Flow");
  } catch (error) {
    fail(error);
  } finally {
    state.codeMapSyncLoading = false;
    renderCodeMapSyncDialog();
  }
}

async function openInvestigationFromCodeMapSync() {
  el["code-map-sync-dialog"].close();
  setViewMode("investigation");
  await loadBoard();
}

function codeMapBindingBadges(status) {
  const badges = node("span", "code-map-binding-badges");
  badges.append(node("span", "code-map-binding-badge", "Code"));
  if (status === "stale") badges.append(node("span", "code-map-binding-badge stale", "Stale"));
  return badges;
}

function codeMapNodeBindingForInvestigationNode(nodeId) {
  return state.codeMapSyncPreview?.nodes?.find((entry) => entry.investigationNodeId === nodeId) || null;
}

function codeMapRelationBindingForInvestigationItem(itemId) {
  return state.codeMapSyncPreview?.relations?.find((entry) => entry.investigationItemId === itemId) || null;
}

function renderInvestigationBoard() {
  cancelFlowInput();
  const generation=++state.flowRenderGeneration, load=state.boardLoadVersion;
  const stale=()=>generation!==state.flowRenderGeneration || load!==state.boardLoadVersion || state.viewMode!=="investigation";
  clearFlowLodAnimations();
  clearFlowMapLabels();
  state.flowPresentation = null;
  renderInvestigationControls();
  const canvas = el["investigation-canvas"];
  const groupsLayer = el["investigation-groups"];
  const nodesLayer = el["investigation-nodes"];
  const graphMode = state.investigationGraphNodes.length > 0;
  canvas.style.width = "1800px";
  canvas.style.height = "1000px";
  applyInvestigationViewport();
  state.displayPositions = new Map();

  if (graphMode) {
    const columns = investigationDefaultColumnCount();
    const graphNodes = state.investigationGraphNodes.map((graphNode, index) => {
      const key = boardNodeKey("investigation_node", graphNode.id);
      const saved = state.boardPositions.get(key);
      const position = saved
        ? { x: saved.x, y: saved.y }
        : { x: 40 + (index % columns) * 360, y: 90 };
      const card = investigationGraphNode(graphNode, position);
      state.displayPositions.set(key, position);
      return card;
    });
    nodesLayer.replaceChildren(...graphNodes);
    renderInvestigationInspector();
    requestAnimationFrame(() => {
      if (stale()) return;
      layoutUnsavedInvestigationGraphNodes(graphNodes);
      renderInvestigationGroups();
      syncInvestigationCanvasBounds();
      drawInvestigationEdges();
      if (shouldAutoFitInvestigationViewport()) fitInvestigationContent();
      focusCodeMapSyncNodes();
    });
    return;
  }

  const taskNodes = state.tasks.map((task, index) => {
    const position = investigationPosition("task", task.id, index, false);
    const card = investigationTaskNode(task, position);
    state.displayPositions.set(boardNodeKey("task", task.id), position);
    return card;
  });
  const artifactNodes = state.projectArtifacts.map((artifact, index) => {
    const position = investigationPosition("artifact", artifact.id, index, true);
    const card = investigationArtifactNode(artifact, position);
    state.displayPositions.set(boardNodeKey("artifact", artifact.id), position);
    return card;
  });
  nodesLayer.replaceChildren(...taskNodes, ...artifactNodes);
  state.selectedInvestigationNodeId = null;
  renderInvestigationInspector();
  requestAnimationFrame(() => {
    if (stale()) return;
    renderInvestigationGroups();
    syncInvestigationCanvasBounds();
    drawInvestigationEdges();
    if (shouldAutoFitInvestigationViewport()) fitInvestigationContent();
  });
}

function flowWorkGroupById(groupId) {
  return state.flowWorkGroups.find((group) => group.id === groupId) || null;
}

function flowWorkGroupDepth(group) {
  let depth = 0;
  const visited = new Set([group.id]);
  let parentId = group.parentGroupId;
  while (parentId) {
    if (visited.has(parentId)) break;
    visited.add(parentId);
    depth += 1;
    parentId = flowWorkGroupById(parentId)?.parentGroupId;
  }
  return depth;
}

function flowWorkGroupDescendantIds(groupId) {
  const descendants = new Set();
  const queue = [groupId];
  while (queue.length > 0) {
    const parentId = queue.shift();
    state.flowWorkGroups.forEach((group) => {
      if (group.parentGroupId !== parentId || descendants.has(group.id)) return;
      descendants.add(group.id);
      queue.push(group.id);
    });
  }
  return descendants;
}

function flowWorkGroupSubtreeIds(groupId) {
  return new Set([groupId, ...flowWorkGroupDescendantIds(groupId)]);
}

function flowWorkGroupDirectMemberships(groupId) {
  return state.flowWorkGroupMemberships.filter((membership) => membership.groupId === groupId);
}

function flowWorkGroupTaskIds(groupId) {
  const subtree = flowWorkGroupSubtreeIds(groupId);
  const taskIds = new Set(
    state.flowWorkGroupMemberships
      .filter((membership) => subtree.has(membership.groupId) && membership.entityType === "task")
      .map((membership) => membership.entityId),
  );
  state.flowWorkGroups.forEach((group) => {
    if (!subtree.has(group.id) || !group.linkedTaskId) return;
    taskIds.add(group.linkedTaskId);
    descendantTaskIds(group.linkedTaskId).forEach((taskId) => taskIds.add(taskId));
  });
  return taskIds;
}

function flowCodeScopeLensForTaskIds(taskIds, limit = FLOW_CODE_LENS_SCOPE_LIMIT) {
  const byNode = new Map();
  (state.codeMap.codeScopeBindings || []).forEach((binding) => {
    if (!taskIds.has(binding.taskId)) return;
    const entry = byNode.get(binding.codeNodeId) || {
      codeNodeId: binding.codeNodeId,
      codeNode: binding.codeNode,
      codeCanonicalIdentity: binding.codeCanonicalIdentity,
      state: binding.state,
      taskIds: new Set(),
      kinds: new Set(),
    };
    entry.taskIds.add(binding.taskId);
    entry.kinds.add(binding.kind);
    if (!entry.codeNode && binding.codeNode) entry.codeNode = binding.codeNode;
    if (entry.state !== "active" && binding.state === "active") entry.state = "active";
    byNode.set(binding.codeNodeId, entry);
  });
  const all = [...byNode.values()].sort((left, right) => {
    const stateDelta = Number(right.state === "active") - Number(left.state === "active");
    const leftLabel = left.codeNode?.name || left.codeCanonicalIdentity;
    const rightLabel = right.codeNode?.name || right.codeCanonicalIdentity;
    return stateDelta || leftLabel.localeCompare(rightLabel);
  });
  return { entries: all.slice(0, Math.max(0, limit)), total: all.length, truncated: all.length > limit };
}

function flowWorkGroupCodeLens(groupId, limit = FLOW_CODE_LENS_SCOPE_LIMIT) {
  return flowCodeScopeLensForTaskIds(flowWorkGroupTaskIds(groupId), limit);
}

function addFlowGroupAndAncestors(groupId, target) {
  const visited = new Set();
  let current = groupId;
  while (current && !visited.has(current)) {
    visited.add(current);
    target.add(current);
    current = flowWorkGroupById(current)?.parentGroupId;
  }
}

function relatedFlowContextForCodeScope(codeNodeId) {
  const bindings = (state.codeMap.codeScopeBindings || []).filter((binding) => binding.codeNodeId === codeNodeId);
  const taskIds = new Set(bindings.map((binding) => binding.taskId));
  const itemIds = new Set(
    state.investigationItemTaskLinks
      .filter((link) => taskIds.has(link.taskId))
      .map((link) => link.itemId),
  );
  const nodeIds = new Set(
    state.investigationGraphItems
      .filter((item) => itemIds.has(item.id))
      .map((item) => item.nodeId),
  );
  const groupIds = new Set();
  state.flowWorkGroupMemberships.forEach((membership) => {
    if ((membership.entityType === "task" && taskIds.has(membership.entityId))
      || (membership.entityType === "investigation_node" && nodeIds.has(membership.entityId))) {
      addFlowGroupAndAncestors(membership.groupId, groupIds);
    }
  });
  state.flowWorkGroups.forEach((group) => {
    if (!group.linkedTaskId) return;
    const linkedIds = new Set([group.linkedTaskId, ...descendantTaskIds(group.linkedTaskId)]);
    if ([...taskIds].some((taskId) => linkedIds.has(taskId))) addFlowGroupAndAncestors(group.id, groupIds);
  });
  return { bindings, taskIds, itemIds, nodeIds, groupIds };
}

function flowWorkGroupProgress(groupId) {
  const subtree = flowWorkGroupSubtreeIds(groupId);
  const taskIds = new Set(
    state.flowWorkGroupMemberships
      .filter((membership) => subtree.has(membership.groupId) && membership.entityType === "task")
      .map((membership) => membership.entityId),
  );
  const tasks = [...taskIds].map(taskById).filter(Boolean);
  const done = tasks.filter(task => task.status === "done").length;
  const active = tasks.filter(task => ["in_progress", "blocked", "review"].includes(task.status)).length;
  return { total: tasks.length, done, active, planned: tasks.length - done - active };
}

function flowGroupProgressBar(progress) {
  const bar = node("span", "flow-group-progress-bar");
  const text = `Planned ${progress.planned}, active (including blocked/review) ${progress.active}, done ${progress.done} of ${progress.total}`;
  bar.title = text;
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", text);
  for (const kind of ["planned", "active", "done"]) {
    const segment = node("span", "flow-progress-" + kind);
    segment.style.width = (100 * progress[kind] / progress.total) + "%";
    segment.dataset.count = String(progress[kind]);
    bar.append(segment);
  }
  return bar;
}

function flowWorkGroupPathLabel(group) {
  const parts = [group.title];
  const visited = new Set([group.id]);
  let parentId = group.parentGroupId;
  while (parentId) {
    if (visited.has(parentId)) break;
    visited.add(parentId);
    const parent = flowWorkGroupById(parentId);
    if (!parent) break;
    parts.unshift(parent.title);
    parentId = parent.parentGroupId;
  }
  return parts.join(" › ");
}

function investigationNodeCard(nodeId) {
  return [...el["investigation-nodes"].children]
    .find((card) => card.dataset.entityType === "investigation_node" && card.dataset.entityId === nodeId) || null;
}

function flowWorkGroupShell(groupId) {
  return [...el["investigation-groups"].children]
    .find((shell) => shell.dataset.flowWorkGroupId === groupId) || null;
}

function toggleFlowCodeLens() {
  state.flowCodeLensEnabled = !state.flowCodeLensEnabled;
  if (!state.flowCodeLensEnabled) state.flowCodeFocus = { groupId: null, taskId: null, codeNodeId: null };
  renderInvestigationControls();
  if (state.viewMode === "investigation") renderInvestigationBoard();
}

function focusFlowGroupCode(groupId) {
  state.flowCodeLensEnabled = true;
  state.flowCodeFocus = { groupId, taskId: null, codeNodeId: null };
  renderInvestigationControls();
  renderInvestigationBoard();
}

async function jumpToCodeScope(codeNodeId) {
  if (!codeNodeId || !state.projectId) return;
  state.flowCodeFocus = { groupId: null, taskId: null, codeNodeId };
  setViewMode("code-map");
  await loadCodeMapContext();
  await openCodeMapNode(codeNodeId, { pushHistory: true });
}

async function showCodeScopeInFlow(codeNodeId) {
  if (!codeNodeId || !state.projectId) return;
  state.flowCodeLensEnabled = true;
  state.flowCodeFocus = { groupId: null, taskId: null, codeNodeId };
  setViewMode("investigation");
  await loadCodeMapContext();
  renderInvestigationBoard();
}

function flowCodeLensNode(entry) {
  const button = node("button", `flow-code-scope-chip ${entry.state}`);
  button.type = "button";
  button.disabled = entry.state !== "active";
  const label = entry.codeNode?.name || entry.codeCanonicalIdentity;
  button.append(
    node("strong", "flow-code-scope-name", label),
    node("span", "flow-code-scope-kind", entry.codeNode?.kind || entry.state),
  );
  button.title = entry.state === "active" ? `Open CodeScope: ${label}` : `${label} · ${entry.state}`;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (entry.state === "active") void jumpToCodeScope(entry.codeNodeId);
  });
  return button;
}

function renderFlowWorkGroupCodeLens(group) {
  const lens = flowWorkGroupCodeLens(group.id);
  if (!lens.total) return null;
  const shell = node("div", "flow-code-lens");
  const head = node("div", "flow-code-lens-head");
  head.append(
    node("span", "flow-code-lens-label", "Code"),
    node("span", "flow-code-lens-count", `${lens.total} scope${lens.total === 1 ? "" : "s"}`),
  );
  shell.append(head);
  const scopes = node("div", "flow-code-scope-list");
  lens.entries.slice(0, FLOW_CODE_LENS_INLINE_LIMIT).forEach((entry) => scopes.append(flowCodeLensNode(entry)));
  if (lens.total > FLOW_CODE_LENS_INLINE_LIMIT) {
    scopes.append(node("span", "flow-code-scope-more", `+${lens.total - FLOW_CODE_LENS_INLINE_LIMIT} more`));
  }
  shell.append(scopes);
  return shell;
}

function applyFlowCodeFocus() {
  const groups = [...el["investigation-groups"].children];
  const cards = [...el["investigation-nodes"].children];
  groups.forEach((shell) => shell.classList.remove("code-focus-related", "code-focus-selected"));
  cards.forEach((card) => card.classList.remove("code-focus-related"));
  el["investigation-nodes"].querySelectorAll(".investigation-item").forEach((item) => item.classList.remove("code-focus-related"));
  el["investigation-groups"].querySelectorAll(".flow-work-group-task").forEach((chip) => chip.classList.remove("code-focus-related"));
  if (!state.flowCodeLensEnabled) return;

  if (state.flowCodeFocus.groupId) {
    const subtree = flowWorkGroupSubtreeIds(state.flowCodeFocus.groupId);
    subtree.forEach((groupId) => flowWorkGroupShell(groupId)?.classList.add(groupId === state.flowCodeFocus.groupId ? "code-focus-selected" : "code-focus-related"));
    return;
  }
  if (!state.flowCodeFocus.codeNodeId) return;
  const context = relatedFlowContextForCodeScope(state.flowCodeFocus.codeNodeId);
  context.groupIds.forEach((groupId) => flowWorkGroupShell(groupId)?.classList.add("code-focus-related"));
  context.nodeIds.forEach((nodeId) => investigationNodeCard(nodeId)?.classList.add("code-focus-related"));
  context.itemIds.forEach((itemId) => {
    el["investigation-nodes"].querySelector(`[data-investigation-item-id="${CSS.escape(itemId)}"]`)?.classList.add("code-focus-related");
  });
  context.taskIds.forEach((taskId) => {
    el["investigation-groups"].querySelectorAll(`[data-flow-task-id="${CSS.escape(taskId)}"]`).forEach((chip) => chip.classList.add("code-focus-related"));
  });
}

// Display-only projection. Keep the complete card DOM geometry and saved
// coordinates intact for arrangement, group dragging and later expansion.
function flowRawConnections() {
  const itemOwners = new Map(state.investigationGraphItems.map(item => [item.id, item.nodeId]));
  return state.investigationGraphNodes.length
    ? state.investigationItemLinks.map(link => ({
        from: boardNodeKey("investigation_node", itemOwners.get(link.fromItemId)),
        to: boardNodeKey("investigation_node", link.toNodeId), itemId: link.fromItemId, link,
      }))
    : state.projectRelations.map(link => ({
        from: boardNodeKey(link.fromType, link.fromId), to: boardNodeKey(link.toType, link.toId), link,
      }));
}

// The reader uses the validated original links, never adjacency of folded
// representatives. A link crossing a nested boundary counts once at each
// boundary that it crosses, but never at a common ancestor.
function indexFlowReader(groups, members, raw, edges, boundaries) {
  const cards = new Map(), items = new Map(), cardItems = new Map(), tasks = new Map();
  const incoming = new Map(), outgoing = new Map(), counts = new Map(), byLink = new Map();
  const append = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  for (const task of state.tasks) tasks.set(task.id, task);
  if (state.investigationGraphNodes.length) {
    for (const card of state.investigationGraphNodes) cards.set(boardNodeKey("investigation_node", card.id), card);
    for (const item of state.investigationGraphItems) {
      items.set(item.id, item);
      append(cardItems, item.nodeId, item);
    }
  } else {
    for (const task of state.tasks) cards.set(boardNodeKey("task", task.id), task);
    for (const artifact of state.projectArtifacts) cards.set(boardNodeKey("artifact", artifact.id), artifact);
  }
  const itemTasks = new Map();
  for (const link of state.investigationItemTaskLinks) {
    const task = tasks.get(link.taskId);
    if (task) append(itemTasks, link.itemId, task);
  }
  const paths = new Map([[undefined, new Set()]]);
  const path = owner => {
    if (paths.has(owner)) return paths.get(owner);
    const ids = new Set();
    for (let id = owner; groups.has(id) && !ids.has(id); id = groups.get(id).parentGroupId) ids.add(id);
    paths.set(owner, ids);
    return ids;
  };
  for (const id of groups.keys()) counts.set(id, { incoming: 0, outgoing: 0 });
  for (const entry of raw) {
    append(outgoing, entry.from, entry);
    append(incoming, entry.to, entry);
    const from = path(members.get(entry.from)), to = path(members.get(entry.to));
    if (from === to) continue;
    for (const id of from) if (!to.has(id)) counts.get(id).outgoing++;
    for (const id of to) if (!from.has(id)) counts.get(id).incoming++;
  }
  for (const projected of [edges, boundaries]) {
    for (const edge of projected) for (const link of edge.links) byLink.set(link.id, edge);
  }
  return { groups, cards, items, cardItems, itemTasks, incoming, outgoing, counts, byLink };
}

// Only touch the previous and current incident edges on a reader selection.
// The two directions of a pair stay separate. A self-link counts once per
// direction in the sheet but once in the intersection with the painted edge.
const flowReaderMarks = new Set();
function markFlowReaderLinks(key) {
  for (const element of flowReaderMarks) {
    element.classList.remove("flow-trace-incoming", "flow-trace-outgoing", "flow-trace-related", "flow-reader-partial");
    delete element.dataset.flowReaderPartial;
  }
  flowReaderMarks.clear();
  const presentation = state.flowPresentation, index = presentation?.reader;
  if (!index || !key) return;
  const selected = new Map();
  for (const direction of ["incoming", "outgoing"]) {
    for (const entry of index[direction].get(key) ?? []) {
      const edge = index.byLink.get(entry.link.id);
      if (!edge) continue; // A collapsed internal link has no line on this map.
      if (!selected.has(edge)) selected.set(edge, { ids: new Set() });
      const match = selected.get(edge);
      match[direction] = true;
      match.ids.add(entry.link.id);
    }
  }
  // A map count may lose its slot to an arrowhead. Always show partial
  // membership in the sheet too, including after projection changes.
  if (state.flowReader) {
    const parts=[];
    for (const [edge, match] of selected) {
      if (match.ids.size >= edge.links.length) continue;
      parts.push((match.incoming ? "들어옴" : "나감")+" 묶음 "+match.ids.size+"/"+edge.links.length);
    }
    const text=state.flowReader.fractions=parts.join(" · ");
    const hint=el["investigation-inspector-body"].querySelector(".flow-reader-fractions");
    if (hint) { hint.hidden=!text; hint.textContent=text; }
  }
  for (const [edge, match] of selected) {
    for (const element of [edge.readerPath, edge.readerLabel]) {
      if (!element?.isConnected) continue;
      flowReaderMarks.add(element);
      if (match.ids.size < edge.links.length) {
        element.classList.add("flow-reader-partial");
        element.dataset.flowReaderPartial = match.ids.size + "/" + edge.links.length;
      } else {
        if (match.incoming) element.classList.add("flow-trace-incoming");
        if (match.outgoing) element.classList.add("flow-trace-outgoing");
      }
    }
  }
  const rep = presentation.representatives.get(key);
  if (rep && !presentation.outsideCards.has(key)) {
    const element = flowReaderElement(rep);
    if (element && !element.inert) {
      element.classList.add("flow-trace-related");
      flowReaderMarks.add(element);
    }
  }
}

function buildFlowPresentation(detail = currentFlowDetail(), lod = detail === "map" ? computeFlowMapLod() : null) {
  const groups = new Map(state.flowWorkGroups.map(group => [group.id, group]));
  const members = new Map(state.flowWorkGroupMemberships.map(m => [boardNodeKey(m.entityType, m.entityId), m.groupId]));
  const opened = new Set(state.flowDrillStack.map(entry => entry.groupId));
  const active = state.flowDrillStack.at(-1)?.groupId;
  const scope = active && state.flowIsolated ? flowWorkGroupSubtreeIds(active) : null;
  const collapsed = group => {
    if (opened.has(group.id)) return false;
    if (state.flowEditMode || state.flowFoldDepth === "saved") return group.collapsed;
    if (state.flowFoldDepth === "expanded") return false;
    return flowWorkGroupDepth(group) + 1 >= Number(state.flowFoldDepth);
  };
  const folded = new Set([...groups.values()].filter(collapsed).map(group => group.id));
  const summarized = new Set([...groups.values()].filter(group =>
    detail === "overview" || (detail === "map" && !folded.has(group.id) && !opened.has(group.id) && lod.summarized.has(group.id))
  ).map(group => group.id));
  const collapsedAncestor = (id) => {
    let outer = null;
    const seen = new Set();
    while (id && !seen.has(id)) {
      seen.add(id);
      const group = groups.get(id);
      if (!group) break;
      if (folded.has(group.id) || summarized.has(group.id)) outer = group.id;
      id = group.parentGroupId;
    }
    return outer;
  };
  const hiddenGroups = new Map();
  const summaries = new Map();
  // Index direct membership once in the same projection as the card counts.
  // Opening an inspector then walks only the chosen subtree, never the graph.
  const children = new Map(), directCards = new Map();
  for (const group of groups.values()) {
    if (group.parentGroupId) {
      if (!children.has(group.parentGroupId)) children.set(group.parentGroupId, []);
      children.get(group.parentGroupId).push(group.id);
    }
    if (scope && !scope.has(group.id)) { hiddenGroups.set(group.id, null); continue; }
    const ancestor = collapsedAncestor(group.parentGroupId);
    if (ancestor) hiddenGroups.set(group.id, ancestor);
    else if (folded.has(group.id) || summarized.has(group.id)) summaries.set(group.id, { cards: 0, incoming: 0, outgoing: 0 });
  }
  const cardKeys = state.investigationGraphNodes.length
    ? state.investigationGraphNodes.map(n => boardNodeKey("investigation_node", n.id))
    : [...state.tasks.map(t => boardNodeKey("task", t.id)), ...state.projectArtifacts.map(a => boardNodeKey("artifact", a.id))];
  const compactCards = detail === "map" ? lod.compactCards : new Set(detail === "full" ? [] : cardKeys);
  const outsideCards = new Set(cardKeys.filter(key => scope && !scope.has(members.get(key))));
  const representatives = new Map(cardKeys.map((key, index) => {
    const owner = members.get(key);
    if (owner) {
      if (!directCards.has(owner)) directCards.set(owner, []);
      // Only Nodes and Tasks have explicit group membership. In legacy mode
      // Tasks precede the ungrouped Artifacts in cardKeys.
      directCards.get(owner).push(state.investigationGraphNodes.length ? state.investigationGraphNodes[index] : state.tasks[index]);
    }
    if (outsideCards.has(key)) return [key, key];
    const groupId = collapsedAncestor(owner);
    if (groupId) summaries.get(groupId).cards++;
    return [key, groupId ? boardNodeKey("flow_work_group", groupId) : key];
  }));
  const raw = flowRawConnections().filter(entry => representatives.has(entry.from) && representatives.has(entry.to));
  const edges = [], bundles = new Map(), boundaryBundles = new Map();
  const externalRepresentative = key => {
    let id = members.get(key);
    const seen = new Set();
    let outer = null;
    while (id && groups.has(id) && !scope.has(id) && !seen.has(id)) {
      seen.add(id);
      outer = id;
      id = groups.get(id).parentGroupId;
    }
    return outer ? boardNodeKey("flow_work_group", outer) : key;
  };
  for (const entry of raw) {
    const from = representatives.get(entry.from), to = representatives.get(entry.to);
    if (!from || !to) continue;
    const fromOutside = outsideCards.has(entry.from), toOutside = outsideCards.has(entry.to);
    if (fromOutside || toOutside) {
      if (fromOutside && toOutside) continue;
      const external = externalRepresentative(fromOutside ? entry.from : entry.to);
      const inside = boardNodeKey("flow_work_group", active);
      const source = fromOutside ? external : inside, target = toOutside ? external : inside;
      const key = JSON.stringify([source, target]);
      const bundle = boundaryBundles.get(key) ?? { from: source, to: target, external, incoming: fromOutside, links: [], entries: [], aggregate: true };
      bundle.links.push(entry.link);
      bundle.entries.push(entry);
      boundaryBundles.set(key, bundle);
      // Keep collapsed subgroup inbound/outbound summaries accurate.
      const summary = summaries.get((fromOutside ? to : from).slice("flow_work_group:".length));
      if (summary) summary[fromOutside ? "incoming" : "outgoing"]++;
      continue;
    }
    const remapped = from !== entry.from || to !== entry.to;
    // Paper mode never expands item bodies, so keep the directed projection
    // including parallel IDs even after a card crosses the compact threshold.
    const aggregate = detail === "map" || remapped || compactCards.has(entry.from) || compactCards.has(entry.to);
    if (remapped && from === to) continue;
    if (!aggregate) {
      edges.push({ from, to, itemId: entry.itemId, links: [entry.link], aggregate: false });
      continue;
    }
    const key = JSON.stringify([from, to]);
    let bundle = bundles.get(key);
    if (!bundle) {
      bundle = { from, to, links: [], entries: [], aggregate: true };
      bundles.set(key, bundle);
      edges.push(bundle);
    }
    bundle.links.push(entry.link);
    bundle.entries.push(entry);
    const sourceSummary = summaries.get(from.slice("flow_work_group:".length));
    const targetSummary = summaries.get(to.slice("flow_work_group:".length));
    if (from.startsWith("flow_work_group:") && sourceSummary) sourceSummary.outgoing++;
    if (to.startsWith("flow_work_group:") && targetSummary) targetSummary.incoming++;
  }
  const boundaryEdges = [...boundaryBundles.values()];
  const reader = detail === "map" ? indexFlowReader(groups, members, raw, edges, boundaryEdges) : null;
  return { detail, representatives, hiddenGroups, summaries, children, directCards, edges, outsideCards, boundaryEdges, opened, folded, summarized, compactCards, raw, members, reader };
}

// Independent directed breadth-first walks: never traverse an incoming edge
// during the outgoing walk (or vice versa). Record all traversed link IDs,
// including parallel links and cycle-closing edges; expand each card once.
function computeFlowTrace(start, depth, raw) {
  const incoming = new Map(), outgoing = new Map();
  for (const entry of raw) {
    if (!incoming.has(entry.to)) incoming.set(entry.to, []);
    if (!outgoing.has(entry.from)) outgoing.set(entry.from, []);
    incoming.get(entry.to).push(entry);
    outgoing.get(entry.from).push(entry);
  }
  const walk = (adjacency, endpoint) => {
    const distances = new Map([[start, 0]]), links = new Set();
    let frontier = [start];
    for (let hop = 1; hop <= depth && frontier.length; hop++) {
      const next = [];
      for (const key of frontier) {
        for (const entry of adjacency.get(key) ?? []) {
          links.add(entry.link.id);
          const other = entry[endpoint];
          if (!distances.has(other)) { distances.set(other, hop); next.push(other); }
        }
      }
      frontier = next;
    }
    distances.delete(start);
    return { distances, links };
  };
  const upstream = walk(incoming, "from"), downstream = walk(outgoing, "to");
  return { upstream, downstream, cards: new Set([start, ...upstream.distances.keys(), ...downstream.distances.keys()]) };
}

function currentFlowTrace() {
  const start = state.flowTraceCardKey;
  if (!start || !state.flowTraceDepth || state.flowEditMode) return null;
  const raw = state.flowPresentation?.raw ?? flowRawConnections();
  const cached = state.flowTraceCache;
  if (cached?.raw === raw && cached.start === start && cached.depth === state.flowTraceDepth) return cached.result;
  const result = computeFlowTrace(start, state.flowTraceDepth, raw);
  state.flowTraceCache = { raw, start, depth: state.flowTraceDepth, result };
  return result;
}

function applyFlowTrace() {
  const presentation = state.flowPresentation;
  const reading = state.flowReader && presentation?.reader;
  const trace = reading ? null : currentFlowTrace();
  const key = reading && (state.flowMemberView?.previewKey ?? state.flowTraceCardKey);
  if (!state.flowTracePainted && !trace) {
    markFlowReaderLinks(key);
    return;
  }
  markFlowReaderLinks(null);
  state.flowTracePainted = Boolean(trace && presentation);
  const visible = new Set(), relatedGroups = new Set();
  if (trace && presentation) {
    for (const key of trace.cards) {
      if (presentation.outsideCards.has(key)) continue;
      const rep = presentation.representatives.get(key);
      if (rep) visible.add(rep);
      const groupId = presentation.members.get(key);
      if (groupId) for (const id of flowGroupAncestry(groupId)) relatedGroups.add(id);
    }
  }
  const active = Boolean(trace && presentation);
  for (const card of el["investigation-nodes"].children) {
    const related = visible.has(boardNodeKey(card.dataset.entityType, card.dataset.entityId));
    card.classList.toggle("flow-trace-related", active && related);
    card.classList.toggle("flow-trace-dim", active && !related);
  }
  for (const shell of el["investigation-groups"].children) {
    const related = relatedGroups.has(shell.dataset.flowWorkGroupId) || visible.has(boardNodeKey("flow_work_group", shell.dataset.flowWorkGroupId));
    shell.classList.toggle("flow-trace-related", active && related);
    shell.classList.toggle("flow-trace-dim", active && !related);
  }
  const mark = (element, edge) => {
    const up = active && edge?.links.some(link => trace.upstream.links.has(link.id));
    const down = active && edge?.links.some(link => trace.downstream.links.has(link.id));
    element.classList.toggle("flow-trace-incoming", Boolean(up));
    element.classList.toggle("flow-trace-outgoing", Boolean(down));
    element.classList.toggle("flow-trace-dim", active && !up && !down);
  };
  for (const element of el["investigation-edges"].querySelectorAll("[data-flow-edge-index]")) {
    mark(element, presentation?.edges[Number(element.dataset.flowEdgeIndex)]);
  }
  for (const element of document.querySelectorAll("[data-flow-boundary-index]")) {
    mark(element, presentation?.boundaryEdges[Number(element.dataset.flowBoundaryIndex)]);
  }
  if (reading) markFlowReaderLinks(key);
}

function renderFlowTraceSection(key) {
  const section = node("section", "investigation-inspector-section flow-trace-section");
  const control = node("label", "flow-trace-depth", "Trace depth ");
  const select = node("select", "");
  select.setAttribute("aria-label", "Flow trace depth");
  select.append(option("0", "Off"), option("1", "1 hop"), option("2", "2 hops"));
  select.value = String(state.flowTraceDepth);
  select.addEventListener("change", () => {
    state.flowTraceDepth = Number(select.value);
    renderInvestigationInspector();
  });
  control.append(select);
  section.append(control);
  const trace = currentFlowTrace() ?? computeFlowTrace(key, Math.max(1, state.flowTraceDepth), state.flowPresentation?.raw ?? flowRawConnections());
  for (const [direction, result] of [["Incoming", trace.upstream], ["Outgoing", trace.downstream]]) {
    const list = node("div", "flow-trace-list");
    list.dataset.flowTraceDirection = direction.toLowerCase();
    list.append(node("span", "investigation-inspector-section-title", direction + " cards (" + result.distances.size + ")"));
    if (!result.distances.size) list.append(node("span", "investigation-inspector-empty", "No connected cards."));
    for (const [target, hops] of result.distances) {
      const jump = node("button", "investigation-target-jump", (direction === "Incoming" ? "← " : "→ ") + flowEntityTitle(target) + " · " + hops + " hop" + (hops === 1 ? "" : "s"));
      jump.type = "button";
      jump.dataset.flowTraceTarget = target;
      jump.dataset.hops = String(hops);
      jump.addEventListener("click", () => navigateFlowTraceCard(target));
      list.append(jump);
    }
    section.append(list);
  }
  return section;
}

function navigateFlowTraceCard(key) {
  navigateFlowBundleCard(key);
}

function selectFlowLegacyCard(key) {
  if (openFlowReaderCard(key)) return;
  setFlowSelection(null, null, key);
}

function clearFlowLodAnimations() {
  const scene=state.flowMapScale;
  if (!scene) return;
  state.flowMapScale=null;
  if (scene.frame) cancelAnimationFrame(scene.frame);
  scene.footprints?.remove();
  scene.titleOwner?.classList.remove("flow-map-title-selected");
  for (const element of scene.ink) element.style.removeProperty("--flow-surface-ink");
}

function renderInvestigationGroups(lod = null, prepared = null) {
  const layer = el["investigation-groups"];
  if (!layer) return;
  const detail = currentFlowDetail();
  const previous = state.flowPresentation;
  const transition = Boolean(lod && detail === "map" && previous?.detail === "map");
  if (!transition) clearFlowLodAnimations();
  const oldShells = transition ? new Map([...layer.children].map(shell => [shell.dataset.flowWorkGroupId, shell])) : null;
  if (detail === "map") state.flowMapLod = lod ?? computeFlowMapLod();
  const presentation = state.flowPresentation = prepared ?? buildFlowPresentation(detail, detail === "map" ? state.flowMapLod : null);
  el["investigation-canvas"].dataset.flowDetail = presentation.detail;
  // Map titles are real buttons. Suppress duplicate keyboard stops in the
  // source layers, but preserve their geometry and the explicit code lens.
  el["investigation-nodes"].inert = detail === "map";
  layer.inert = detail === "map" && !state.flowCodeLensEnabled;
  if (detail === "map") layer.style.setProperty("--flow-map-zoom", String(state.investigationZoom));
  // Read the old full heights before changing any card's visibility or
  // compactness. Interleaving these reads with writes forces layout for
  // each card during a large detail transition.
  for (const card of el["investigation-nodes"].children) {
    if (!card.classList.contains("flow-compact-card")) card.dataset.flowFullHeight = String(card.offsetHeight);
  }
  for (const card of el["investigation-nodes"].children) {
    const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
    const hidden = presentation.outsideCards.has(key) || (presentation.representatives.has(key) && presentation.representatives.get(key) !== key);
    card.classList.toggle("flow-map-standalone", detail==="map" && !presentation.members.has(key));
    card.classList.toggle("flow-map-interior", detail==="map" && presentation.members.has(key));
    card.classList.toggle("flow-hidden-by-collapse", hidden);
    // The inspector owns the body at every scale. In map mode keep the
    // actual card aligned to its title and edge ports, even at maximum zoom.
    const titleOnly = detail === "map" || presentation.compactCards.has(key);
    if (!transition || !hidden) card.classList.toggle("flow-compact-card", titleOnly);
    card.inert = hidden;
  }
  const groups = [...state.flowWorkGroups].sort((left, right) => {
    const depthDelta = flowWorkGroupDepth(left) - flowWorkGroupDepth(right);
    return depthDelta || left.createdAt.localeCompare(right.createdAt);
  });
  const selectedGroup=flowPaintedGroup(state.selectedFlowGroupId,presentation);
  const shells = groups.map((group) => {
    const collapsed = presentation.folded.has(group.id);
    const overview = presentation.summarized.has(group.id);
    const hidden = presentation.hiddenGroups.has(group.id);
    const old = oldShells?.get(group.id);
    const content = JSON.stringify([collapsed, overview, presentation.summaries.get(group.id)]);
    if (old && (hidden || old._flowLodContent === content)) {
      old.classList.toggle("flow-hidden-by-collapse", hidden);
      old.inert = hidden;
      old.classList.toggle("selected", selectedGroup === group.id);
      return old;
    }
    const depth = flowWorkGroupDepth(group);
    const shell = node("section", `investigation-group flow-work-group depth-${Math.min(depth, 4)}`);
    shell._flowLodContent = content;
    shell.dataset.flowWorkGroupId = group.id;
    shell.style.left = `${group.x}px`;
    shell.style.top = `${group.y}px`;
    shell.style.width = `${group.width}px`;
    shell.style.height = `${collapsed ? 56 : group.height}px`;
    shell.style.zIndex = String(depth + 1);
    shell.classList.toggle("collapsed", Boolean(collapsed));
    shell.classList.toggle("flow-overview-group", overview);
    shell.classList.toggle("flow-map-summary", overview && presentation.detail === "map");
    shell.classList.toggle("flow-hidden-by-collapse", hidden);
    shell.inert = hidden;
    shell.classList.toggle("selected", selectedGroup === group.id);

    const head = node("button", "investigation-group-head");
    head.type = "button";
    head.inert = detail === "map";
    head.title = "Select group to read its goal (drag in Edit layout)";
    head.setAttribute("aria-label", "View group details: " + group.title);
    const summary = node("span", "investigation-group-summary");
    summary.append(
      node("span", "investigation-group-kicker", depth ? `Group · L${depth + 1}` : "Group"),
      node("strong", "investigation-group-title", group.title),
    );
    const progress = flowWorkGroupProgress(group.id);
    if (progress.total) summary.append(node("span", "investigation-group-progress", `${progress.done}/${progress.total} done`));
    if (progress.total && (overview || collapsed)) summary.append(flowGroupProgressBar(progress));
    const collapsedSummary = presentation.summaries.get(group.id);
    if (collapsedSummary) {
      const { cards, incoming, outgoing } = collapsedSummary;
      const counts = node("span", "investigation-group-progress flow-collapsed-summary", `${cards} cards · in ${incoming} · out ${outgoing}`);
      counts.title = `${cards} hidden cards, ${incoming} incoming and ${outgoing} outgoing connections`;
      summary.append(counts);
    }
    const childCount = presentation.children.get(group.id)?.length ?? 0;
    if (childCount && !overview) summary.append(node("span", "investigation-group-progress", `${childCount} sub`));
    head.append(summary);
    if (group.goal) {
      const goal = node("span", "investigation-group-goal", overview ? group.goal : "Goal");
      if (overview) goal.title = group.goal;
      summary.append(goal);
    }
    attachInvestigationGroupDrag(head, shell, group);
    head.addEventListener("click", event => {
      if (head._suppressClick) {
        head._suppressClick = false;
        return;
      }
      if (event.detail > 1) return;
      // A native double-click dispatches a single click first. Keep that
      // click immediate but return to the state from before it selected us.
      head._beforeFlowClick = event.detail === 1 && !state.flowEditMode
        ? { selection: captureFlowDrillSelection(), pan: { ...(state.flowReader?.camera.pan ?? state.investigationPan) } } : null;
      selectFlowWorkGroup(group.id);
    });
    head.addEventListener("dblclick", event => {
      event.stopPropagation();
      if (!state.flowEditMode) enterFlowGroup(group.id, head._beforeFlowClick);
      head._beforeFlowClick = null;
    });
    shell.append(head);

    const actions = node("div", "flow-work-group-actions");
    const codeLens = flowWorkGroupCodeLens(group.id, 1);
    if (codeLens.total) {
      const code = node("button", "graph-icon-button flow-code-action", "⌘");
      code.type = "button";
      code.title = `Show ${codeLens.total} related CodeScope${codeLens.total === 1 ? "" : "s"}`;
      code.addEventListener("click", (event) => {
        event.stopPropagation();
        focusFlowGroupCode(group.id);
      });
      actions.append(code);
    }
    const addChild = node("button", "graph-icon-button", "+");
    addChild.type = "button";
    addChild.title = "Add subgroup";
    addChild.addEventListener("click", (event) => {
      event.stopPropagation();
      void createFlowWorkGroupFromPrompt(group.id);
    });
    const edit = node("button", "graph-icon-button", "✎");
    edit.type = "button";
    edit.title = "Edit visual group";
    edit.addEventListener("click", (event) => {
      event.stopPropagation();
      void editFlowWorkGroupFromPrompt(group);
    });
    actions.append(addChild, edit);
    shell.append(actions);
    if (!collapsed && !group.collapsed) {
      const resize = node("div", "flow-work-group-resize");
      resize.setAttribute("role", "button");
      resize.setAttribute("tabindex", "0");
      resize.setAttribute("aria-label", `Resize ${group.title}`);
      resize.title = "Resize group in Edit layout";
      attachFlowWorkGroupResize(resize, shell, group);
      shell.append(resize);
    }

    if (state.flowCodeLensEnabled) {
      const lens = renderFlowWorkGroupCodeLens(group);
      if (lens) shell.append(lens);
    }

    if (!collapsed) {
      const taskMemberships = flowWorkGroupDirectMemberships(group.id).filter((membership) => membership.entityType === "task");
      if (taskMemberships.length > 0) {
        const taskRail = node("div", "flow-work-group-task-rail");
        taskMemberships.forEach((membership) => {
          const task = taskById(membership.entityId);
          if (!task) return;
          const chip = node("button", "flow-work-group-task");
          chip.type = "button";
          chip.dataset.flowTaskId = task.id;
          chip.append(taskStatusIcon(task.status), node("span", "flow-work-group-task-title", task.title));
          if (state.flowCodeLensEnabled) {
            const taskLens = flowCodeScopeLensForTaskIds(new Set([task.id]), 1);
            if (taskLens.total) chip.append(node("span", "flow-work-group-task-code-count", `${taskLens.total} code`));
          }
          chip.addEventListener("click", (event) => {
            event.stopPropagation();
            void openTask(task.id);
          });
          taskRail.append(chip);
        });
        shell.append(taskRail);
      }
    }
    return shell;
  });
  if (transition) {
    // Keep the connected identity and focus of unchanged groups.
    for (let i = 0; i < shells.length; i++) {
      if (layer.children[i] !== shells[i]) layer.replaceChild(shells[i], layer.children[i]);
    }
  } else layer.replaceChildren(...shells);
  if (!prepared) placeFlowGroupHeaders();
  updateFlowMapBoundaries(presentation, prepared && state.flowMapScale.world);
  applyFlowCodeFocus();
  const selectedKey = state.selectedInvestigationNodeId && boardNodeKey("investigation_node", state.selectedInvestigationNodeId);
  const representative = selectedKey && presentation.representatives.get(selectedKey);
  const hiddenSelection = state.selectedFlowGroupId && presentation.hiddenGroups.get(state.selectedFlowGroupId);
  if (state.flowReader && presentation.reader) {
    // Zoom changes the painted representative, never the actual reader key.
    if (!previous) renderInvestigationInspector();
  } else if (hiddenSelection) setFlowSelection(hiddenSelection, null, null);
  else if (representative && representative !== selectedKey) {
    // Preserve the selected original card across semantic zoom/collapse.
    // Its representative group receives trace emphasis instead.
    if (!state.flowTraceCardKey) setFlowSelection(representative.slice("flow_work_group:".length), null, null);
  }
  else if (presentation.outsideCards.has(selectedKey) ||
      (state.selectedFlowGroupId && presentation.hiddenGroups.has(state.selectedFlowGroupId))) clearInvestigationSelection();
  else if (state.selectedFlowGroupId && (!previous ||
      previous.summaries.has(state.selectedFlowGroupId) !== presentation.summaries.has(state.selectedFlowGroupId))) {
    // On board load the inspector is rendered before this projection exists.
    const selected = flowWorkGroupById(state.selectedFlowGroupId);
    if (selected) renderFlowWorkGroupInspector(selected);
  }
  renderFlowDrillControls();
  if (!prepared) applyFlowTrace();
}

// The same district keeps its authored footprint through automatic LOD.
// Include outlying children even while their tiles are temporarily hidden.
// An explicitly folded strip is a terminal: its descendants stay folded.
function updateFlowMapBoundaries(presentation, cached = null) {
  if (presentation.detail !== "map") return;
  const groups = new Map(state.flowWorkGroups.map(group => [group.id,group]));
  const bounds = new Map(), children = new Map();
  const world=presentation.mapWorld=cached ?? {counts:new Map(),cards:new Map(),groups:new Map()};
  const merge = (a,b) => ({left:Math.min(a.left,b.left),top:Math.min(a.top,b.top),
    right:Math.max(a.right,b.right),bottom:Math.max(a.bottom,b.bottom)});
  const add = (id,r) => { if (id) children.set(id,children.has(id)?merge(children.get(id),r):r); };
  if (!cached) for (const card of el["investigation-nodes"].children) {
    const key=boardNodeKey(card.dataset.entityType,card.dataset.entityId);
    const id=presentation.members.get(key), pos=state.displayPositions.get(key);
    if (!pos || presentation.outsideCards.has(key)) continue;
    const box={left:pos.x,top:pos.y,right:pos.x+card.offsetWidth,bottom:pos.y+card.offsetHeight};
    world.cards.set(key,{...box,owner:card});
    if (!id) world.hasPins=true;
    if (!id || presentation.folded.has(id)) continue;
    add(id,box);
  }
  for (const shell of [...el["investigation-groups"].children].reverse()) {
    const id=shell.dataset.flowWorkGroupId, group=groups.get(id);
    if (!group || presentation.hiddenGroups.get(id)===null) continue;
    const folded=presentation.folded.has(id);
    // Shells are deepest first. Count descendants once for every accessible
    // name, including an open district whose summary no longer exists.
    if (!cached) {
      const total=(world.counts.get(id) ?? 0)+(presentation.directCards.get(id)?.length ?? 0);
      world.counts.set(id,total);
      const parent=group.parentGroupId;
      if (parent) world.counts.set(parent,(world.counts.get(parent) ?? 0)+total);
    }
    let rect=world.groups.get(id);
    if (!rect) {
      const saved={left:group.x,top:group.y,right:group.x+group.width,
        bottom:group.y+(folded?shell.offsetHeight:group.height)};
      rect=folded || !children.has(id) ? saved : merge(saved,children.get(id));
      add(group.parentGroupId,rect);
      world.groups.set(id,rect);
    }
    if (shell.inert) continue;
    bounds.set(id,rect);
    shell.classList.toggle("flow-map-boundary",!folded);
    if (!folded) {
      // ::before is positioned in the padding box of a 1px bordered shell.
      shell.style.setProperty("--flow-boundary-left",(rect.left-group.x-1)+"px");
      shell.style.setProperty("--flow-boundary-top",(rect.top-group.y-1)+"px");
      shell.style.setProperty("--flow-boundary-width",(rect.right-rect.left)+"px");
      shell.style.setProperty("--flow-boundary-height",(rect.bottom-rect.top)+"px");
    }
  }
  presentation.mapBounds=bounds;
}

function placeFlowGroupHeaders() {
  const cards = [...el["investigation-nodes"].children].filter((card) => card.dataset.entityId && !card.inert);
  const obstacles = cards.map((card) => ({
    x: Number.parseFloat(card.style.left) || 0,
    y: Number.parseFloat(card.style.top) || 0,
    width: card.offsetWidth,
    height: card.offsetHeight,
  }));
  const overlapArea = (a, b) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  for (const group of state.flowWorkGroups) {
    const shell = flowWorkGroupShell(group.id);
    const head = shell?.querySelector(".investigation-group-head");
    if (!shell || !head || shell.inert || shell.classList.contains("flow-overview-group")) continue;
    const width = head.offsetWidth;
    const height = head.offsetHeight;
    const groupHeight = shell.classList.contains("collapsed") ? 56 : group.height;
    const placements = [
      { x: 12, y: 8 }, { x: Math.max(12, group.width - width - 12), y: 8 },
      { x: 12, y: Math.max(8, groupHeight - height - 8) },
      { x: Math.max(12, group.width - width - 12), y: Math.max(8, groupHeight - height - 8) },
      { x: 12, y: -height - 8 }, { x: Math.max(12, group.width - width - 12), y: -height - 8 },
      { x: -width - 10, y: 8 }, { x: group.width + 10, y: 8 },
      { x: 12, y: groupHeight + 8 }, { x: group.width + 10, y: groupHeight + 8 },
    ];
    // Dense scenes may fill every group corner. Search further along the
    // perimeter rather than covering another node or a previously placed label.
    for (let ring = 1; ring <= 12; ring++) {
      const offset = ring * (height + 14) + 8;
      placements.push(
        { x: 12, y: -height - offset },
        { x: group.width + offset, y: 8 },
        { x: 12, y: groupHeight + offset },
        { x: -width - offset, y: 8 },
      );
    }
    const actions = shell.querySelector(".flow-work-group-actions");
    const controls = actions ? [{
      x: group.x + actions.offsetLeft, y: group.y + actions.offsetTop,
      width: actions.offsetWidth, height: actions.offsetHeight,
    }] : [];
    const taskRail = shell.querySelector(".flow-work-group-task-rail");
    if (taskRail) controls.push({
      x: group.x + taskRail.offsetLeft, y: group.y + taskRail.offsetTop,
      width: taskRail.offsetWidth, height: taskRail.offsetHeight,
    });
    const codeLens = shell.querySelector(".flow-code-lens");
    if (codeLens) controls.push({
      x: group.x + codeLens.offsetLeft, y: group.y + codeLens.offsetTop,
      width: codeLens.offsetWidth, height: codeLens.offsetHeight,
    });
    const sorted = placements.map((position, index) => {
      const rect = { x: group.x + position.x, y: group.y + position.y, width, height };
      const collision = [...obstacles, ...controls].reduce((sum, obstacle) =>
        sum + overlapArea(rect, obstacle), 0);
      const outsideCanvas = rect.x < 8 || rect.y < 8 ? 1e9 : 0;
      return { position, rect, index, penalty: collision + outsideCanvas };
    }).sort((a, b) => a.penalty - b.penalty || a.index - b.index);
    const best = sorted[0];
    if (!best) continue;
    head.style.left = best.position.x + "px";
    head.style.top = best.position.y + "px";
    head.dataset.placement = best.index < 4 ? "inside" : "outside";
    obstacles.push(best.rect);
  }
}

function attachInvestigationGroupDrag(head, shell, group) {
  head.addEventListener("pointerdown", (event) => {
    if (!state.flowEditMode || event.button !== 0 || state.investigationHistoryBusy) return;
    const subtreeIds = flowWorkGroupSubtreeIds(group.id);
    const groupStarts = [...subtreeIds].map((groupId) => {
      const memberGroup = flowWorkGroupById(groupId);
      return memberGroup ? { groupId, position: { x: memberGroup.x, y: memberGroup.y } } : null;
    }).filter(Boolean);
    const nodeIds = new Set(
      state.flowWorkGroupMemberships
        .filter((membership) => subtreeIds.has(membership.groupId) && membership.entityType === "investigation_node")
        .map((membership) => membership.entityId),
    );
    const nodeStarts = [...nodeIds].map((nodeId) => {
      const position = state.displayPositions.get(boardNodeKey("investigation_node", nodeId));
      return position ? { nodeId, position: { ...position } } : null;
    }).filter(Boolean);
    if (groupStarts.length === 0) return;

    event.preventDefault();
    head.setPointerCapture(event.pointerId);
    head.classList.add("dragging-group");
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const minDx = Math.max(...groupStarts.map((entry) => 8 - entry.position.x));
    const minDy = Math.max(...groupStarts.map((entry) => 8 - entry.position.y));
    let latestDx = 0;
    let latestDy = 0;
    let moved = false;

    const onMove = (moveEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      const rawDx = (moveEvent.clientX - startClientX) / state.investigationZoom;
      const rawDy = (moveEvent.clientY - startClientY) / state.investigationZoom;
      if (Math.abs(rawDx) + Math.abs(rawDy) > 3) moved = true;
      latestDx = Math.max(minDx, rawDx);
      latestDy = Math.max(minDy, rawDy);
      groupStarts.forEach((entry) => {
        const memberShell = flowWorkGroupShell(entry.groupId);
        if (memberShell) memberShell.style.transform = `translate(${latestDx}px, ${latestDy}px)`;
      });
      nodeStarts.forEach((entry) => {
        const next = { x: entry.position.x + latestDx, y: entry.position.y + latestDy };
        state.displayPositions.set(boardNodeKey("investigation_node", entry.nodeId), next);
        const card = investigationNodeCard(entry.nodeId);
        if (card) setInvestigationNodePosition(card, next);
      });
      drawInvestigationEdges();
    };

    const onEnd = (endEvent) => {
      if (endEvent.pointerId !== event.pointerId) return;
      head.removeEventListener("pointermove", onMove);
      head.removeEventListener("pointerup", onEnd);
      head.removeEventListener("pointercancel", onEnd);
      head.classList.remove("dragging-group");
      if (!moved) return;
      head._suppressClick = true;
      const groupMoves = groupStarts.map((entry) => ({
        entityType: "flow_work_group",
        entityId: entry.groupId,
        from: entry.position,
        to: { x: entry.position.x + latestDx, y: entry.position.y + latestDy },
      }));
      const nodeMoves = nodeStarts.map((entry) => ({
        entityType: "investigation_node",
        entityId: entry.nodeId,
        from: entry.position,
        to: { x: entry.position.x + latestDx, y: entry.position.y + latestDy },
      }));
      void commitInvestigationGroupMove([...groupMoves, ...nodeMoves]);
    };

    head.addEventListener("pointermove", onMove);
    head.addEventListener("pointerup", onEnd);
    head.addEventListener("pointercancel", onEnd);
  });
}

function attachFlowWorkGroupResize(handle, shell, group) {
  handle.addEventListener("keydown", (event) => {
    if (!state.flowEditMode || state.investigationHistoryBusy) return;
    if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 40 : 20;
    void saveFlowWorkGroupSize(group, {
      width: clamp(group.width + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0), 220, 2400),
      height: clamp(group.height + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0), 140, 2400),
    });
  });
  handle.addEventListener("pointerdown", (event) => {
    if (!state.flowEditMode || state.investigationHistoryBusy || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    const before = { width: group.width, height: group.height };
    let after = { ...before };
    const move = (next) => {
      if (next.pointerId !== event.pointerId) return;
      after = {
        width: clamp(Math.round(before.width + (next.clientX - startX) / state.investigationZoom), 220, 2400),
        height: clamp(Math.round(before.height + (next.clientY - startY) / state.investigationZoom), 140, 2400),
      };
      shell.style.width = `${after.width}px`;
      shell.style.height = `${after.height}px`;
      syncInvestigationCanvasBounds();
    };
    const end = (next) => {
      if (next.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", cancel);
      if (next.type !== "pointerup" || (before.width === after.width && before.height === after.height)) {
        shell.style.width = `${before.width}px`;
        shell.style.height = `${before.height}px`;
        return;
      }
      void saveFlowWorkGroupSize(group, after);
    };
    const cancel = () => end({ pointerId: event.pointerId, type: "pointercancel" });
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", cancel);
  });
}

async function saveFlowWorkGroupSize(group, size) {
  state.investigationHistoryBusy = true;
  renderInvestigationControls();
  try {
    const { group: updated } = await api(`/flow-work-groups/${encodeURIComponent(group.id)}`, {
      method: "PATCH", actor: true,
      body: { ...size, expectedRevision: group.revision },
    });
    const index = state.flowWorkGroups.findIndex((entry) => entry.id === group.id);
    if (index >= 0) state.flowWorkGroups[index] = updated;
  } catch (error) {
    fail(error);
  } finally {
    state.investigationHistoryBusy = false;
    renderInvestigationControls();
    renderInvestigationGroups();
    syncInvestigationCanvasBounds();
    drawInvestigationEdges();
  }
}

async function persistFlowWorkGroupPosition(groupId, position) {
  const group = flowWorkGroupById(groupId);
  if (!group) return null;
  const { group: updated } = await api(`/flow-work-groups/${encodeURIComponent(groupId)}`, {
    method: "PATCH", actor: true,
    body: { x: position.x, y: position.y, expectedRevision: group.revision },
  });
  const index = state.flowWorkGroups.findIndex((candidate) => candidate.id === groupId);
  if (index >= 0) state.flowWorkGroups[index] = updated;
  return { x: updated.x, y: updated.y };
}

async function persistFlowHistoryMove(move) {
  if (move.entityType === "flow_work_group") return persistFlowWorkGroupPosition(move.entityId, move.to);
  return persistInvestigationPosition(move.entityType, move.entityId, move.to);
}

async function commitInvestigationGroupMove(moves) {
  state.investigationHistoryBusy = true;
  renderInvestigationControls();
  const historyEntries = [];
  for (const move of moves) {
    const saved = await persistFlowHistoryMove(move);
    if (!saved) continue;
    historyEntries.push({
      entityType: move.entityType,
      entityId: move.entityId,
      from: { ...move.from },
      to: { x: saved.x, y: saved.y },
    });
  }
  if (historyEntries.length > 0) {
    state.investigationUndo.push({ moves: historyEntries });
    if (state.investigationUndo.length > 100) state.investigationUndo.shift();
    state.investigationRedo = [];
  }
  state.investigationHistoryBusy = false;
  renderInvestigationControls();
  renderInvestigationGroups();
  syncInvestigationCanvasBounds();
  drawInvestigationEdges();
}

function investigationDefaultColumnCount() {
  const boardWidth = el["investigation-board"]?.clientWidth || 1440;
  const cardWidth = 330;
  const columnStep = 360;
  const horizontalPadding = 40;
  const usableWidth = Math.max(cardWidth, boardWidth - horizontalPadding * 2);
  return clamp(Math.floor((usableWidth + (columnStep - cardWidth)) / columnStep), 1, 4);
}

function layoutUnsavedInvestigationGraphNodes(cards) {
  const columns = investigationDefaultColumnCount();
  const columnStep = 360;
  const columnWidth = 330;
  const gap = 28;
  const columnX = Array.from({ length: columns }, (_, index) => 40 + index * columnStep);
  const columnBottoms = Array(columns).fill(90);

  state.investigationGraphNodes.forEach((graphNode, index) => {
    const key = boardNodeKey("investigation_node", graphNode.id);
    const saved = state.boardPositions.get(key);
    const card = cards[index];
    if (!saved || !card) return;
    const right = saved.x + card.offsetWidth;
    columnX.forEach((x, column) => {
      const overlapsColumn = saved.x < x + columnWidth && right > x;
      if (overlapsColumn) columnBottoms[column] = Math.max(columnBottoms[column], saved.y + card.offsetHeight + gap);
    });
  });

  state.investigationGraphNodes.forEach((graphNode, index) => {
    const key = boardNodeKey("investigation_node", graphNode.id);
    if (state.boardPositions.has(key)) return;
    const card = cards[index];
    if (!card) return;
    let column = 0;
    for (let candidate = 1; candidate < columns; candidate += 1) {
      if (columnBottoms[candidate] < columnBottoms[column]) column = candidate;
    }
    const position = { x: columnX[column], y: columnBottoms[column] };
    setInvestigationNodePosition(card, position);
    state.displayPositions.set(key, position);
    columnBottoms[column] = position.y + card.offsetHeight + gap;
  });
}

function syncInvestigationCanvasBounds() {
  const cards = [...el["investigation-nodes"].children].filter((card) => card.dataset.entityId && !card.inert);
  const boardWidth = el["investigation-board"]?.clientWidth || 0;
  let maxX = 0;
  let maxY = 0;
  cards.forEach((card) => {
    const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
    const position = state.displayPositions.get(key);
    if (!position) return;
    maxX = Math.max(maxX, position.x + card.offsetWidth);
    maxY = Math.max(maxY, position.y + card.offsetHeight);
  });
  state.flowWorkGroups.forEach((group) => {
    if (state.flowPresentation?.hiddenGroups.has(group.id)) return;
    const displayed=state.flowPresentation?.mapBounds?.get(group.id);
    if(displayed) {
      maxX=Math.max(maxX,displayed.right);
      maxY=Math.max(maxY,displayed.bottom);
    } else {
      maxX = Math.max(maxX, group.x + group.width);
      const shell = flowWorkGroupShell(group.id);
      maxY = Math.max(maxY, group.y + (shell?.offsetHeight ?? group.height));
    }
    const head = flowWorkGroupShell(group.id)?.querySelector(".investigation-group-head");
    if (head) {
      maxX = Math.max(maxX, group.x + (Number.parseFloat(head.style.left) || 0) + head.offsetWidth);
      maxY = Math.max(maxY, group.y + (Number.parseFloat(head.style.top) || 0) + head.offsetHeight);
    }
  });
  el["investigation-canvas"].style.width = `${Math.max(1000, boardWidth, Math.ceil(maxX + 80))}px`;
  el["investigation-canvas"].style.height = `${Math.max(1000, Math.ceil(maxY + 80))}px`;
  renderFlowMiniMap();
}

function investigationPosition(entityType, entityId, index, artifact) {
  const saved = state.boardPositions.get(boardNodeKey(entityType, entityId));
  if (saved) return { x: saved.x, y: saved.y };
  const columns = investigationDefaultColumnCount();
  const column = index % columns;
  const row = Math.floor(index / columns);
  return artifact
    ? { x: 40 + column * 360, y: 570 + row * 170 }
    : { x: 40 + column * 360, y: 90 + row * 180 };
}

function investigationTaskNode(task, position) {
  const card = node("article", "investigation-node investigation-task");
  card.dataset.entityType = "task";
  card.dataset.entityId = task.id;
  setInvestigationNodePosition(card, position);
  const title = node("strong", "investigation-node-title", task.title);
  card.append(title, taskStatusIcon(task.status));
  attachInvestigationDrag(card, "task", task.id, card);
  card.addEventListener("click", () => {
    if (card._suppressClick) {
      card._suppressClick = false;
      return;
    }
    if (!flowReaderAvailable()) void openTask(task.id);
    selectFlowLegacyCard(boardNodeKey("task", task.id));
  });
  return card;
}

function investigationArtifactNode(artifact, position) {
  const card = node("article", "investigation-node investigation-artifact");
  card.dataset.entityType = "artifact";
  card.dataset.entityId = artifact.id;
  setInvestigationNodePosition(card, position);
  card.append(node("strong", "investigation-node-title", artifact.title));
  attachInvestigationDrag(card, "artifact", artifact.id, card);
  card.addEventListener("click", () => {
    if (card._suppressClick) { card._suppressClick = false; return; }
    selectFlowLegacyCard(boardNodeKey("artifact", artifact.id));
  });
  return card;
}

function investigationGraphNode(graphNode, position) {
  const card = node("article", "investigation-node investigation-graph-node");
  card.dataset.entityType = "investigation_node";
  card.dataset.entityId = graphNode.id;
  card.classList.toggle("selected", state.selectedInvestigationNodeId === graphNode.id);
  setInvestigationNodePosition(card, position);

  const head = node("div", "investigation-node-head");
  const identity = node("div", "investigation-graph-identity");
  identity.append(node("strong", "investigation-node-title", graphNode.title));
  const codeMapBinding = codeMapNodeBindingForInvestigationNode(graphNode.id);
  if (codeMapBinding) identity.append(codeMapBindingBadges(codeMapBinding.state));
  const edit = node("button", "graph-icon-button", "✎");
  edit.type = "button";
  edit.title = "Edit node";
  edit.addEventListener("click", (event) => {
    event.stopPropagation();
    void editInvestigationNodeFromPrompt(graphNode);
  });
  head.append(identity, edit);
  card.append(head);

  const items = state.investigationGraphItems
    .filter((item) => item.nodeId === graphNode.id)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
  const itemList = node("div", "investigation-item-list");
  items.slice(0, 4).forEach((item) => itemList.append(investigationGraphItem(item)));
  if (items.length > 4) {
    const more = node("button", "investigation-item-more", `+${items.length - 4} more items · View details`);
    more.type = "button";
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      selectInvestigationNode(graphNode.id);
    });
    itemList.append(more);
  }
  card.append(itemList);

  const addItem = node("button", "graph-add-button", "+");
  addItem.type = "button";
  addItem.title = "Add item";
  addItem.addEventListener("click", () => void addInvestigationItemFromPrompt(graphNode.id));
  card.append(addItem);
  // Drag from the card body as well as its header, but never from interactive controls.
  attachInvestigationDrag(card, "investigation_node", graphNode.id);
  card.addEventListener("click", (event) => {
    if (card._suppressClick || event.target.closest("button")) {
      card._suppressClick = false;
      return;
    }
    selectInvestigationNode(graphNode.id);
  });
  return card;
}

function flowReaderElement(key) {
  if (!key) return null;
  const sep = key.indexOf(":"), type = key.slice(0, sep), id = CSS.escape(key.slice(sep + 1));
  return type === "flow_work_group"
    ? el["investigation-groups"].querySelector('[data-flow-work-group-id="' + id + '"]')
    : el["investigation-nodes"].querySelector('[data-entity-type="' + CSS.escape(type) + '"][data-entity-id="' + id + '"]');
}

function flowReaderAvailable() {
  return state.viewMode === "investigation" && !state.flowEditMode && currentFlowDetail() === "map"
    && state.flowPresentation?.reader && state.boardLoadedProjectId === state.projectId;
}

function flowReaderCamera() {
  return { zoom: state.investigationZoom, pan: { ...state.investigationPan } };
}

// Called immediately before one explicit camera write (Fit, Locate, finished
// gesture). Sheet avoidance, click-without-motion and cancellation never commit.
function commitFlowReaderCamera() {
  const reader = state.flowReader;
  if (!reader || state.flowReaderLocating) return;
  cancelAnimationFrame(reader.frame);
  reader.camera = flowReaderCamera();
  reader.commit = true;
}

function beginFlowReader(triggerKey) {
  if (typeof cancelFlowInput === "function") cancelFlowInput();
  const reader = state.flowReader ??= {
    project: state.projectId, version: state.boardLoadVersion, camera: flowReaderCamera(),
    selection: captureFlowDrillSelection(), stack: [], frame: 0,
  };
  reader.triggerKey = triggerKey;
  reader.stack.length = 0;
  cancelAnimationFrame(reader.frame);
  return reader;
}

function openFlowReadTarget(key, triggerKey = key) {
  if (!flowReaderAvailable()) return false;
  const index = state.flowPresentation.reader;
  const groupId = key.startsWith("flow_work_group:") && key.slice("flow_work_group:".length);
  if (groupId ? !index.groups.has(groupId) : !index.cards.has(key)) return false;
  beginFlowReader(triggerKey);
  if (groupId) setFlowSelection(groupId, null, null);
  else setFlowSelection(null, key.startsWith("investigation_node:") ? index.cards.get(key).id : null, key);
  if (triggerKey !== "search") keepFlowSelectionVisible();
  focusFlowReader();
  return true;
}

function openFlowReaderCard(key) {
  return openFlowReadTarget(key);
}

function focusFlowReader() {
  const panel = el["investigation-inspector"];
  const target = panel.querySelector(".flow-reader-back") ?? el["investigation-inspector-title"];
  if (target === el["investigation-inspector-title"]) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function closeFlowReader({ restoreSelection = true, focus = true } = {}) {
  const reader = state.flowReader;
  if (!reader) return false;
  if (typeof cancelFlowInput === "function") cancelFlowInput();
  cancelAnimationFrame(reader.frame);
  state.flowReader = null;
  const same = state.projectId === reader.project && state.boardLoadVersion === reader.version;
  const key = reader.triggerKey, camera = reader.camera;
  setFlowSelection(null, null, null);
  if (!same) return true;
  if (state.investigationPan.x !== camera.pan.x || state.investigationPan.y !== camera.pan.y ||
      state.investigationZoom !== camera.zoom) {
    state.investigationPan = { ...camera.pan };
    state.investigationZoom = camera.zoom;
    applyInvestigationViewport();
  }
  if (restoreSelection && reader.selection) restoreFlowDrillSelection(reader.selection);
  if (focus) {
    const version = ++state.flowReaderFocusVersion;
    requestAnimationFrame(() => {
      if (!flowReaderAvailable() || state.flowReader || version !== state.flowReaderFocusVersion ||
          reader.version !== state.boardLoadVersion || reader.project !== state.projectId) return;
      const presentation = state.flowPresentation;
      const groupId = key.startsWith("flow_work_group:") && presentation.hiddenGroups.get(key.slice(16));
      const representative = groupId ? boardNodeKey("flow_work_group", groupId) : presentation.representatives.get(key);
      const label = id => id && document.querySelector('.flow-map-label-action:not([hidden]):not(.flow-motion-occluded):not(.flow-label-fragment)[data-flow-label-key="' + CSS.escape(id) + '"]');
      const listFor = id => {
        const button = state.flowMapLabelNodes?.get(id);
        return button?._places?.some(place => place.key===key || place.key===representative) && button;
      };
      const target = label(key) || label(representative) || listFor("map:overlap") || listFor("map:outside") ||
        document.getElementById("flow-paper-search") || el["investigation-fit"];
      target.focus({ preventScroll: true });
    });
  }
  return true;
}

function resetFlowReader() {
  closeFlowReader({ restoreSelection: false, focus: false });
  state.flowReaderFocusVersion++;
}

function flowReaderHeader() {
  const panel = el["investigation-inspector"];
  const head = panel.querySelector(".investigation-inspector-head");
  head.querySelector(".flow-reader-back")?.remove();
  const reader = state.flowReader;
  panel.classList.toggle("flow-reader-open", Boolean(reader));
  if (!reader) return;
  const member = state.flowMemberView?.previewKey;
  if (!member && !reader.stack.length) return;
  const back = node("button", "flow-reader-back", "‹");
  back.type = "button";
  if (member) back.dataset.flowMemberBack = state.selectedFlowGroupId;
  const fromGroup = reader.stack.at(-1)?.ref.startsWith("group:");
  back.setAttribute("aria-label", member ? "카드 목록으로 돌아가기" :
    fromGroup ? "상위 구역으로 돌아가기" : "이전 카드로 돌아가기");
  back.addEventListener("click", backFlowReader);
  head.prepend(back);
}

function backFlowReader() {
  const reader = state.flowReader;
  if (!reader) return false;
  const body = el["investigation-inspector-body"];
  // A member preview belongs to the current list, even inside a subgroup.
  if (!state.flowMemberView?.previewKey && reader.stack.length) {
    const prior = reader.stack.pop();
    if (!restoreFlowDrillSelection(prior.selection)) return closeFlowReader();
    const button = body.querySelector('[data-flow-reader-ref="' + CSS.escape(prior.ref) + '"]');
    if (button) button.focus({ preventScroll: true });
    else focusFlowReader();
    return true;
  }
  const view = state.flowMemberView;
  if (!view?.previewKey) return closeFlowReader();
  const card = state.flowPresentation.reader.cards.get(view.previewKey);
  view.previewKey = null;
  renderInvestigationInspector();
  body.scrollTop = view.listTop;
  const row = card && body.querySelector('[data-flow-member-preview="' + CSS.escape(card.id) + '"]');
  if (row) row.focus({ preventScroll: true });
  else focusFlowReader();
  updateFlowMiniMapViewport();
  scheduleFlowMapLabels();
  return true;
}

function pushFlowReaderStep(button) {
  const reader = state.flowReader;
  if (!reader || !button.isConnected || reader.project !== state.projectId || reader.version !== state.boardLoadVersion) return false;
  if (reader.stack.length >= 32) reader.stack.splice(1,1); // Keep the initial list.
  reader.stack.push({ selection: captureFlowDrillSelection(), ref: button.dataset.flowReaderRef });
  return true;
}

function readFlowNeighbor(key, button, sourceItem) {
  const card = state.flowPresentation?.reader?.cards.get(key);
  if (!card || !pushFlowReaderStep(button)) return;
  setFlowSelection(null, key.startsWith("investigation_node:") ? card.id : null, key);
  if (sourceItem) {
    const item = el["investigation-inspector-body"].querySelector('[data-inspector-item-id="' + CSS.escape(sourceItem) + '"]');
    item?.classList.add("inspector-focus");
  }
  focusFlowReader();
}

function locateFlowReaderCard(key) {
  if (!state.flowReader || !state.flowPresentation?.reader?.cards.has(key)) return;
  resetFlowReader();
  // Existing navigation can unfold a group, zoom, then pan. Only its last
  // position is a deliberate destination. Drills retain their own camera.
  state.flowReaderLocating = true;
  try { navigateFlowBundleCard(key); }
  finally { state.flowReaderLocating = false; }
  commitFlowReaderCamera();
  persistInvestigationViewport();
}

// Keep the real reader identity while the map highlights its visible owner.
function flowPaintedGroup(id,projection=state.flowPresentation) {
  return projection?.detail==="map" ? projection.hiddenGroups.get(id) ?? id : id;
}

// This is deliberately camera-free. Explicit taps may expose a covered
// card afterwards; restoring a drill snapshot must not move it a second time.
function setFlowSelection(groupId, nodeId, traceKey, memberView = null, collapsed = false) {
  const oldKey = state.selectedFlowGroupId ? boardNodeKey("flow_work_group", flowPaintedGroup(state.selectedFlowGroupId)) : state.flowTraceCardKey;
  const nextKey = groupId ? boardNodeKey("flow_work_group", flowPaintedGroup(groupId)) : traceKey;
  state.selectedFlowGroupId = groupId;
  state.selectedInvestigationNodeId = nodeId;
  state.flowTraceCardKey = traceKey;
  state.flowMemberView = memberView;
  if (oldKey !== nextKey) flowReaderElement(oldKey)?.classList.remove("selected");
  flowReaderElement(nextKey)?.classList.add("selected");
  renderInvestigationInspector();
  el["investigation-inspector-body"].scrollTop = 0;
  setFlowInspectorCollapsed(collapsed);
}

function selectInvestigationNode(nodeId) {
  if (openFlowReaderCard(boardNodeKey("investigation_node", nodeId))) return;
  setFlowSelection(null, nodeId, boardNodeKey("investigation_node", nodeId));
  keepFlowSelectionVisible();
}

function selectFlowWorkGroup(groupId) {
  if (openFlowReadTarget(boardNodeKey("flow_work_group", groupId))) return;
  if (!flowWorkGroupById(groupId)) return;
  setFlowSelection(groupId, null, null);
  keepFlowSelectionVisible();
}

function captureFlowDrillSelection() {
  const groupId = state.selectedFlowGroupId, traceKey = state.flowTraceCardKey;
  if (!groupId && !traceKey) return null;
  const memberView = state.flowMemberView && { ...state.flowMemberView };
  if (memberView?.previewKey) memberView.ancestry = flowGroupAncestry(state.flowPresentation?.members.get(memberView.previewKey));
  else if (memberView) memberView.goalOpen = el["investigation-inspector-body"].querySelector(".flow-group-goal-detail")?.open;
  const owner = groupId || state.flowPresentation?.members.get(traceKey);
  return {
    projectId: state.projectId, groupId, nodeId: state.selectedInvestigationNodeId, traceKey,
    readerTrigger: state.flowReader?.triggerKey,
    traceDepth: state.flowTraceDepth, ancestry: flowGroupAncestry(owner), memberView,
    collapsed: el["investigation-inspector"].classList.contains("inspector-collapsed"),
    scrollTop: el["investigation-inspector-body"].scrollTop,
  };
}

function restoreFlowDrillSelection(selection) {
  const presentation = state.flowPresentation;
  if (!selection || !presentation || selection.projectId !== state.projectId) return;
  const { groupId, nodeId, traceKey, ancestry, memberView, collapsed } = selection;
  if (groupId) {
    if (!flowWorkGroupById(groupId) || (!state.flowReader && presentation.hiddenGroups.has(groupId))) return;
  } else if (!presentation.representatives.has(traceKey) || (!state.flowReader && presentation.outsideCards.has(traceKey))) return;
  const unchanged = (id, path) => {
    const current = flowGroupAncestry(id);
    return current.length === path.length && current.every((part, i) => part === path[i]);
  };
  if (!unchanged(groupId || presentation.members.get(traceKey), ancestry)) return;
  if (memberView?.previewKey && (!presentation.representatives.has(memberView.previewKey) ||
      !unchanged(presentation.members.get(memberView.previewKey), memberView.ancestry))) return;
  if (selection.readerTrigger && !state.flowReader && flowReaderAvailable()) beginFlowReader(selection.readerTrigger);
  if (traceKey) state.flowTraceDepth = selection.traceDepth;
  setFlowSelection(groupId, nodeId, traceKey, memberView, collapsed);
  el["investigation-inspector-body"].scrollTop = selection.scrollTop;
  return true;
}

function restoreFlowDrillViewport(entry) {
  state.investigationZoom = entry.zoom;
  state.investigationPan = { ...entry.pan };
  state.flowIsolated = entry.isolated;
  state.flowMapLod = entry.mapLod ?? null;
}

function resetFlowDrill() {
  if (state.flowDrillStack.length) restoreFlowDrillViewport(state.flowDrillStack[0]);
  state.flowDrillStack = [];
  state.flowIsolated = false;
}

function flowGroupAncestry(groupId) {
  const path = [], seen = new Set();
  let group = flowWorkGroupById(groupId);
  while (group && !seen.has(group.id)) {
    seen.add(group.id);
    path.unshift(group.id);
    group = group.parentGroupId ? flowWorkGroupById(group.parentGroupId) : null;
  }
  return path;
}

function reconcileFlowDrill() {
  const path = state.flowDrillStack.map(entry => entry.groupId);
  if (!path.length) return;
  const actual = flowGroupAncestry(path.at(-1));
  if (actual.length !== path.length || actual.some((id, index) => id !== path[index])) {
    resetFlowDrill();
    state.selectedFlowGroupId = null;
    state.selectedInvestigationNodeId = null;
    state.flowTraceCardKey = null;
    state.flowMemberView = null;
  }
}

function fitFlowDrillGroup(groupId) {
  const group = flowWorkGroupById(groupId);
  if (!group) return;
  const subtree = flowWorkGroupSubtreeIds(groupId);
  const memberKeys = new Set(state.flowWorkGroupMemberships
    .filter(member => subtree.has(member.groupId))
    .map(member => boardNodeKey(member.entityType, member.entityId)));
  let left = group.x, top = group.y, right = group.x + group.width, bottom = group.y + group.height;
  const extend = (x, y, width, height) => {
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x + width); bottom = Math.max(bottom, y + height);
  };
  for (const child of state.flowWorkGroups) {
    if (!subtree.has(child.id)) continue;
    const shell = flowWorkGroupShell(child.id);
    if (!shell || shell.inert) continue;
    extend(child.x, child.y, shell.offsetWidth, shell.offsetHeight);
    const head = shell.querySelector(".investigation-group-head");
    if (head) extend(child.x + head.offsetLeft, child.y + head.offsetTop, head.offsetWidth, head.offsetHeight);
  }
  for (const card of el["investigation-nodes"].children) {
    const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
    if (!memberKeys.has(key) || card.inert) continue;
    const position = state.displayPositions.get(key);
    if (position) extend(position.x, position.y, card.offsetWidth, card.offsetHeight);
  }
  const view = flowEffectiveViewport();
  const width = Math.max(1, view.right - view.left - 48);
  const height = Math.max(1, view.bottom - view.top - 48);
  const zoom = clamp(Math.min(width / Math.max(1, right - left), height / Math.max(1, bottom - top)), 0.001, 2.5);
  state.investigationZoom = zoom;
  state.investigationPan = { x: (view.left + view.right - (left + right) * zoom) / 2,
    y: (view.top + view.bottom - (top + bottom) * zoom) / 2 };
}

function redrawFlowDrill() {
  renderInvestigationGroups();
  syncInvestigationCanvasBounds();
  applyInvestigationViewport();
  drawInvestigationEdges();
  renderInvestigationControls();
}

function leaveFlowGroup(depth) {
  cancelFlowInput();
  if (depth < 0 || depth >= state.flowDrillStack.length) return;
  const entry = state.flowDrillStack[depth];
  resetFlowReader();
  restoreFlowDrillViewport(entry);
  state.flowDrillStack.length = depth;
  if (!depth) state.flowIsolated = false;
  clearInvestigationSelection();
  redrawFlowDrill();
  restoreFlowDrillSelection(entry.selection);
  persistInvestigationViewport();
}

function enterFlowGroup(groupId, beforeClick = null) {
  cancelFlowInput();
  if (state.flowEditMode) return;
  const target = flowGroupAncestry(groupId);
  if (!target.length) return;
  pauseAgentFollow("flow-drill");
  const stack = state.flowDrillStack;
  let common = 0;
  while (common < stack.length && common < target.length && stack[common].groupId === target[common]) common++;
  if (common < stack.length) {
    leaveFlowGroup(common);
    beforeClick = null;
  }
  const selection = beforeClick ? beforeClick.selection : captureFlowDrillSelection();
  clearInvestigationSelection();
  for (const id of target.slice(common)) {
    const first = stack.length === common;
    stack.push({ groupId: id, zoom: state.investigationZoom,
      pan: first && beforeClick ? beforeClick.pan : { ...state.investigationPan },
      isolated: state.flowIsolated, mapLod: state.flowMapLod, selection: first ? selection : null });
    renderInvestigationGroups();
    fitFlowDrillGroup(id);
    if (currentFlowDetail() === "map") state.flowMapLod = computeFlowMapLod();
  }
  fitFlowDrillGroup(groupId);
  redrawFlowDrill();
}

function revealFlowExternalCard(key) {
  if (state.flowPresentation?.outsideCards.has(key)) leaveFlowGroup(0);
}

function renderFlowDrillControls() {
  const nav = document.getElementById("flow-drill-navigation");
  const boundary = document.getElementById("flow-boundary-connections");
  if (!nav || !boundary) return;
  const stack = state.flowDrillStack;
  el["investigation-board"].classList.toggle("flow-drilling", Boolean(stack.length));
  nav.classList.toggle("hidden", !stack.length);
  nav.replaceChildren();
  boundary.replaceChildren();
  const edges = state.flowPresentation?.boundaryEdges ?? [];
  boundary.classList.toggle("hidden", !stack.length || !edges.length);
  if (!stack.length) return;
  const addCrumb = (title, depth) => {
    const button = node("button", "flow-drill-crumb", title);
    button.type = "button";
    button.disabled = depth === stack.length;
    if (button.disabled) button.setAttribute("aria-current", "location");
    button.dataset.flowDrillDepth = String(depth);
    button.addEventListener("click", () => leaveFlowGroup(depth));
    nav.append(button);
  };
  addCrumb("All Flow", 0);
  stack.forEach((entry, index) => {
    nav.append(node("span", "", "›"));
    addCrumb(flowWorkGroupById(entry.groupId)?.title ?? entry.groupId, index + 1);
  });
  const isolate = node("button", "flow-drill-isolate", state.flowIsolated ? "Show all" : "Isolate group");
  isolate.type = "button";
  isolate.setAttribute("aria-pressed", String(state.flowIsolated));
  isolate.addEventListener("click", () => {
    state.flowIsolated = !state.flowIsolated;
    clearInvestigationSelection();
    redrawFlowDrill();
  });
  nav.append(isolate);
  for (const [index, edge] of edges.entries()) {
    const label = (edge.incoming ? "← " : "→ ") + flowEntityTitle(edge.external) + " (" + edge.links.length + ")";
    const button = node("button", "flow-boundary-link", label);
    button.type = "button";
    button.dataset.direction = edge.incoming ? "incoming" : "outgoing";
    button.dataset.count = String(edge.links.length);
    button.dataset.flowBoundaryIndex = String(index);
    edge.readerPath = button;
    button.title = flowBundleKinds(edge);
    button.addEventListener("click", () => inspectFlowBundle(edge));
    boundary.append(button);
  }
}

function flowDrillInset() {
  return state.flowDrillStack.length ? (currentFlowDetail()==="map" ? 124 : 96) : 0;
}

function focusFlowWorkGroup(group) {
  const focal = flowViewportCenter();
  const height = state.flowPresentation?.folded.has(group.id) ? 56 : group.height;
  state.investigationPan.x = focal.x
    - (group.x + group.width / 2) * state.investigationZoom;
  state.investigationPan.y = focal.y
    - (group.y + height / 2) * state.investigationZoom;
  commitFlowReaderCamera();
  persistInvestigationViewport();
  applyInvestigationViewport();
}

function setFlowInspectorHeading(kicker, title) {
  const panel = el["investigation-inspector"];
  panel.classList.remove("hidden");
  panel.querySelector(".investigation-inspector-kicker").textContent = kicker;
  const heading = el["investigation-inspector-title"];
  heading.textContent = title;
  heading.parentElement.scrollTop = 0;
}

function renderFlowMemberList(group, view) {
  const projection = state.flowPresentation;
  if (!projection) return null;
  const grouped = new Set([group.id]);
  const rows = [];
  const offset = view.page * FLOW_MEMBER_PAGE_SIZE;
  let count = 0;
  for (const id of grouped) {
    for (const child of projection.children.get(id) ?? []) grouped.add(child);
    const cards = projection.directCards.get(id);
    if (!cards) continue;
    const start = Math.max(0, offset - count);
    const end = Math.min(cards.length, offset + FLOW_MEMBER_PAGE_SIZE - count);
    for (let i = start; i < end; i++) rows.push(cards[i]);
    count += cards.length;
  }
  // Child groups are navigation, not cards. Keep the flattened
  // original card list and its pagination independent of the shortcuts.
  const children = state.flowReader ? projection.children.get(group.id) : null;
  if (!count && !children?.length) return null;
  if (count && !rows.length) {
    // A refresh can remove the last page.
    view.page = 0;
    return renderFlowMemberList(group, view);
  }
  const list = node("section", "flow-member-list");
  list.dataset.flowMemberList = group.id;
  list.dataset.flowMemberCount = String(count);
  const heading = node("div", "flow-member-heading");
  heading.append(node("strong", "", state.flowReader ? "카드 " + count + "개" : "Cards (" + count + ")"));
  const summary = state.flowReader ? projection.reader.counts.get(group.id) : projection.summaries.get(group.id);
  if (summary) heading.append(flowConnectionCounts(summary.incoming, summary.outgoing));
  list.append(heading);
  const body = el["investigation-inspector-body"];
  const pager = (field, start, end, total) => {
    const groups = field === "groupPage";
    const controls = node("div", "flow-member-pager");
    for (const delta of [-1, 1]) {
      const button = node("button", "button compact secondary", state.flowReader
        ? (delta < 0 ? "이전" : "다음") : (delta < 0 ? "Previous" : "Next"));
      button.type = "button";
      if (state.flowReader) button.setAttribute("aria-label", button.textContent + (groups ? " 하위 구역" : " 카드"));
      button.disabled = delta < 0 ? start === 0 : end >= total;
      button.addEventListener("click", () => {
        if (!button.isConnected || state.flowMemberView !== view) return;
        view[field] = (view[field] ?? 0) + delta;
        const next = renderFlowMemberList(group, view);
        list.replaceWith(next);
        const first = next.querySelector(groups ? "[data-flow-member-group]" : "[data-flow-member-preview]");
        body.scrollTop += (groups || !children?.length ? next : first).getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
        first.focus({ preventScroll: true });
        updateFlowMiniMapViewport();
        scheduleFlowMapLabels();
      });
      controls.append(button);
      if (delta < 0) controls.append(node("span", "", (start + 1) + "–" + end + (state.flowReader ? " / " : " of ") + total));
    }
    list.append(controls);
  };
  if (children?.length) {
    // Keep a wide fan-out from burying all the direct card actions.
    const size = 3;
    if ((view.groupPage ?? 0) * size >= children.length) view.groupPage = 0;
    const start = (view.groupPage ?? 0) * size, end = Math.min(children.length, start + size);
    for (let i = start; i < end; i++) {
      const child = projection.reader.groups.get(children[i]);
      const button = node("button", "flow-member-row flow-member-group", child.title);
      button.type = "button";
      button.setAttribute("aria-label", child.title + " 하위 구역 열기");
      button.dataset.flowMemberGroup = child.id;
      button.dataset.flowReaderRef = "group:" + child.id;
      button.append(node("span", "flow-reader-caption", "하위 구역"));
      button.addEventListener("click", () => {
        if (state.flowMemberView !== view || !pushFlowReaderStep(button)) return;
        setFlowSelection(child.id, null, null);
        focusFlowReader();
      });
      list.append(button);
    }
    if (children.length > size) pager("groupPage", start, end, children.length);
  }
  for (const card of rows) {
    const button = node("button", "flow-member-row", card.title);
    button.type = "button";
    button.dataset.flowMemberPreview = card.id;
    button.setAttribute("aria-label", (state.flowReader ? "카드 읽기: " : "Preview: ") + card.title);
    button.addEventListener("click", () => {
      if (!button.isConnected || state.flowMemberView !== view) return;
      view.listTop = body.scrollTop;
      view.goalOpen = body.querySelector(".flow-group-goal-detail")?.open;
      view.previewKey = boardNodeKey(state.investigationGraphNodes.length ? "investigation_node" : "task", card.id);
      if (state.flowReader) renderInvestigationInspector();
      else renderFlowMemberPreview(group, card, view);
      body.scrollTop = 0;
      if (state.flowReader) focusFlowReader();
      else body.querySelector("[data-flow-member-back]").focus({ preventScroll: true });
      updateFlowMiniMapViewport();
      scheduleFlowMapLabels();
    });
    list.append(button);
  }
  if (count > FLOW_MEMBER_PAGE_SIZE) pager("page", offset, offset + rows.length, count);
  return list;
}

function renderFlowReaderCard(key) {
  const index = state.flowPresentation.reader, card = index.cards.get(key);
  if (!card) return;
  const body = el["investigation-inspector-body"];
  setFlowInspectorHeading("카드", card.title);
  const ins = index.incoming.get(key) ?? [], outs = index.outgoing.get(key) ?? [];
  const summary = node("section", "flow-reading-summary");
  summary.dataset.flowInspectorSummary = card.id;
  const items = key.startsWith("investigation_node:") ? (index.cardItems.get(card.id) ?? []) : [];
  const description = card.description || card.summary || card.status || items[0]?.title;
  if (description) summary.append(node("p", "investigation-inspector-description", description));
  summary.append(flowConnectionCounts(ins.length, outs.length));
  const hint=node("span","flow-reader-caption flow-reader-fractions",state.flowReader.fractions || "");
  hint.hidden=!state.flowReader.fractions;
  summary.append(hint);

  // A row corresponds to exactly one directed original link, including when
  // the same two cards are joined by several items or reciprocal links.
  const links = node("div", "flow-reader-links");
  for (const [direction, entries] of [["incoming", ins], ["outgoing", outs]]) {
    const incoming = direction === "incoming";
    for (const entry of entries) {
      const other = incoming ? entry.from : entry.to;
      const target = index.cards.get(other), item = index.items.get(entry.itemId);
      const button = node("button", "flow-reader-link investigation-target-jump");
      button.type = "button";
      button.dataset.flowReaderTarget = other;
      button.dataset.flowDirection = direction;
      button.dataset.flowLinkId = entry.link.id;
      button.dataset.flowReaderRef = direction + ":" + entry.link.id;
      if (entry.itemId) button.dataset.flowSourceItem = entry.itemId;
      const kind = entry.link.kind && entry.link.kind !== "link" ? entry.link.kind : "";
      const label = [entry.link.label, kind].filter(Boolean).join(" · ");
      const detail = [item?.title, label].filter(Boolean).join(" · ");
      const caption = incoming ? "들어옴" : "나감";
      button.append(node("strong", "", (incoming ? "← " : "→ ") + target.title));
      if (detail) button.append(node("span", "flow-reader-caption", detail));
      button.setAttribute("aria-label", [caption, target.title, detail].filter(Boolean).join(": "));
      button.addEventListener("click", () => readFlowNeighbor(other, button, incoming ? entry.itemId : null));
      links.append(button);
    }
  }
  // A map pin can have several branches. Put the actual destinations
  // before its description in both visual and screen-reader order.
  if (!links.childElementCount) body.replaceChildren(summary);
  else if (state.flowPresentation.members.has(key)) body.replaceChildren(summary, links);
  else body.replaceChildren(links, summary);
  const locate = node("button", "button compact secondary flow-reader-locate", "지도에서 찾기");
  locate.type = "button";
  locate.dataset.flowReaderLocate = key;
  locate.addEventListener("click", () => {
    if (locate.isConnected) locateFlowReaderCard(key);
  });
  body.append(locate);
  if (items.length) {
    const extra = node("details", "flow-reader-extra");
    extra.append(node("summary", "", "항목 " + items.length + "개"));
    for (const item of [...items].sort((a,b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))) {
      const row = node("div", "investigation-inspector-item");
      row.dataset.inspectorItemId = item.id;
      row.append(node("strong", "investigation-inspector-item-title", item.title));
      if (item.description) row.append(node("p", "investigation-inspector-item-description", item.description));
      for (const task of index.itemTasks.get(item.id) ?? []) {
        const open = node("button", "investigation-target-jump", "↗ " + task.title);
        open.type = "button";
        open.addEventListener("click", () => void openTask(task.id));
        row.append(open);
      }
      extra.append(row);
    }
    body.append(extra);
  }
  if (key.startsWith("task:")) {
    const open = node("button", "investigation-target-jump", "작업 열기");
    open.type = "button";
    open.addEventListener("click", () => void openTask(card.id));
    body.append(open);
  }
}

// Reading a hidden card changes only the inspector. Only an explicit jump
// may reveal the representative, enter a group or change the camera.
function renderFlowMemberPreview(group, card, view) {
  if (state.flowReader) return renderFlowReaderCard(view.previewKey);
  const body = el["investigation-inspector-body"];
  const key = view.previewKey;
  const actions = node("div", "investigation-inspector-actions");
  const back = node("button", "button compact secondary", "← Back to cards");
  back.type = "button";
  back.dataset.flowMemberBack = group.id;
  back.addEventListener("click", () => {
    view.previewKey = null;
    renderFlowWorkGroupInspector(group);
    body.scrollTop = view.listTop;
    body.querySelector('[data-flow-member-preview="' + CSS.escape(card.id) + '"]')?.focus({ preventScroll: true });
    updateFlowMiniMapViewport();
    scheduleFlowMapLabels();
  });
  const locate = node("button", "button compact secondary", "Locate on map");
  locate.type = "button";
  locate.addEventListener("click", () => navigateFlowBundleCard(key));
  actions.append(back, locate);
  if (state.investigationGraphNodes.length) {
    renderFlowNodeInspector(card, actions);
    return;
  }
  setFlowInspectorHeading("Task preview", card.title);
  let incoming = 0, outgoing = 0;
  for (const link of state.flowPresentation.raw) {
    if (link.to === key) incoming++;
    if (link.from === key) outgoing++;
  }
  const summary = node("section", "flow-reading-summary");
  summary.dataset.flowInspectorSummary = card.id;
  summary.append(flowConnectionCounts(incoming, outgoing), node("p", "investigation-inspector-description", card.description || card.status));
  const open = node("button", "investigation-target-jump", "Open Task");
  open.type = "button";
  open.addEventListener("click", () => void openTask(card.id));
  body.replaceChildren(actions, summary, open);
}

function renderFlowWorkGroupInspector(group) {
  const view = state.flowMemberView ??= { page: 0, previewKey: null, listTop: 0 };
  if (view.previewKey && state.flowPresentation) {
    const owner = state.flowPresentation.members.get(view.previewKey);
    const type = state.investigationGraphNodes.length ? "investigation_node" : "task";
    const member = state.flowPresentation.directCards.get(owner)?.find(card => boardNodeKey(type, card.id) === view.previewKey);
    if (member && flowGroupAncestry(owner).includes(group.id)) {
      renderFlowMemberPreview(group, member, view);
      return;
    }
    view.previewKey = null;
  }
  setFlowInspectorHeading(state.flowReader ? "그룹" : "Selected group", group.title);
  const body = el["investigation-inspector-body"];
  const goal = node("details", "flow-group-goal-detail");
  goal.open = view.goalOpen ?? Boolean(!state.flowReader && group.goal && group.goal.length <= 120);
  goal.append(node("summary", "flow-group-goal-heading", state.flowReader ? "그룹 설명" : "Group goal"),
    node("p", "flow-group-goal-text", group.goal || "No goal has been set for this group."));
  const actions = node("div", "investigation-inspector-actions");
  const focus = node("button", "button compact secondary", "Focus group");
  focus.type = "button";
  focus.addEventListener("click", () => focusFlowWorkGroup(group));
  const enter = node("button", "button compact secondary", "Enter group");
  enter.type = "button";
  enter.disabled = state.flowEditMode;
  enter.addEventListener("click", () => enterFlowGroup(group.id));
  const edit = node("button", "button compact secondary", "Edit group");
  edit.type = "button";
  edit.addEventListener("click", () => void editFlowWorkGroupFromPrompt(group));
  if (state.flowReader) {
    focus.textContent = "지도에서 찾기";
    enter.textContent = "그룹 안으로";
    actions.append(focus, enter);
  } else actions.append(focus, edit, enter);
  const list = renderFlowMemberList(group, view);
  if (state.flowReader) {
    body.replaceChildren(list ?? node("p", "investigation-inspector-empty", "아직 카드가 없습니다."));
    if (group.goal) body.append(goal);
    body.append(actions);
  } else {
    body.replaceChildren(actions);
    if (group.goal || !list) body.append(goal);
    if (list) body.append(list);
  }
  if (group.linkedTaskId) {
    const open = node("button", "investigation-target-jump", state.flowReader ? "연결된 작업 열기" : "Open linked Task");
    open.type = "button";
    open.addEventListener("click", () => void openTask(group.linkedTaskId));
    body.append(open);
  }
}

function navigateToInvestigationNode(nodeId, itemId = null) {
  if (!state.investigationGraphNodes.some((candidate) => candidate.id === nodeId)) {
    toast("Connected node is no longer available.");
    return;
  }
  const key = boardNodeKey("investigation_node", nodeId);
  revealFlowExternalCard(key);
  if (currentFlowDetail() === "map" && state.flowPresentation?.representatives.get(key) !== key)
    revealFlowCardForNavigation(key);
  const representative = state.flowPresentation?.representatives.get(key);
  if (representative && representative !== key) {
    const group = flowWorkGroupById(representative.slice("flow_work_group:".length));
    if (group) {
      selectFlowWorkGroup(group.id);
      focusFlowWorkGroup(group);
      return;
    }
  }
  selectInvestigationNode(nodeId);
  focusInvestigationNode(nodeId);
  if (!itemId) return;
  const cardItem = [...el["investigation-nodes"].querySelectorAll("[data-investigation-item-id]")]
    .find((candidate) => candidate.dataset.investigationItemId === itemId);
  const inspectorItem = [...el["investigation-inspector-body"].querySelectorAll("[data-inspector-item-id]")]
    .find((candidate) => candidate.dataset.inspectorItemId === itemId);
  // Scroll the inspector itself, never the Flow canvas.
  const inspectorBody = el["investigation-inspector-body"];
  if (inspectorItem) {
    const itemRect = inspectorItem.getBoundingClientRect();
    const bodyRect = inspectorBody.getBoundingClientRect();
    inspectorBody.scrollTop += itemRect.top - bodyRect.top - 12;
  }
  for (const element of [cardItem, inspectorItem]) {
    if (!element) continue;
    element.classList.add("inspector-focus");
    window.setTimeout(() => element.classList.remove("inspector-focus"), 1400);
  }
}

function clearInvestigationSelection() {
  if (closeFlowReader({ restoreSelection: false, focus: false })) return;
  setFlowSelection(null, null, null);
}

function setFlowInspectorCollapsed(collapsed) {
  const panel=el["investigation-inspector"];
  if (!panel) return;
  panel.classList.toggle("inspector-collapsed",collapsed);
  const toggle=document.getElementById("investigation-inspector-toggle");
  toggle.textContent=collapsed?"Expand":"Collapse";
  toggle.setAttribute("aria-expanded",String(!collapsed));
  updateFlowMiniMapViewport();
  scheduleFlowMapLabels();
}

// Keep the selected representative in the usable viewport, but do not
// re-center a card that is already visible or change zoom/LOD.
function keepFlowSelectionVisible() {
  updateFlowMiniMapViewport();
  scheduleFlowMapLabels();
  if (state.flowEditMode || currentFlowDetail()!=="map") return;
  const panel=el["investigation-inspector"];
  if (panel.classList.contains("hidden")) return;
  const reader = state.flowReader;
  if (reader) {
    cancelAnimationFrame(reader.frame);
    // Mobile sheets never move the map on selection. Only a deliberate
    // gesture, Fit or Locate should change the user's point of reference.
    if (matchMedia("(max-width: 1024px)").matches) {
      reader.frame = 0;
      return;
    }
    reader.frame = requestAnimationFrame(() => {
      if (reader !== state.flowReader || reader.project !== state.projectId || reader.version !== state.boardLoadVersion ||
          !flowReaderAvailable() || state.flowInput || state.investigationPointers.size || reader.stack.length || reader.triggerKey === "search") return;
      exposeFlowSelection();
    });
    return;
  }
  exposeFlowSelection();
}

function exposeFlowSelection() {
  const panel = el["investigation-inspector"];
  if (panel.classList.contains("hidden")) return;
  const key=state.selectedFlowGroupId ? boardNodeKey("flow_work_group",state.selectedFlowGroupId) :
    state.flowPresentation?.representatives.get(state.flowTraceCardKey);
  if(!key)return;
  const owner = flowReaderElement(key);
  const selected = key.startsWith("flow_work_group:") ? owner?.querySelector(".investigation-group-head") : owner;
  if(!selected)return;
  const r=selected.getBoundingClientRect(), board=el["investigation-board"].getBoundingClientRect(), p=panel.getBoundingClientRect();
  const pin=state.flowReader && !key.startsWith("flow_work_group:") && !state.flowPresentation.members.has(key);
  // A pin caption can reach the reader before its invisible editor card.
  if(!pin && (r.right<=p.left || r.left>=p.right || r.bottom<=p.top || r.top>=p.bottom))return;
  const v=flowEffectiveViewport(), x=r.left-board.left, y=r.top-board.top;
  if (state.flowReader) {
    const label = document.querySelector('.flow-map-label-action[data-flow-label-key="' + CSS.escape(key) + '"]');
    const name = label?.getBoundingClientRect();
    const cx = x + r.width / 2, cy = y + r.height / 2;
    if (name && name.width && name.right <= board.left + v.right && name.bottom <= board.top + v.bottom &&
        cx >= v.left && cx < v.right && cy >= v.top && cy < v.bottom) return;
  }
  const delta=(start,size,lo,hi)=>{
    if(hi-lo<=0)return 0;
    return Math.max(lo,Math.min(start,hi-Math.min(size,hi-lo)))-start;
  };
  const dx=pin ? delta(x+r.width/2-6,12,v.left+8,v.right-8) : delta(x,r.width,v.left+8,v.right-8);
  const pinHeight=pin ? Math.max(44,state.flowMapLabelNodes?.get(key)?._height||44) : 0;
  const dy=pin ? delta(y+r.height/2-6,pinHeight+23,v.top+8,v.bottom-8) : delta(y,r.height,v.top+8,v.bottom-8);
  if(dx||dy){
    state.investigationPan.x+=dx;state.investigationPan.y+=dy;
    applyInvestigationViewport();
    if (!state.flowReader) persistInvestigationViewport();
  }
}

function groupInspectorLinks(links, keyFor) {
  const groups=new Map();
  for(const link of links){
    const key=keyFor(link);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(link);
  }
  return groups;
}

function inspectorConnectionDetails(links, describe) {
  const details=node("details","investigation-connection-details");
  details.append(node("summary","",links.length+" connections · "+flowBundleKinds({links})));
  for(const link of links)details.append(describe(link));
  return details;
}

function renderInvestigationInspector() {
  if (state.flowReader && !state.flowPresentation) return;
  flowReaderHeader();
  applyFlowTrace();
  scheduleFlowMapLabels();
  const inspector = el["investigation-inspector"];
  if (!inspector) return;
  if (state.flowReader && state.flowTraceCardKey && state.flowPresentation?.reader?.cards.has(state.flowTraceCardKey)) {
    renderFlowReaderCard(state.flowTraceCardKey);
    return;
  }
  const group = state.flowPresentation?.reader?.groups.get(state.selectedFlowGroupId) ?? flowWorkGroupById(state.selectedFlowGroupId);
  if (group) {
    renderFlowWorkGroupInspector(group);
    return;
  }
  state.selectedFlowGroupId = null;
  const graphNode = state.investigationGraphNodes.find((candidate) => candidate.id === state.selectedInvestigationNodeId);
  if (!graphNode) {
    if (state.selectedInvestigationNodeId) state.selectedInvestigationNodeId = null;
    const key = state.flowTraceCardKey;
    if (key && !state.investigationGraphNodes.length &&
        (state.tasks.some(t => boardNodeKey("task", t.id) === key) || state.projectArtifacts.some(a => boardNodeKey("artifact", a.id) === key))) {
      setFlowInspectorHeading("Selected card", flowEntityTitle(key));
      el["investigation-inspector-body"].replaceChildren(renderFlowTraceSection(key));
      return;
    }
    state.flowTraceCardKey = null;
    inspector.classList.add("hidden");
    el["investigation-inspector-body"].replaceChildren();
    return;
  }

  renderFlowNodeInspector(graphNode);
}

function flowConnectionCounts(incoming, outgoing) {
  const counts = node("div", "flow-connection-counts");
  counts.dataset.incoming = String(incoming);
  counts.dataset.outgoing = String(outgoing);
  if (state.flowReader) counts.append(node("span", "", "들어옴 " + incoming), node("span", "", "나감 " + outgoing));
  else counts.append(node("span", "", "← Incoming " + incoming), node("span", "", "Outgoing " + outgoing + " →"));
  return counts;
}

function renderFlowNodeInspector(graphNode, previewActions = null) {
  setFlowInspectorHeading(previewActions ? "Card preview" : "Selected node", graphNode.title);
  const body = el["investigation-inspector-body"];
  const items = state.investigationGraphItems
    .filter((item) => item.nodeId === graphNode.id)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
  const itemIds = new Set(items.map((item) => item.id));
  const outgoing = state.investigationItemLinks.filter((link) => itemIds.has(link.fromItemId));
  const incoming = state.investigationItemLinks.filter((link) => link.toNodeId === graphNode.id);
  const binding = state.codeMapSyncPreview?.nodes?.find((entry) => entry.investigationNodeId === graphNode.id) || null;

  const summary = node("section", "flow-reading-summary");
  summary.dataset.flowInspectorSummary = graphNode.id;
  summary.append(flowConnectionCounts(incoming.length, outgoing.length));
  if (graphNode.description) {
    const description = node("details", "investigation-inspector-node-detail");
    const excerpt = node("summary", "");
    excerpt.append(node("span", "flow-reading-excerpt", graphNode.description));
    description.append(excerpt, node("p", "investigation-inspector-description", graphNode.description));
    summary.append(description);
  } else if (items.length) {
    summary.append(node("span", "flow-reading-excerpt", items[0].title));
  }

  const actions = previewActions ?? node("div", "investigation-inspector-actions");
  if (!previewActions) {
    const focus = node("button", "button compact secondary", "Locate on map");
    focus.type = "button";
    focus.addEventListener("click", () => focusInvestigationNode(graphNode.id));
    const edit = node("button", "button compact secondary", "Edit node");
    edit.type = "button";
    edit.addEventListener("click", () => void editInvestigationNodeFromPrompt(graphNode));
    actions.append(focus, edit);
  }

  const itemSection = node("div", "investigation-inspector-section");
  itemSection.append(node("span", "investigation-inspector-section-title", "Items (" + items.length + ")"));
  if (items.length === 0) {
    itemSection.append(node("span", "investigation-inspector-empty", "No items in this node."));
  } else {
    items.forEach((item) => {
      const row = node("div", "investigation-inspector-item");
      row.dataset.inspectorItemId = item.id;
      const title = node("strong", "investigation-inspector-item-title", item.title);
      const itemFlows = outgoing.filter((link) => link.fromItemId === item.id);
      if (previewActions) row.append(title);
      else {
        const main = node("button", "investigation-inspector-item-main");
        main.type = "button";
        main.title = "Highlight item in Flow";
        main.append(title);
        main.addEventListener("click", () => {
          const itemElement = el["investigation-nodes"].querySelector(`[data-investigation-item-id="${CSS.escape(item.id)}"]`);
          itemElement?.classList.add("inspector-focus");
          window.setTimeout(() => itemElement?.classList.remove("inspector-focus"), 1200);
        });
        row.append(main);
      }
      if (item.description) {
        const details = node("details", "investigation-inspector-item-detail");
        details.append(node("summary", "", "Show description"),
          node("p", "investigation-inspector-item-description", item.description));
        row.append(details);
      }
      const targets = node("div", "investigation-inspector-item-targets");
      for(const [targetId,links] of groupInspectorLinks(itemFlows,link=>link.toNodeId)) {
        const target = state.investigationGraphNodes.find((candidate) => candidate.id === targetId);
        if (!target) continue;
        const link=links[0];
        const go = node("button", "investigation-target-jump",
          `→ ${links.length===1&&link.label ? `${link.label}: ` : ""}${target.title}${links.length>1?" ("+links.length+")":""}`);
        go.type = "button";
        go.title = `Go to connected Node: ${target.title}`;
        go.addEventListener("click", () => navigateToInvestigationNode(target.id));
        targets.append(go);
        if(links.length>1)targets.append(inspectorConnectionDetails(links,l=>node("span","investigation-inspector-empty",(l.kind||"link")+(l.label?" · "+l.label:""))));
      }
      state.investigationItemTaskLinks.filter((link) => link.itemId === item.id).forEach((link) => {
        const task = state.tasks.find((candidate) => candidate.id === link.taskId);
        if (!task) return;
        const go = node("button", "investigation-target-jump", `↗ Task: ${task.title}`);
        go.type = "button";
        go.addEventListener("click", () => void openTask(task.id));
        targets.append(go);
      });
      if (targets.childElementCount) row.append(targets);
      itemSection.append(row);
    });
  }

  if (incoming.length) {
    const sourceSection = node("div", "investigation-inspector-section");
    sourceSection.append(node("span", "investigation-inspector-section-title", "Incoming connections"));
    const incomingButton=link=>{
      const sourceItem = state.investigationGraphItems.find((candidate) => candidate.id === link.fromItemId);
      const sourceNode = state.investigationGraphNodes.find((candidate) => candidate.id === sourceItem?.nodeId);
      if (!sourceItem || !sourceNode) return null;
      const go = node("button", "investigation-target-jump",
        `← ${sourceNode.title} / ${sourceItem.title}`);
      go.type = "button";
      go.title = `Go to source item: ${sourceItem.title}`;
      go.addEventListener("click", () => navigateToInvestigationNode(sourceNode.id, sourceItem.id));
      return go;
    };
    for(const [sourceId,links] of groupInspectorLinks(incoming,link=>state.investigationGraphItems.find(item=>item.id===link.fromItemId)?.nodeId)){
      if(links.length===1){
        const go=incomingButton(links[0]);if(go)sourceSection.append(go);
      }else{
        const sourceNode=state.investigationGraphNodes.find(n=>n.id===sourceId);
        if(!sourceNode)continue;
        const go=node("button","investigation-target-jump","← "+sourceNode.title+" ("+links.length+")");
        go.type="button";go.addEventListener("click",()=>navigateToInvestigationNode(sourceId));
        sourceSection.append(go,inspectorConnectionDetails(links,link=>{
          const b=incomingButton(link);
          if(b)b.textContent+=" · "+(link.kind||"link")+(link.label?" · "+link.label:"");
          return b??node("span","","Unavailable source");
        }));
      }
    }
    if (sourceSection.childElementCount > 1) itemSection.append(sourceSection);
  }

  body.replaceChildren(actions);
  if (previewActions) body.append(summary);
  else body.prepend(summary);
  body.append(itemSection);
  if (previewActions) return;
  body.append(renderFlowTraceSection(boardNodeKey("investigation_node", graphNode.id)));
  const extra = node("details", "investigation-inspector-extra");
  extra.append(node("summary", "", "Additional details"));
  if (binding) extra.append(codeMapBindingBadges(binding.state));
  body.append(renderFlowWorkGroupMembershipSection("investigation_node", graphNode.id));
  const related = body.lastElementChild;
  if (related && related !== itemSection) extra.append(related);
  body.append(extra);
}

function focusInvestigationNode(nodeId) {
  const position = state.displayPositions.get(boardNodeKey("investigation_node", nodeId));
  const card = [...el["investigation-nodes"].children].find((candidate) => candidate.dataset.entityId === nodeId);
  if (!position || !card) return;
  const focal = flowViewportCenter();
  const centerX = position.x + card.offsetWidth / 2;
  const centerY = position.y + card.offsetHeight / 2;
  state.investigationPan.x = focal.x - centerX * state.investigationZoom;
  state.investigationPan.y = focal.y - centerY * state.investigationZoom;
  commitFlowReaderCamera();
  persistInvestigationViewport();
  applyInvestigationViewport();
  card.classList.add("inspector-node-focus");
  window.setTimeout(() => card.classList.remove("inspector-node-focus"), 1200);
}

// Retain the conservative full layout for non-map presets and as a safe
// fallback if revealing a new level would clip previously hidden content.
function fullFlowFitBounds() {
  const override = state.flowDetailOverride && state.flowDetailOverride !== "map";
  const full = (override || state.flowPresentation?.detail === "full") && state.flowPresentation
    ? state.flowPresentation : buildFlowPresentation("full");
  const cards = [...el["investigation-nodes"].children].filter(card => {
    const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
    return card.dataset.entityId && full.representatives.get(key) === key;
  });
  if (cards.length === 0 && state.flowWorkGroups.length === 0) return;
  const bounds = cards.reduce((acc, card) => {
    const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
    const position = state.displayPositions.get(key);
    if (!position) return acc;
    acc.minX = Math.min(acc.minX, position.x);
    acc.minY = Math.min(acc.minY, position.y);
    acc.maxX = Math.max(acc.maxX, position.x + card.offsetWidth);
    acc.maxY = Math.max(acc.maxY, position.y + (!override && card.classList.contains("flow-compact-card") ? Number(card.dataset.flowFullHeight) || card.offsetHeight : card.offsetHeight));
    return acc;
  }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  state.flowWorkGroups.forEach((group) => {
    if (full.hiddenGroups.has(group.id)) return;
    bounds.minX = Math.min(bounds.minX, group.x);
    bounds.minY = Math.min(bounds.minY, group.y);
    bounds.maxX = Math.max(bounds.maxX, group.x + group.width);
    bounds.maxY = Math.max(bounds.maxY, group.y + (state.flowDetailOverride === "overview" ? 192 : full.folded.has(group.id) ? 192 : Math.max(192, group.height)));
  });
  return Number.isFinite(bounds.minX) ? bounds : null;
}

function setFlowFitCamera(bounds, view, stableLod = null) {
  // Fit only: give a standalone pin below the network room for its last
  // line in a short landscape viewport. Never correct a pan or pinch.
  const gutter=state.flowPresentation?.detail==="map" && view.right-view.left>view.bottom-view.top &&
    view.bottom-view.top<480 && state.flowPresentation.mapWorld?.hasPins ? 16 : 0;
  const viewportWidth=Math.max(1,view.right-view.left), viewportHeight=Math.max(1,view.bottom-view.top-gutter);
  const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
  const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
  const fit = clamp(Math.min(Math.max(1, viewportWidth - 64) / contentWidth, Math.max(1, viewportHeight - 64) / contentHeight), 0.001, 1.25);
  // Recenter after a transition, but never chase another level of detail.
  const nextZoom = stableLod && (fit < stableLod.low || fit >= stableLod.high) ? state.investigationZoom : fit;
  state.investigationZoom = nextZoom;
  state.investigationPan.x = view.left+(viewportWidth - contentWidth * nextZoom) / 2 - bounds.minX * nextZoom;
  state.investigationPan.y = view.top+(viewportHeight - contentHeight * nextZoom) / 2 - bounds.minY * nextZoom;
}

function fitInvestigationContent() {
  state.flowLabelContinuity=null;
  const active = state.flowDrillStack.at(-1)?.groupId;
  if (active) { fitFlowDrillGroup(active); commitFlowReaderCamera(); applyInvestigationViewport(); renderInvestigationControls(); return; }

  // The minimap already measured the painted groups and every visible
  // representative, including standalone cards, on the last layout pass.
  const before = state.flowPresentation;
  const map = before?.detail === "map";
  const bounds = (map && state.flowMiniMap?.bounds) || fullFlowFitBounds();
  if (!bounds) return;
  const board = el["investigation-board"];
  const reserve = board.clientWidth > 720 && !el["investigation-inspector"].classList.contains("hidden") ? 380 : 0;
  const view = map ? flowEffectiveViewport() :
    { left: 0, top: 0, right: Math.max(240, board.clientWidth - reserve), bottom: board.clientHeight };
  setFlowFitCamera(bounds, view);
  // Edge geometry reads rendered rectangles, so apply the transform before
  // checking a changed projection. Persist only the final camera.
  applyInvestigationViewport();
  if (map) {
    const after = state.flowMiniMap?.bounds;
    if (before !== state.flowPresentation && after) {
      const { x, y } = state.investigationPan, z = state.investigationZoom;
      const usable = flowEffectiveViewport();
      if (after.minX * z + x < usable.left || after.maxX * z + x > usable.right ||
          after.minY * z + y < usable.top || after.maxY * z + y > usable.bottom) {
        const safe = fullFlowFitBounds() ?? after;
        setFlowFitCamera({
          minX: Math.min(safe.minX, after.minX), minY: Math.min(safe.minY, after.minY),
          maxX: Math.max(safe.maxX, after.maxX), maxY: Math.max(safe.maxY, after.maxY),
        }, usable);
      } else {
        setFlowFitCamera(after, usable, state.flowMapLod);
      }
      applyInvestigationViewport();
    }
  }
  commitFlowReaderCamera();
  persistInvestigationViewport();
  renderInvestigationControls();
}

function fitFlowRoots() {
  if (state.flowDrillStack.length) { fitInvestigationContent(); return; }
  const roots = state.flowWorkGroups.filter(group => !group.parentGroupId);
  if (!roots.length) { fitInvestigationContent(); return; }
  const full = buildFlowPresentation("full");
  const left = Math.min(...roots.map(g => g.x)), top = Math.min(...roots.map(g => g.y));
  const right = Math.max(...roots.map(g => g.x + g.width));
  const bottom = Math.max(...roots.map(g => g.y + Math.max(192, full.folded.has(g.id) ? 56 : g.height)));
  const board = el["investigation-board"];
  const reserve = board.clientWidth > 720 && !el["investigation-inspector"].classList.contains("hidden") ? 380 : 0;
  const view=currentFlowDetail()==="map"?flowEffectiveViewport():{left:0,top:0,right:Math.max(240,board.clientWidth-reserve),bottom:board.clientHeight};
  const width=Math.max(1,view.right-view.left), height=Math.max(1,view.bottom-view.top);
  const zoom = clamp(Math.min(Math.max(1,width - 64) / Math.max(1, right - left), Math.max(1,height - 64) / Math.max(1, bottom - top), 1.25), 0.001, 1.4);
  state.investigationZoom = zoom;
  state.investigationPan = { x: view.left+width / 2 - (left + right) / 2 * zoom, y: view.top+height / 2 - (top + bottom) / 2 * zoom };
  commitFlowReaderCamera();
  persistInvestigationViewport();
  applyInvestigationViewport();
  renderInvestigationControls();
}

// Geometry is rebuilt only with the existing canvas-bounds refresh. Panning
// and within-tier zoom update a single viewport rectangle.
function renderFlowMiniMap() {
  const map = document.getElementById("flow-minimap");
  if (!map) return;
  const rects = [];
  for (const shell of el["investigation-groups"].children) {
    if (shell.inert) continue;
    const group = flowWorkGroupById(shell.dataset.flowWorkGroupId);
    const displayed=group && state.flowPresentation?.mapBounds?.get(group.id);
    if (displayed) rects.push({x:displayed.left,y:displayed.top,w:displayed.right-displayed.left,h:displayed.bottom-displayed.top,group:true,name:group.title,root:!group.parentGroupId});
    else if (group) rects.push({ x: group.x, y: group.y, w: shell.offsetWidth, h: shell.offsetHeight, group: true,name:group.title,root:!group.parentGroupId });
  }
  for (const card of el["investigation-nodes"].children) {
    if (card.inert) continue;
    const pos = state.displayPositions.get(boardNodeKey(card.dataset.entityType, card.dataset.entityId));
    if (pos) rects.push({ x: pos.x, y: pos.y, w: card.offsetWidth, h: card.offsetHeight, group: false,name:flowEntityTitle(boardNodeKey(card.dataset.entityType,card.dataset.entityId)) });
  }
  const hidden = !rects.length || Boolean(state.flowDetailOverride && state.flowDetailOverride !== "map");
  map.classList.toggle("hidden", hidden);
  if (hidden) { state.flowMiniMap = null; map.replaceChildren(); return; }
  const left = Math.min(...rects.map(r => r.x)), top = Math.min(...rects.map(r => r.y));
  const right = Math.max(...rects.map(r => r.x + r.w)), bottom = Math.max(...rects.map(r => r.y + r.h));
  const scale = Math.min(164 / Math.max(1, right - left), 96 / Math.max(1, bottom - top));
  const x = (180 - (right - left) * scale) / 2 - left * scale;
  const y = (112 - (bottom - top) * scale) / 2 - top * scale;
  const makeRect = (r, cls) => {
    const rect = svgNode("rect");
    rect.setAttribute("class", cls);
    rect.setAttribute("x", String(r.x * scale + x));
    rect.setAttribute("y", String(r.y * scale + y));
    rect.setAttribute("width", String(Math.max(1, r.w * scale)));
    rect.setAttribute("height", String(Math.max(1, r.h * scale)));
    if(r.name){const title=svgNode("title");title.textContent=r.name;rect.append(title);}
    return rect;
  };
  const viewport = svgNode("rect");
  viewport.setAttribute("class", "flow-minimap-viewport");
  const names=[];
  for(const r of rects)if(r.root&&r.w*scale>=32&&r.h*scale>=14){
    const name=svgNode("text");
    name.setAttribute("class","flow-minimap-name");
    name.setAttribute("x",String(r.x*scale+x+3));name.setAttribute("y",String(r.y*scale+y+10));
    const limit=Math.max(1,Math.floor((r.w*scale-6)/5));
    name.textContent=r.name.length>limit?r.name.slice(0,Math.max(1,limit-1))+"…":r.name;
    names.push(name);
  }
  map.replaceChildren(...rects.map(r => makeRect(r, r.group ? "flow-minimap-group" : "flow-minimap-card")), ...names, viewport);
  state.flowMiniMap = { scale, x, y, viewport, bounds: { minX: left, minY: top, maxX: right, maxY: bottom } };
  updateFlowMiniMapViewport();
}

// An idle mobile reader is an overlay, not a smaller map. Use the
// uncovered board centre across rotation so closing never undoes a resize.
function flowResizeCenter(view) {
  const board = el["investigation-board"];
  if (state.flowReader && window.innerWidth <= 1024) {
    return { x: board.clientWidth / 2, y: (view.top + board.clientHeight) / 2 };
  }
  return { x: (view.left + view.right) / 2, y: (view.top + view.bottom) / 2 };
}

function updateFlowMiniMapViewport() {
  const m = state.flowMiniMap;
  if (!m) return;
  const viewport = flowEffectiveViewport(), z = state.investigationZoom;
  m.viewportCenter=flowResizeCenter(viewport);
  const board=el["investigation-board"];
  const bottomInset=Math.max(0,board.clientHeight-viewport.bottom);
  const inset=bottomInset+"px";
  if(board.style.getPropertyValue("--flow-panel-bottom-inset")!==inset)board.style.setProperty("--flow-panel-bottom-inset",inset);
  board.classList.toggle("flow-panel-bottom-open",bottomInset>0);
  const map=document.getElementById("flow-minimap");
  const boundary=document.getElementById("flow-boundary-connections");
  const available=viewport.bottom-viewport.top-(boundary.classList.contains("hidden")?0:46);
  map.classList.toggle("flow-minimap-obscured",available<Math.min(180,board.clientWidth*.35)*112/180+24);
  m.viewport.setAttribute("x", String(m.x + (viewport.left-state.investigationPan.x) / z * m.scale));
  m.viewport.setAttribute("y", String(m.y + (viewport.top-state.investigationPan.y) / z * m.scale));
  m.viewport.setAttribute("width", String((viewport.right-viewport.left) / z * m.scale));
  m.viewport.setAttribute("height", String((viewport.bottom-viewport.top) / z * m.scale));
}

function bindFlowMiniMap() {
  const map = document.getElementById("flow-minimap");
  let pointer = null, start = null;
  const move = event => {
    const m = state.flowMiniMap, matrix = map.getScreenCTM();
    if (!m || !matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const center = flowViewportCenter(), z = state.investigationZoom;
    state.investigationPan = { x: center.x - (point.x - m.x) / m.scale * z, y: center.y - (point.y - m.y) / m.scale * z };
    applyInvestigationViewport();
  };
  map.addEventListener("pointerdown", event => {
    if (!state.flowMiniMap || pointer !== null || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault(); event.stopPropagation();
    pauseAgentFollow("flow-minimap");
    pointer = event.pointerId;
    start = { pan: { ...state.investigationPan }, version: state.boardLoadVersion, reader: state.flowReader };
    map.setPointerCapture(pointer);
    move(event);
  });
  map.addEventListener("pointermove", event => {
    if (event.pointerId === pointer) move(event);
  });
  const finish = event => {
    if (event.pointerId !== pointer) return;
    pointer = null;
    const initial = start;
    start = null;
    if (initial.version !== state.boardLoadVersion || initial.reader !== state.flowReader) return;
    if (event.type !== "pointerup") {
      state.investigationPan = initial.pan;
      applyInvestigationViewport();
      return;
    }
    commitFlowReaderCamera();
    persistInvestigationViewport();
  };
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) map.addEventListener(type, finish);
  map.addEventListener("keydown", event => {
    const delta = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[event.key];
    if (!delta) return;
    event.preventDefault(); event.stopPropagation();
    state.investigationPan.x += delta[0]; state.investigationPan.y += delta[1];
    applyInvestigationViewport(); commitFlowReaderCamera(); persistInvestigationViewport();
  });
}

function shouldAutoFitInvestigationViewport() {
  if (state.flowReader) return false;
  const board = el["investigation-board"];
  if (!board || !state.projectId || board.clientWidth <= 0 || board.clientHeight <= 0) return false;
  const meta = state.investigationViewportMeta;
  if (!meta || meta.projectId !== state.projectId) return true;
  const widthDelta = Math.abs(meta.width - board.clientWidth) / Math.max(meta.width, board.clientWidth, 1);
  const heightDelta = Math.abs(meta.height - board.clientHeight) / Math.max(meta.height, board.clientHeight, 1);
  return widthDelta > 0.2 || heightDelta > 0.3;
}

function investigationGraphItem(item) {
  const wrapper = node("section", "investigation-item");
  wrapper.dataset.investigationItemId = item.id;
  wrapper.tabIndex = 0;
  wrapper.setAttribute("aria-label", item.title);
  const taskLinks = state.investigationItemTaskLinks
    .filter((link) => link.itemId === item.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const linkedTasks = taskLinks
    .map((link) => state.tasks.find((candidate) => candidate.id === link.taskId))
    .filter(Boolean);
  const directTask = linkedTasks.length === 1 ? linkedTasks[0] : null;
  if (directTask) {
    wrapper.classList.add("investigation-item-single-task");
    wrapper.setAttribute("role", "button");
    wrapper.setAttribute("aria-label", `Open Task: ${directTask.title}`);
    wrapper.title = `Open Task: ${directTask.title}`;
    const openDirectTask = (event) => {
      if (event.target?.closest?.("button")) return;
      event.preventDefault();
      event.stopPropagation();
      if (document.activeElement instanceof HTMLElement && wrapper.contains(document.activeElement)) document.activeElement.blur();
      void openTask(directTask.id);
    };
    wrapper.addEventListener("click", openDirectTask);
    wrapper.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === wrapper) openDirectTask(event);
    });
  }
  const codeMapBinding = codeMapRelationBindingForInvestigationItem(item.id);
  if (codeMapBinding) wrapper.append(codeMapBindingBadges(codeMapBinding.state));
  const head = node("div", "investigation-item-head");
  const title = node("strong", "investigation-item-title", item.title);
  const actions = node("div", "investigation-item-actions");
  const edit = graphActionButton("✎", "Edit item", () => void editInvestigationItemFromPrompt(item));
  const task = graphActionButton("+", "Link or create a Task", () => void addTaskToInvestigationItem(item));
  const connect = graphActionButton("↗", "Connect this item to another Node", () => void connectInvestigationItemToNode(item));
  actions.append(edit, task, connect);
  head.append(title, actions);
  wrapper.append(head);
  // Full item descriptions belong in the independently scrollable inspector.

  if (taskLinks.length > 0) {
    const chips = node("div", "investigation-task-chips");
    taskLinks.forEach((link) => {
      const linkedTask = state.tasks.find((candidate) => candidate.id === link.taskId);
      if (!linkedTask) return;
      const chip = node("div", `investigation-task-chip status-${linkedTask.status}`);
      const open = node("button", "investigation-task-chip-main");
      open.type = "button";
      open.title = `${labelForStatus(linkedTask.status)} · ${linkedTask.priority}`;
      open.append(
        node("span", "investigation-task-chip-title", linkedTask.title),
        taskStatusIcon(linkedTask.status),
      );
      open.addEventListener("click", (event) => {
        event.stopPropagation();
        open.blur();
        void openTask(linkedTask.id);
      });
      const unlink = node("button", "investigation-link-remove", "×");
      unlink.type = "button";
      unlink.title = `Unlink Task: ${linkedTask.title}`;
      unlink.addEventListener("click", (event) => {
        event.stopPropagation();
        void unlinkTaskFromInvestigationItem(item.id, linkedTask.id);
      });
      chip.append(open, unlink);
      chips.append(chip);
    });
    wrapper.append(chips);
  }

  const outgoing = state.investigationItemLinks.filter((link) => link.fromItemId === item.id);
  if (outgoing.length > 0) {
    const links = node("div", "investigation-item-links");
    outgoing.slice(0, 2).forEach((link) => {
      const target = state.investigationGraphNodes.find((candidate) => candidate.id === link.toNodeId);
      const row = node("div", "investigation-item-link-row");
      const go = node(
        "button",
        "investigation-item-link-jump",
        `${link.label ? `${link.label} → ` : "→ "}${target?.title || "Connected node"}`,
      );
      go.type = "button";
      go.disabled = !target;
      go.title = target ? `Go to connected Node: ${target.title}` : "Connected node unavailable";
      go.addEventListener("click", (event) => {
        event.stopPropagation();
        if (target) navigateToInvestigationNode(target.id);
      });
      const remove = node("button", "investigation-link-remove", "×");
      remove.type = "button";
      remove.title = `Remove connection to ${target?.title || "node"}`;
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        void removeInvestigationItemConnection(link.id);
      });
      row.append(go, remove);
      links.append(row);
    });
    if (outgoing.length > 2) {
      const more = node("button", "investigation-item-more", `+${outgoing.length - 2} connections · View details`);
      more.type = "button";
      more.addEventListener("click", (event) => {
        event.stopPropagation();
        selectInvestigationNode(item.nodeId);
      });
      links.append(more);
    }
    wrapper.append(links);
  }
  return wrapper;
}

function focusCodeMapSyncNodes() {
  const ids = state.codeMapSyncFocusNodeIds;
  if (state.flowReader || !ids?.length || state.viewMode !== "investigation") return;
  if (!state.codeMapSyncFocusDeadline) state.codeMapSyncFocusDeadline = Date.now() + 6000;
  const deadline = state.codeMapSyncFocusDeadline;
  if (Date.now() >= deadline) {
    state.codeMapSyncFocusNodeIds = [];
    state.codeMapSyncFocusDeadline = 0;
    state.codeMapSyncFocusCentered = false;
    return;
  }
  const positions = ids.map((id) => state.displayPositions.get(boardNodeKey("investigation_node", id))).filter(Boolean);
  if (positions.length === 0) return;
  if (!state.codeMapSyncFocusCentered) {
    const board = el["investigation-board"];
    const center = positions.reduce((sum, position) => ({ x: sum.x + position.x, y: sum.y + position.y }), { x: 0, y: 0 });
    center.x = center.x / positions.length + 165;
    center.y = center.y / positions.length + 70;
    state.investigationPan.x = board.clientWidth / 2 - center.x * state.investigationZoom;
    state.investigationPan.y = board.clientHeight / 2 - center.y * state.investigationZoom;
    persistInvestigationViewport();
    applyInvestigationViewport();
    state.codeMapSyncFocusCentered = true;
  }
  ids.forEach((id) => {
    const card = [...el["investigation-nodes"].children].find((candidate) => candidate.dataset.entityId === id);
    if (card) card.classList.add("code-map-sync-focus");
  });
  const focusIds = [...ids];
  window.setTimeout(() => {
    if (state.codeMapSyncFocusDeadline !== deadline) return;
    state.codeMapSyncFocusNodeIds = [];
    state.codeMapSyncFocusDeadline = 0;
    state.codeMapSyncFocusCentered = false;
    focusIds.forEach((id) => {
      const card = [...el["investigation-nodes"].children].find((candidate) => candidate.dataset.entityId === id);
      card?.classList.remove("code-map-sync-focus");
    });
  }, Math.max(0, deadline - Date.now()));
}

function graphActionButton(label, title, onClick) {
  const button = node("button", "graph-item-action", label);
  button.type = "button";
  button.title = title;
  button.addEventListener("click", onClick);
  return button;
}

async function createFlowWorkGroupFromPrompt(parentGroupId = null) {
  if (!state.projectId) return;
  const parent = parentGroupId ? flowWorkGroupById(parentGroupId) : null;
  const title = window.prompt(parent ? `Subgroup title inside ${parent.title}` : "Flow group title");
  if (!title?.trim()) return;
  const goal = window.prompt("Group goal (optional)", "") ?? "";
  const board = el["investigation-board"];
  const centerX = (board.clientWidth / 2 - state.investigationPan.x) / state.investigationZoom;
  const centerY = (board.clientHeight / 2 - state.investigationPan.y) / state.investigationZoom;
  const width = parent ? Math.max(220, Math.min(520, parent.width - 56)) : 760;
  const height = parent ? Math.max(140, Math.min(300, parent.height - 118)) : 460;
  const x = parent ? parent.x + 28 : Math.max(16, centerX - width / 2);
  const y = parent ? parent.y + 92 : Math.max(16, centerY - 72);
  try {
    await api(`/projects/${encodeURIComponent(state.projectId)}/flow-work-groups`, {
      method: "POST", actor: true,
      body: { title, goal, x, y, width, height, ...(parent ? { parentGroupId: parent.id } : {}) },
    });
    await loadBoard();
    toast(parent ? `Subgroup created in ${parent.title}` : "Flow group created");
  } catch (error) {
    fail(error);
  }
}

async function editFlowWorkGroupFromPrompt(group) {
  const title = window.prompt("Flow group title", group.title);
  if (!title?.trim()) return;
  const goal = window.prompt("Group goal", group.goal || "") ?? group.goal;
  try {
    await api(`/flow-work-groups/${encodeURIComponent(group.id)}`, {
      method: "PATCH", actor: true,
      body: { title, goal, expectedRevision: group.revision },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

function currentFlowWorkGroupMembership(entityType, entityId) {
  return state.flowWorkGroupMemberships.find((membership) => (
    membership.entityType === entityType && membership.entityId === entityId
  )) || null;
}

async function changeFlowWorkGroupMembership(entityType, entityId, nextGroupId) {
  const current = currentFlowWorkGroupMembership(entityType, entityId);
  if (current?.groupId === nextGroupId || (!current && !nextGroupId)) return;
  try {
    if (!nextGroupId) {
      await api(`/flow-work-groups/${encodeURIComponent(current.groupId)}/members/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`, {
        method: "DELETE", actor: true,
      });
    } else {
      await api(`/flow-work-groups/${encodeURIComponent(nextGroupId)}/members/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`, {
        method: "PUT", actor: true,
      });
    }
    await loadBoard();
    if (entityType === "investigation_node") selectInvestigationNode(entityId);
    else if (entityType === "task") await openTask(entityId);
  } catch (error) {
    fail(error);
  }
}

function renderFlowWorkGroupMembershipSection(entityType, entityId) {
  const section = node("section", "detail-section flow-group-membership-section");
  section.append(node("h3", "section-title", "Flow group"));
  const current = currentFlowWorkGroupMembership(entityType, entityId);
  const select = document.createElement("select");
  select.className = "flow-group-membership-select";
  select.append(option("", "Ungrouped"));
  [...state.flowWorkGroups]
    .sort((left, right) => flowWorkGroupPathLabel(left).localeCompare(flowWorkGroupPathLabel(right)))
    .forEach((group) => select.append(option(group.id, flowWorkGroupPathLabel(group))));
  select.value = current?.groupId || "";
  select.addEventListener("change", () => void changeFlowWorkGroupMembership(entityType, entityId, select.value));
  const hint = node("span", "muted", current
    ? "Visual Flow membership. This does not change the canonical Task hierarchy."
    : "Assign this item to any visual Group depth, or leave it ungrouped.");
  section.append(select, hint);
  return section;
}


async function createInvestigationNodeFromPrompt() {
  if (!state.projectId) return;
  const title = window.prompt("Node title");
  if (!title?.trim()) return;
  const description = window.prompt("Node description (optional)", "") ?? "";
  try {
    const { node: created } = await api(`/projects/${encodeURIComponent(state.projectId)}/investigation/nodes`, {
      method: "POST", actor: true, body: { title, description },
    });
    const board = el["investigation-board"];
    const position = {
      x: clamp((board.clientWidth / 2 - state.investigationPan.x) / state.investigationZoom - 160, 16, 1450),
      y: clamp((board.clientHeight / 2 - state.investigationPan.y) / state.investigationZoom - 80, 16, 820),
    };
    await persistInvestigationPosition("investigation_node", created.id, position);
    await loadBoard();
    toast("Investigation node created");
  } catch (error) {
    fail(error);
  }
}

async function editInvestigationNodeFromPrompt(graphNode) {
  const title = window.prompt("Node title", graphNode.title);
  if (!title?.trim()) return;
  const description = window.prompt("Node description", graphNode.description) ?? graphNode.description;
  try {
    await api(`/investigation/nodes/${encodeURIComponent(graphNode.id)}`, {
      method: "PATCH", actor: true, body: { title, description, expectedRevision: graphNode.revision },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

async function addInvestigationItemFromPrompt(nodeId) {
  const title = window.prompt("Item title");
  if (!title?.trim()) return;
  const description = window.prompt("Item description (optional)", "") ?? "";
  try {
    await api(`/investigation/nodes/${encodeURIComponent(nodeId)}/items`, {
      method: "POST", actor: true, body: { title, description },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

async function editInvestigationItemFromPrompt(item) {
  const title = window.prompt("Item title", item.title);
  if (!title?.trim()) return;
  const description = window.prompt("Item description", item.description) ?? item.description;
  try {
    await api(`/investigation/items/${encodeURIComponent(item.id)}`, {
      method: "PATCH", actor: true, body: { title, description, expectedRevision: item.revision },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

async function addTaskToInvestigationItem(item) {
  const createNew = window.confirm("Create a new Task for this item?\n\nOK = create new\nCancel = link an existing Task");
  if (createNew) {
    const title = window.prompt("New Task title");
    if (!title?.trim()) return;
    const description = window.prompt("Task description (optional)", "") ?? "";
    try {
      await api(`/investigation/items/${encodeURIComponent(item.id)}/tasks/new`, {
        method: "POST", actor: true, body: { title, description, status: "inbox", priority: "normal" },
      });
      await loadBoard();
    } catch (error) {
      fail(error);
    }
    return;
  }

  const linkedIds = new Set(state.investigationItemTaskLinks.filter((link) => link.itemId === item.id).map((link) => link.taskId));
  const candidates = state.tasks.filter((candidate) => !linkedIds.has(candidate.id));
  const selected = chooseInvestigationCandidate("Link which existing Task?", candidates, (candidate) => `${candidate.title} · ${labelForStatus(candidate.status)}`);
  if (!selected) return;
  try {
    await api(`/investigation/items/${encodeURIComponent(item.id)}/tasks`, {
      method: "POST", actor: true, body: { taskId: selected.id },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

async function connectInvestigationItemToNode(item) {
  const candidates = state.investigationGraphNodes.filter((candidate) => candidate.id !== item.nodeId);
  const selected = chooseInvestigationCandidate("Connect this item to which Node?", candidates, (candidate) => candidate.title);
  if (!selected) return;
  const label = window.prompt("Connection label (optional)", "") ?? "";
  try {
    await api("/investigation/item-links", {
      method: "POST", actor: true, body: { fromItemId: item.id, toNodeId: selected.id, label },
    });
    await loadBoard();
  } catch (error) {
    fail(error);
  }
}

async function unlinkTaskFromInvestigationItem(itemId, taskId) {
  try {
    await api(`/investigation/items/${encodeURIComponent(itemId)}/tasks/${encodeURIComponent(taskId)}`, {
      method: "DELETE", actor: true,
    });
    await loadBoard();
    toast("Task link removed");
  } catch (error) {
    fail(error);
  }
}

async function removeInvestigationItemConnection(linkId) {
  try {
    await api(`/investigation/item-links/${encodeURIComponent(linkId)}`, {
      method: "DELETE", actor: true,
    });
    await loadBoard();
    toast("Flow connection removed");
  } catch (error) {
    fail(error);
  }
}

function chooseInvestigationCandidate(promptTitle, candidates, labeler) {
  if (candidates.length === 0) {
    toast("Nothing available to link");
    return null;
  }
  const menu = candidates.map((candidate, index) => `${index + 1}. ${labeler(candidate)}`).join("\n");
  const raw = window.prompt(`${promptTitle}\n\n${menu}\n\nEnter a number:`);
  if (raw === null) return null;
  const index = Number.parseInt(raw, 10) - 1;
  return Number.isInteger(index) && index >= 0 && index < candidates.length ? candidates[index] : null;
}

function attachInvestigationDrag(card, entityType, entityId, dragRegion = card) {
  // Capture-phase guard also covers linked Task rows, whose click handler is
  // nested inside the draggable card. A stale drag must not eat a later menu click.
  card.addEventListener("click", (event) => {
    if (!card._suppressClick) return;
    const recent = Date.now() - (card._dragEndAt || 0) < 400;
    card._suppressClick = false;
    if (recent) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  dragRegion.classList.add("investigation-node-drag-region");
  dragRegion.addEventListener("pointerdown", (event) => {
    if (!state.flowEditMode || event.button !== 0 || state.investigationHistoryBusy) return;
    if (event.target instanceof Element && event.target.closest(
      "button, input, textarea, select, a, [contenteditable], [data-flow-no-drag]"
    )) return;
    const key = boardNodeKey(entityType, entityId);
    const start = state.displayPositions.get(key);
    if (!start) return;
    event.preventDefault(); // Prevent native text selection on card titles and item content.
    dragRegion.setPointerCapture(event.pointerId);
    card.classList.add("dragging-node");
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let latest = { ...start };
    let moved = false;

    const onMove = (moveEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      const dx = (moveEvent.clientX - startClientX) / state.investigationZoom;
      const dy = (moveEvent.clientY - startClientY) / state.investigationZoom;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      latest = {
        x: clamp(start.x + dx, 16, 1540),
        y: clamp(start.y + dy, 16, Math.max(820, el["investigation-canvas"].clientHeight - 150)),
      };
      state.displayPositions.set(key, latest);
      setInvestigationNodePosition(card, latest);
      if (entityType === "investigation_node") renderInvestigationGroups();
      drawInvestigationEdges();
    };
    const onEnd = (endEvent) => {
      if (endEvent.pointerId !== event.pointerId) return;
      dragRegion.removeEventListener("pointermove", onMove);
      dragRegion.removeEventListener("pointerup", onEnd);
      dragRegion.removeEventListener("pointercancel", onEnd);
      card.classList.remove("dragging-node");
      if (moved && endEvent.type === "pointerup") {
        card._suppressClick = true;
        card._dragEndAt = Date.now();
        void commitInvestigationMove(entityType, entityId, start, latest);
      }
    };
    dragRegion.addEventListener("pointermove", onMove);
    dragRegion.addEventListener("pointerup", onEnd);
    dragRegion.addEventListener("pointercancel", onEnd);
  });
}

// The board, not a label, owns pointer capture. A DOM label can disappear at
// a semantic boundary without losing the second finger or the final up.
function startFlowInput(kind, readTouch = false) {
  const board = el["investigation-board"];
  const rect = board.getBoundingClientRect();
  const map = currentFlowDetail() === "map" && !state.flowEditMode;
  // Full/Fixed touch navigation shares capture and interruption rules,
  // not map-only labels, reader sheets or the editor's rollback policy.
  const reading = map || readTouch;
  return state.flowInput = {
    kind, map, reading, board, left: rect.left, top: rect.top, height: board.clientHeight,
    width: board.clientWidth, rectWidth: rect.width,
    project: state.projectId, load: state.boardLoadVersion, generation: state.flowRenderGeneration,
    axes: reading ? flowInputAxes() : null, reader: state.flowReader,
    zoom: state.investigationZoom, pan: { ...state.investigationPan },
    drawnZoom: state.investigationZoom, drawnX: state.investigationPan.x, drawnY: state.investigationPan.y,
    frame: 0, timer: 0, moved: false, tap: null,
  };
}

function flowInputAxes() {
  return [window.screen?.orientation?.angle ?? window.orientation ?? 0,
    window.visualViewport?.scale ?? 1, window.devicePixelRatio ?? 1].join(":");
}

function ownsFlowInput(input) {
  return input.board === el["investigation-board"] && input.board.isConnected !== false &&
    input.project === state.projectId && input.load === state.boardLoadVersion &&
    input.generation === state.flowRenderGeneration && state.viewMode === "investigation";
}

function paintFlowInput(input) {
  if (state.flowInput !== input) return;
  input.frame = 0;
  if (input.reading && !ownsFlowInput(input)) { interruptFlowInput(); return; }
  applyInvestigationViewport(true);
  // One pointer may have moved again before the next frame. Never commit
  // unpainted motion to the screen when the browser interrupts the gesture.
  input.drawnZoom = state.investigationZoom;
  input.drawnX = state.investigationPan.x;
  input.drawnY = state.investigationPan.y;
}

function resizeFlowInput() {
  const input = state.flowInput;
  if (!input?.reading) return false;
  const board = input.board;
  const rect = board.getBoundingClientRect();
  if (!ownsFlowInput(input) || input.axes !== flowInputAxes() ||
      board.clientWidth !== input.width || rect.width !== input.rectWidth ||
      rect.left !== input.left || board.clientHeight <= 0 ||
      (input.kind === "pointer" && [...state.investigationPointers.keys()].some(id => !board.hasPointerCapture(id)))) {
    // A stationary touch is still an idle view. On rotation let the
    // normal resize path preserve its centre, but never refit a moved view.
    const idleResize = !input.moved && ownsFlowInput(input) &&
      board.clientWidth > 0 && board.clientHeight > 0 &&
      (board.clientWidth !== input.width || board.clientHeight !== input.height);
    interruptFlowInput();
    return !idleResize;
  }
  // A same-axis height change neither ends a pinch nor changes its scale
  // baseline. Compensate a translated top in client space, not by fitting
  // the map again or running the sheet's selection avoidance.
  const shift = input.top - rect.top;
  if (!shift && input.height === board.clientHeight) return true;
  input.height = board.clientHeight;
  input.top = rect.top;
  input.layout = null;
  if (shift) {
    state.investigationPan.y += shift;
    input.pan.y += shift;
    input.drawnY += shift;
    if (state.investigationGesture?.type === "pinch") state.investigationGesture.top = rect.top;
  }
  if (!input.frame) paintFlowInput(input);
  if (!input.moved) updateFlowMiniMapViewport();
  return true;
}

function scheduleFlowInput() {
  const input = state.flowInput;
  if (!input) { applyInvestigationViewport(); return; }
  if (!input.moved && input.map && input.reader?.frame && input.reader === state.flowReader) {
    cancelAnimationFrame(input.reader.frame);
    input.reader.frame = 0;
  }
  input.moved = true;
  if (!input.frame) input.frame = requestAnimationFrame(() => paintFlowInput(input));
}

function finishFlowInput(commit, interrupted = false) {
  const input = state.flowInput;
  if (!input) return;
  if (commit && input.reading && !ownsFlowInput(input)) { interruptFlowInput(); return; }
  state.flowInput = null;
  if (input.timer) clearTimeout(input.timer);
  if (input.frame) cancelAnimationFrame(input.frame);
  const board = input.board;
  if (input.kind === "pointer") {
    const ids = [...state.investigationPointers.keys()];
    state.investigationPointers.clear();
    state.investigationGesture = null;
    for (const id of ids) if (board.hasPointerCapture(id)) board.releasePointerCapture(id);
    board.classList.remove("panning");
  }
  if (!input.moved || (interrupted && !ownsFlowInput(input))) {
    if (state.flowMapScale?.deferredTap) queueFlowMapScale(state.flowMapScale);
    return;
  }
  if (interrupted) {
    state.investigationZoom = input.drawnZoom;
    state.investigationPan = { x: input.drawnX, y: input.drawnY };
  }
  const zoomed = Math.abs(state.investigationZoom-input.zoom)>1e-9;
  const changed = zoomed || Math.abs(state.investigationPan.x-input.pan.x)>1e-6 ||
    Math.abs(state.investigationPan.y-input.pan.y)>1e-6;
  const restore = (!commit && !interrupted) || !changed;
  if (restore) {
    state.investigationZoom = input.zoom;
    state.investigationPan = input.pan;
  }
  // A series of slow wheel ticks may contain several complete gestures.
  // Reuse accepted slots across them, but not across a new projection.
  const {x,y}=state.investigationPan;
  state.flowLabelContinuity = state.flowMapLabelCandidates ? {
    candidates:state.flowMapLabelCandidates, z:state.investigationZoom, x,y,
    shrinking:!restore && state.investigationZoom<input.zoom, restore,
  } : null;
  // Retain semantic slots across this synchronous LOD refresh only.
  // Project changes, Fit, drill and fresh layouts still invalidate the cache.
  const continuity=state.flowLabelContinuity;
  applyInvestigationViewport();
  if (continuity && !state.flowMapLabelCandidates && state.flowPresentation?.detail==="map") {
    state.flowLabelContinuity=continuity;
  }
  renderInvestigationControls();
  if (commit && changed) {
    if (typeof commitFlowReaderCamera === "function") commitFlowReaderCamera();
    persistInvestigationViewport();
  }
}

// Explicit commands (close reader, edit, switch project) still roll back.
function cancelFlowInput() {
  finishFlowInput(false);
}

function interruptFlowInput(event) {
  const input = state.flowInput;
  if (!input?.reading) { cancelFlowInput(); return; }
  if (input.moved && input.reader?.frame && input.reader === state.flowReader) cancelAnimationFrame(input.reader.frame);
  input.onInterrupt?.(event);
  finishFlowInput(false, true);
}

function bindInvestigationViewportGestures() {
  const board = el["investigation-board"];
  const nonMap = "#investigation-inspector, #investigation-controls, #flow-minimap, #flow-paper-results, .flow-drill-navigation, .flow-boundary-connections, .flow-place-list";
  window.addEventListener("blur", interruptFlowInput);
  window.addEventListener("pagehide", event => {
    if (state.flowInput?.reading) interruptFlowInput(event);
  });
  document.addEventListener("visibilitychange", event => {
    if (document.hidden && state.flowInput?.reading) interruptFlowInput(event);
  });
  board.addEventListener("wheel", event => {
    if (state.viewMode !== "investigation" || event.target.closest(nonMap)) return;
    event.preventDefault();
    if (state.flowInput?.kind === "pointer" || !event.deltaY) return;
    const input = state.flowInput ?? startFlowInput("wheel");
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? input.height : 1);
    const next = clamp(state.investigationZoom * Math.exp(-delta * (event.ctrlKey ? .01 : .0018)), .001, 2.5);
    if (next !== state.investigationZoom) {
      zoomFlowAt(next, { x: event.clientX - input.left, y: event.clientY - input.top });
      scheduleFlowInput();
    }
    clearTimeout(input.timer);
    input.timer = setTimeout(() => { if (state.flowInput === input) finishFlowInput(true); }, 125);
  }, { passive: false });

  // A touch release can produce a native click on the new sheet *after*
  // our semantic activation. Consume only that same pointer's compatibility
  // click. A new down, keyboard activation and untrusted events pass through.
  let release = null;
  let previousTap = null;
  // Quarantine only the cancelled contacts and their compatibility clicks.
  // IDs can be reused after a blur without the old page ever receiving up.
  const interrupted = new Map();
  const quarantine = (id,x,y,event) => {
    if (interrupted.size >= 32) interrupted.delete(interrupted.keys().next().value);
    interrupted.set(id, {id,x,y,time:event?.timeStamp ?? 0,
      ended:(event?.type === "pointercancel" || event?.type === "pointerup") && event.pointerId === id});
  };
  const remember = event => {
    previousTap = null;
    for (const [id,p] of state.investigationPointers) quarantine(id,p.x,p.y,event);
  };
  const tail = event => {
    const old = interrupted.get(event.pointerId);
    if (!old) return false;
    old.ended=true; old.x=event.clientX; old.y=event.clientY; old.time=event.timeStamp;
    return true;
  };
  const guard = event => {
    if (!event.isTrusted || !event.detail) return;
    const matches = p => !!p && (event.pointerId>0 ?
      event.pointerId===p.id && (p.ended===false || event.timeStamp-p.time<=450) :
      !p.idOnly && event.timeStamp-p.time<=450 && Math.hypot(event.clientX-p.x,event.clientY-p.y)<12);
    if (!matches(release) && ![...interrupted.values()].some(matches)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // A delayed first-finger click must not disarm the final release.
    // Its guard expires after 450 ms or the next pointerdown.
  };
  board.addEventListener("click",guard,true);
  board.addEventListener("dblclick",guard,true);
  // Observe a second finger before the minimap or a sheet can stop
  // bubbling. Disarm only a pending read-touch tap, not its capture,
  // movement threshold or the second finger's native control action.
  document.addEventListener("pointerdown", event => {
    const tap = state.flowInput?.tap;
    if (tap?.readTouch && event.pointerType === "touch" && event.pointerId !== tap.id)
      tap.target = null;
  }, true);
  // In map mode a label, a pin or an edge is a tap candidate, not a hole
  // in the gesture surface. Keep native button activation for keyboards.
  board.addEventListener("pointerdown", event => {
    release=null;
    interrupted.delete(event.pointerId);
    // A fresh primary may legitimately tap the same spot on a browser
    // with no click pointerId. Only match older contacts by explicit ID.
    if (event.isPrimary !== false) for (const old of interrupted.values()) {
      old.ended = true;
      old.idOnly = true;
    }
    if (state.viewMode !== "investigation" || event.button !== 0) return;
    if (state.flowInput?.kind === "wheel") finishFlowInput(true);
    const readTouch = !state.flowEditMode && event.pointerType === "touch";
    if (event.target.closest(nonMap)) return;
    const map = currentFlowDetail() === "map" && !state.flowEditMode;
    if ((map || readTouch) && event.isPrimary === false && [...interrupted.values()].some(p=>!p.ended)) {
      // Don't turn the tail of an interrupted pinch into a new one-hand pan.
      event.preventDefault();
      quarantine(event.pointerId,event.clientX,event.clientY,event);
      return;
    }
    let hit = map && event.target.closest(".flow-map-label-action, .flow-map-pin, .flow-aggregate-edge, .flow-aggregate-label");
    if (!hit && event.target.closest(".flow-work-group-resize, .flow-aggregate-edge, .flow-aggregate-label, button, input, textarea, select, a")) return;
    // A plain item is focusable too. Exclude actual actions rather than
    // every [tabindex], and send a stationary tap to the original card.
    const card = !hit && event.target.closest(".investigation-node");
    if (card && (map || !readTouch || event.target.closest(
      'summary, [role="button"], [role="link"], [contenteditable], [data-flow-no-drag], [inert]'
    ))) return;
    const input = state.flowInput ?? startFlowInput("pointer", readTouch);
    const point = { x: event.clientX, y: event.clientY };
    const points = state.investigationPointers;
    event.preventDefault();
    board.setPointerCapture(event.pointerId);
    points.set(event.pointerId, point);
    if (input.reading) input.onInterrupt = remember;
    // Reverse order: the first touch may already belong to the sheet.
    const secondary = readTouch && event.isPrimary === false;
    // The source layer stays inert. Its painted interior tiles still have
    // an identity even when their separate title has no collision-free slot.
    // Resolve genuine strokes under transparent tile padding first.
    if (hit?._box?.tile || hit?._box?.ink?.heading) hit=flowMapPaddedHit(hit,point,input);
    if (map && !secondary && points.size===1) hit=flowMapClippedHit(hit,point,input);
    let expandedHit = readTouch && (hit?.dataset?.flowFrom || hit?.dataset?.flowLabelRole==="group" || hit?._box?.tile);
    // An actual heading wins over an adjusted hit. The padded part of
    // its target may still cover a card. This check runs only on press.
    if (expandedHit && hit._box?.ink) {
      const b=hit.getBoundingClientRect(), r=hit._box;
      if (point.x>=b.left && point.x<b.right && point.y>=b.top+r.offset &&
          point.y<b.top+r.offset+r.ink.h+2) expandedHit=false;
    }
    const tile = map && !secondary && points.size===1 && !card && (!hit || expandedHit) &&
      flowMapTileAtPoint(point,input,expandedHit);
    const target = secondary ? null : card || tile?.owner || hit?._label || hit;
    input.tap = points.size === 1 ? { target, tile, point, id: event.pointerId, readTouch } : null;
    beginInvestigationGesture();
  });
  board.addEventListener("pointermove", event => {
    const input = state.flowInput;
    if (!input || !state.investigationPointers.has(event.pointerId)) return;
    if (input.reading && !ownsFlowInput(input)) { interruptFlowInput(event); return; }
    const point = { x: event.clientX, y: event.clientY };
    if (input.tap) {
      const start = input.tap.point;
      if (Math.hypot(point.x-start.x, point.y-start.y) < (event.pointerType === "mouse" ? 3 : 7)) return;
      input.tap = null;
    }
    if (!input.moved) board.classList.add("panning");
    state.investigationPointers.set(event.pointerId, point);
    updateInvestigationGesture();
  });

  // Dispatch one semantic activation, including the existing mouse drill.
  board.addEventListener("pointerup", event => {
    if (tail(event)) return;
    const input = state.flowInput;
    if (input?.reading && !ownsFlowInput(input)) { interruptFlowInput(event); return; }
    if (!input || !state.investigationPointers.delete(event.pointerId)) return;
    if (state.investigationPointers.size) {
      // A delayed click for the first finger may arrive after the final up.
      if (input.reading) quarantine(event.pointerId,event.clientX,event.clientY,event);
      beginInvestigationGesture();
      return;
    }
    if (input.reading) release={id:event.pointerId,time:event.timeStamp,x:event.clientX,y:event.clientY};
    const tap = input.tap;
    finishFlowInput(true);
    if (!tap || tap.id !== event.pointerId || !tap.target?.isConnected ||
        Math.hypot(event.clientX-tap.point.x, event.clientY-tap.point.y) >= 7) {
      previousTap = null;
      return;
    }
    if (tap.tile) {
      previousTap=null;
      if (tap.tile.owner===tap.target && !tap.target.inert) activateFlowMapLabel(tap.tile,1);
      return;
    }
    const twice = event.pointerType === "mouse" && previousTap?.target === tap.target &&
      event.timeStamp - previousTap.time < 450 && tap.target.dataset.flowLabelRole === "group";
    previousTap = twice ? null : { target: tap.target, time: event.timeStamp };
    tap.target.dispatchEvent(new MouseEvent(twice ? "dblclick" : "click", { bubbles: true, detail: twice ? 2 : 1 }));
  });
  const cancel = event => {
    if (event.type==="pointercancel" && tail(event)) return;
    if (!state.investigationPointers.has(event.pointerId)) return;
    previousTap = null;
    interruptFlowInput(event);
  };
  board.addEventListener("pointercancel", cancel);
  board.addEventListener("lostpointercapture", event => { if (event.target === board) cancel(event); });
}

function beginInvestigationGesture() {
  const points = [...state.investigationPointers.values()];
  if (!points.length) { state.investigationGesture = null; return; }
  if (points.length === 1) {
    state.investigationGesture = { type: "pan", last: points[0] };
    return;
  }
  const rect = state.flowInput ?? el["investigation-board"].getBoundingClientRect();
  const midpoint = pointerMidpoint(points[0], points[1]);
  state.investigationGesture = {
    type: "pinch",
    startDistance: Math.max(1, pointerDistance(points[0], points[1])),
    startZoom: state.investigationZoom,
    left: rect.left, top: rect.top,
    world: {
      x: (midpoint.x - rect.left - state.investigationPan.x) / state.investigationZoom,
      y: (midpoint.y - rect.top - state.investigationPan.y) / state.investigationZoom,
    },
  };
}

function updateInvestigationGesture() {
  const points = state.investigationPointers.values();
  const first = points.next().value, second = points.next().value;
  const gesture = state.investigationGesture;
  if (!gesture || !first) return;
  if (!second && gesture.type === "pan") {
    state.investigationPan.x += first.x - gesture.last.x;
    state.investigationPan.y += first.y - gesture.last.y;
    gesture.last = first;
  } else if (second && gesture.type === "pinch") {
    const mid = pointerMidpoint(first, second);
    const distance = Math.max(1, pointerDistance(first, second));
    const zoom = clamp(gesture.startZoom * distance / gesture.startDistance, .001, 2.5);
    state.investigationZoom = zoom;
    state.investigationPan.x = mid.x - gesture.left - gesture.world.x * zoom;
    state.investigationPan.y = mid.y - gesture.top - gesture.world.y * zoom;
  } else return;
  scheduleFlowInput();
}

function zoomFlowAt(next, point) {
  const ratio = next / state.investigationZoom;
  state.investigationPan.x = point.x - (point.x - state.investigationPan.x) * ratio;
  state.investigationPan.y = point.y - (point.y - state.investigationPan.y) * ratio;
  state.investigationZoom = next;
}

function pointerDistance(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function pointerMidpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

async function commitInvestigationMove(entityType, entityId, from, to) {
  state.investigationHistoryBusy = true;
  renderInvestigationControls();
  const saved = await persistInvestigationPosition(entityType, entityId, to);
  if (saved) {
    state.investigationUndo.push({ entityType, entityId, from: { ...from }, to: { x: saved.x, y: saved.y } });
    if (state.investigationUndo.length > 100) state.investigationUndo.shift();
    state.investigationRedo = [];
  }
  state.investigationHistoryBusy = false;
  renderInvestigationControls();
}

async function undoInvestigationMove() {
  if (state.investigationHistoryBusy || state.investigationUndo.length === 0) return;
  const entry = state.investigationUndo[state.investigationUndo.length - 1];
  if (await applyInvestigationHistoryAction(entry, "from")) {
    state.investigationUndo.pop();
    state.investigationRedo.push(entry);
  }
  renderInvestigationControls();
}

async function redoInvestigationMove() {
  if (state.investigationHistoryBusy || state.investigationRedo.length === 0) return;
  const entry = state.investigationRedo[state.investigationRedo.length - 1];
  if (await applyInvestigationHistoryAction(entry, "to")) {
    state.investigationRedo.pop();
    state.investigationUndo.push(entry);
  }
  renderInvestigationControls();
}

async function applyInvestigationHistoryAction(entry, direction) {
  state.investigationHistoryBusy = true;
  renderInvestigationControls();
  const moves = Array.isArray(entry.moves) ? entry.moves : [entry];
  let allSaved = true;
  for (const move of moves) {
    const position = move[direction];
    if (!position) {
      allSaved = false;
      break;
    }
    let saved;
    if (move.entityType === "flow_work_group") {
      saved = await persistFlowWorkGroupPosition(move.entityId, position);
    } else {
      const key = boardNodeKey(move.entityType, move.entityId);
      state.displayPositions.set(key, { ...position });
      const card = [...el["investigation-nodes"].children].find((candidate) => (
        candidate.dataset.entityType === move.entityType && candidate.dataset.entityId === move.entityId
      ));
      if (card) setInvestigationNodePosition(card, position);
      saved = await persistInvestigationPosition(move.entityType, move.entityId, position);
    }
    if (!saved) {
      allSaved = false;
      break;
    }
  }
  renderInvestigationGroups();
  syncInvestigationCanvasBounds();
  drawInvestigationEdges();
  state.investigationHistoryBusy = false;
  return allSaved;
}

function resetInvestigationHistory() {
  state.investigationUndo = [];
  state.investigationRedo = [];
  state.investigationHistoryBusy = false;
  renderInvestigationControls();
}

function renderInvestigationControls() {
  if (!el["investigation-undo"]) return;
  el["investigation-board"].classList.toggle("layout-editing", state.flowEditMode);
  el["investigation-edit-mode"].classList.toggle("active", state.flowEditMode);
  el["investigation-edit-mode"].setAttribute("aria-pressed", String(state.flowEditMode));
  el["investigation-edit-mode"].textContent = state.flowEditMode ? "Done editing" : "Edit layout";
  el["investigation-edit-mode"].disabled = state.investigationHistoryBusy || state.flowDrillStack.length > 0;
  el["investigation-undo"].disabled = !state.flowEditMode || state.investigationHistoryBusy || state.investigationUndo.length === 0;
  el["investigation-redo"].disabled = !state.flowEditMode || state.investigationHistoryBusy || state.investigationRedo.length === 0;
  document.getElementById("flow-edit-history").classList.toggle("hidden",!state.flowEditMode);
  el["investigation-zoom-out"].disabled = state.investigationZoom <= 0.001;
  el["investigation-zoom-in"].disabled = state.investigationZoom >= 2.5;
  el["investigation-zoom-reset"].textContent = `${Math.round(state.investigationZoom * 100)}%`;
  const detailControl = document.getElementById("flow-zoom-detail");
  if (detailControl) {
    detailControl.value = state.flowZoomPreset;
    detailControl.title = "Display: " + currentFlowDetail() + " · overview/full zoom thresholds";
  }
  el["investigation-fit"].disabled = state.displayPositions.size === 0 && !state.flowWorkGroups.length;
  const fold = document.getElementById("flow-fold-depth");
  const maxDepth = Math.max(1, ...state.flowWorkGroups.map(g => flowWorkGroupDepth(g) + 1));
  if (fold.dataset.maxDepth !== String(maxDepth)) {
    fold.replaceChildren(option("saved", "Saved folding"), option("expanded", "Expand all"), option("1", "Collapse all"), ...Array.from({length: maxDepth - 1}, (_, i) => option(String(i + 2), "Collapse L" + (i + 2) + "+")));
    fold.dataset.maxDepth = String(maxDepth);
  }
  if (Number(state.flowFoldDepth) > maxDepth) state.flowFoldDepth = "expanded";
  fold.value = state.flowFoldDepth;
  fold.disabled = state.flowEditMode || !state.flowWorkGroups.length;
  document.getElementById("flow-fit-roots").disabled = !state.flowWorkGroups.length || state.flowDrillStack.length > 0;
  el["investigation-code-lens"].classList.toggle("active", state.flowCodeLensEnabled);
  el["investigation-code-lens"].setAttribute("aria-pressed", String(state.flowCodeLensEnabled));
  el["investigation-code-lens"].textContent = state.flowCodeLensEnabled ? "Hide code" : "Show code";
}

function setInvestigationZoom(value, focalPoint = null) {
  const next = clamp(value, 0.001, 2.5);
  if (next === state.investigationZoom) return;
  zoomFlowAt(next, focalPoint || flowViewportCenter());
  if (!focalPoint) commitFlowReaderCamera();
  persistInvestigationViewport();
  applyInvestigationViewport();
  renderInvestigationControls();
}

function flowEffectiveViewport() {
  const board = el["investigation-board"];
  const rect = board.getBoundingClientRect();
  const inspector = el["investigation-inspector"];
  let right = board.clientWidth, bottom = board.clientHeight;
  if (!inspector.classList.contains("hidden")) {
    const panel = inspector.getBoundingClientRect();
    if (panel.width < rect.width * .6) {
      if(!inspector.classList.contains("inspector-collapsed"))right = Math.max(0, panel.left - rect.left);
    }
    else bottom = Math.max(0, panel.top - rect.top);
  }
  const controls=el["investigation-controls"];
  const top = Math.max(44, flowDrillInset(),controls.offsetTop+controls.offsetHeight+4);
  return { left:0, top:Math.min(top,bottom), right, bottom };
}

function flowViewportCenter() {
  const {left,top,right,bottom}=flowEffectiveViewport();
  return { x:(left+right)/2, y:(top+bottom)/2 };
}

function resetInvestigationViewport() {
  state.investigationZoom = 1;
  state.investigationPan = { x: 0, y: 0 };
  commitFlowReaderCamera();
  persistInvestigationViewport();
  applyInvestigationViewport();
  renderInvestigationControls();
}

function persistInvestigationViewport() {
  if (state.flowReaderLocating) return;
  if (state.flowReader) {
    if (!state.flowReader.commit || state.flowReader.version !== state.boardLoadVersion) return;
    state.flowReader.commit = false;
  }
  if (state.flowDrillStack.length) return;
  localStorage.setItem("questboard.investigationZoom", String(state.investigationZoom));
  localStorage.setItem("questboard.investigationPan", JSON.stringify(state.investigationPan));
  const board = el["investigation-board"];
  if (state.projectId && board?.clientWidth > 0 && board?.clientHeight > 0) {
    state.investigationViewportMeta = {
      projectId: state.projectId,
      width: board.clientWidth,
      height: board.clientHeight,
    };
    localStorage.setItem("questboard.investigationViewportMeta", JSON.stringify(state.investigationViewportMeta));
  }
}

function applyInvestigationViewport(transient = false) {
  if (!el["investigation-canvas"]) return;
  el["investigation-canvas"].style.transform = `translate3d(${state.investigationPan.x}px, ${state.investigationPan.y}px, 0) scale(${state.investigationZoom})`;
  el["investigation-canvas"].style.transformOrigin = "top left";
  const switched=transient ? state.flowMapScale && advanceFlowMapScale(state.flowMapScale) : refreshFlowDetail();
  // Only the painted borders need the inverse scale during a gesture.
  if (state.flowPresentation?.detail === "map") {
    const groups=el["investigation-groups"], zoom=String(state.investigationZoom);
    if (groups.style.getPropertyValue("--flow-map-zoom")!==zoom) groups.style.setProperty("--flow-map-zoom",zoom);
  }
  if (!transient) updateFlowMiniMapViewport();
  for (const id of ["flow-map-arrow","flow-pin-arrow"]) {
    const marker=document.getElementById(id);
    if (marker && marker.dataset.zoom!==String(state.investigationZoom)) {
      if (id==="flow-map-arrow") el["investigation-edges"].style.setProperty("--flow-map-zoom", String(state.investigationZoom));
      sizeFlowMapArrow(marker);
    }
  }
  if ((transient || switched) && state.flowPresentation?.detail === "map") {
    // Update text in this same presentation frame, never a frame behind.
    if (state.flowMapLabelFrame) cancelAnimationFrame(state.flowMapLabelFrame);
    state.flowMapLabelFrame=0;
    renderFlowMapLabels();
  } else scheduleFlowMapLabels();
}

// Screen-space labels share exactly the visible representatives and routes.
// Measure source DOM only on a scene change. Pan and pinch project this cache.
function clearFlowMapLabels() {
  if (state.flowMapLabelFrame) cancelAnimationFrame(state.flowMapLabelFrame);
  state.flowMapLabelFrame = 0;
  state.flowMapLabelCandidates = null;
  state.flowLabelContinuity = null;
  state.flowMapLabelNodes.clear();
  document.getElementById("flow-map-labels")?.replaceChildren();
  document.querySelector(".flow-place-list")?.remove();
  syncFlowPlaceMenu([],[]);
}

function scheduleFlowMapLabels(invalidate = false) {
  if (state.viewMode !== "investigation" || state.flowPresentation?.detail !== "map") {
    if (state.flowMapLabelFrame || state.flowMapLabelCandidates) clearFlowMapLabels();
    return;
  }
  if (invalidate) {
    state.flowMapLabelCandidates = null;
    state.flowLabelContinuity = null;
  }
  if (!state.flowMapLabelFrame) state.flowMapLabelFrame = requestAnimationFrame(() => {
    state.flowMapLabelFrame = 0;
    renderFlowMapLabels();
  });
}

function collectFlowMapLabels() {
  const projection = state.flowPresentation, candidates = [];
  for (const owner of el["investigation-groups"].children) {
    if (owner.inert) continue;
    const id = owner.dataset.flowWorkGroupId, bounds = projection.mapBounds?.get(id);
    if (!bounds) continue;
    const folded = projection.folded.has(id);
    candidates.push({
      owner, key: boardNodeKey("flow_work_group", id), role: "group", folded,
      root: owner.classList.contains("depth-0"), count: projection.mapWorld.counts.get(id),
      text: owner.querySelector(".investigation-group-title").textContent.trim(),
      x: bounds.left, y: bounds.top, w: bounds.right - bounds.left, h: bounds.bottom - bounds.top,
    });
  }
  for (const owner of el["investigation-nodes"].children) {
    if (owner.inert) continue;
    const key = boardNodeKey(owner.dataset.entityType, owner.dataset.entityId);
    const pos = state.displayPositions.get(key), box=projection.mapWorld?.cards.get(key);
    if (!pos) continue;
    candidates.push({
      owner, key, role: "card", pin: !projection.members.has(key),
      text: owner.querySelector(".investigation-node-title").textContent.trim(),
      x: pos.x, y: pos.y, w: box ? box.right-box.left : owner.offsetWidth, h: box ? box.bottom-box.top : owner.offsetHeight,
    });
  }
  for (const source of el["investigation-edges"].querySelectorAll("text[data-flow-edge-index]")) {
    const index = source.dataset.flowEdgeIndex;
    candidates.push({ owner: source, key: "edge:" + index, role: "edge",
      text: source.textContent, x: Number(source.getAttribute("x")), y: Number(source.getAttribute("y")), w: 0, h: 0 });
  }
  return candidates;
}

// A diagonal legacy relation can cross the viewport with both ends outside it.
// Clip the segment, not its enclosing box, against each nearby label.
function flowSegmentHitsBox(a, b, r, pad) {
  let lo = 0, hi = 1;
  const clip = (p,d,min,max) => {
    if (!d) return p >= min && p <= max;
    const t = (min-p)/d, u = (max-p)/d;
    lo = Math.max(lo,Math.min(t,u));
    hi = Math.min(hi,Math.max(t,u));
    return lo <= hi;
  };
  return clip(a.x,b.x-a.x,r.x-pad,r.x+r.w+pad) && clip(a.y,b.y-a.y,r.y-pad,r.y+r.h+pad);
}

function flowLabelGrid(frame) {
  const cols = Math.ceil(frame.width/64), rows = Math.ceil(frame.height/64);
  const cells = new Array(cols*rows);
  const intersects = (a,b) => a.x < b.x+b.w && a.x+a.w > b.x && a.y < b.y+b.h && a.y+a.h > b.y;
  function visit(r, item, query) {
    const x0 = Math.max(0, Math.floor(r.x/64)), x1 = Math.min(cols-1, Math.floor((r.x+r.w)/64));
    const y0 = Math.max(0, Math.floor(r.y/64)), y1 = Math.min(rows-1, Math.floor((r.y+r.h)/64));
    for (let y=y0; y<=y1; y++) for (let x=x0; x<=x1; x++) {
      const i=y*cols+x;
      if (!query) (cells[i] ??= []).push(item);
      else if (cells[i]?.some(obstacle => intersects(r,obstacle) && query(obstacle))) return true;
    }
    return false;
  }
  return {
    add: r => visit(r,r,null),
    blocked: (r, key, independent, ink) => visit(r,null,o => {
      // A passive remnant has no second 44px hit box. Compare ink to ink.
      if (o.kind === "label" && (ink.tile || ink.heading)) return intersects(r,r===ink ? o.ink : o.target);
      if (o.kind === "tile") return (ink.heading || ink.tile && o.key!==key) && intersects(ink,o);
      if (o.kind === "zone") {
        if (independent) return true;
        if (!(ink.heading || ink.tile) || o.key===key) return false;
        const z=o.rect;
        return intersects(ink,z) && !(ink.x>=z.x+2 && ink.y>=z.y+2 &&
          ink.x+ink.w<=z.x+z.w-2 && ink.y+ink.h<=z.y+z.h-2);
      }
      if (o.kind === "pin") return key !== o.key;
      if (o.kind === "tip") return intersects(ink,o);
      if (o.kind === "line") {
        if (key === o.key) return false; // The line's own count may sit on its shaft.
        return o.diagonal ? flowSegmentHitsBox(o.a,o.b,ink,o.pad) : intersects(ink,o);
      }
      return true;
    }),
  };
}

function reserveFlowMapRoutes(grid, routes, origin, zoom, visible) {
  for (const route of routes) {
    const pad = route.width/2+2;
    let a;
    for (const p of route.points) {
      const b = { x:origin.x+p.x*zoom, y:origin.y+p.y*zoom };
      if (a) {
        const x=Math.min(a.x,b.x)-pad, y=Math.min(a.y,b.y)-pad;
        const w=Math.abs(a.x-b.x)+2*pad, h=Math.abs(a.y-b.y)+2*pad;
        if (x+w>=visible.left && y+h>=visible.top && x<=visible.right && y<=visible.bottom) {
          grid.add({ x,y,w,h,kind:"line",key:route.key,diagonal:a.x!==b.x&&a.y!==b.y,a,b,pad });
        }
      }
      a=b;
    }
    if (route.direction) {
      const offset=route.pinEnd ? 10 : 4;
      grid.add({ x:a.x-route.direction.x*offset-6, y:a.y-route.direction.y*offset-6, w:12,h:12,kind:"tip" });
    }
  }
}

function syncFlowPlaceMenu(hidden,outside) {
  const menu=document.getElementById("flow-display-settings");
  if (!menu) return;
  for (const button of menu.querySelectorAll("[data-flow-place-menu]")) {
    const overlap=button.dataset.flowPlaceMenu==="map:overlap";
    const places=button._places=overlap ? hidden : outside;
    if (button.hidden!==!places.length) button.hidden=!places.length;
    const label=(overlap?"겹친 항목 ":"화면 밖 ")+places.length;
    if (button.textContent!==label) button.textContent=label;
  }
}

function openFlowPlaceList(label) {
  const places=label._places;
  if (state.flowReader) closeFlowReader({restoreSelection:false,focus:false});
  const list = node("section","flow-place-list");
  list.setAttribute("role","region");
  list.setAttribute("aria-label",label.textContent);
  const close = node("button","", "닫기");
  close.type = "button";
  close.addEventListener("click", () => {
    list.remove();
    const target=label.isConnected && !label.dataset.flowPlaceMenu ? label :
      document.querySelector("#flow-display-settings summary");
    target?.focus({preventScroll:true});
    scheduleFlowMapLabels();
  });
  list.append(close);
  list.addEventListener("keydown",event => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close.click();
  });
  for (const place of places) {
    const item = node("button","",place.text);
    item.type = "button";
    item.setAttribute("aria-label",flowMapName(place));
    item.addEventListener("click", () => {
      list.remove();
      if (typeof openFlowReadTarget === "function") openFlowReadTarget(place.key,label.dataset.flowLabelKey ?? label.dataset.flowPlaceMenu);
      else activateFlowMapLabel(place, 1);
    });
    list.append(item);
  }
  el["investigation-board"].querySelector(".flow-place-list")?.remove();
  el["investigation-board"].append(list);
  close.focus({preventScroll:true});
}

// One world-coordinate lookup on a background press, never on pointermove.
function flowMapTileAtPoint(point,input,adjusted) {
  const list=state.flowMapLabelCandidates ?? state.flowLabelContinuity?.candidates;
  if (!list || !state.flowPresentation?.members ||
      (state.flowDrillStack?.length && point.y-input.top-input.board.clientTop<flowDrillInset())) return null;
  const x=(point.x-input.left-input.board.clientLeft-input.pan.x)/input.zoom;
  const y=(point.y-input.top-input.board.clientTop-input.pan.y)/input.zoom;
  // Source cards paint in DOM order. Do not revive folded or outside cards.
  for (let i=list.length-1; i>=0; i--) {
    const e=list[i];
    if (!(e.role==="card" && !e.pin || e.role==="group" && e.folded) ||
        e.owner.inert || !e.owner.isConnected) continue;
    // Touch adjustment can snap an interior tap to the nearest SVG path
    // or heading's padding. Preserve the actual ports and border.
    const pad=(adjusted || e.folded) ? 3/input.zoom : 0;
    if (x>=e.x+pad && x<e.x+e.w-pad && y>=e.y+pad && y<e.y+e.h-pad) return e;
  }
  return null;
}

// A small visual remnant has no separate tab stop. Delegate a real
// press on its visible glyphs, never on empty pixels of a clipped row.
function flowMapClippedHit(hit,point,input) {
  if (hit?._places || hit?._entry?.role==="edge") return hit;
  const x=point.x-input.left-input.board.clientLeft, y=point.y-input.top-input.board.clientTop;
  const contains=b=>b._box.parts.some((p,i,rows)=>{
    if (x<p.x || x>=p.x+p.w) return false;
    if (y>=p.y && y<p.y+p.h) return true;
    // Clipped pin lines reserve only their ink. Bridge the leading between
    // two visible rows on press, never the unused ends of a shorter row.
    const next=rows[i+1];
    return b._box.pin && next && y>=p.y+p.h && y<next.y &&
      next.y-(p.y+p.h)<=.32*b._box.size+1e-5 && x>=next.x && x<next.x+next.w;
  });
  if (hit?._box?.parts && !contains(hit)) hit=null;
  if (!hit || hit.dataset?.flowFrom || hit?._box?.ink) {
    for (const b of state.flowMapLabelNodes?.values() ?? []) {
      if (!b.hidden && b._box?.fragment && !b.classList.contains("flow-motion-occluded") && contains(b)) return b;
    }
  }
  return hit;
}

// A card label can have transparent padding beyond the visible card.
// A press there on the actual stroke must still open that relationship.
function flowMapPaddedHit(hit,point,input) {
  const e=hit._entry, p=state.flowPresentation, z=input.zoom;
  const x=(point.x-input.left-input.board.clientLeft-input.pan.x)/z;
  const y=(point.y-input.top-input.board.clientTop-input.pan.y)/z;
  const pad=3/z;
  if (x>=e.x+pad && x<=e.x+e.w-pad && y>=e.y+pad && y<=e.y+e.h-pad) return hit;
  const test={x,y,w:0,h:0};
  for (const route of p.mapRoutes ?? []) {
    const path=p.edges[Number(route.key.slice(5))]?.readerPath;
    if (!path?.isConnected || path.style.visibility==="hidden") continue;
    const pts=route.points;
    for (let i=1;i<pts.length;i++)
      if (flowSegmentHitsBox(pts[i-1],pts[i],test,(route.width/2+1)/z)) return path;
    const tip=pts.at(-1), d=route.direction;
    if (tip && d && Math.hypot((x-tip.x)*z+4*d.x,(y-tip.y)*z+4*d.y)<=5) return path;
  }
  return hit;
}

function activateFlowMapLabel(entry, detail) {
  if (!entry.owner.isConnected || entry.owner.inert) return;
  if (entry.role === "group") {
    entry.owner.querySelector(".investigation-group-head").dispatchEvent(new MouseEvent("click", {detail}));
  } else if (entry.role === "card") {
    if (entry.owner.dataset.entityType === "investigation_node") selectInvestigationNode(entry.owner.dataset.entityId);
    else if (typeof openFlowReadTarget === "function") openFlowReadTarget(entry.key);
    else selectFlowLegacyCard(entry.key);
  } else entry.owner.dispatchEvent(new MouseEvent("click",{bubbles:true}));
}

function makeFlowMapLabel(entry) {
  const label = node("button","flow-map-label flow-map-label-action");
  label.type = "button";
  label.dataset.flowLabelKey = entry.key;
  label.dataset.flowLabelRole = entry.role;
  label.addEventListener("focus",()=>setFlowMapFocusSurface(label,label._entry));
  label.addEventListener("blur",()=>{
    setFlowMapFocusSurface(label,null);
    if (label._fragment) label.setAttribute("aria-hidden","true");
  });
  label.addEventListener("click", event => {
    event.stopPropagation();
    if (!event.detail && (label.hidden || label._fragment || label.classList.contains("flow-motion-occluded"))) return;
    if (!event.detail && state.flowInput?.kind==="wheel") finishFlowInput(true);
    if (label._places) openFlowPlaceList(label);
    else activateFlowMapLabel(label._entry,event.detail);
  });
  if (entry.role === "group") label.addEventListener("dblclick", event => {
    event.stopPropagation();
    const owner = label._entry.owner;
    if (owner.isConnected && !owner.inert)
      owner.querySelector(".investigation-group-head").dispatchEvent(new MouseEvent("dblclick"));
  });
  if (entry.pin) {
    const pin = label._pin = node("span","flow-map-pin");
    pin.setAttribute("aria-hidden","true");
    pin.dataset.flowPinKey = entry.key;
    pin._label = label;
  }
  return label;
}

function flowMapFrame(layer) {
  const frame = layer.getBoundingClientRect(), board=el["investigation-board"].getBoundingClientRect();
  const view=flowEffectiveViewport();
  const visible={left:board.left-frame.left+view.left+6,top:board.top-frame.top+view.top+4,
    right:board.left-frame.left+view.right-6,bottom:board.top-frame.top+view.bottom-6};
  const origin={x:board.left-frame.left+el["investigation-board"].clientLeft,
    y:board.top-frame.top+el["investigation-board"].clientTop};
  const controls=[];
  for (const id of ["investigation-controls","investigation-inspector","flow-boundary-connections","flow-minimap","flow-display-options","flow-paper-results"]) {
    const control=document.getElementById(id);
    if (!control || control.classList.contains("hidden")) continue;
    const r=control.getBoundingClientRect();
    if (r.width && r.height) controls.push({x:r.left-frame.left,y:r.top-frame.top,w:r.width,h:r.height});
  }
  // Label margins affect placement only. The paper clips the original ink.
  // Keep the real viewport/reader boundary for clipping, not positioning.
  visible.paper={left:visible.left-6, right:visible.right+6, top:visible.top-4, bottom:visible.bottom+6};
  return {frame,visible,origin,controls,family:getComputedStyle(layer).fontFamily};
}

// Reserve only visible paint, not the invisible dimensions of the editor.
function reserveFlowMapSurface(grid,e,x,y,w,h) {
  if (e.role==="group")
    grid.add({x:x-7,y:y-7,w:w+14,h:h+14,kind:"zone",key:e.key,rect:{x,y,w,h}});
  else if (e.role==="card" && !e.pin)
    grid.add({x:x-1,y:y-1,w:w+2,h:h+2,kind:"tile",key:e.key});
}

// The station name may still be on the paper after its platform has
// crossed the lower edge. Test its own rail as well as the surface, both
// while moving and at rest. A wider one-line name overhangs symmetrically.
function flowMapNameNear(e,x,y,w,h,paper) {
  if (e.role!=="group")
    return x+w>paper.left && x<paper.right && y+h>paper.top && y<paper.bottom;
  const overhang=Math.max(0,(Math.max(44,e.width)-w)/2);
  return x+w+overhang>paper.left && x-overhang<paper.right &&
    y-6>paper.top && y-26<paper.bottom;
}

function flowMapName(e,title=e.text) {
  return title+(e.count!=null ? " · 카드 "+e.count+"개" : "")+(e.folded ? " · 접힘" : "");
}

function flowPaperPart(r,p) {
  const x=Math.max(r.x,p.left), y=Math.max(r.y,p.top);
  const w=Math.min(r.x+r.w,p.right)-x, h=Math.min(r.y+r.h,p.bottom)-y;
  return w>0 && h>0 ? {x,y,w,h} : null;
}

// Keep the original text box and
// crop the paint, not the typography. The clipped remnants are not extra
// keyboard targets: the same source is also available in the place list.
function clipFlowMapLabel(r,p,lines) {
  const paint=flowPaperPart(r,p);
  if (!paint) return null;
  const clipped=paint.w<r.w-1e-6 || paint.h<r.h-1e-6;
  if (clipped) {
    const l=paint.x-r.x, t=paint.y-r.y;
    const b=Math.max(0,r.h-paint.h-t), right=Math.max(0,r.w-paint.w-l);
    r.clip="inset("+t+"px "+right+"px "+b+"px "+l+"px)";
    r.paint=paint;
    r.fragment=paint.w<44-1e-4 || paint.h<44-1e-4;
    r.parts=lines.map(line=>flowPaperPart(line,p)).filter(Boolean);
    if (!r.parts.length) return null;
    if (r.ink) r.ink={...r.ink,...flowPaperPart(r.ink,p)};
  }
  return r;
}

function styleFlowMapCrop(button,r) {
  if (button._clip!==r.clip) {
    button.style.clipPath=r.clip||"";
    button._clip=r.clip;
  }
  if (!!button._fragment!==!!r.fragment) {
    button._fragment=!!r.fragment;
    button.tabIndex=r.fragment ? -1 : 0;
    button.classList.toggle("flow-label-fragment",!!r.fragment);
    // Preserve a real focus while the gesture can still reverse. At
    // settlement the list takes focus first; blur finishes the hand-off.
    if (!r.fragment) button.removeAttribute("aria-hidden");
    else if (document.activeElement!==button) button.setAttribute("aria-hidden","true");
  }
}

// Only a root name can ride along its own top rail. The vertical baseline
// is always on the map; neither clipping nor the reader may drag it down.
function flowMapHeading(e,x,y,w,h,visible,grid) {
  if (!e.width || w<3 || h<3) return null;
  const paper=visible.paper ?? visible, width=Math.max(44,e.width);
  const free=w-width;
  const bx=e.root && free>0
    ? clamp(clamp(x+Math.min(4,free/2),visible.left,Math.max(visible.left,visible.right-width)),x,x+free)
    : x+free/2;
  const ty=y-26, by=clamp(ty-12,clamp(visible.top,ty-24,ty),clamp(visible.bottom-44,ty-24,ty));
  const ink={x:bx+1,y:ty+1,w:width-2,h:18,heading:true};
  const r=clipFlowMapLabel({x:bx,y:by,w:width,h:44,ink,offset:ty-by},paper,
    [{x:bx+(width-e.width)/2+3,y:ty+2,w:e.width-6,h:16}]);
  if (!r || !grid.blocked(r.paint||r,e.key,false,r.ink)) return r;
  // A collision with transparent padding alone must not erase the name.
  if (grid.blocked(r.ink,e.key,false,r.ink)) return null;
  r.fragment=true;
  r.paint=r.ink;
  r.parts??=[r.ink];
  return r;
}

function styleFlowMapHeading(button,e,r) {
  if (!r.ink) return;
  styleFlowSurfaceTone(button,e);
  styleFlowMapCrop(button,r);
  if (button._textOffset!==r.offset) {
    button.style.setProperty("--flow-title-top",r.offset+"px");
    button._textOffset=r.offset;
  }
  if (button._displayWidth!==r.w) {
    button.style.width=r.w+"px";
    button._displayWidth=r.w;
  }
}

// Typeset once at 15px. The same artwork scales continuously inside
// its painted tile; moving the separate 44px hit strip cannot move it.
function flowMapTileCaption(e,x,y,w,h,v,grid,preview=false) {
  if (!e.width || w<=4 || h<10) return null;
  const paper=v.paper ?? v;
  const size=e.folded ? 15 : Math.min(15,h-2,Math.max(13,h-4.5),Math.max(13,(w-5)*15/e.width));
  const line=size, width=Math.max(44,e.width*size/15);
  // One geometric anchor for both the inert preview and its real title.
  // The folded rail's midpoint stays between its authored ports; if ink
  // cannot clear an actual shaft or tip it goes to the list, never slides.
  const centre=x+(w-width)/2, middle=e.folded ? y-6-line/2 : y+h/2;
  const clip=e.folded ? paper :
    {left:Math.max(x+2,paper.left),right:Math.min(x+w-2,paper.right),top:paper.top,bottom:paper.bottom};
  let remnant=null;
  const fit=(tx,cy)=>{
    const bx=tx, ty=cy-line/2;
    const low=Math.ceil(ty+line-44), high=Math.floor(ty);
    const min=clamp(Math.ceil(v.top),low,high), max=clamp(Math.floor(v.bottom-44),low,high);
    const by=clamp(cy-22,min,max);
    const extra=clamp(Math.floor(paper.bottom-44),low,high);
    for (const py of extra>max ? [by,max,min,extra] : [by,max,min]) {
      const ink={x:bx+1,y:ty+1,w:width-2,h:line-2,tile:true};
      const r=clipFlowMapLabel({x:bx,y:py,w:width,h:44,ink,offset:ty-py,tile:true,size,lines:1},clip,
        [{x:bx+3,y:ty+1,w:width-6,h:line-2}]);
      if (preview) return r && !grid.blocked(r.ink,e.key,false,r.ink) ? r : null;
      if (r && !grid.blocked(r.paint||r,e.key,false,r.ink)) return r;
      // If only the 44px strip collides, preserve the actual text.
      // Try a fully operable position first, otherwise delegate its ink.
      if (r && !remnant && !grid.blocked(r.ink,e.key,false,r.ink)) remnant=r;
      if (min===max && extra===max) break;
    }
    return null;
  };
  const r=fit(centre,middle);
  if (r || !remnant) return r;
  remnant.fragment=true;
  remnant.paint=remnant.ink;
  remnant.parts??=[remnant.ink];
  return remnant;
}

// A point and a name are two pieces of paint belonging to one place.
// The centre may be offscreen while one or more lines are still visible.
function flowPinInView(cx,cy,visible) {
  const p=visible.paper ?? visible;
  const dx=cx-clamp(cx,p.left,p.right),dy=cy-clamp(cy,p.top,p.bottom);
  return dx*dx+dy*dy<36;
}

function flowPinNear(cx,cy,p) {
  // Maximum 318px text, three 19px lines under the marker.
  return cx+160>p.left && cx-160<p.right && cy+86>p.top && cy-6<p.bottom;
}

function paintFlowPin(pin,cx,cy,v) {
  const on=flowPinInView(cx,cy,v);
  if (pin.hidden===on) pin.hidden=!on;
  if (!on) return;
  const x=Math.round(cx-6), y=Math.round(cy-6), p=v.paper ?? v;
  pin.style.transform="translate("+x+"px,"+y+"px)";
  const clip=x<p.left||x+12>p.right||y<p.top||y+12>p.bottom ?
    "inset("+Math.max(0,p.top-y)+"px "+Math.max(0,x+12-p.right)+"px "+
      Math.max(0,y+12-p.bottom)+"px "+Math.max(0,p.left-x)+"px)" : "";
  if (pin._clip!==clip) { pin._clip=clip; pin.style.clipPath=clip; }
}

// Measure tokens once with the base title, not in the camera loop. A
// clipped final line is often much shorter than the first two lines.
function collectFlowPinWords(e,ctx) {
  const measure=text=>Math.max(0,ctx.measureText(text).width-.014*15*text.length);
  e.wordGap=measure(" ");
  e.words=e.text.split(/\s+/).map(measure);
}

function flowPinInk(e,x,y,w,h,size,lines) {
  if (e.pinRows?.size!==size) {
    const widths=[];
    const scale=size/15, gap=(e.wordGap||0)*scale;
    let row=0;
    for (const word of e.words ?? [e.width-6]) {
      let amount=word*scale;
      if (row && row+gap+amount>w) { widths.push(row); row=0; }
      if (widths.length>=lines) break;
      while (amount>w && widths.length<lines) { widths.push(w); amount-=w; }
      row+=amount+(row?gap:0);
    }
    if (row && widths.length<lines) widths.push(row);
    e.pinRows={size,widths};
  }
  const dy=lines>1?1:(h-size*1.25)/2;
  return e.pinRows.widths.map((width,i)=>({
    x:x+(w-width)/2,y:y+dy+i*size*1.25+.16*size,w:width,h:.93*size,
  }));
}

function flowMapPinCaption(e,cx,cy,z,v,grid) {
  if (!e.width) return null;
  const size=Math.round(clamp(15+2*Math.log2(z/.20),15,19)*10)/10;
  const natural=Math.ceil((e.width-6)*size/15+6);
  const w=Math.min(Math.max(44,natural),Math.round(218+(size-15)*25));
  const lines=natural<=w ? 1 : natural>w*1.8 ? 3 : 2;
  const h=Math.max(44,Math.ceil(lines*size*1.25)+2);
  const x=Math.round(cx-w/2), y=Math.round(cy+11);
  const box={x,y,w,h,size,lines,side:"below",pin:true};
  const paper=v.paper ?? v;
  if (x<paper.left || x+w>paper.right || y<paper.top || y+h>paper.bottom) {
    if (!flowPaperPart(box,paper) || !clipFlowMapLabel(box,paper,flowPinInk(e,x,y,w,h,size,lines))) return null;
  }
  // A short last line does not own the blank ends of the longer rows.
  if (lines>1 && !box.parts) {
    box.parts=flowPinInk(e,x,y,w,h,size,lines);
    for (const row of box.parts) { row.y-=size*.16; row.h=size*1.25; }
  }
  const paint=box.paint || box;
  return grid && grid.blocked(paint,e.key,true,paint) ? null : box;
}

// Keyboard navigation and selection can lift contrast, but the title
// and its surface always brighten as a unit, never as two animations.
function setFlowMapFocusSurface(button,e) {
  const next=e?.surface ? e.owner : null;
  if (next===button._focusSurface) return;
  button._focusSurface?.classList.remove("flow-map-title-focus");
  next?.classList.add("flow-map-title-focus");
  button._focusSurface=next;
}

function styleFlowSurfaceTone(button,e) {
  if (button===document.activeElement) setFlowMapFocusSurface(button,e);
  if (!e.surface && button._surfaceInk==null) return;
  const ink=e.surface?.opacity??1;
  if (button._surfaceInk===ink) return;
  button.classList.toggle("flow-map-surface-title",ink!==1);
  if (ink===1) button.style.removeProperty("--flow-title-ink");
  else button.style.setProperty("--flow-title-ink",String(ink));
  button._surfaceInk=ink;
}

// A preview owns no key, control, route or accessibility node. Use only
// real direct child titles; the live heading and routes win ties.
function prepareFlowMapTitles(scene,ctx,family) {
  if (!scene || scene.reduced) return;
  const p=scene.active.presentation;
  for (const row of scene.rows.values()) {
    if (!p.summarized.has(row.id) || p.hiddenGroups.has(row.id)) continue;
    for (const item of row.children) {
      if (item.sample || !item.card && !p.folded.has(item.id)) continue;
      const folded=!item.card;
      const text=(folded ? scene.groups.get(item.id)?.title :
        item.card.querySelector(".investigation-node-title")?.textContent)?.trim();
      if (!text) continue;
      ctx.font=(folded?750:600)+" 15px "+family;
      item.sample={folded,text,width:Math.ceil(ctx.measureText(text).width)+6};
    }
  }
}

function paintFlowMapTitles(scene,grid,origin,z,v) {
  if (!scene?.preview.length) return;
  for (const tile of scene.preview) {
    const {rect,sample}=tile._item;
    const x=origin.x+rect.left*z, y=origin.y+rect.top*z;
    const w=(rect.right-rect.left)*z, h=(rect.bottom-rect.top)*z;
    const r=sample && flowMapTileCaption(sample,x,y,w,h,v,grid,true);
    if (!r) {
      if (tile._title) tile._title.hidden=true;
      continue;
    }
    const span=tile._title??=node("span","flow-tile-text");
    if (span._sample!==sample) {
      if (!span.parentNode) tile.append(span);
      span._sample=sample;
      span.textContent=sample.text;
      span.style.width=sample.width+"px";
      tile.classList.toggle("flow-map-folded",sample.folded);
    }
    if (span.hidden) span.hidden=false;
    // The preview lives inside the scaled world, not the 44px button.
    // Convert the same toolbar/reader crop back into 15px artwork space.
    if (r.paint) {
      const k=r.size/15, ax=r.x+(r.w-sample.width*k)/2, ay=r.y+r.offset;
      const {x:px,y:py,w:pw,h:ph}=r.paint;
      const inset=[py-ay,ax+sample.width*k-px-pw,ay+r.size-py-ph,px-ax];
      span.style.clipPath="inset("+inset.map(d=>Math.max(0,d/k)+"px").join(" ")+")";
    } else if (span.style.clipPath) span.style.clipPath="";
    const dx=(r.x+r.w/2-x-w/2)/z, dy=(r.y+r.offset-y-h/2)/z;
    span.style.transform="translate(calc(-50% + "+dx+"px),"+dy+"px) scale("+r.size/15/z+")";
    grid.add({...r.ink,kind:"label",ink:r.ink,target:r.ink});
  }
}

function styleFlowMapCaption(b,e,r,selected) {
  if (b._caption!==e) {
    b._caption=e;
    b._signature=e.key;
    const text=node("span",e.pin?"flow-map-text":"flow-tile-text",e.text);
    if (r.tile) { b._tileInk=text; text.style.width=e.width+"px"; }
    b.replaceChildren(text);
    b.title=e.text;
    b.setAttribute("aria-label",flowMapName(e));
    b.classList.toggle("flow-map-folded",!!e.folded);
    b.classList.toggle("flow-map-card-title",!e.pin&&!e.folded);
    b.classList.toggle("flow-map-tile-label",!!r.tile);
    b.classList.toggle("flow-map-pin-label",!!e.pin);
  }
  b.classList.toggle("flow-map-label-selected",selected);
  if (b._pin) b._pin.classList.toggle("flow-map-label-selected",selected);
  styleFlowMapCrop(b,r);
  styleFlowSurfaceTone(b,e);
  const font=r.tile ? 15 : r.size;
  if (b._font!==font) { b.style.fontSize=font+"px"; b._font=font; }
  if (b._displayWidth!==r.w) { b.style.width=r.w+"px"; b._displayWidth=r.w; }
  if (b._height!==r.h) { b.style.height=r.h+"px"; b._height=r.h; }
  if (b._rows!==r.lines) {
    b.classList.toggle("flow-map-label-two-lines",r.lines>1);
    b.style.setProperty("--flow-label-lines",String(r.lines));
    b._rows=r.lines;
  }
  if (r.tile && (b._tileInk._offset!==r.offset || b._tileInk._scale!==r.size)) {
    b._tileInk.style.transform="translate(-50%,"+r.offset+"px) scale("+r.size/15+")";
    b._tileInk._offset=r.offset;
    b._tileInk._scale=r.size;
  }
  b._box=r;
}

function reserveFlowMapTarget(grid,r) {
  const ink=r.ink;
  r=r.paint ?? r;
  grid.add({x:r.x-2,y:r.y-2,w:r.w+4,h:r.h+4,kind:"label",target:r,ink:ink??r});
}

function projectFlowMapSlot(slot,x,y,w,h,visible) {
  let left=x+w*slot.u+slot.dx, top=y+h*slot.v+slot.dy;
  return {x:Math.round(left),y:Math.round(top),w:slot.w,h:slot.h};
}

function flowMapLabelInk(e,r,h) {
  if (r.ink) return r.ink;
  return r;
}

// A gesture can hide a conflicting name, never move it to a different side,
// rewrap it, or bring the same name back repeatedly. Keep the real pin.
// The next settled frame resolves changes to the visible set and the lists.
function moveFlowMapLabels(input,candidates,grid,origin,z,visible,inside,focused,selected) {
  if (!input.labels) {
    const rank=b=>b._entry.role==="group" && !b._entry.folded ? -3 :
      b.dataset.flowLabelKey===focused ? -2 : b.dataset.flowLabelKey===selected ? -1 : b._rank;
    input.labels=[...state.flowMapLabelNodes.values()].sort((a,b)=>rank(a)-rank(b));
    input.stowed=new Map();
    input.returned=new Set();
  }
  const paper=visible.paper ?? visible;
  const initialLength=input.labels.length;
  for (const e of candidates) {
    if (e.role==="edge") continue;
    const x=origin.x+e.x*z, y=origin.y+e.y*z, w=e.w*z, h=e.h*z;
    if (e.pin) {
      const cx=x+w/2, cy=y+h/2;
      if (!flowPinNear(cx,cy,paper)) continue;
      if (flowPinInView(cx,cy,visible)) grid.add({x:cx-7,y:cy-7,w:14,h:14,key:e.key,kind:"pin"});
    } else {
      if (x+w>paper.left && y+h>paper.top && x<paper.right && y<paper.bottom)
        reserveFlowMapSurface(grid,e,x,y,w,h);
      if (!flowMapNameNear(e,x,y,w,h,paper)) continue;
    }
    if (!state.flowMapLabelNodes.has(e.key)) {
      // A re-entering tile already has a cached metric. Do not wait for
      // the next release to make a newly visible name available.
      const b=makeFlowMapLabel(e);
      b._entry=e;
      b.hidden=true;
      b.style.fontWeight=e.role==="group"?"750":"600";
      if (e.role==="group" && !e.folded) {
        b._signature="enter";
        b.style.fontSize=e.size+"px";
        b.style.height="44px";
        b.title=e.text;
        b.setAttribute("aria-label",flowMapName(e));
        b.append(node("span","flow-heading-name",e.text));
        b.classList.toggle("flow-map-label-group-root",e.root);
        b.classList.toggle("flow-map-label-selected",selected===e.key);
      }
      const layer=document.getElementById("flow-map-labels");
      if (b._pin) layer.append(b._pin);
      layer.append(b);
      state.flowMapLabelNodes.set(e.key,b);
      input.labels.push(b);
    }
  }
  if (input.labels.length!==initialLength) {
    const parent=b=>b._entry.role==="group" && !b._entry.folded;
    input.labels.sort((a,b)=>Number(parent(b))-Number(parent(a)));
  }
  for (const b of input.labels) {
    const e=b._entry, fixed=e.role==="places";
    const x=origin.x+e.x*z, y=origin.y+e.y*z, w=e.w*z, h=e.h*z;
    let on=!fixed && flowMapNameNear(e,x,y,w,h,paper);
    if (e.pin) {
      const cx=x+w/2, cy=y+h/2;
      on=flowPinNear(cx,cy,paper);
      paintFlowPin(b._pin,cx,cy,visible);
    }
    const stopped=input.stowed.get(b);
    // A safely reversed gesture may bring its original name back once,
    // never flicker on alternate frames. Do not show stale list counts.
    const retry=stopped==null || !input.returned.has(b) &&
      (stopped<input.zoom ? z>=Math.min(input.zoom,stopped*1.07) : z<=Math.max(input.zoom,stopped/1.07));
    const heading=e.role==="group" && !e.folded;
    const tile=e.folded || e.role==="card"&&!e.pin;
    const r=on && (tile ? flowMapTileCaption(e,x,y,w,h,visible,grid) :
      e.pin ? flowMapPinCaption(e,x+w/2,y+h/2,z,visible,grid) :
      b._signature && (heading ? flowMapHeading(e,x,y,w,h,visible,grid) : retry && e.slot &&
      (!e.revealAt || z+1e-7>=e.revealAt) && projectFlowMapSlot(e.slot,x,y,w,h,visible)));
    if (!r || (e.role==="edge" && (!inside(r) || grid.blocked(r,e.key,false,r)))) {
      if (!b.hidden && !input.stowed.has(b)) input.stowed.set(b,z);
      if (e.key===focused) b.classList.add("flow-motion-occluded");
      else if (!b.hidden) b.hidden=true;
      continue;
    }
    if (stopped!=null) {
      input.returned.add(b);
      input.stowed.delete(b);
    }
    if (b.hidden) b.hidden=false;
    if (heading) { b._box=r; styleFlowMapHeading(b,e,r); }
    if (tile || e.pin) {
      styleFlowMapCaption(b,e,r,selected===e.key);
      if (e.pin && !e.slot) e.slot=r;
    }
    if (e.key===focused) b.classList.remove("flow-motion-occluded");
    b.style.transform="translate("+r.x+"px,"+r.y+"px)";
    reserveFlowMapTarget(grid,r);
  }
}

function renderFlowMapLabels() {
  const layer = document.getElementById("flow-map-labels");
  if (!layer || state.flowPresentation?.detail !== "map" || state.viewMode !== "investigation") return;
  const input=state.flowInput;
  const layout=input?.moved ? (input.layout ??= flowMapFrame(layer)) : flowMapFrame(layer);
  const {frame,visible,controls,family}=layout;
  if (state.flowMapScale) paintFlowMapScale(state.flowMapScale,layout);
  const origin={x:layout.origin.x+state.investigationPan.x,y:layout.origin.y+state.investigationPan.y};
  const z=state.investigationZoom, p=state.flowPresentation;
  const fresh=!state.flowMapLabelCandidates;
  const candidates=state.flowMapLabelCandidates ??= collectFlowMapLabels();
  const prior=state.flowLabelContinuity;
  if (prior && fresh) {
    const previous=new Map(prior.candidates.map(e=>[e.key,e]));
    for (const e of candidates) {
      const old=previous.get(e.key);
      if (!old?.slot || old.role!==e.role || e.role==="edge" ||
          e.text!==old.text || e.pin!==old.pin || e.folded!==old.folded) continue;
      e.slot={...old.slot};
      e.stowed=old.stowed;
      e.revealAt=old.revealAt;
    }
    prior.candidates=candidates;
  }
  const selected=p.representatives.get(state.flowMemberView?.previewKey) ?? (state.selectedFlowGroupId ? boardNodeKey("flow_work_group",flowPaintedGroup(state.selectedFlowGroupId,p)) :
    p.representatives.get(state.flowTraceCardKey));
  const focused=document.activeElement?.dataset.flowLabelKey;
  const grid=flowLabelGrid(frame);
  for (const box of controls) grid.add(box);
  const paper=visible.paper ?? visible;
  reserveFlowMapRoutes(grid, p.mapRoutes ?? [], origin,z,paper);
  const queue=[], outside=[], hidden=[];
  const active=new Set();
  const ctx=state.flowMapLabelContext ??= document.createElement("canvas").getContext("2d");
  const inside=r=>r.x>=visible.left&&r.x+r.w<=visible.right&&r.y>=visible.top&&r.y+r.h<=visible.bottom;
  const scene=state.flowMapScale;
  if (fresh) prepareFlowMapTitles(scene,ctx,family);
  if (fresh) for (const e of candidates) {
    if (scene && !scene.reduced && (e.role==="group" || e.role==="card"&&!e.pin))
      e.surface=scene.rows.get(e.role==="group" ?
        scene.groups.get(e.owner.dataset.flowWorkGroupId)?.parentGroupId : p.members.get(e.key));
    if (e.role==="group" && !e.folded) {
      e.size=e.root ? (frame.width>=900?19:17) : 15;
      ctx.font="750 "+e.size+"px "+family;
      e.width=Math.ceil(ctx.measureText(e.text).width)+6;
      e.metric=e.size+e.text;
      continue;
    }
    if (e.role!=="card" && !e.folded) continue;
    // Cache each base width, including offscreen and temporarily stowed
    // cards. Pin growth during motion is derived from this measurement.
    ctx.font=(e.folded?750:600)+" 15px "+family;
    e.width=Math.ceil(ctx.measureText(e.text).width)+6;
    if (e.pin) collectFlowPinWords(e,ctx);
    e.metric=15+e.text;
  }
  // The reader may be previewing one member of a selected group.
  // Brighten only the very same representative as its visible title.
  if (scene && (fresh || scene.titleKey!==selected)) {
    const owner=selected && candidates.find(e=>e.key===selected && e.surface)?.owner;
    if (scene.titleOwner!==owner) {
      scene.titleOwner?.classList.remove("flow-map-title-selected");
      owner?.classList.add("flow-map-title-selected");
      scene.titleOwner=owner;
    }
    scene.titleKey=selected;
  }
  if (input?.moved && fresh) input.labels=null;
  if (input?.moved && !fresh) {
    moveFlowMapLabels(input,candidates,grid,origin,z,visible,inside,focused,selected);
    paintFlowMapTitles(state.flowMapScale,grid,origin,z,visible);
    return;
  }
  const retain=prior?.candidates===candidates && prior.z===z &&
    prior.x===state.investigationPan.x && prior.y===state.investigationPan.y;
  if (!retain) state.flowLabelContinuity=null;
  // UI-only repaints (for example opening and closing More) are not
  // another zoom. Never train a reveal threshold from a temporary cover.
  const settling=retain && !prior.settled;
  if (settling) prior.settled=true;
  const wide=frame.width>=900;

  for (const e of candidates) {
    const x=origin.x+e.x*z, y=origin.y+e.y*z, w=e.w*z, h=e.h*z;
    const group=e.role==="group", edge=e.role==="edge";
    const cx=x+w/2, cy=y+h/2;
    const painted=x+w>paper.left&&y+h>paper.top&&x<paper.right&&y<paper.bottom;
    if (painted) reserveFlowMapSurface(grid,e,x,y,w,h);
    const dot=e.pin && flowPinInView(cx,cy,visible);
    const inView=e.pin ? dot || flowPinNear(cx,cy,paper) && flowMapPinCaption(e,cx,cy,z,visible) :
      group ? flowMapNameNear(e,x,y,w,h,paper) : e.role==="card" ? painted :
      cx>=visible.left&&cy>=visible.top&&cx<=visible.right&&cy<=visible.bottom;
    if (!inView) { if (!edge) outside.push(e); continue; }
    if (dot) grid.add({x:cx-7,y:cy-7,w:14,h:14,key:e.key,kind:"pin"});
    // Place the parent first so a focused child can use its flexible
    // padding rather than displacing the heading at the same camera.
    const priority=group && !e.folded ? -1 : e.key===focused ? 0 : e.key===selected ? 1 :
      group ? 2 : e.pin ? 3 : edge ? 5 : 4;
    queue.push({e,x,y,w,h,cx,cy,group,edge,priority});
  }
  queue.sort((a,b)=>a.priority-b.priority);
  const mount=(entry,text,r,size,lines,weight,placeList=null) => {
    const key=entry.key;
    let button=state.flowMapLabelNodes.get(key);
    if (button && !!button._pin!==!!entry.pin) {
      button._pin?.remove();
      button.remove();
      button=null;
    }
    if (!button) {
      button=makeFlowMapLabel(entry);
      if (button._pin) layer.append(button._pin);
      layer.append(button);
      state.flowMapLabelNodes.set(key,button);
    }
    // A manual collapse reuses the same group key and keyboard focus,
    // but switches between a heading and a small one-line tile.
    if (button._entry && !!button._entry.folded!==!!entry.folded) {
      button._caption=button._signature=button._displayWidth=button._textOffset=null;
      button._font=button._height=button._rows=null;
      button.classList.remove("flow-map-label-group-root","flow-map-tile-label");
      button.style.removeProperty("--flow-title-top");
      button.style.removeProperty("--flow-tile-top");
    }
    button._entry=entry;
    button._places=placeList;
    button._box=r;
    button._rank=active.size;
    button.classList.remove("flow-motion-occluded");
    const selectedLabel=key===selected && !placeList;
    if (button.hidden!==!r) button.hidden=!r;
    if (!r) {
      button._pin.classList.toggle("flow-map-label-selected",selectedLabel);
      active.add(key);
      return button;
    }
    const title=entry.owner?.dataset.flowTooltip ?? text;
    const count=entry.count;
    const signature=[text,title,count,r.w,r.h,size,lines,weight,entry.folded,entry.root,selectedLabel].join("\n");
    if (r.tile || r.pin) {
      button.style.fontWeight=String(weight);
      styleFlowMapCaption(button,entry,r,selectedLabel);
    } else if (button._signature!==signature) {
      button._signature=signature;
      // A button cannot itself reliably clamp text in WebKit.
      if (r.ink) button.replaceChildren(node("span","flow-heading-name",text));
      else if (lines===2) button.replaceChildren(node("span","flow-map-text",text));
      else button.textContent=text;
      button.title=title;
      button.setAttribute("aria-label",flowMapName(entry,title));
      button.classList.toggle("flow-map-label-selected",selectedLabel);
      button.classList.toggle("flow-map-label-group-root",!!entry.root);
      button.classList.toggle("flow-map-folded",!!entry.folded);
      button.classList.toggle("flow-map-card-title",entry.role==="card"&&!entry.pin);
      button.style.width=r.w+"px"; button.style.height=r.h+"px";
      button.style.fontSize=size+"px"; button.style.fontWeight=String(weight);
      button.style.setProperty("--flow-label-lines",String(lines));
      button.classList.toggle("flow-map-label-two-lines",lines===2);
      button._pin?.classList.toggle("flow-map-label-selected",selectedLabel);
    }
    if (r.ink?.heading) styleFlowMapHeading(button,entry,r);
    if (entry.role==="edge") {
      for (const name of ["flow-trace-incoming","flow-trace-outgoing","flow-reader-partial"])
        button.classList.toggle(name,entry.owner.classList.contains(name));
    }
    button.style.transform="translate("+r.x+"px,"+r.y+"px)";
    active.add(key);
    reserveFlowMapTarget(grid,r);
    return button;
  };

  for (const {e,x,y,w,h,cx,cy,group,edge} of queue) {
    const size=group ? (e.root && !e.folded ? (wide?19:17) : 15) : edge?13:15;
    const weight=group ? 750:edge?700:600;
    const partial=edge && e.owner.dataset.flowReaderPartial;
    const text=partial ? e.text.split(" ")[0]+" "+partial : e.text;
    if (e.metric!==size+text) {
      ctx.font=weight+" "+size+"px "+family;
      e.width=Math.ceil(ctx.measureText(text).width)+6;
      e.metric=size+text;
    }
    if (e.folded || e.role==="card") {
      const r=e.pin ? flowMapPinCaption(e,cx,cy,z,visible,grid) :
        flowMapTileCaption(e,x,y,w,h,visible,grid);
      e.stowed=!r;
      e.revealAt=0;
      if (r) e.slot=r;
      if (!r) {
        hidden.push(e);
        if (!e.pin) continue;
      }
      const b=mount(e,text,r,size,1,weight);
      if (r?.fragment) hidden.push(e);
      if (b._pin) paintFlowPin(b._pin,cx,cy,visible);
      continue;
    }
    const width=Math.max(44,Math.min(e.width,visible.right-visible.left-2,group?252:100));
    const heading=group && !e.folded;
    let rect=null;
    const tryAt=(left,top,bw=width,bh=44) => {
      if (rect) return;
      const r={x:Math.round(left),y:Math.round(top),w:Math.ceil(bw),h:bh};
      if (!inside(r)) return;
      // The hit target stays 44px. Only the title is painted above each
      // world-space member card, so its own outgoing shaft may abut the hit.
      if (!grid.blocked(r,e.key,e.pin,flowMapLabelInk(e,r,h))) rect=r;
    };
    const slot=retain && !heading && e.slot;
    const waiting=slot && e.revealAt && z+1e-7<e.revealAt;
    if (slot && (!waiting || prior.restore && !e.stowed)) {
      const r=projectFlowMapSlot(slot,x,y,w,h,visible);
      tryAt(r.x,r.y,r.w,r.h);
    }
    const keep=slot && (rect || e.pin || slot.heading || prior.shrinking || waiting || prior.restore);
    if (heading) {
      rect=flowMapHeading(e,x,y,w,h,visible,grid);
    } else if (keep) {
      if (!rect && settling && prior.shrinking && !prior.restore && !waiting && !e.revealAt) {
        const r=projectFlowMapSlot(slot,x,y,w,h,visible);
        const clear=inside(r) && !controls.some(c=>r.x<c.x+c.w && r.x+r.w>c.x && r.y<c.y+c.h && r.y+r.h>c.y);
        // Only the first real collision sets a threshold. Advancing it
        // on every (even growing) wheel tick defeats gradual reversal.
        if (clear) e.revealAt=Math.min(slot.zoom,z*1.07);
      }
    } else if (edge) {
      const delta=Math.min(65,Number(e.owner.dataset.segmentLength)*z/4);
      for (const offset of [0,delta,-delta])
        tryAt(x-width/2+(e.owner.dataset.segmentAxis==="x"?offset:0),y-22+(e.owner.dataset.segmentAxis==="y"?offset:0));
    }
    if (rect) {
      if (!keep) {
        const u=group && w ? clamp((rect.x+rect.w/2-x)/w,0,1) : .5;
        const v=group && !e.folded ? 0 : .5;
        e.slot={u,v,dx:rect.x-x-u*w,dy:rect.y-y-v*h,w:rect.w,h:rect.h,zoom:z,
          pin:e.pin};
      }
      e.revealAt=0;
    } else if (!retain) {
      e.slot=null;
      e.revealAt=0;
    }
    e.stowed=!rect;
    if (!rect) {
      if (!edge) hidden.push(e);
      // A name may move to the overlap list. The actual pin must remain
      // visible at the source of its lines, whether selected or not.
      if (!e.pin) continue;
    }
    if (rect?.fragment) hidden.push(e);
    mount(e,text,rect,size,1,weight);
  }
  const stack=(key,places,title,reverse) => {
    // A new map level rebuilds labels even mid-gesture. Keep the count
    // buttons parked, just as on an ordinary motion frame, until release.
    if (input?.moved) {
      const button=state.flowMapLabelNodes.get(key);
      if (button) {
        button._places=places;
        if (key===focused) button.classList.add("flow-motion-occluded");
        else button.hidden=true;
        active.add(key);
      }
      return;
    }
    if (!places.length) return;
    const label=title+" "+places.length;
    const width=Math.max(104,label.length*15);
    const anchored=retain && state.flowMapLabelNodes.get(key)?._box;
    if (anchored && anchored.w>=width && inside(anchored) && !grid.blocked(anchored,key,false,anchored)) {
      mount({role:"places",key},label,anchored,14,1,600,places);
      return;
    }
    for (let gap=0;gap<Math.min(264,(visible.bottom-visible.top)/2);gap+=44)
      for (const right of [reverse,!reverse]) for(const bottom of [true,false]) {
      const r={x:right ? visible.right-width-4 : visible.left+4,
        y:bottom ? visible.bottom-48-gap : visible.top+4+gap,w:width,h:44};
      if (!inside(r) || grid.blocked(r,key,false,r)) continue;
      mount({role:"places",key},label,r,14,1,600,places);
      return;
    }
  };
  // Keep a second path available even on a completely packed map.
  syncFlowPlaceMenu(hidden,outside);
  stack("map:overlap",hidden,"겹친 항목",false);
  stack("map:outside",outside,"화면 밖",true);
  paintFlowMapTitles(state.flowMapScale,grid,origin,z,visible);
  // Keep already measured map names parked for a later boundary crossing,
  // but never preserve edge indexes, detached owners, or old scene targets.
  if (retain) for (const e of candidates) {
    if (active.has(e.key) || !e.slot || !(e.pin || e.role==="group")) continue;
    const button=state.flowMapLabelNodes.get(e.key);
    if (!button?._signature) continue;
    button._entry=e;
    button.hidden=true;
    button.classList.remove("flow-motion-occluded");
    if (button._pin) button._pin.hidden=true;
    active.add(e.key);
  }
  for (const [key,button] of state.flowMapLabelNodes) if (!active.has(key)) {
    if (button._focusSurface) setFlowMapFocusSurface(button,null);
    button._pin?.remove();
    button.remove();
    state.flowMapLabelNodes.delete(key);
  }
  if (focused && (!active.has(focused) || state.flowMapLabelNodes.get(focused)?.hidden || state.flowMapLabelNodes.get(focused)?._fragment)) {
    const fallback=outside.some(e=>e.key===focused) ? "map:outside" : "map:overlap";
    (state.flowMapLabelNodes.get(fallback) ?? document.querySelector("#flow-display-settings summary"))?.focus({preventScroll:true});
  }
}

function setInvestigationNodePosition(card, position) {
  card.style.left = `${position.x}px`;
  card.style.top = `${position.y}px`;
}

function investigationEdgeRect(card, padding = 0) {
  const key = boardNodeKey(card.dataset.entityType, card.dataset.entityId);
  const position = state.displayPositions.get(key);
  if (!position) return null;
  return {
    left: position.x - padding,
    top: position.y - padding,
    right: position.x + card.offsetWidth + padding,
    bottom: position.y + card.offsetHeight + padding,
    width: card.offsetWidth + padding * 2,
    height: card.offsetHeight + padding * 2,
    centerX: position.x + card.offsetWidth / 2,
    centerY: position.y + card.offsetHeight / 2,
  };
}

function investigationEdgeAnchor(rect, towardRect, itemY = null) {
  const dx = towardRect.centerX - rect.centerX;
  const dy = towardRect.centerY - rect.centerY;
  if (Math.abs(dx) >= Math.abs(dy) * 0.8) {
    const side = dx >= 0 ? "right" : "left";
    return {
      side,
      x: side === "right" ? rect.right : rect.left,
      y: clamp(itemY ?? rect.centerY, rect.top + 16, rect.bottom - 16),
    };
  }
  const side = dy >= 0 ? "bottom" : "top";
  return {
    side,
    x: rect.centerX,
    y: side === "bottom" ? rect.bottom : rect.top,
  };
}

function investigationEdgeLead(anchor, clearance = 16) {
  if (anchor.side === "left") return { x: anchor.x - clearance, y: anchor.y };
  if (anchor.side === "right") return { x: anchor.x + clearance, y: anchor.y };
  if (anchor.side === "top") return { x: anchor.x, y: anchor.y - clearance };
  return { x: anchor.x, y: anchor.y + clearance };
}

function simplifyOrthogonalPoints(points) {
  const deduped = points.filter((point, index) => index === 0 || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
  return deduped.filter((point, index) => {
    if (index === 0 || index === deduped.length - 1) return true;
    const previous = deduped[index - 1];
    const next = deduped[index + 1];
    return !((previous.x === point.x && point.x === next.x) || (previous.y === point.y && point.y === next.y));
  });
}

function orthogonalSegmentHitsRect(from, to, rect) {
  if (from.x === to.x) {
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    return from.x > rect.left && from.x < rect.right && maxY > rect.top && minY < rect.bottom;
  }
  if (from.y === to.y) {
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    return from.y > rect.top && from.y < rect.bottom && maxX > rect.left && minX < rect.right;
  }
  return true;
}

function orthogonalRouteClear(points, obstacles) {
  for (let index = 1; index < points.length; index += 1) {
    if (obstacles.some((rect) => orthogonalSegmentHitsRect(points[index - 1], points[index], rect))) return false;
  }
  return true;
}

function orthogonalRouteScore(points) {
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    length += Math.abs(points[index].x - points[index - 1].x) + Math.abs(points[index].y - points[index - 1].y);
  }
  return length + Math.max(0, points.length - 2) * 8;
}

function routeInvestigationEdge(sourceAnchor, targetAnchor, obstacles, allRects) {
  const sourceLead = investigationEdgeLead(sourceAnchor);
  const targetLead = investigationEdgeLead(targetAnchor);
  const bounds = allRects.reduce((result, rect) => ({
    left: Math.min(result.left, rect.left),
    top: Math.min(result.top, rect.top),
    right: Math.max(result.right, rect.right),
    bottom: Math.max(result.bottom, rect.bottom),
  }), { left: sourceLead.x, top: sourceLead.y, right: sourceLead.x, bottom: sourceLead.y });
  const outer = 28;
  const xCorridors = [
    (sourceLead.x + targetLead.x) / 2,
    bounds.left - outer,
    bounds.right + outer,
  ];
  const yCorridors = [
    (sourceLead.y + targetLead.y) / 2,
    bounds.top - outer,
    bounds.bottom + outer,
  ];
  const candidates = [];

  xCorridors.forEach((x) => {
    candidates.push([sourceAnchor, sourceLead, { x, y: sourceLead.y }, { x, y: targetLead.y }, targetLead, targetAnchor]);
  });
  yCorridors.forEach((y) => {
    candidates.push([sourceAnchor, sourceLead, { x: sourceLead.x, y }, { x: targetLead.x, y }, targetLead, targetAnchor]);
  });
  [bounds.left - outer, bounds.right + outer].forEach((x) => {
    [bounds.top - outer, bounds.bottom + outer].forEach((y) => {
      candidates.push([
        sourceAnchor,
        sourceLead,
        { x, y: sourceLead.y },
        { x, y },
        { x: targetLead.x, y },
        targetLead,
        targetAnchor,
      ]);
      candidates.push([
        sourceAnchor,
        sourceLead,
        { x: sourceLead.x, y },
        { x, y },
        { x, y: targetLead.y },
        targetLead,
        targetAnchor,
      ]);
    });
  });

  const clearRoutes = candidates
    .map(simplifyOrthogonalPoints)
    .filter((points) => orthogonalRouteClear(points, obstacles))
    .sort((left, right) => orthogonalRouteScore(left) - orthogonalRouteScore(right));
  const bentRoutes = clearRoutes.filter((points) => points.length >= 4);
  return bentRoutes[0] ?? clearRoutes[0] ?? simplifyOrthogonalPoints([
    sourceAnchor,
    sourceLead,
    { x: bounds.right + outer, y: sourceLead.y },
    { x: bounds.right + outer, y: targetLead.y },
    targetLead,
    targetAnchor,
  ]);
}

function investigationEdgePath(points) {
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${Math.round(point.x)} ${Math.round(point.y)}`).join(" ");
}

// Map routes use only the endpoint neighborhood. If densely overlapping
// rectangles block every local corridor, prefer the least obstructed short
// route rather than traversing the far edge of the entire scene.
function routeFlowMapEdge(start,end,obstacles,reverseRoute,sourceRect=null,targetRect=null) {
  const a=investigationEdgeLead(start), b=investigationEdgeLead(end);
  const margin=160;
  const left=Math.min(a.x,b.x)-margin,right=Math.max(a.x,b.x)+margin;
  const top=Math.min(a.y,b.y)-margin,bottom=Math.max(a.y,b.y)+margin;
  // Exclude endpoints from the shared obstacle scene before selecting corridors.
  const local=obstacles.filter(r=>
    (!sourceRect||r.owner!==sourceRect)&&(!targetRect||r.owner!==targetRect)&&
    r.right>=left&&r.left<=right&&r.bottom>=top&&r.top<=bottom);
  const midX=(a.x+b.x)/2,midY=(a.y+b.y)/2;
  const corridors=(values,lo,hi,mid)=>[...new Set(values.filter(v=>v>=lo&&v<=hi))].sort((x,y)=>Math.abs(x-mid)-Math.abs(y-mid)).slice(0,12);
  const xs=corridors([a.x,b.x,midX,left,right,...local.flatMap(r=>[r.left-1,r.right+1])],left,right,midX);
  const ys=corridors([a.y,b.y,midY,top,bottom,...local.flatMap(r=>[r.top-1,r.bottom+1])],top,bottom,midY);
  // Reciprocal bundles should use distinct nearby corridors when possible.
  // Prefer separation only among equally unobstructed bounded routes.
  if (reverseRoute) for(let i=1;i<reverseRoute.length;i++) {
    const a=reverseRoute[i-1],b=reverseRoute[i];
    const candidates=a.x===b.x?xs:ys, coord=a.x===b.x?a.x:a.y;
    for(const offset of [-32,32]) {
      const v=coord+offset, lo=a.x===b.x?left:top, hi=a.x===b.x?right:bottom;
      if(v>=lo&&v<=hi&&!candidates.includes(v)) candidates.push(v);
    }
  }
  let best=null, bestHits=Infinity,bestScore=Infinity;
  const consider=points=>{
    const route=simplifyOrthogonalPoints([start,a,...points,b,end]);
    let hits=0;
    for(const rect of local) {
      if(route.some((point,i)=>i>0&&orthogonalSegmentHitsRect(route[i-1],point,rect))) hits++;
    }
    let shared=0;
    if(reverseRoute) for(let i=1;i<route.length;i++) for(let j=1;j<reverseRoute.length;j++) {
      const a=route[i-1],b=route[i],c=reverseRoute[j-1],d=reverseRoute[j];
      if(a.y===b.y&&c.y===d.y&&Math.abs(a.y-c.y)<12)
        shared+=Math.max(0,Math.min(Math.max(a.x,b.x),Math.max(c.x,d.x))-Math.max(Math.min(a.x,b.x),Math.min(c.x,d.x)));
      else if(a.x===b.x&&c.x===d.x&&Math.abs(a.x-c.x)<12)
        shared+=Math.max(0,Math.min(Math.max(a.y,b.y),Math.max(c.y,d.y))-Math.max(Math.min(a.y,b.y),Math.min(c.y,d.y)));
    }
    const score=orthogonalRouteScore(route)+Math.min(160,shared);
    if(hits<bestHits||hits===bestHits&&score<bestScore){best=route;bestHits=hits;bestScore=score;}
  };
  for(const x of xs) consider([{x,y:a.y},{x,y:b.y}]);
  for(const y of ys) consider([{x:a.x,y},{x:b.x,y}]);
  return best;
}

function sizeFlowMapArrow(marker) {
  const size=9/state.investigationZoom;
  marker.setAttribute("markerWidth",String(size));
  marker.setAttribute("markerHeight",String(size));
  marker.dataset.zoom=String(state.investigationZoom);
}

function investigationArrowDefs(map = false) {
  const defs = svgNode("defs");
  const marker = svgNode("marker");
  marker.setAttribute("id", "investigation-flow-arrow");
  marker.setAttribute("viewBox", "0 0 8 8");
  marker.setAttribute("refX", "7");
  marker.setAttribute("refY", "4");
  marker.setAttribute("markerWidth", "6");
  marker.setAttribute("markerHeight", "6");
  marker.setAttribute("orient", "auto-start-reverse");
  const arrow = svgNode("path");
  arrow.setAttribute("d", "M 0 0 L 8 4 L 0 8 z");
  arrow.setAttribute("class", "investigation-flow-arrow");
  marker.append(arrow);
  defs.append(marker);
  if(map) {
    const mapMarker=marker.cloneNode(true);
    mapMarker.id="flow-map-arrow";
    mapMarker.setAttribute("markerUnits","userSpaceOnUse");
    mapMarker.firstElementChild.setAttribute("class","flow-map-arrow-head");
    sizeFlowMapArrow(mapMarker);
    defs.append(mapMarker);
    const pinMarker=mapMarker.cloneNode(true);
    pinMarker.id="flow-pin-arrow";
    pinMarker.setAttribute("refX","14");
    defs.append(pinMarker);
  }
  return defs;
}

function flowEntityTitle(key) {
  const separator = key.indexOf(":");
  const type = key.slice(0, separator), id = key.slice(separator + 1);
  const entities = type === "flow_work_group" ? state.flowWorkGroups :
    type === "investigation_node" ? state.investigationGraphNodes :
    type === "task" ? state.tasks : state.projectArtifacts;
  return entities.find(entity => entity.id === id)?.title ?? id;
}

function flowBundleKinds(edge) {
  const counts = new Map();
  for (const link of edge.links) {
    const kind = link.kind || "link";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) => kind + " " + count).join(" · ");
}

function revealFlowCardForNavigation(key) {
  revealFlowExternalCard(key);
  const targetCard = [...el["investigation-nodes"].children].find(card => boardNodeKey(card.dataset.entityType, card.dataset.entityId) === key);
  const threshold = state.flowZoomPreset === "map" ? Math.max(100, 32100 / (targetCard?.offsetWidth || 330)) : state.flowZoomPreset === "full" ? 100 : Number(state.flowZoomPreset.split(",")[1]);
  setInvestigationZoom(Math.max(state.investigationZoom, threshold / 100));
  const representative = state.flowPresentation?.representatives.get(key);
  if (representative && representative !== key) {
    const member = state.flowPresentation.members.get(key);
    if (member) enterFlowGroup(member);
    setInvestigationZoom(Math.max(state.investigationZoom, threshold / 100));
  }
}

function navigateFlowBundleCard(key) {
  revealFlowCardForNavigation(key);
  const separator = key.indexOf(":");
  const type = key.slice(0, separator), id = key.slice(separator + 1);
  if (type === "investigation_node") {
    navigateToInvestigationNode(id);
    return;
  }
  const card = [...el["investigation-nodes"].children].find(candidate => boardNodeKey(candidate.dataset.entityType, candidate.dataset.entityId) === key);
  const position = state.displayPositions.get(key);
  if (card && position && !card.inert) {
    selectFlowLegacyCard(key);
    const focal=flowViewportCenter();
    state.investigationPan.x = focal.x - (position.x + card.offsetWidth / 2) * state.investigationZoom;
    state.investigationPan.y = focal.y - (position.y + card.offsetHeight / 2) * state.investigationZoom;
    commitFlowReaderCamera();
    persistInvestigationViewport();
    applyInvestigationViewport();
    card.classList.add("inspector-node-focus");
    window.setTimeout(() => card.classList.remove("inspector-node-focus"), 1200);
  }
}

function closeFlowBundle() {
  if (state.flowReader || currentFlowDetail() !== "map") return false;
  const list = el["investigation-inspector-body"].querySelector(".flow-bundle-list");
  if (!list) return false;
  const source = list._flowSource;
  clearInvestigationSelection();
  (source?.isConnected ? source : el["investigation-fit"]).focus({preventScroll:true});
  return true;
}

function inspectFlowBundle(edge) {
  clearInvestigationSelection();
  setFlowInspectorHeading("Grouped connections", flowEntityTitle(edge.from) + " → " + flowEntityTitle(edge.to));
  const body = el["investigation-inspector-body"];
  const list = node("section", "flow-bundle-list");
  if (currentFlowDetail() === "map") {
    list._flowSource = edge.readerPath;
    focusFlowReader();
  }
  list.append(node("p", "flow-bundle-kinds", flowBundleKinds(edge)));
  const pairs = new Map();
  for (const entry of edge.entries) {
    const key = JSON.stringify([entry.from, entry.to]);
    const pair = pairs.get(key) ?? { from: entry.from, to: entry.to, links: [] };
    pair.links.push(entry.link);
    pairs.set(key, pair);
  }
  for (const pair of pairs.values()) {
    const row = node("div", "flow-bundle-pair");
    for (const [index, key] of [pair.from, pair.to].entries()) {
      if (index) row.append(node("span", "", "→"));
      const jump = node("button", "investigation-target-jump", flowEntityTitle(key));
      jump.type = "button";
      jump.dataset.flowBundleCard = key;
      jump.addEventListener("click", () => { if (!openFlowReaderCard(key)) navigateFlowBundleCard(key); });
      row.append(jump);
    }
    row.append(node("small", "flow-bundle-kinds", flowBundleKinds(pair)));
    list.append(row);
  }
  body.replaceChildren(list);
  updateFlowMiniMapViewport();
  scheduleFlowMapLabels();
}

// Keep the straight approach centred, and spread additional incoming
// directions along the same group edge. Compute once per semantic scene.
// A group has an edge, not a single point. If a pin already projects onto
// the middle of that edge, use the straight approach instead of a tiny
// last elbow that would tuck a screen-sized arrow into a corner.
function alignFlowMapPort(anchor, rect, toward) {
  const vertical=anchor.side==="left" || anchor.side==="right";
  const delta=vertical ? toward.centerY-rect.centerY : toward.centerX-rect.centerX;
  if (Math.abs(delta)<=.32*(vertical ? rect.height : rect.width)) {
    if (vertical) anchor.y=toward.centerY;
    else anchor.x=toward.centerX;
  }
}

function flowMapArrivalPorts(edges,rects) {
  const lanes=new Map(), ports=new Map();
  for (const edge of edges) {
    if (!edge.to.startsWith("flow_work_group:")) continue;
    const from=rects.get(edge.from), to=rects.get(edge.to);
    if (!from || !to) continue;
    const end=investigationEdgeAnchor(to,from);
    const vertical=end.side==="left" || end.side==="right";
    const key=end.side+":"+edge.to;
    if (!lanes.has(key)) lanes.set(key,[]);
    lanes.get(key).push({edge,end,vertical,to,offset:
      vertical ? from.centerY-to.centerY : from.centerX-to.centerX});
  }
  for (const lane of lanes.values()) {
    if (lane.length<2) continue;
    lane.sort((a,b)=>a.offset-b.offset);
    let pivot=0;
    for (let i=1;i<lane.length;i++) if (Math.abs(lane[i].offset)<Math.abs(lane[pivot].offset)) pivot=i;
    const {vertical,to}=lane[0];
    const step=.30*(vertical ? to.height : to.width)/Math.max(pivot,lane.length-1-pivot);
    for (const [i,{edge,end}] of lane.entries()) {
      end[vertical?"y":"x"]+=(i-pivot)*step;
      ports.set(edge,end);
    }
  }
  return ports;
}

// A semantic owner can change at 232px without turning the same road
// into a different route. Use the measured child ports and obstacles;
// a manually folded district is always a terminal, never a see-through box.
// Only index endpoint pairs here. Routing stays in the paced visible batch.
function flowMapWirePlan(p,zoom) {
  const world=p.mapWorld;
  if (!world?.groups.size) return null;
  if (world.wires) return world.wires;
  const owners=new Map(), rects=new Map(), byLink=new Map(), pairs=new Map();
  const include=(key,{left,top,right,bottom})=>rects.set(key,{left,top,right,bottom,
    width:right-left,height:bottom-top,centerX:(left+right)/2,centerY:(top+bottom)/2});
  // Resolve each district once, including empty saved folds (obstacles).
  const terminals=new Map();
  for (const [id,r] of world.groups) {
    let parent=id, folded=null;
    const seen=new Set();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      if (p.folded.has(parent)) folded=parent;
      parent=p.reader.groups.get(parent)?.parentGroupId;
    }
    if (!folded) continue;
    const port=boardNodeKey("flow_work_group",folded);
    terminals.set(id,port);
    if (folded===id) include(port,r);
  }
  for (const [key,r] of world.cards) {
    const port=terminals.get(p.members.get(key)) ?? key;
    if (port===key) include(port,r);
    if (rects.has(port)) owners.set(key,port);
  }
  for (const entry of p.raw) {
    const from=owners.get(entry.from),to=owners.get(entry.to);
    if (!from || !to || from===to) continue;
    const key=JSON.stringify([from,to]);
    if (!pairs.has(key)) pairs.set(key,{from,to});
    byLink.set(entry.link.id,pairs.get(key));
  }
  const exits=new Set();
  for (const {from,to} of pairs.values()) if (p.members.has(from))
    exits.add(investigationEdgeAnchor(rects.get(from),rects.get(to)).side+":"+from);
  return world.wires={rects,byLink,pairs,exits,zoom,ports:flowMapArrivalPorts(pairs.values(),rects),
    obstacles:[...rects.values()].map(rect=>({owner:rect,left:rect.left-12,right:rect.right+12,
      top:rect.top-12,bottom:rect.bottom+12}))};
}

// Collapse only the portion inside a summarized district. A short final
// elbow rotates smoothly into the approach instead of flipping at one pixel.
// The same points are consumed by SVG, label avoidance and hit testing.
function addFlowMapGate(p,route,path,key,rect,source) {
  const pts=route.points, step=source ? 1 : -1, end=source ? 0 : pts.length-1;
  let i=end;
  while (pts[i] && pts[i].x>=rect.left && pts[i].x<=rect.right &&
         pts[i].y>=rect.top && pts[i].y<=rect.bottom) i+=step;
  if (!pts[i] || i===end) return;
  const a=pts[i], x=clamp(a.x,rect.left,rect.right), y=clamp(a.y,rect.top,rect.bottom);
  const changes=[];
  for (let j=end;j!==i;j+=step) {
    const point=pts[j], k=j===end ? 0 : Math.min(1,16/(Math.hypot(x-a.x,y-a.y)||1));
    changes.push({point,fromX:x+(a.x-x)*k,fromY:y+(a.y-y)*k,toX:point.x,toY:point.y});
  }
  const gate={id:key.slice("flow_work_group:".length),changes,path,route};
  p.routeGates.push(gate);
  if (source) return;
  const axis=x===a.x ? "x" : "y";
  gate.side=x===a.x ? (y===rect.top ? "top" : "bottom") : (x===rect.left ? "left" : "right");
  gate.offset=a[axis];
  if (i>1 && changes.length>1) gate.elbow={axis,a,run:pts[i-1][axis]-a[axis]};
}

// The clipped elbow can otherwise land directly beside a straight arrival.
// Move only along its existing outer leg, keeping the straight road and the
// 9px arrowhead intact. Resolve this once per level, never on a pan frame.
function spaceFlowMapGates(gates,rects) {
  const lanes=new Map();
  for (const gate of gates) if (gate.side) {
    const key=gate.side+":"+gate.id;
    if (!lanes.has(key)) lanes.set(key,[]);
    lanes.get(key).push(gate);
  }
  for (const lane of lanes.values()) {
    lane.sort((a,b)=>a.offset-b.offset);
    for (const [i,gate] of lane.entries()) {
      if (!gate.elbow) continue;
      const {axis,a,run}=gate.elbow, sign=Math.sign(run);
      const near=lane[i-sign], far=lane[i+sign];
      if (!sign || !near) continue;
      const r=rects.get(boardNodeKey("flow_work_group",gate.id));
      const limit=axis==="x" ? (sign>0 ? r.right : r.left) : (sign>0 ? r.bottom : r.top);
      const shift=Math.min(80-Math.abs(gate.offset-near.offset),Math.abs(run)-16,
        Math.abs(gate.offset-limit)-16,far ? Math.abs(gate.offset-far.offset)/2 : Infinity);
      if (shift<=0) continue;
      gate.changes.push({point:a,fromX:a.x,fromY:a.y,toX:a.x,toY:a.y});
      for (const change of gate.changes) change[axis==="x"?"fromX":"fromY"]+=sign*shift;
    }
  }
}

function paintFlowMapGate(gate,t) {
  if (gate.t===t) return;
  gate.t=t;
  for (const c of gate.changes) {
    c.point.x=c.fromX+(c.toX-c.fromX)*t;
    c.point.y=c.fromY+(c.toY-c.fromY)*t;
  }
  const {points,direction}=gate.route, last=points.at(-1), prior=points.at(-2);
  const dx=last.x-prior.x,dy=last.y-prior.y,length=Math.hypot(dx,dy)||1;
  direction.x=dx/length; direction.y=dy/length;
  gate.path.setAttribute("d",points.map((p,i)=>(i?"L ":"M ")+p.x+" "+p.y).join(" "));
}

function drawInvestigationEdges() {
  const svg = el["investigation-edges"];
  svg.setAttribute("width", String(el["investigation-canvas"].clientWidth || 1800));
  svg.setAttribute("height", String(el["investigation-canvas"].clientHeight || 1000));
  const presentation = state.flowPresentation ?? buildFlowPresentation();
  const map=presentation.detail==="map";
  if (map) svg.style.setProperty("--flow-map-zoom", String(state.investigationZoom));
  const rects = new Map();
  const itemElements = new Map();
  for (const card of el["investigation-nodes"].children) {
    if (card.inert) continue;
    const rect = investigationEdgeRect(card);
    if (!rect) continue;
    rects.set(boardNodeKey(card.dataset.entityType, card.dataset.entityId), rect);
    for (const item of card.querySelectorAll("[data-investigation-item-id]")) {
      itemElements.set(item.dataset.investigationItemId, item);
    }
  }
  const canvasRect = el["investigation-canvas"].getBoundingClientRect();
  for (const shell of el["investigation-groups"].children) {
    if (shell.inert || (!shell.classList.contains("collapsed") && !shell.classList.contains("flow-overview-group"))) continue;
    const head = shell.querySelector(".investigation-group-head");
    if (!head) continue;
    // Folded districts paint their whole saved-width strip, not just the
    // invisible legacy title. Start and end on that strip's actual border.
    const zone = map && presentation.mapBounds?.get(shell.dataset.flowWorkGroupId);
    if (zone) {
      const {left,top,right,bottom}=zone;
      rects.set(boardNodeKey("flow_work_group",shell.dataset.flowWorkGroupId),
        {...zone,width:right-left,height:bottom-top,centerX:(left+right)/2,centerY:(top+bottom)/2});
      continue;
    }
    const target=map && shell.classList.contains("collapsed") ? shell : head;
    const bounds = target.getBoundingClientRect();
    const zoom = state.investigationZoom;
    const left = (bounds.left - canvasRect.left) / zoom, top = (bounds.top - canvasRect.top) / zoom;
    const width = target.offsetWidth, height = target.offsetHeight;
    rects.set(boardNodeKey("flow_work_group", shell.dataset.flowWorkGroupId),
      { left, top, right: left + width, bottom: top + height, width, height,
        centerX: left + width / 2, centerY: top + height / 2 });
  }
  const nodes=flowEdgeBatch(presentation,rects,itemElements,false,state.investigationZoom).next().value;
  svg.replaceChildren(...nodes);
  if (map) beginFlowMapScale(presentation,nodes);
  applyFlowTrace();
  scheduleFlowMapLabels(true);
}

// Both paths use the same directed routing. Prepared steps build detached
// nodes in bounded batches; a partial iterator is never drawn or clickable.
function* flowEdgeBatch(presentation,rects,itemElements,paced,routeZoom) {
  const map=presentation.detail==="map";
  const children=[investigationArrowDefs(map)];
  let deadline=paced ? performance.now()+3 : Infinity;
  const allRects = [...rects.values()];
  // Share one padded scene per map render instead of copying every obstacle
  // for every edge (720 x 360 cards created ~258k padded objects).
  const paddedMapRects = map ? allRects.map(rect => ({
    owner: rect, left: rect.left - 12, right: rect.right + 12,
    top: rect.top - 12, bottom: rect.bottom + 12,
  })) : null;
  const bundleDirections = new Set(presentation.edges.filter(edge => edge.aggregate).map(edge => JSON.stringify([edge.from, edge.to])));
  const mapRoutes=new Map();
  const ports=map ? flowMapArrivalPorts(presentation.edges,rects) : null;
  const plan=map ? flowMapWirePlan(presentation,routeZoom) : null;
  const exits=new Set();
  if (map) {
    presentation.mapRoutes=[];
    presentation.routeGates=[];
    for (const edge of presentation.edges) {
      const from=rects.get(edge.from), to=rects.get(edge.to);
      if (from && to && presentation.members.has(edge.from))
        exits.add(investigationEdgeAnchor(from,to).side+":"+edge.from);
    }
  }
  for (const [edgeIndex, edge] of presentation.edges.entries()) {
    if (paced && edgeIndex>0 && (edgeIndex&7)===0 && performance.now()>=deadline) {
      yield;
      deadline=performance.now()+3;
    }
    if (!rects.has(edge.from) || !rects.has(edge.to)) continue;
    // A truly mixed bundle has no single child endpoint. Do not pick
    // an arbitrary first member or change which relationships it opens.
    const pair=plan?.byLink.get(edge.links[0]?.id);
    const stable=pair && edge.links.every(link=>plan.byLink.get(link.id)===pair);
    const wire=stable ? pair : edge, geometry=stable ? plan.rects : rects;
    const from=geometry.get(wire.from), to=geometry.get(wire.to);
    if (!from || !to) continue;
    if (!edge.aggregate && !state.investigationGraphNodes.length) {
      const line = svgNode("line");
      line.setAttribute("x1", String(from.centerX));
      line.setAttribute("y1", String(from.centerY));
      line.setAttribute("x2", String(to.centerX));
      line.setAttribute("y2", String(to.centerY));
      line.setAttribute("class", "investigation-edge-line");
      line.dataset.flowEdgeIndex = String(edgeIndex);
      children.push(line);
      continue;
    }
    const item = !edge.aggregate && itemElements.get(edge.itemId);
    const itemY = item && !map ? from.top + item.offsetTop + item.offsetHeight / 2 : null;
    const start = investigationEdgeAnchor(from, to, itemY);
    const lanes=stable ? plan.ports : ports, lane=lanes?.get(wire);
    const end=lane ? {...lane} : investigationEdgeAnchor(to,from);
    const reverseKey=JSON.stringify([wire.to,wire.from]);
    const reverse=edge.aggregate && (stable ? plan.pairs : bundleDirections).has(reverseKey);
    // A card may receive a relation on the same side from which another
    // relationship leaves it. Give that approach a separate, bounded port.
    if (map && presentation.members.has(wire.to) && (stable ? plan.exits : exits).has(end.side+":"+wire.to) && !reverse) {
      if (end.side==="top" || end.side==="bottom") end.x+=(from.centerX<to.centerX ? -.24 : .24)*to.width;
      else end.y+=(from.centerY<to.centerY ? -.24 : .24)*to.height;
    }
    if (map && edge.aggregate && !reverse) {
      if (wire.from.startsWith("flow_work_group:") && !wire.to.startsWith("flow_work_group:"))
        alignFlowMapPort(start,from,to);
      if (wire.to.startsWith("flow_work_group:") && !wire.from.startsWith("flow_work_group:") && !lane)
        alignFlowMapPort(end,to,from);
    }
    if (reverse) {
      // The old 14-world-unit split shrinks to 2.3px at mobile fit. Keep
      // opposing arrowheads distinguishable in the projected map scene.
      const halfLane=map ? Math.max(7,6/(plan?.zoom ?? routeZoom)) : 7;
      const separate = (anchor, rect) => {
        if (anchor.side === "left" || anchor.side === "right")
          anchor.y = clamp(anchor.y + (from.centerX <= to.centerX ? -halfLane : halfLane), rect.top + 4, rect.bottom - 4);
        else anchor.x = clamp(anchor.x + (from.centerY <= to.centerY ? -halfLane : halfLane), rect.left + 4, rect.right - 4);
      };
      separate(start, from); separate(end, to);
    }
    const obstacles = stable ? plan.obstacles : map ? paddedMapRects : allRects.filter(rect => rect !== from && rect !== to).map(rect => ({
      ...rect, left: rect.left - 12, right: rect.right + 12, top: rect.top - 12, bottom: rect.bottom + 12,
    }));
    const reciprocal=map && reverse;
    const points = map ? routeFlowMapEdge(start,end,obstacles,reciprocal?mapRoutes.get(reverseKey):undefined,from,to) : routeInvestigationEdge(start, end, obstacles, allRects);
    if(reciprocal) mapRoutes.set(JSON.stringify([wire.from,wire.to]),points.slice());
    const path = svgNode("path");
    // Standalone map points replace the painted card rectangle. Extend its
    // existing route to the pin, never leave an arrow floating in empty space.
    const pin = key => !key.startsWith("flow_work_group:") && !presentation.members.has(key);
    const pinEnd=map && pin(edge.to);
    if (map && pin(edge.from)) points.unshift({x:from.centerX,y:from.centerY});
    if (pinEnd) points.push({x:to.centerX,y:to.centerY});
    path.setAttribute("d", investigationEdgePath(points));
    path.setAttribute("class", "investigation-edge-line investigation-flow-line" + (edge.aggregate ? " flow-aggregate-edge" : ""));
    path.setAttribute("marker-end", "url(#investigation-flow-arrow)");
    if(presentation.detail==="map") {
      path.setAttribute("marker-end",pinEnd ? "url(#flow-pin-arrow)" : "url(#flow-map-arrow)");
      // The parent is a CSS-transformed HTML canvas, not an SVG viewBox.
      // vector-effect alone leaves a 2px route hair-thin at 16% zoom.
      const width=Math.min(7,1.85+Math.log2(edge.links.length));
      path.style.strokeWidth="calc("+width+"px / var(--flow-map-zoom,1))";
      const rendered=points.map(p=>({x:Math.round(p.x),y:Math.round(p.y)}));
      const last=rendered.at(-1), prior=rendered.at(-2) ?? last;
      const dx=last.x-prior.x,dy=last.y-prior.y, length=Math.hypot(dx,dy)||1;
      const route={key:"edge:"+edgeIndex,width,points:rendered,pinEnd,direction:{x:dx/length,y:dy/length}};
      presentation.mapRoutes.push(route);
      if (wire.from!==edge.from) addFlowMapGate(presentation,route,path,edge.from,rects.get(edge.from),true);
      if (wire.to!==edge.to) addFlowMapGate(presentation,route,path,edge.to,rects.get(edge.to),false);
    }
    path.dataset.flowFrom = edge.from;
    path.dataset.flowTo = edge.to;
    path.dataset.flowEdgeIndex = String(edgeIndex);
    if (map) edge.readerPath = path;
    children.push(path);
    if (edge.aggregate) {
      path.dataset.count = String(edge.links.length);
      const kinds = flowBundleKinds(edge);
      path.dataset.kinds = kinds;
      if(presentation.detail!=="map") path.style.strokeWidth = String(Math.min(9, 2.6 + Math.log2(edge.links.length)));
      path.setAttribute("role", "button");
      path.setAttribute("tabindex", "0");
      path.setAttribute("aria-label", flowEntityTitle(edge.from) + " to " + flowEntityTitle(edge.to) + " · " + kinds);
      const inspect = event => { event.stopPropagation(); inspectFlowBundle(edge); };
      path.addEventListener("click", inspect);
      path.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); inspect(event); }
      });
      if(presentation.detail==="map") {
        const title=svgNode("title");
        title.textContent=flowEntityTitle(edge.from)+" → "+flowEntityTitle(edge.to)+" · "+kinds;
        path.append(title);
        if(edge.links.length===1) continue;
      }
      const label = svgNode("text");
      label.setAttribute("class", "flow-aggregate-label");
      label.dataset.flowEdgeIndex = String(edgeIndex);
      if (map) edge.readerLabel = label;
      let longest = [start, end], length = -1;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        const size = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        if (size > length) { length = size; longest = [a, b]; }
      }
      label.setAttribute("x", String((longest[0].x + longest[1].x) / 2));
      const reverse = bundleDirections.has(JSON.stringify([edge.to, edge.from]));
      const reverseDirection = from.centerX === to.centerX ? from.centerY > to.centerY : from.centerX > to.centerX;
      const labelOffset = reverse && presentation.detail !== "full" ? (reverseDirection ? 30 : -8) : -5;
      label.setAttribute("y", String((longest[0].y + longest[1].y) / 2 + (map?0:labelOffset)));
      if(map) {
        const [a,b]=longest;
        const horizontal=a.y===b.y;
        const arrow=horizontal?(b.x>=a.x?"→":"←"):(b.y>=a.y?"↓":"↑");
        label.dataset.segmentAxis=horizontal?"x":"y";
        label.dataset.segmentLength=String(length);
        label.dataset.reciprocal=String(reciprocal);
        label.dataset.flowTooltip=flowEntityTitle(edge.from)+" → "+flowEntityTitle(edge.to)+" · "+kinds;
        label.textContent=arrow+" "+edge.links.length;
      } else label.textContent = "→ " + edge.links.length + (presentation.detail === "full" ? "" : " · " + kinds);
      label.addEventListener("click", inspect);
      children.push(label);
    }
  }
  if (map && presentation.routeGates.length>1) spaceFlowMapGates(presentation.routeGates,rects);
  return children;
}

async function persistInvestigationPosition(entityType, entityId, position) {
  if (!state.projectId) return null;
  try {
    const { position: saved } = await api(
      `/projects/${encodeURIComponent(state.projectId)}/investigation/positions/${entityType}/${encodeURIComponent(entityId)}`,
      { method: "PUT", actor: true, body: position },
    );
    state.boardPositions.set(boardNodeKey(entityType, entityId), saved);
    return saved;
  } catch (error) {
    fail(error);
    await loadBoard();
    return null;
  }
}

function clearInvestigationBoard() {
  cancelFlowInput();
  state.flowRenderGeneration++;
  resetFlowReader();
  clearFlowLodAnimations();
  clearFlowMapLabels();
  el["investigation-board"].classList.remove("flow-drilling");
  state.selectedInvestigationNodeId = null;
  state.flowTraceCardKey = null;
  state.flowPresentation = null;
  state.displayPositions.clear();
  el["investigation-groups"].replaceChildren();
  el["investigation-nodes"].replaceChildren();
  el["investigation-edges"].replaceChildren();
  renderFlowMiniMap();
  renderInvestigationInspector();
}

function boardNodeKey(entityType, entityId) {
  return `${entityType}:${entityId}`;
}

function svgNode(tag) {
  return document.createElementNS("http://www.w3.org/2000/svg", tag);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function taskStatusIcon(status) {
  const glyph = {
    inbox: "↓",
    planned: "◇",
    ready: "▶",
    in_progress: "↻",
    blocked: "!",
    review: "⌕",
    done: "✓",
  }[status] || "?";
  const icon = node("span", `task-status-icon task-status-icon-${status}`, glyph);
  const label = labelForStatus(status);
  icon.title = label;
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", label);
  return icon;
}

function renderTaskCard(task) {
  const card = node("article", "task-card");
  card.tabIndex = 0;
  card.draggable = true;
  card.dataset.taskId = task.id;
  const title = node("h3", "task-title", task.title);
  card.append(title);
  if (task.status === "done" && !state.seenDoneTaskIds.has(task.id)) {
    card.classList.add("task-card-unseen-done");
    card.append(node("span", "task-new-done", "New"));
  }
  card.append(taskStatusIcon(task.status));
  card.addEventListener("click", () => void openTask(task.id));
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openTask(task.id);
    }
  });
  card.addEventListener("dragstart", (event) => {
    event.dataTransfer?.setData("text/questboard-task", task.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    card.classList.add("dragging");
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));
  return card;
}


async function moveTask(taskId, status) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task || task.status === status) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      body: { status },
      actor: true,
    });
    await loadBoard();
    toast(`Moved to ${labelForStatus(status)}`);
  } catch (error) {
    fail(error);
  }
}

let taskDrawerReadGeneration = 0;
async function openTask(taskId) {
  const generation = ++taskDrawerReadGeneration;
  const projectId = state.projectId;
  const isCurrent = () => generation === taskDrawerReadGeneration
    && state.selectedTaskId === taskId && state.projectId === projectId;
  const previousTaskId = state.selectedTaskId;
  const drawerOwner = state.agentFocusApplying
    ? "agent"
    : (state.taskDrawerOwner === "agent" && previousTaskId === taskId ? "agent" : "user");
  state.selectedTaskId = taskId;
  try {
    const [{ task }, { claim }, { activities }, { artifacts }, { relations }, { codeScopeBindings }] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/claim`),
      api(`/tasks/${encodeURIComponent(taskId)}/activity`),
      api(`/tasks/${encodeURIComponent(taskId)}/artifacts`),
      api(`/tasks/${encodeURIComponent(taskId)}/relations`),
      api(`/projects/${encodeURIComponent(state.projectId)}/code-scope-bindings`),
    ]);
    if (!isCurrent()) return;
    state.claims.set(taskId, claim);
    state.activities = activities;
    state.artifacts = artifacts;
    state.relations = relations;
    renderDrawer(task, claim, artifacts, relations, codeScopeBindings || []);
    state.taskDrawerOwner = drawerOwner;
    el["task-drawer"].classList.add("open");
    el["task-drawer"].setAttribute("aria-hidden", "false");
    el["drawer-scrim"].classList.remove("hidden");
    renderBoard();
  } catch (error) {
    if (isCurrent()) fail(error);
  }
}

function renderDrawer(task, claim, artifacts, relations, codeScopeBindings = []) {
  el["drawer-status"].textContent = `${labelForStatus(task.status)} · ${task.priority}`;
  el["drawer-title"].textContent = task.title;
  const body = document.createDocumentFragment();

  const continuitySection = node("section", "detail-section continuity-section");
  continuitySection.append(node("h3", "section-title continuity-title", "Current"));
  const continuityGrid = node("div", "continuity-grid");
  const currentItem = (label, value, className = "") => {
    const item = node("div", `continuity-item ${className}`.trim());
    item.append(node("span", "continuity-label", label), node("p", "continuity-value", value));
    return item;
  };
  continuityGrid.append(
    currentItem("Goal", task.goal, "continuity-goal"),
    currentItem("Now", task.now, "continuity-now"),
    currentItem("Next", task.next, "continuity-next"),
  );
  if (task.blocked) continuityGrid.append(currentItem("Blocked", task.blocked, "continuity-blocked"));
  if (task.guardrail) continuityGrid.append(currentItem("Guardrail", task.guardrail, "continuity-guardrail"));
  continuitySection.append(continuityGrid);

  const checkpointDetails = document.createElement("details");
  checkpointDetails.className = "checkpoint-details";
  checkpointDetails.append(node("summary", "checkpoint-details-summary", "Checkpoint"));
  const checkpointForm = node("form", "checkpoint-form");
  const checkpointField = (label, value, placeholder) => {
    const wrapper = node("label", "checkpoint-field");
    wrapper.append(node("span", "checkpoint-label", label));
    const input = document.createElement("textarea");
    input.rows = 2;
    input.value = value ?? "";
    input.placeholder = placeholder;
    wrapper.append(input);
    return { wrapper, input };
  };
  const nowField = checkpointField("Now", task.now, "What is true right now?");
  const nextField = checkpointField("Next", task.next, "What should the next session do?");
  nowField.input.required = true;
  nextField.input.required = true;
  checkpointForm.append(nowField.wrapper, nextField.wrapper);

  let blockedField = null;
  let clearBlocked = null;
  if (task.status === "blocked") {
    blockedField = checkpointField("Blocked (optional)", task.blocked ?? "", "Describe the current blocker");
    checkpointForm.append(blockedField.wrapper);
    if (task.blocked) {
      const clearLabel = node("label", "checkpoint-clear");
      clearBlocked = document.createElement("input");
      clearBlocked.type = "checkbox";
      clearLabel.append(clearBlocked, text(" Clear existing blocker detail"));
      checkpointForm.append(clearLabel);
    }
  }

  const guardrailField = checkpointField("Guardrail (optional)", task.guardrail ?? "", "Constraint worth carrying forward");
  checkpointForm.append(guardrailField.wrapper);
  let clearGuardrail = null;
  if (task.guardrail) {
    const clearLabel = node("label", "checkpoint-clear");
    clearGuardrail = document.createElement("input");
    clearGuardrail.type = "checkbox";
    clearLabel.append(clearGuardrail, text(" Clear existing guardrail"));
    checkpointForm.append(clearLabel);
  }

  const noteField = checkpointField("Checkpoint note (optional)", "", "Only a meaningful decision, verification, blocker change, or handoff");
  checkpointForm.append(noteField.wrapper);
  const checkpointButton = node("button", "button primary full", "Save checkpoint");
  checkpointButton.type = "submit";
  checkpointForm.append(checkpointButton);
  checkpointForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const payload = {
      now: nowField.input.value.trim(),
      next: nextField.input.value.trim(),
    };
    if (blockedField) {
      const blockedValue = blockedField.input.value.trim();
      if (clearBlocked?.checked) payload.blocked = null;
      else if (blockedValue && blockedValue !== (task.blocked ?? "")) payload.blocked = blockedValue;
    }
    const guardrailValue = guardrailField.input.value.trim();
    if (clearGuardrail?.checked) payload.guardrail = null;
    else if (guardrailValue && guardrailValue !== (task.guardrail ?? "")) payload.guardrail = guardrailValue;
    const checkpointNote = noteField.input.value.trim();
    if (checkpointNote) payload.activity = { type: "note_added", summary: checkpointNote };
    void saveCheckpoint(task.id, payload);
  });
  checkpointDetails.append(checkpointForm);
  continuitySection.append(checkpointDetails);
  continuitySection.append(renderTaskCodeScopeSection(task, codeScopeBindings));

  const summary = node("section", "detail-section");
  summary.append(node("p", "detail-description", task.description || "No description yet."));
  const tagRow = node("div", "tag-row");
  task.tags.forEach((tag) => tagRow.append(node("span", "tag", `#${tag}`)));
  summary.append(tagRow);
  const edit = node("button", "button ghost full", "Edit task");
  edit.type = "button";
  edit.addEventListener("click", () => openTaskDialog(task));
  summary.append(edit);

  const claimSection = node("section", "detail-section");
  claimSection.append(node("h3", "section-title", "Claim"));
  if (claim) {
    claimSection.append(node("div", "claim-card", `Claimed by ${claim.agentId}`));
    const release = node("button", "button danger full", "Release claim");
    release.type = "button";
    release.disabled = claim.agentId !== state.actor.id;
    release.title = release.disabled ? `Only ${claim.agentId} can release this claim` : "";
    release.addEventListener("click", () => void mutateClaim(task.id, "release"));
    claimSection.append(release);
  } else {
    claimSection.append(node("div", "claim-card free", "Unclaimed · available"));
    const claimButton = node("button", "button primary full", "Claim as current actor");
    claimButton.type = "button";
    claimButton.addEventListener("click", () => void mutateClaim(task.id, "claim"));
    claimSection.append(claimButton);
  }

  const evidenceSection = node("section", "detail-section");
  evidenceSection.append(node("h3", "section-title", "Evidence"));
  const artifactList = node("div", "evidence-list");
  artifacts.forEach((artifact) => {
    const card = node("div", "evidence-card");
    const head = node("div", "evidence-head");
    head.append(
      node("span", "evidence-type", artifact.type),
      node("strong", "evidence-title", artifact.title),
    );
    const locator = artifactLocatorNode(artifact.locator);
    if (artifact.description) {
      card.append(head, locator, node("p", "evidence-description", artifact.description));
    } else {
      card.append(head, locator);
    }
    card.append(node("span", "evidence-id", `artifact:${artifact.id}`));
    artifactList.append(card);
  });
  if (artifacts.length === 0) artifactList.append(node("div", "muted", "No evidence attached yet."));
  evidenceSection.append(artifactList);

  const artifactForm = node("form", "evidence-form");
  const artifactGrid = node("div", "evidence-form-grid");
  const artifactType = document.createElement("select");
  artifactType.replaceChildren(...ARTIFACT_TYPES.map((value) => option(value, capitalize(value))));
  const artifactTitle = document.createElement("input");
  artifactTitle.placeholder = "Evidence title";
  artifactTitle.required = true;
  const artifactLocator = document.createElement("input");
  artifactLocator.placeholder = "Path, URL, commit, operation ref…";
  artifactLocator.required = true;
  const artifactDescription = document.createElement("textarea");
  artifactDescription.rows = 2;
  artifactDescription.placeholder = "Optional context";
  artifactGrid.append(artifactType, artifactTitle, artifactLocator, artifactDescription);
  const artifactButton = node("button", "button compact", "Attach evidence");
  artifactButton.type = "submit";
  artifactForm.append(artifactGrid, artifactButton);
  artifactForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void addArtifact(task.id, {
      type: artifactType.value,
      title: artifactTitle.value,
      locator: artifactLocator.value,
      description: artifactDescription.value,
    });
  });
  evidenceSection.append(artifactForm);

  const relationBlock = node("div", "relation-block");
  relationBlock.append(node("h4", "subsection-title", "Relations"));
  const relationList = node("div", "relation-list");
  relations.forEach((relation) => {
    const item = node("div", "relation-item");
    item.append(
      node("span", "relation-kind", relation.kind),
      node("span", "relation-route", `${relation.fromType}:${shortId(relation.fromId)} → ${relation.toType}:${shortId(relation.toId)}`),
    );
    if (relation.label) item.append(node("span", "relation-label", relation.label));
    relationList.append(item);
  });
  if (relations.length === 0) relationList.append(node("div", "muted", "No relations yet."));
  relationBlock.append(relationList);

  const relationForm = node("form", "relation-form");
  const targetType = document.createElement("select");
  targetType.append(option("task", "Task"), option("artifact", "Artifact"));
  const targetId = document.createElement("input");
  targetId.placeholder = "Target ID";
  targetId.required = true;
  const kind = document.createElement("input");
  kind.placeholder = "Relation kind";
  kind.value = "related";
  kind.required = true;
  const label = document.createElement("input");
  label.placeholder = "Optional label";
  const relationButton = node("button", "button compact", "Add relation");
  relationButton.type = "submit";
  relationForm.append(targetType, targetId, kind, label, relationButton);
  relationForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void addRelation(task.id, {
      toType: targetType.value,
      toId: targetId.value,
      kind: kind.value,
      label: label.value,
    });
  });
  relationBlock.append(relationForm);
  evidenceSection.append(relationBlock);

  const activitySection = node("section", "detail-section");
  activitySection.append(node("h3", "section-title", "Activity"));
  const activityList = node("div", "activity-list");
  [...state.activities].reverse().forEach((activity) => {
    const item = node("div", "activity-item");
    const marker = node("span", `activity-marker activity-${activity.type}`);
    const copy = node("div", "activity-copy");
    copy.append(
      node("strong", "activity-summary", activity.summary),
      node("span", "activity-meta", `${shortActor(activity.actorId)} · ${formatTime(activity.createdAt)}`),
    );
    item.append(marker, copy);
    activityList.append(item);
  });
  if (state.activities.length === 0) activityList.append(node("div", "muted", "No activity yet."));
  activitySection.append(activityList);

  const noteForm = node("form", "note-form");
  const note = document.createElement("textarea");
  note.rows = 2;
  note.placeholder = "Add a note to the quest log…";
  note.required = true;
  const noteButton = node("button", "button compact", "Add note");
  noteButton.type = "submit";
  noteForm.append(note, noteButton);
  noteForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void addNote(task.id, note.value);
  });
  activitySection.append(noteForm);

  const details = document.createElement("details");
  details.className = "drawer-details";
  details.append(node("summary", "drawer-details-summary", "Details & tools"));
  const detailsContent = node("div", "drawer-details-content");
  detailsContent.append(summary, claimSection, evidenceSection, activitySection);
  details.append(detailsContent);
  body.append(continuitySection, renderFlowWorkGroupMembershipSection("task", task.id), renderWorkGroupSection(task), details);
  el["drawer-body"].replaceChildren(body);
}

function renderTaskCodeScopeSection(task, bindings) {
  const section = node("section", "task-code-scope-section");
  const head = node("div", "task-code-scope-head");
  head.append(node("h3", "section-title", "Code scopes"));
  const attach = node("button", "button ghost compact", "+ Attach");
  attach.type = "button";
  attach.addEventListener("click", () => void attachTaskCodeScope(task));
  head.append(attach);
  section.append(head);
  const descendantIds = new Set(descendantTaskIds(task.id));
  const directBindings = bindings.filter((binding) => binding.taskId === task.id);
  const descendantBindings = isGroupTask(task.id)
    ? bindings.filter((binding) => descendantIds.has(binding.taskId))
    : [];
  const visibleBindings = [...directBindings, ...descendantBindings];
  if (isGroupTask(task.id)) {
    const uniqueScopeCount = new Set(visibleBindings.map((binding) => binding.codeNodeId)).size;
    section.append(node(
      "div",
      "task-code-scope-summary",
      `${uniqueScopeCount} CodeScope${uniqueScopeCount === 1 ? "" : "s"} across this Work Group and ${descendantBindings.length} descendant binding${descendantBindings.length === 1 ? "" : "s"}.`,
    ));
  }
  const list = node("div", "task-code-scope-list");
  visibleBindings.forEach((binding) => {
    const inherited = binding.taskId !== task.id;
    const ownerTask = inherited ? taskById(binding.taskId) : task;
    const row = node("div", `task-code-scope-row ${binding.state}`);
    const copy = node("div", "task-code-scope-copy");
    copy.append(
      node("strong", "task-code-scope-name", binding.codeNode?.name || binding.codeCanonicalIdentity),
      node("span", "task-code-scope-meta", `${inherited ? `${ownerTask?.title || "Descendant Task"} · ` : ""}${binding.kind.replaceAll("_", " ")} · ${binding.state}`),
    );
    const actions = node("div", "task-code-scope-actions");
    const openCode = node("button", "button ghost compact", "Open Code");
    openCode.type = "button";
    openCode.disabled = binding.state !== "active";
    openCode.addEventListener("click", () => void jumpToCodeScope(binding.codeNodeId));
    const relink = node("button", "button ghost compact", "Relink");
    relink.type = "button";
    relink.classList.toggle("hidden", binding.state !== "relinkable" || inherited);
    relink.addEventListener("click", () => void relinkTaskCodeScope(task.id, binding));
    const action = node("button", "button ghost compact", inherited ? "Open Task" : "Detach");
    action.type = "button";
    action.addEventListener("click", () => {
      if (inherited) void openTask(binding.taskId);
      else void detachTaskCodeScope(task.id, binding);
    });
    actions.append(openCode, relink, action);
    row.append(copy, actions);
    list.append(row);
  });
  if (!visibleBindings.length) list.append(node("div", "muted", "No CodeScope attached. This Task remains valid without one."));
  section.append(list);
  return section;
}

async function attachTaskCodeScope(task) {
  if (!state.projectId) return;
  const codeNodeId = window.prompt("Exact Code node ID to attach");
  if (!codeNodeId?.trim()) return;
  const kind = window.prompt("Binding kind: targets, implemented_in, affects, investigates", "targets")?.trim() || "targets";
  try {
    await api(`/projects/${encodeURIComponent(state.projectId)}/code-scope-bindings`, {
      method: "POST",
      actor: true,
      body: { taskId: task.id, codeNodeId: codeNodeId.trim(), kind },
    });
    if (state.viewMode === "code-map") await loadCodeMap();
    await openTask(task.id);
    toast("CodeScope attached");
  } catch (error) {
    fail(error);
  }
}

async function detachTaskCodeScope(taskId, binding) {
  try {
    await api(`/code-scope-bindings/${encodeURIComponent(binding.id)}?expectedRevision=${binding.revision}`, {
      method: "DELETE",
      actor: true,
    });
    if (state.viewMode === "code-map") await loadCodeMap();
    await openTask(taskId);
    toast("CodeScope detached");
  } catch (error) {
    fail(error);
  }
}

async function relinkTaskCodeScope(taskId, binding) {
  try {
    await api(`/code-scope-bindings/${encodeURIComponent(binding.id)}/relink`, {
      method: "POST",
      actor: true,
      body: { expectedRevision: binding.revision },
    });
    if (state.viewMode === "code-map") await loadCodeMap();
    await openTask(taskId);
    toast("CodeScope relinked");
  } catch (error) {
    fail(error);
  }
}

function hierarchyRelationForChild(taskId) {
  for (const relation of state.projectRelations) {
    if (relation.fromType !== "task" || relation.toType !== "task") continue;
    if (relation.kind === "contains" && relation.toId === taskId) {
      return { relation, parentTaskId: relation.fromId };
    }
    if ((relation.kind === "part-of" || relation.kind === "part_of") && relation.fromId === taskId) {
      return { relation, parentTaskId: relation.toId };
    }
  }
  return null;
}

function groupParentCandidates(taskId) {
  const excluded = new Set([taskId, ...descendantTaskIds(taskId)]);
  return state.tasks
    .filter((task) => !excluded.has(task.id))
    .sort((left, right) => {
      const groupDelta = Number(isGroupTask(right.id)) - Number(isGroupTask(left.id));
      return groupDelta || left.title.localeCompare(right.title);
    });
}

function renderWorkGroupSection(task) {
  const section = node("section", "detail-section work-group-section");
  section.append(node("h3", "section-title", "Task hierarchy"));
  const directChildren = hierarchyChildren(task.id);
  const parentBinding = hierarchyRelationForChild(task.id);

  if (directChildren.length > 0) {
    const groupSummary = node("div", "work-group-current");
    const progress = state.taskHierarchy?.progressByTask?.[task.id];
    const copy = progress?.total
      ? `${directChildren.length} direct · ${progress.done}/${progress.total} done`
      : `${directChildren.length} direct task${directChildren.length === 1 ? "" : "s"}`;
    groupSummary.append(node("span", "work-group-label", "This task is a group"), node("strong", "work-group-name", copy));
    const open = node("button", "button ghost compact", "Open group");
    open.type = "button";
    open.addEventListener("click", () => void openTask(task.id));
    groupSummary.append(open);
    section.append(groupSummary);
  }

  if (parentBinding) {
    const parent = taskById(parentBinding.parentTaskId);
    const parentRow = node("div", "work-group-current");
    parentRow.append(
      node("span", "work-group-label", "In group"),
      node("strong", "work-group-name", parent?.title ?? shortId(parentBinding.parentTaskId)),
    );
    const actions = node("div", "work-group-actions");
    const openParent = node("button", "button ghost compact", "Open");
    openParent.type = "button";
    openParent.addEventListener("click", () => void openTask(parentBinding.parentTaskId));
    const remove = node("button", "button ghost compact", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => void removeTaskFromGroup(task.id, parentBinding.relation.id));
    actions.append(openParent, remove);
    parentRow.append(actions);
    section.append(parentRow);
    return section;
  }

  const candidates = groupParentCandidates(task.id);
  if (candidates.length > 0) {
    const addForm = node("form", "work-group-form");
    const select = document.createElement("select");
    select.required = true;
    select.append(option("", "Choose parent group…"));
    candidates.forEach((candidate) => {
      const suffix = isGroupTask(candidate.id) ? " · Group" : "";
      select.append(option(candidate.id, `${candidate.title}${suffix}`));
    });
    const add = node("button", "button compact", "Add to group");
    add.type = "submit";
    addForm.append(select, add);
    addForm.addEventListener("submit", (event) => {
      event.preventDefault();
      if (select.value) void addTaskToGroup(task.id, select.value);
    });
    section.append(addForm);
  }

  const createForm = node("form", "work-group-form create-group-form");
  const title = document.createElement("input");
  title.placeholder = "New group title";
  title.required = true;
  const create = node("button", "button compact", "Create group");
  create.type = "submit";
  createForm.append(title, create);
  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void createGroupAroundTask(task.id, title.value);
  });
  section.append(createForm);
  return section;
}

function artifactLocatorNode(locator) {
  try {
    const parsed = new URL(locator);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const link = node("a", "evidence-locator", locator);
      link.href = parsed.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      return link;
    }
  } catch {
    // Non-URL locators such as paths, commits, and operation refs stay plain text.
  }
  return node("span", "evidence-locator", locator);
}

function shortId(value) {
  if (!value) return "?";
  return value.length > 10 ? `${value.slice(0, 8)}…` : value;
}

async function mutateClaim(taskId, action) {
  try {
    const activeClaim = state.claims.get(taskId);
    const body = action === "release" && activeClaim?.id
      ? { claimId: activeClaim.id }
      : undefined;
    await api(`/tasks/${encodeURIComponent(taskId)}/${action}`, {
      method: "POST",
      actor: true,
      ...(body ? { body } : {}),
    });
    await loadBoard();
    await openTask(taskId);
    toast(action === "claim" ? "Task claimed" : "Claim released");
  } catch (error) {
    fail(error);
  }
}

async function saveCheckpoint(taskId, payload) {
  try {
    const { resume } = await api(`/tasks/${encodeURIComponent(taskId)}/checkpoint`, {
      method: "POST",
      actor: true,
      body: payload,
    });
    await loadBoard();
    await openTask(taskId);
    const current = state.tasks.find((task) => task.id === taskId);
    const refreshedMatchesResume = Boolean(current
      && current.status === resume.status
      && current.goal === resume.goal
      && current.now === resume.now
      && current.next === resume.next
      && (current.blocked ?? null) === (resume.blocked ?? null)
      && (current.guardrail ?? null) === (resume.guardrail ?? null));
    if (!refreshedMatchesResume) {
      throw new Error("Checkpoint UI did not refresh to the saved Resume Capsule");
    }
    toast("Checkpoint saved");
  } catch (error) {
    fail(error);
  }
}


async function addNote(taskId, summary) {
  const trimmed = summary.trim();
  if (!trimmed) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/activity`, {
      method: "POST",
      actor: true,
      body: { type: "note_added", summary: trimmed },
    });
    await openTask(taskId);
    toast("Note added");
  } catch (error) {
    fail(error);
  }
}

async function addArtifact(taskId, input) {
  const title = input.title.trim();
  const locator = input.locator.trim();
  if (!title || !locator) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/artifacts`, {
      method: "POST",
      actor: true,
      body: {
        type: input.type,
        title,
        locator,
        description: input.description.trim(),
      },
    });
    await loadBoard();
    await openTask(taskId);
    toast("Evidence attached");
  } catch (error) {
    fail(error);
  }
}

async function addRelation(taskId, input) {
  const toId = input.toId.trim();
  const kind = input.kind.trim();
  if (!toId || !kind) return;
  try {
    await api("/relations", {
      method: "POST",
      actor: true,
      body: {
        fromType: "task",
        fromId: taskId,
        toType: input.toType,
        toId,
        kind,
        label: input.label.trim(),
      },
    });
    await loadBoard();
    await openTask(taskId);
    toast("Relation added");
  } catch (error) {
    fail(error);
  }
}

async function addTaskToGroup(taskId, parentTaskId) {
  if (!taskId || !parentTaskId) return;
  try {
    await api("/relations", {
      method: "POST",
      actor: true,
      body: {
        fromType: "task",
        fromId: parentTaskId,
        toType: "task",
        toId: taskId,
        kind: "contains",
        label: "Work group membership",
      },
    });
    await loadBoard();
    await openTask(taskId);
    toast("Added to group");
  } catch (error) {
    fail(error);
  }
}

async function removeTaskFromGroup(taskId, relationId) {
  if (!relationId) return;
  try {
    await api(`/relations/${encodeURIComponent(relationId)}`, { method: "DELETE", actor: true });
    await loadBoard();
    await openTask(taskId);
    toast("Removed from group");
  } catch (error) {
    fail(error);
  }
}

async function createGroupAroundTask(taskId, title) {
  const trimmed = title.trim();
  if (!trimmed || !state.projectId) return;
  try {
    const { task: group } = await api("/tasks", {
      method: "POST",
      actor: true,
      body: {
        projectId: state.projectId,
        title: trimmed,
        goal: trimmed,
        status: "planned",
        priority: "normal",
        tags: ["group"],
      },
    });
    await api("/relations", {
      method: "POST",
      actor: true,
      body: {
        fromType: "task",
        fromId: group.id,
        toType: "task",
        toId: taskId,
        kind: "contains",
        label: "Work group membership",
      },
    });
    await loadBoard();
    await openTask(group.id);
    toast("Group created");
  } catch (error) {
    fail(error);
  }
}

function closeDrawer() {
  ++taskDrawerReadGeneration;
  const selectedTask = state.tasks.find((task) => task.id === state.selectedTaskId);
  if (selectedTask?.status === "done") markDoneTaskSeen(selectedTask.id);
  state.selectedTaskId = null;
  state.taskDrawerOwner = null;
  el["task-drawer"].classList.remove("open");
  el["task-drawer"].setAttribute("aria-hidden", "true");
  el["drawer-scrim"].classList.add("hidden");
  if (selectedTask?.status === "done" && state.viewMode === "quest") renderBoard();
}

function openTaskDialog(task = null) {
  pauseAgentFollow("task-edit");
  if (!state.projectId) {
    toast("Create a project first", true);
    return;
  }
  el["task-dialog-title"].textContent = task ? "Edit task" : "New task";
  el["task-id"].value = task?.id ?? "";
  el["task-title"].value = task?.title ?? "";
  el["task-description"].value = task?.description ?? "";
  el["task-goal"].value = task?.goal ?? "";
  el["task-status"].value = task?.status ?? "inbox";
  el["task-priority"].value = task?.priority ?? "normal";
  el["task-tags"].value = task?.tags?.join(", ") ?? "";
  el["task-more"].open = Boolean(task);
  el["task-dialog"].showModal();
  queueMicrotask(() => el["task-title"].focus());
}

async function saveTask(event) {
  event.preventDefault();
  const taskId = el["task-id"].value;
  const body = {
    title: el["task-title"].value,
    description: el["task-description"].value,
    goal: el["task-goal"].value.trim() || undefined,
    status: el["task-status"].value,
    priority: el["task-priority"].value,
    tags: el["task-tags"].value.split(",").map((tag) => tag.trim()).filter(Boolean),
  };
  try {
    if (taskId) {
      await api(`/tasks/${encodeURIComponent(taskId)}`, {
        method: "PATCH",
        actor: true,
        body,
      });
    } else {
      await api("/tasks", { method: "POST", actor: true, body: { ...body, projectId: state.projectId } });
    }
    el["task-dialog"].close();
    await loadBoard();
    if (taskId && state.selectedTaskId === taskId) await openTask(taskId);
    toast(taskId ? "Task updated" : "Task created");
  } catch (error) {
    fail(error);
  }
}

function openCodeMapScope() {
  const project = state.projects.find((entry) => entry.id === state.projectId);
  if (!project) return;
  pauseAgentFollow("code-scope");
  el["code-map-excluded-paths"].value = (project.codeMapExcludedPaths ?? []).join("\n");
  el["code-map-scope-dialog"].showModal();
}

async function saveCodeMapScope(event) {
  event.preventDefault();
  const projectId = state.projectId;
  if (!projectId) return;
  const codeMapExcludedPaths = el["code-map-excluded-paths"].value
    .split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  try {
    const { project } = await api(`/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH", actor: true, body: { codeMapExcludedPaths },
    });
    if (state.projectId === projectId) {
      const index = state.projects.findIndex(entry => entry.id === projectId);
      if (index !== -1) state.projects[index] = project;
      el["code-map-scope-dialog"].close();
      toast("Index scope saved. Run Index code to apply.");
    }
  } catch (error) { fail(error); }
}

function openProjectDialog() {
  pauseAgentFollow("project-edit");
  el["project-form"].reset();
  el["project-dialog"].showModal();
  queueMicrotask(() => el["project-name"].focus());
}

async function saveProject(event) {
  event.preventDefault();
  try {
    const { project } = await api("/projects", {
      method: "POST",
      actor: true,
      body: {
        name: el["project-name"].value,
        description: el["project-description"].value,
      },
    });
    state.projectId = project.id;
    localStorage.setItem("questboard.projectId", project.id);
    el["project-dialog"].close();
    await loadProjects();
    await loadBoard();
    toast("Project created");
  } catch (error) {
    fail(error);
  }
}

function saveActor() {
  const id = el["actor-id"].value.trim();
  const provider = el["actor-provider"].value.trim();
  if (!id || !provider) {
    toast("Actor ID and provider are required", true);
    return;
  }
  state.actor = { id, provider };
  localStorage.setItem("questboard.actor", JSON.stringify(state.actor));
  renderActor();
  toast("Actor identity saved");
}

function loadActor() {
  try {
    const stored = JSON.parse(localStorage.getItem("questboard.actor") ?? "null");
    if (stored?.id && stored?.provider) return stored;
  } catch {
    // Ignore malformed local preference and restore a neutral human default.
  }
  return { id: "human:local", provider: "human" };
}

function renderActor() {
  el["actor-id"].value = state.actor.id;
  el["actor-provider"].value = state.actor.provider;
}

async function api(path, options = {}) {
  const headers = new Headers({ accept: "application/json" });
  const method = options.method ?? "GET";
  if (options.actor) {
    headers.set("x-questboard-actor-id", state.actor.id);
    headers.set("x-questboard-actor-provider", state.actor.provider);
  }
  if (method !== "GET" && method !== "HEAD") {
    headers.set("x-questboard-request-id", createWebRequestId());
  }
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(path, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message ?? `${response.status} ${response.statusText}`);
    error.payload = payload;
    error.status = response.status;
    throw error;
  }
  return payload;
}

function createWebRequestId() {
  const browserCrypto = globalThis.crypto;
  if (typeof browserCrypto?.randomUUID === "function") {
    return `web:${browserCrypto.randomUUID()}`;
  }

  if (typeof browserCrypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    browserCrypto.getRandomValues(bytes);
    const randomHex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `web:${randomHex}`;
  }

  const timestamp = Date.now().toString(36);
  const randomPart = Math.random().toString(36).slice(2);
  return `web:${timestamp}:${randomPart}`;
}

function showBoardLoading(show) {
  el["board-loading"].classList.toggle("hidden", !show);
  if (show) {
    el["board-error"].classList.add("hidden");
    el["project-empty"].classList.add("hidden");
    el["board-empty"].classList.add("hidden");
    el["quest-board"].classList.add("hidden");
    el["investigation-board"].classList.add("hidden");
    el["code-map-board"].classList.add("hidden");
  }
}

function setBusy(busy) {
  state.busy = busy;
  el["refresh-button"].disabled = busy;
  el["refresh-button"].classList.toggle("spinning", busy);
}

function setConnection(label) {
  el["connection-label"].textContent = label;
}

function fail(error) {
  console.error(error);
  setConnection("Local board · attention needed");
  toast(error instanceof Error ? error.message : String(error), true);
}

let toastTimer;
function toast(message, isError = false) {
  clearTimeout(toastTimer);
  el.toast.textContent = message;
  el.toast.classList.toggle("error", isError);
  el.toast.classList.remove("hidden");
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 3200);
}

function option(value, label) {
  const element = document.createElement("option");
  element.value = value;
  element.textContent = label;
  return element;
}

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function text(value) {
  return document.createTextNode(value);
}

function labelForStatus(status) {
  return STATUSES.find(([value]) => value === status)?.[1] ?? status;
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function shortActor(actorId) {
  const parts = actorId.split(":");
  return parts.at(-1) || actorId;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date);
}