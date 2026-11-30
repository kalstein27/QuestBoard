import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Read-only screenshot of the actual browser Flow screen, with measured card sizes. */
export interface FlowImageCapture {
  kind: "flow_png_capture";
  imageBase64: string;
  viewport: { width: number; height: number };
  geometry: { unit: "unscaled_canvas_css_px"; source: "browser_dom" };
  cards: Array<{ entityType: string; entityId: string; x: number; y: number; width: number; height: number }>;
  groups: Array<{ entityId: string; x: number; y: number; width: number; height: number }>;
}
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
  const width = options.viewportWidth ?? 1440;
  const height = options.viewportHeight ?? 900;
  if (!Number.isInteger(width) || width < 400 || width > 1920 ||
      !Number.isInteger(height) || height < 320 || height > 1200) {
    throw new TypeError("Flow image viewport must be 400..1920 wide and 320..1200 high");
  }
  const executable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!existsSync(executable)) throw new Error("Flow screenshot requires locally installed Google Chrome");
  const baseUrl = options.baseUrl ?? "http://127.0.0.1:" + (process.env.QUESTBOARD_PORT ?? "4318");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw new TypeError("Flow capture requires loopback");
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
    const response = await cdp.call("Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
    });
    const imageBase64 = response.data;
    if (typeof imageBase64 !== "string" || imageBase64.length > 12_000_000) {
      throw new Error("Flow screenshot is unavailable or exceeds the image response limit");
    }
    return {
      kind: "flow_png_capture", imageBase64,
      viewport: { width, height },
      geometry: { unit: "unscaled_canvas_css_px", source: "browser_dom" },
      ...measurements,
    };
  } finally {
    try { socket?.close(); } catch { /* close best-effort */ }
    if (browser?.pid) {
      try { process.kill(-browser.pid, "SIGKILL"); }
      catch { try { browser.kill("SIGKILL"); } catch { /* exited */ } }
    }
    rmSync(directory, { recursive: true, force: true });
    captureActive = false;
  }
}
