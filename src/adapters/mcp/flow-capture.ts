import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FlowDetail, FlowDisplayConnection } from "./flow-svg-render.js";

const BROWSER_SETTING = "QUESTBOARD_FLOW_BROWSER_EXECUTABLE";
const captureMessages = {
  flow_browser_not_found: "Flow capture requires an installed Chrome or Edge browser; set QUESTBOARD_FLOW_BROWSER_EXECUTABLE on the daemon host",
  flow_browser_config_invalid: "Configured Flow browser executable does not exist or is not an absolute executable path; review QUESTBOARD_FLOW_BROWSER_EXECUTABLE",
  flow_capture_busy: "Another Flow screenshot is already running",
  flow_capture_profile_failed: "Cannot create disposable browser profile; check daemon temporary-directory permissions",
  flow_browser_launch_failed: "Browser could not start; check daemon account access to Chrome or Edge",
  flow_browser_exited: "Browser exited before opening its debugging port; check browser headless support and policy",
  flow_browser_start_timeout: "Browser did not open its local debugging port before the deadline",
  flow_cdp_discovery_failed: "Cannot discover a local browser debugging page",
  flow_cdp_connect_failed: "Cannot connect to the local browser debugging socket",
  flow_cdp_timeout: "Browser debugging command timed out",
  flow_cdp_failed: "Browser debugging command or connection failed",
  flow_navigation_failed: "Browser could not navigate to the local QuestBoard Web/API",
  flow_view_not_ready: "Flow did not become visible; check the daemon Web/API and project access",
  flow_geometry_failed: "Browser did not return valid Flow card geometry",
  flow_screenshot_failed: "Browser could not capture a valid PNG",
  flow_screenshot_too_large: "Flow screenshot exceeds the image response limit; reduce viewport dimensions",
} as const;
export type FlowCaptureCode = keyof typeof captureMessages;
export class FlowCaptureError extends Error {
  cleanupWarning?: "flow_capture_profile_cleanup_failed";
  constructor(readonly code: FlowCaptureCode, readonly stage: string,
    readonly processDetail?: { exitCode?: number | null; signal?: NodeJS.Signals | null; systemCode?: string }) {
    super(captureMessages[code]); this.name = "FlowCaptureError";
  }
  get diagnostic() {
    return { code: this.code, message: this.message, stage: this.stage,
      ...this.processDetail,
      ...(this.cleanupWarning ? { cleanupWarning: this.cleanupWarning } : {}),
      ...(this.code === "flow_browser_not_found" || this.code === "flow_browser_config_invalid" ? { environmentVariable: BROWSER_SETTING } : {}) };
  }
}

/** Choose an installed Chrome/Edge binary without a shell or PATH command
 * execution. Use win32 paths even when tests emulate Windows on macOS. */
