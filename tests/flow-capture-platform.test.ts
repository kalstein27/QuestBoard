import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveFlowBrowserExecutable,
  resolveFlowCaptureBaseUrl,
  stopFlowBrowser,
} from "../src/adapters/mcp/flow-capture.js";

const env = {
  ProgramFiles: "D:\\Apps",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\Someone\\AppData\\Local",
} as NodeJS.ProcessEnv;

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
