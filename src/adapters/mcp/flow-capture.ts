import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Choose an installed Chrome/Edge binary without a shell or PATH command
 * execution. Use win32 paths even when tests emulate Windows on macOS. */
export function resolveFlowBrowserExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  const configured = env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE;
  if (configured) {
    if (exists(configured)) return configured;
    throw new Error("Configured Flow browser executable does not exist");
  }
  let candidates: string[];
  if (platform === "win32") {
    const value = (name: string) => Object.entries(env)
      .find(([key]) => key.toUpperCase() === name)?.[1];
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
      ...(value("PATH") ?? "").split(";").filter(Boolean).flatMap(root => [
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
  if (!found) throw new Error("Flow capture requires an installed Chrome or Edge browser");
  return found;
}

/** taskkill /T is necessary on Windows: child.kill() may leave Chromium's
 * renderer processes holding the disposable profile directory open. */
async function killWindowsBrowserTree(pid: number): Promise<boolean> {
  return new Promise(resolve => {
    const taskkill = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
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
  browser: Pick<ChildProcess, "pid" | "kill"> | undefined,
  platform: NodeJS.Platform = process.platform,
  killTree: (pid: number) => Promise<boolean> = killWindowsBrowserTree,
): Promise<void> {
  if (!browser?.pid) return;
  if (platform === "win32") {
    if (await killTree(browser.pid)) return;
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
}
/** Geometry-only variant avoids allocating/transporting a PNG for layout reads. */
export type FlowDomGeometry = Omit<FlowImageCapture, "kind" | "imageBase64"> & {
  kind: "flow_dom_geometry";
};
class ChromeDebug {
  private serial = 0;
  private pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }>();
  constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data)) as {
        id?: number; result?: Record<string, unknown>; error?: { message?: string };
      };
      if (typeof message.id !== "number") return;
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message ?? "Chrome CDP error"));
      else waiting.resolve(message.result ?? {});
    });
    socket.addEventListener("close", () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error("Chrome connection closed"));
      this.pending.clear();
    });
  }
  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression: string): Promise<unknown> {
    const reply = await this.call("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (reply.exceptionDetails) throw new Error("Flow browser evaluation failed");
    return (reply.result as { value?: unknown } | undefined)?.value;
  }
}
let captureActive = false;
export async function captureFlowView(
  projectId: string,
  options: { viewportWidth?: number; viewportHeight?: number; baseUrl?: string } = {},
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
  options: { viewportWidth?: number; viewportHeight?: number; baseUrl?: string },
  includeScreenshot: boolean,
): Promise<FlowImageCapture | FlowDomGeometry> {
  const width = options.viewportWidth ?? 1440;
  const height = options.viewportHeight ?? 900;
  if (!Number.isInteger(width) || width < 400 || width > 1920 ||
      !Number.isInteger(height) || height < 320 || height > 1200) {
    throw new TypeError("Flow image viewport must be 400..1920 wide and 320..1200 high");
  }
  const executable = resolveFlowBrowserExecutable();
  const baseUrl = resolveFlowCaptureBaseUrl(options.baseUrl ??
    process.env.QUESTBOARD_FLOW_CAPTURE_URL ??
    "http://127.0.0.1:" + (process.env.QUESTBOARD_PORT ?? "4317"));
  if (captureActive) throw new Error("Another Flow screenshot is already running");
  const directory = mkdtempSync(join(tmpdir(), "questboard-flow-capture-"));
  captureActive = true;
  const profile = join(directory, "chrome");
  let browser: ReturnType<typeof spawn> | undefined;
  let socket: WebSocket | undefined;
  try {
    let launchError: Error | undefined;
    browser = spawn(executable, [
      "--headless=new", "--disable-gpu", "--disable-extensions",
      "--disable-background-networking", "--no-first-run", "--no-proxy-server",
      "--disable-sync", "--remote-allow-origins=*",
      "--remote-debugging-port=0", "--window-size=" + width + "," + height,
      "--force-device-scale-factor=1", "--user-data-dir=" + profile, "about:blank",
    ], { detached: true, stdio: "ignore" });
    browser.on("error", error => { launchError = error; });
    let debugPort: number | undefined;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (launchError) throw launchError;
      try {
        const firstLine = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
        const port = Number(firstLine);
        if (Number.isInteger(port) && port > 0) { debugPort = port; break; }
      } catch { /* Chrome is starting. */ }
      await sleep(75);
    }
    if (!debugPort) throw new Error("Chrome did not open its local debugging port");
    const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json() as
      Array<{ type: string; webSocketDebuggerUrl: string }>;
    const page = targets.find(target => target.type === "page");
    if (!page) throw new Error("Chrome did not expose a page");
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket!.addEventListener("open", () => resolve(), { once: true });
      socket!.addEventListener("error", () => reject(new Error("Chrome socket failed")), { once: true });
    });
    const cdp = new ChromeDebug(socket);
    await cdp.call("Page.enable");
    await cdp.call("Runtime.enable");
    await cdp.call("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.call("Page.addScriptToEvaluateOnNewDocument", {
      source: 'localStorage.setItem("questboard.projectId",' + JSON.stringify(projectId) +
        ');localStorage.setItem("questboard.viewMode","investigation");',
    });
    await cdp.call("Page.navigate", { url: baseUrl + "/?view=investigation" });
    const ready = 'typeof state !== "undefined" && state.boardLoadedProjectId === ' +
      JSON.stringify(projectId) + ' && state.viewMode === "investigation" && ' +
      '!document.getElementById("investigation-board").classList.contains("hidden")';
    let loaded = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await cdp.eval(ready).catch(() => false)) { loaded = true; break; }
      await sleep(75);
    }
    if (!loaded) throw new Error("Flow did not become visible in the browser");
    const measurementExpr = [
      '(() => {',
      '  const position = el => ({',
      '    x: Number.parseFloat(el.style.left) || 0,',
      '    y: Number.parseFloat(el.style.top) || 0,',
      '    width: el.offsetWidth, height: el.offsetHeight,',
      '  });',
      '  return {',
      '    cards: [...document.querySelectorAll("#investigation-nodes > .investigation-node")]',
      '      .map(el => ({ entityType: el.dataset.entityType, entityId: el.dataset.entityId, ...position(el) })),',
      '    groups: [...document.querySelectorAll("#investigation-groups > .flow-work-group")]',
      '      .map(el => ({ entityId: el.dataset.flowWorkGroupId, ...position(el) })),',
      '  };',
      '})()',
    ].join("\n");
    const measurements = await cdp.eval(measurementExpr) as Pick<FlowImageCapture, "cards" | "groups">;
    const geometry = {
      viewport: { width, height },
      geometry: { unit: "unscaled_canvas_css_px" as const, source: "browser_dom" as const },
      ...measurements,
    };
    if (!includeScreenshot) return { kind: "flow_dom_geometry", ...geometry };
    const response = await cdp.call("Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
    });
    const imageBase64 = response.data;
    if (typeof imageBase64 !== "string" || imageBase64.length > 12_000_000) {
      throw new Error("Flow screenshot is unavailable or exceeds the image response limit");
    }
    return {
      kind: "flow_png_capture", imageBase64,
      ...geometry,
    };
  } finally {
    try { socket?.close(); } catch { /* close best-effort */ }
    try {
      await stopFlowBrowser(browser);
    } finally {
      try { rmSync(directory, { recursive: true, force: true }); }
      finally { captureActive = false; }
    }
  }
}
