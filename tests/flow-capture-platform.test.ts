import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuestBoardService } from "../src/application/quest-board-service.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";
import { createQuestBoardMcpHandler } from "../src/adapters/mcp/mcp-server.js";
import {
  resolveFlowBrowserExecutable,
  resolveFlowCaptureBaseUrl,
  stopFlowBrowser,
  cleanupFlowProfile,
  resolveFlowDebugSocket,
  ChromeDebug,
  FlowCaptureError,
} from "../src/adapters/mcp/flow-capture.js";

const env = {
  ProgramFiles: "D:\\Apps",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\Someone\\AppData\\Local",
} as NodeJS.ProcessEnv;

test("MCP capture reports missing browser and actual early process exit without raw paths", async () => {
  const directory = mkdtempSync(join(tmpdir(), "qb-flow-error-test-"));
  const old = process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE;
  const repo = new SqliteQuestBoardRepository();
  try {
    const service = new QuestBoardService(repo);
    const project = service.createProject({ name: "Capture failure fixture" }, { id: "agent:test", provider: "test" });
    const handler = createQuestBoardMcpHandler(service, "capture-error-test");
    const call = async () => await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "questboard_capture_flow_view", arguments: { projectId: project.id } } }) as
      { result: { isError?: boolean; structuredContent: { error: Record<string, unknown> } } };
    const absent = join(directory, "missing-browser.exe");
    process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE = absent;
    const missing = await call();
    assert.equal(missing.result.isError, true);
    assert.equal(missing.result.structuredContent.error.code, "flow_browser_config_invalid");
    assert.equal(missing.result.structuredContent.error.stage, "discovery");
    assert.equal(missing.result.structuredContent.error.environmentVariable, "QUESTBOARD_FLOW_BROWSER_EXECUTABLE");
    assert.ok(!JSON.stringify(missing).includes(absent));
    // Node rejects Chromium's flags immediately. This is a real spawned
    // process exit, not a mocked browser discovery error.
    process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE = process.execPath;
    const exited = await call();
    assert.equal(exited.result.isError, true);
    assert.equal(exited.result.structuredContent.error.code, "flow_browser_exited");
    assert.equal(exited.result.structuredContent.error.stage, "launch");
    assert.equal(typeof exited.result.structuredContent.error.exitCode, "number");
    assert.ok(!JSON.stringify(exited).includes(process.execPath));
    // A previous failure must not leave captureActive held.
    const again = await call();
    assert.equal(again.result.structuredContent.error.code, "flow_browser_exited");
  } finally {
    if (old === undefined) delete process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE;
    else process.env.QUESTBOARD_FLOW_BROWSER_EXECUTABLE = old;
    repo.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Windows Flow capture discovers 64-bit Chrome, per-user Chrome, then Edge", () => {
  const chrome = "D:\\Apps\\Google\\Chrome\\Application\\chrome.exe";
  const userChrome = "C:\\Users\\Someone\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  assert.equal(resolveFlowBrowserExecutable("win32", env, file => file === chrome), chrome);
  assert.equal(resolveFlowBrowserExecutable("win32", env, file => file === userChrome), userChrome);
  assert.equal(resolveFlowBrowserExecutable("win32", env, file => file === edge), edge);
  assert.equal(resolveFlowBrowserExecutable("win32", env, file => file === chrome || file === edge), chrome,
    "Chrome stays preferred when both browsers are available");
});

test("Windows capture ignores case and quoted PATH entries, rejects relative configured executables", () => {
  const executable = "D:\\Browser Space\\msedge.exe";
  assert.equal(resolveFlowBrowserExecutable("win32", { questboard_flow_browser_executable: executable }, file => file === executable), executable);
  assert.equal(resolveFlowBrowserExecutable("win32", { Path: '"D:\\Browser Space"' }, file => file === executable), executable);
  assert.throws(() => resolveFlowBrowserExecutable("win32", { QUESTBOARD_FLOW_BROWSER_EXECUTABLE: "chrome.exe" }, () => true),
    (error: unknown) => error instanceof FlowCaptureError && error.code === "flow_browser_config_invalid");
});

test("Windows cleanup does not terminate a PID after its owned browser exited", async () => {
  const browser = { pid: 12345, exitCode: 1, kill: () => { assert.fail("Exited PID must not be killed"); } };
  await stopFlowBrowser(browser, "win32", async () => { assert.fail("Exited PID must not be passed to taskkill"); });
});