export function resolveFlowBrowserExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  const value = (name: string) => platform === "win32" ? Object.entries(env)
    .find(([key]) => key.toUpperCase() === name)?.[1] : env[name];
  const configured = value(BROWSER_SETTING)?.trim();
  if (configured) {
    if ((platform === "win32" ? win32.isAbsolute(configured) : isAbsolute(configured)) && exists(configured)) return configured;
    throw new FlowCaptureError("flow_browser_config_invalid", "discovery");
  }
  let candidates: string[];
  if (platform === "win32") {
    const programFolders = [
      value("PROGRAMW6432"), value("PROGRAMFILES"), value("PROGRAMFILES(X86)"),
      "C:\\Program Files", "C:\\Program Files (x86)",
    ].filter((folder): folder is string => Boolean(folder));
    const local = value("LOCALAPPDATA");
    const roots = [...new Set(programFolders.map(folder => folder.toLowerCase()))];
    const actualRoots = roots.map(root => programFolders.find(folder => folder.toLowerCase() === root)!);
    candidates = [
      ...actualRoots.map(root => win32.join(root, "Google", "Chrome", "Application", "chrome.exe")),
      ...(local ? [win32.join(local, "Google", "Chrome", "Application", "chrome.exe")] : []),
      ...actualRoots.map(root => win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe")),
      ...(local ? [win32.join(local, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
      ...(value("PATH") ?? "").split(";").map(root => root.trim().replace(/^"|"$/g, "")).filter(win32.isAbsolute).flatMap(root => [
        win32.join(root, "chrome.exe"), win32.join(root, "msedge.exe"),
      ]),
    ];
  } else if (platform === "darwin") {
    candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  } else {
    candidates = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
    candidates.push(...(env.PATH ?? "").split(delimiter).filter(Boolean).flatMap(root => [
      join(root, "google-chrome"), join(root, "chromium"), join(root, "microsoft-edge"),
    ]));
  }
  const found = candidates.find(exists);
  if (!found) throw new FlowCaptureError("flow_browser_not_found", "discovery");
  return found;
}

/** taskkill /T is necessary on Windows: child.kill() may leave Chromium's
 * renderer processes holding the disposable profile directory open. */
async function killWindowsBrowserTree(pid: number): Promise<boolean> {
  return new Promise(resolve => {
    const root = process.env.SystemRoot;
    if (!root || !win32.isAbsolute(root)) { resolve(false); return; }
    const taskkill = spawn(win32.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true,
    });
    let finished = false;
    const done = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      resolve(ok);
    };
    const timeout = setTimeout(() => {
      try { taskkill.kill("SIGKILL"); } catch { /* best effort */ }
      done(false);
    }, 5000);
    taskkill.once("error", () => done(false));
    taskkill.once("exit", code => done(code === 0));
  });
}

export async function stopFlowBrowser(
  browser: Pick<ChildProcess, "pid" | "kill"> & Partial<Pick<ChildProcess, "exitCode" | "signalCode">> | undefined,
  platform: NodeJS.Platform = process.platform,
  killTree: (pid: number) => Promise<boolean> = killWindowsBrowserTree,
): Promise<void> {
  if (!browser?.pid) return;
  if (platform === "win32") {
    if (browser.exitCode != null || browser.signalCode != null) return;
    if (await killTree(browser.pid)) return;
    if (browser.exitCode != null || browser.signalCode != null) return;
  } else {
    try { process.kill(-browser.pid, "SIGKILL"); return; }
    catch { /* process group exited or unavailable */ }
  }
  try { browser.kill("SIGKILL"); } catch { /* already exited */ }
}

/** Browser navigation is restricted to interfaces of this daemon host.
 * Managed Tailnet services bind Web/API on a local Tailscale interface rather
 * than loopback; port 4318 is only their health endpoint, not the Web UI. */
export function resolveFlowCaptureBaseUrl(
  value: string,
  localAddresses: readonly string[] = Object.values(networkInterfaces())
    .flatMap(entries => (entries ?? []).map(entry => entry.address)),
): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new TypeError("Flow capture requires a local HTTP Web/API URL"); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || url.username || url.password ||
      (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash ||
      !url.port || !/^[0-9]+$/.test(url.port) ||
      !new Set(["127.0.0.1", "::1", "localhost", ...localAddresses]).has(host)) {
    throw new TypeError("Flow capture requires the QuestBoard Web/API on a local interface");
  }
  return url.origin;
}

/** Read-only screenshot of the actual browser Flow screen, with measured card sizes. */
export interface FlowImageCapture {
  kind: "flow_png_capture";
  imageBase64: string;
  viewport: { width: number; height: number };
  geometry: { unit: "unscaled_canvas_css_px"; source: "browser_dom" };
  cards: Array<{ entityType: string; entityId: string; x: number; y: number; width: number; height: number }>;
  groups: Array<{ entityId: string; x: number; y: number; width: number; height: number }>;
  detail: FlowDetail | "map";
  zoom?: number;
  pan?: { x: number; y: number };
  displayBounds?: Array<{ entityId: string; x: number; y: number; width: number; height: number }>;
  connections: FlowDisplayConnection[];
  cleanupWarning?: "flow_capture_profile_cleanup_failed";
}
/** Geometry-only variant avoids allocating/transporting a PNG for layout reads. */
export type FlowDomGeometry = Omit<FlowImageCapture, "kind" | "imageBase64" | "detail" | "connections" | "zoom" | "pan" | "displayBounds"> & {
  kind: "flow_dom_geometry";
};

/** Windows may temporarily retain handles after Chromium exits. Do not
 * replace a valid capture or its primary error with an incidental cleanup failure. */
export async function cleanupFlowProfile(directory: string,
  remove: typeof rm = rm): Promise<boolean> {
  try {
    await remove(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch { return false; }
}

export function resolveFlowDebugSocket(value: unknown, port: number): string {
  try {
    if (typeof value !== "string") throw Error();
    const url = new URL(value);
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || Number(url.port) !== port
      || url.username || url.password || url.search || url.hash || !/^\/devtools\/page\/[A-Za-z0-9_-]+$/.test(url.pathname)) throw Error();
    return url.href;
  } catch { throw new FlowCaptureError("flow_cdp_discovery_failed", "discovery"); }
}
export class ChromeDebug {
  private serial = 0;
  private pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }>();
  private failAll(): void {
    for (const waiting of this.pending.values()) waiting.reject(new FlowCaptureError("flow_cdp_failed", "cdp"));
    this.pending.clear();
  }
  constructor(readonly socket: WebSocket, private readonly commandTimeoutMs = 5000) {
    socket.addEventListener("message", event => {
      let message: {
        id?: number; result?: Record<string, unknown>; error?: { message?: string };
      };
      try { message = JSON.parse(String(event.data)); } catch { this.failAll(); return; }
      if (!message || typeof message !== "object") { this.failAll(); return; }
      if (typeof message.id !== "number") return;
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new FlowCaptureError("flow_cdp_failed", "cdp"));
      else waiting.resolve(message.result ?? {});
    });
    socket.addEventListener("close", () => this.failAll());
    socket.addEventListener("error", () => this.failAll());
  }
  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FlowCaptureError("flow_cdp_timeout", method));
      }, this.commandTimeoutMs);
      const settle = <T>(callback: (value: T) => void) => (value: T) => {
        clearTimeout(timer); this.pending.delete(id); callback(value);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch { settle(reject)(new FlowCaptureError("flow_cdp_failed", method)); }
    });
  }
  async eval(expression: string): Promise<unknown> {
    const reply = await this.call("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (reply.exceptionDetails) throw new FlowCaptureError("flow_cdp_failed", "evaluation");
    return (reply.result as { value?: unknown } | undefined)?.value;
  }
}
let captureActive = false;
export async function captureFlowView(
  projectId: string,
  options: { viewportWidth?: number; viewportHeight?: number; baseUrl?: string; detail?: FlowDetail; zoom?: number } = {},
): Promise<FlowImageCapture> {
  return captureBrowserFlow(projectId, options, true) as Promise<FlowImageCapture>;
}

export async function measureFlowView(
  projectId: string,
  options: { viewportWidth?: number; viewportHeight?: number; baseUrl?: string } = {},
): Promise<FlowDomGeometry> {
  return captureBrowserFlow(projectId, options, false) as Promise<FlowDomGeometry>;
}