test("profile cleanup retries locked-file errors and reports persistent failure without throwing", async () => {
  assert.equal(await cleanupFlowProfile("disposable-fixture", async (_path, options) => {
    assert.deepEqual(options, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw Object.assign(new Error("private path"), { code: "EBUSY" });
  }), false);
  assert.equal(await cleanupFlowProfile("disposable-fixture", async () => {}), true);
});

test("CDP discovery accepts only its exact local debug port and page target", () => {
  const valid = "ws://127.0.0.1:9222/devtools/page/ABC";
  assert.equal(resolveFlowDebugSocket(valid, 9222), valid);
  for (const value of ["ws://evil.invalid:9222/devtools/page/ABC", "ws://127.0.0.1:9223/devtools/page/ABC",
    "ws://user:" + "dummy@" + "127.0.0.1:9222/devtools/page/ABC", "ws://127.0.0.1:9222/devtools/browser/ABC"]) {
    assert.throws(() => resolveFlowDebugSocket(value, 9222), (error: unknown) =>
      error instanceof FlowCaptureError && error.code === "flow_cdp_discovery_failed");
  }
});

test("CDP timeout, close and malformed response are bounded errors", async () => {
  class Socket extends EventTarget { send() {} }
  const socket = new Socket();
  const cdp = new ChromeDebug(socket as unknown as WebSocket, 20);
  await assert.rejects(cdp.call("Page.enable"), (error: unknown) =>
    error instanceof FlowCaptureError && error.code === "flow_cdp_timeout" && error.stage === "Page.enable");
  const closed = cdp.call("Runtime.enable");
  socket.dispatchEvent(new Event("close"));
  await assert.rejects(closed, (error: unknown) => error instanceof FlowCaptureError && error.code === "flow_cdp_failed");
  const malformed = cdp.call("Page.enable");
  socket.dispatchEvent(new MessageEvent("message", { data: "{" }));
  await assert.rejects(malformed, (error: unknown) => error instanceof FlowCaptureError && error.code === "flow_cdp_failed");
});

test("Windows Flow capture supports standard fallback folders, PATH and explicit executable", () => {
  const regularEdge = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
  const pathChrome = "F:\\Portable\\chrome.exe";
  assert.equal(resolveFlowBrowserExecutable("win32", {}, file => file === regularEdge), regularEdge);
  assert.equal(resolveFlowBrowserExecutable("win32", { PATH: "E:\\Bin;F:\\Portable" },
    file => file === pathChrome), pathChrome);
  const configured = "G:\\Standalone Browser\\msedge.exe";
  assert.equal(resolveFlowBrowserExecutable("win32", {
    QUESTBOARD_FLOW_BROWSER_EXECUTABLE: configured,
  }, file => file === configured), configured);
  assert.throws(() => resolveFlowBrowserExecutable("win32", {
    QUESTBOARD_FLOW_BROWSER_EXECUTABLE: configured,
  }, () => false), /Configured Flow browser executable does not exist/);
  assert.throws(() => resolveFlowBrowserExecutable("win32", {}, () => false),
    /installed Chrome or Edge/);
});

test("macOS Chrome remains preferred, with Edge fallback", () => {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
  assert.equal(resolveFlowBrowserExecutable("darwin", {}, file => file === chrome || file === edge), chrome);
  assert.equal(resolveFlowBrowserExecutable("darwin", {}, file => file === edge), edge);
});

test("Windows termination uses the owned process tree and falls back on failure", async () => {
  const events: string[] = [];
  const browser = {
    pid: 7821,
    kill: (_signal?: NodeJS.Signals) => { events.push("direct-kill"); return true; },
  };
  await stopFlowBrowser(browser, "win32", async pid => {
    events.push("tree-" + pid);
    return true;
  });
  assert.deepEqual(events, ["tree-7821"], "successful tree shutdown must not kill the process again");
  events.length = 0;
  await stopFlowBrowser(browser, "win32", async pid => {
    events.push("tree-" + pid);
    return false;
  });
  assert.deepEqual(events, ["tree-7821", "direct-kill"], "taskkill failure must fall back to direct kill");
  events.length = 0;
  await stopFlowBrowser(undefined, "win32", async () => {
    events.push("unexpected"); return false;
  });
  assert.deepEqual(events, [], "no owned browser means no shutdown attempt");
});

test("Flow capture navigates only local Web/API interfaces, including a Tailnet binding", () => {
  const addresses = ["100.87.65.43", "192.168.1.40"];
  assert.equal(resolveFlowCaptureBaseUrl("http://127.0.0.1:4317", addresses),
    "http://127.0.0.1:4317");
  assert.equal(resolveFlowCaptureBaseUrl("http://100.87.65.43:4317/", addresses),
    "http://100.87.65.43:4317");
  assert.equal(resolveFlowCaptureBaseUrl("http://192.168.1.40:5678", addresses),
    "http://192.168.1.40:5678");
  assert.throws(() => resolveFlowCaptureBaseUrl("http://8.8.8.8:4317", addresses),
    /local interface/);
  assert.throws(() => resolveFlowCaptureBaseUrl("https://100.87.65.43:4317", addresses),
    /local interface/);
  assert.throws(() => resolveFlowCaptureBaseUrl("http://100.87.65.43:4317/evil", addresses),
    /local interface/);
  assert.throws(() => resolveFlowCaptureBaseUrl("http://example.com:4317", addresses),
    /local interface/);
});