async function captureBrowserFlow(
  projectId: string,
  options: { viewportWidth?: number; viewportHeight?: number; baseUrl?: string; detail?: FlowDetail; zoom?: number },
  includeScreenshot: boolean,
): Promise<FlowImageCapture | FlowDomGeometry> {
  const width = options.viewportWidth ?? 1440;
  const height = options.viewportHeight ?? 900;
  const zoom = includeScreenshot ? options.zoom : undefined;
  if (zoom !== undefined && (!Number.isFinite(zoom) || zoom < 0.001 || zoom > 2.5))
    throw new TypeError("Flow zoom must be a number within 0.001..2.5 (1 = 100%)");
  if (zoom !== undefined && options.detail !== undefined) throw new TypeError("Specify either zoom or detail, not both");
  const detail = zoom !== undefined ? "map" : includeScreenshot ? options.detail ?? "full" : "full";
  if (zoom === undefined && !["overview", "cards", "full"].includes(detail)) throw new TypeError("Unknown Flow detail");
  if (!Number.isInteger(width) || width < 400 || width > 1920 ||
      !Number.isInteger(height) || height < 320 || height > 1200) {
    throw new TypeError("Flow image viewport must be 400..1920 wide and 320..1200 high");
  }
  const executable = resolveFlowBrowserExecutable();
  const baseUrl = resolveFlowCaptureBaseUrl(options.baseUrl ??
    process.env.QUESTBOARD_FLOW_CAPTURE_URL ??
    "http://127.0.0.1:" + (process.env.QUESTBOARD_PORT ?? "4317"));
  if (captureActive) throw new FlowCaptureError("flow_capture_busy", "admission");
  let directory: string;
  try { directory = mkdtempSync(join(tmpdir(), "questboard-flow-capture-")); }
  catch { throw new FlowCaptureError("flow_capture_profile_failed", "profile"); }
  captureActive = true;
  const profile = join(directory, "chrome");
  let browser: ReturnType<typeof spawn> | undefined;
  let socket: WebSocket | undefined;
  let result: FlowImageCapture | FlowDomGeometry | undefined;
  let primary: FlowCaptureError | undefined;
  let stage: FlowCaptureCode = "flow_browser_launch_failed";
  try {
    let launchError: Error | undefined;
    browser = spawn(executable, [
      "--headless=new", "--disable-gpu", "--disable-extensions",
      "--disable-background-networking", "--no-first-run", "--no-proxy-server",
      "--disable-sync", "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0", "--window-size=" + width + "," + height,
      "--force-device-scale-factor=1", "--user-data-dir=" + profile, "about:blank",
    ], { detached: process.platform !== "win32", windowsHide: true, stdio: "ignore" });
    browser.on("error", error => { launchError = error; });
    let debugPort: number | undefined;
    stage = "flow_browser_start_timeout";
    for (let attempt = 0; attempt < 120; attempt++) {
      if (launchError) {
        const systemCode = (launchError as NodeJS.ErrnoException).code;
        throw new FlowCaptureError("flow_browser_launch_failed", "launch",
          systemCode && ["ENOENT", "EACCES", "EPERM", "ENOEXEC", "EINVAL", "EAGAIN"].includes(systemCode) ? { systemCode } : undefined);
      }
      if (browser.exitCode !== null || browser.signalCode !== null)
        throw new FlowCaptureError("flow_browser_exited", "launch", { exitCode: browser.exitCode, signal: browser.signalCode });
      try {
        const firstLine = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
        const port = Number(firstLine);
        if (Number.isInteger(port) && port > 0 && port <= 65535) { debugPort = port; break; }
      } catch { /* Chrome is starting. */ }
      await sleep(75);
    }
    if (!debugPort) throw new FlowCaptureError("flow_browser_start_timeout", "launch");
    stage = "flow_cdp_discovery_failed";
    const targetResponse = await fetch("http://127.0.0.1:" + debugPort + "/json/list", { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!targetResponse.ok) throw new FlowCaptureError(stage, "discovery");
    const targets = await targetResponse.json() as
      Array<{ type: string; webSocketDebuggerUrl: string }>;
    const page = targets.find(target => target.type === "page");
    if (!page) throw new FlowCaptureError(stage, "discovery");
    const debugSocket = resolveFlowDebugSocket(page.webSocketDebuggerUrl, debugPort);
    stage = "flow_cdp_connect_failed";
    socket = new WebSocket(debugSocket);
    await new Promise<void>((resolve, reject) => {
      const ws = socket!;
      const timer = setTimeout(fail, 5000);
      function cleanup() { clearTimeout(timer); ws.removeEventListener("open", open); ws.removeEventListener("error", fail); ws.removeEventListener("close", fail); }
      function open() { cleanup(); resolve(); }
      function fail() { cleanup(); reject(new FlowCaptureError("flow_cdp_connect_failed", "connect")); }
      ws.addEventListener("open", open);
      ws.addEventListener("error", fail);
      ws.addEventListener("close", fail);
    });
    stage = "flow_cdp_failed";
    const cdp = new ChromeDebug(socket);
    await cdp.call("Page.enable");
    await cdp.call("Runtime.enable");
    if (zoom !== undefined) await cdp.call("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await cdp.call("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.call("Page.addScriptToEvaluateOnNewDocument", {
      source: 'localStorage.setItem("questboard.projectId",' + JSON.stringify(projectId) +
        ');localStorage.setItem("questboard.viewMode","investigation");',
    });
    stage = "flow_navigation_failed";
    // Geometry-only measurement always uses the complete, full-detail DOM.
    const navigation = await cdp.call("Page.navigate", { url: baseUrl + "/?view=investigation&flowDetail=" + detail });
    if (navigation.errorText) throw new FlowCaptureError(stage, "navigation");
    const ready = 'typeof state !== "undefined" && state.boardLoadedProjectId === ' +
      JSON.stringify(projectId) + ' && state.viewMode === "investigation" && ' +
      '!document.getElementById("investigation-board").classList.contains("hidden")';
    let loaded = false;
    stage = "flow_view_not_ready";
    const readyDeadline = performance.now() + 7500;
    while (performance.now() < readyDeadline) {
      try {
        if (await cdp.eval(ready)) { loaded = true; break; }
      } catch (error) {
        // Navigation can briefly replace the JavaScript execution context.
        // Never retry a closed socket or a timed-out CDP command.
        if (!(error instanceof FlowCaptureError) || error.code !== "flow_cdp_failed"
          || socket.readyState !== WebSocket.OPEN) throw error;
      }
      await sleep(75);
    }
    if (!loaded) throw new FlowCaptureError(stage, "readiness");
    // Board loading precedes the animation-frame layout and collapse projection.
    await cdp.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    if (zoom !== undefined) {
      // Start at the normal fitted center, then use the Web camera and
      // fresh per-element decisions (no inherited zoom history).
      await cdp.eval(`(() => {
        setInvestigationZoom(${JSON.stringify(zoom)});
        state.flowMapLod = null;
        redrawFlowDrill();
      })()`);
      await cdp.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      if (!await cdp.eval(`state.flowPresentation?.detail === "map" &&
          state.investigationZoom === ${JSON.stringify(zoom)} &&
          !state.flowMapLabelFrame && state.flowMapLabelCandidates !== null`))
        throw new FlowCaptureError("flow_view_not_ready", "map_projection");
    }
    const measurementExpr = [
      '(() => {',
      '  const position = el => ({',
      '    x: Number.parseFloat(el.style.left) || 0,',
      '    y: Number.parseFloat(el.style.top) || 0,',
      '    width: el.offsetWidth, height: el.offsetHeight,',
      '  });',
      '  return {',
      '    cards: [...document.querySelectorAll("#investigation-nodes > .investigation-node' + (includeScreenshot ? ':not(.flow-hidden-by-collapse)' : '') + '")]',
      '      .map(el => ({ entityType: el.dataset.entityType, entityId: el.dataset.entityId, ...position(el) })),',
      '    groups: [...document.querySelectorAll("#investigation-groups > .flow-work-group' + (includeScreenshot ? ':not(.flow-hidden-by-collapse)' : '') + '")]',
      '      .map(el => ({ entityId: el.dataset.flowWorkGroupId, ...position(el) })),',
      '  };',
      '})()',
    ].join("\n");
    stage = "flow_geometry_failed";
    const measurements = await cdp.eval(measurementExpr) as Pick<FlowImageCapture, "cards" | "groups">;
    if (!measurements || !Array.isArray(measurements.cards) || !Array.isArray(measurements.groups))
      throw new FlowCaptureError(stage, "geometry");
    const geometry = {
      viewport: { width, height },
      geometry: { unit: "unscaled_canvas_css_px" as const, source: "browser_dom" as const },
      cards: measurements.cards, groups: measurements.groups,
    };
    if (!includeScreenshot) { result = { kind: "flow_dom_geometry", ...geometry }; return result; }
    const connections = await cdp.eval(`state.flowPresentation.edges.map(edge => {
      const kinds = Object.create(null);
      for (const link of edge.links) { const kind = link.kind || "link"; kinds[kind] = (Object.hasOwn(kinds, kind) ? kinds[kind] : 0) + 1; }
      return {from:edge.from,to:edge.to,count:edge.links.length,kinds,aggregate:edge.aggregate};
    })`) as FlowDisplayConnection[];
    if (!Array.isArray(connections)) throw new FlowCaptureError("flow_geometry_failed", "connections");
    const mapMetadata = zoom === undefined ? {} : await cdp.eval(`({
      zoom: state.investigationZoom, pan: state.investigationPan,
      displayBounds: [...state.flowPresentation.mapBounds].map(([entityId,r]) => ({
        entityId,x:r.left,y:r.top,width:r.right-r.left,height:r.bottom-r.top
      }))
    })`) as Pick<FlowImageCapture, "zoom" | "pan" | "displayBounds">;
    stage = "flow_screenshot_failed";
    const response = await cdp.call("Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
    });
    const imageBase64 = response.data;
    if (typeof imageBase64 !== "string" || !imageBase64.startsWith("iVBORw0KGgo"))
      throw new FlowCaptureError(stage, "screenshot");
    if (imageBase64.length > 12_000_000) throw new FlowCaptureError("flow_screenshot_too_large", "screenshot");
    result = {
      kind: "flow_png_capture", imageBase64, detail, connections,
      ...geometry, ...mapMetadata,
    };
    return result;
  } catch (error) {
    primary = error instanceof FlowCaptureError ? error : new FlowCaptureError(stage, stage);
    throw primary;
  } finally {
    try { socket?.close(); } catch { /* close best-effort */ }
    try {
      await stopFlowBrowser(browser);
    } catch {
      // Still attempt removal; never override a capture result.
    } finally {
      try {
        if (!await cleanupFlowProfile(directory)) {
          if (result) result.cleanupWarning = "flow_capture_profile_cleanup_failed";
          if (primary) primary.cleanupWarning = "flow_capture_profile_cleanup_failed";
        }
      }
      finally { captureActive = false; }
    }
  }
}
