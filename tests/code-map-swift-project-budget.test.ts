import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createConfiguredCodeMapService,
  resolveSourceKitLocalDefMaxRequests,
  resolveSourceKitLocalDefTimeoutMs,
  resolveSourceKitMaxFileKiB,
  resolveSourceKitMaxFiles,
  resolveSourceKitMaxFunctions,
} from "../src/server/code-map-config.js";
import {
  DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
  DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
  DEFAULT_SOURCEKIT_MAX_FILES,
  DEFAULT_SOURCEKIT_MAX_FILE_KIB,
  DEFAULT_SOURCEKIT_MAX_FUNCTIONS,
} from "../src/adapters/code-intelligence/sourcekit-lsp-provider.js";
import { createIsolatedCodeMapRefreshExecutor } from "../src/server/code-map-isolated-refresh.js";
import { isolatedCodeMapEnv } from "../src/server/code-map-isolated-env.js";

const target = "dd606810-bbbb-464b-97d2-7da61880552e";
const other = "dd606810-bbbb-464b-97d2-7da61880552f";
const setting = "QUESTBOARD_SOURCEKIT_MAX_FILES_BY_PROJECT";
const budgetExceeded = /Supplemental Swift contexts exceed the file budget/;
const reasons = (error: unknown): string => {
  const parts: string[] = [];
  for (let i = 0; i < 8 && error instanceof Error; i++) {
    parts.push(error.message);
    error = error.cause;
  }
  return parts.join("\n");
};

test("supplemental Swift budget only accepts bounded, exact, trusted project settings", () => {
  const env = { QUESTBOARD_CODE_MAP: "1", QUESTBOARD_CODE_MAP_PROVIDER: "sourcekit-lsp" };
  const rootPath = join(tmpdir(), "project");
  for (const raw of ["{", "[]", "null", " ".repeat(4097),
    JSON.stringify({ "*": { rootPath, maxFiles: 200 } }),
    ...[149, 257, 200.5, "200"].map(maxFiles => JSON.stringify({ [target]: { rootPath, maxFiles } })),
    JSON.stringify({ [target]: { rootPath: "relative/project", maxFiles: 200 } }),
    JSON.stringify({ [target]: { rootPath: rootPath + "/../project", maxFiles: 200 } }),
    JSON.stringify({ [target]: { rootPath, maxFiles: 200, unrelated: true } }),
  ]) assert.throws(() => createConfiguredCodeMapService({ ...env, [setting]: raw }), new RegExp(setting));
  const allowed = JSON.stringify({ [target]: { rootPath, maxFiles: 200 } });
  assert.equal(createConfiguredCodeMapService({ ...env, [setting]: allowed })?.providerId, "sourcekit-lsp");
  const filtered = isolatedCodeMapEnv({ ...env, [setting]: allowed, UNRELATED_VALUE: "discarded" });
  assert.equal(filtered[setting], allowed);
  assert.equal(filtered.UNRELATED_VALUE, undefined);
});

// Exercise the real provider and disposable worker with a small stdio LSP
// fixture, without requiring Xcode, real index stores, or a running daemon.
test("only the matching supplemental project can index 200 Swift files in-process and in the worker", {
  skip: process.platform === "win32", timeout: 20_000,
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-project-budget-")));
  try {
    const rootPath = join(temp, "source");
    const supplemental = join(rootPath, "MacHost");
    const store = join(temp, "storage");
    const indexStore = join(temp, "index");
    const logPath = join(temp, "fixture.xcactivitylog");
    const parser = join(temp, "fixture-parser");
    const executable = join(temp, "fixture-lsp");
    await Promise.all([mkdir(supplemental, { recursive: true }), mkdir(indexStore)]);
    await writeFile(join(rootPath, "buildServer.json"), "{}");
    await writeFile(logPath, "fixture");
    await writeFile(parser, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs");
const output = process.argv[process.argv.indexOf("-o") + 1];
fs.writeFileSync(output, '[{"module_name":"Fixture"}]');
`, { mode: 0o700 });
    await writeFile(executable, "#!" + process.execPath + "\n" + String.raw`
const point = character => ({ line: 0, character });
const range = { start: point(5), end: point(11) };
const name = "budget()";
let buffer = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const index = buffer.indexOf("\r\n\r\n");
    if (index < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, index).toString())[1]);
    if (buffer.length < index + 4 + length) return;
    const msg = JSON.parse(buffer.subarray(index + 4, index + 4 + length).toString());
    buffer = buffer.subarray(index + 4 + length);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result;
    if (msg.method === "initialize")
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    if (msg.method === "textDocument/documentSymbol")
      result = [{ name, kind: 12, range, selectionRange: range }];
    if (msg.method === "textDocument/prepareCallHierarchy")
      result = [{ name, kind: 12, range, selectionRange: range, uri: msg.params.textDocument.uri }];
    if (msg.method === "callHierarchy/outgoingCalls") result = [];
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o700 });
    await Promise.all(Array.from({ length: 200 }, (_, i) =>
      writeFile(join(i < 154 ? rootPath : supplemental, "File" + String(i).padStart(3, "0") + ".swift"),
        "func budget() {}\n")));
    const alias = join(temp, "alias");
    await symlink(rootPath, alias);
    const env = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: store,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
      QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE: parser,
      QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS: JSON.stringify([{
        sourcePrefixes: ["MacHost/"], logsPath: logPath, indexStorePath: indexStore,
      }]),
      [setting]: JSON.stringify({ [target]: { rootPath, maxFiles: 200 } }),
    };
    const request = { projectId: target, rootPath };
    const service = createConfiguredCodeMapService(env)!;
    for (const [configured, probe] of [
      [env, { projectId: other, rootPath }],
      [{ ...env, [setting]: JSON.stringify({ [target]: { rootPath: alias, maxFiles: 200 } }) }, request],
      [{ ...env, [setting]: undefined }, request],
    ] as const) {
      await assert.rejects(createConfiguredCodeMapService(configured)!.refresh(probe), error => {
        assert.match(reasons(error), budgetExceeded);
        return true;
      });
    }
    const noSupplemental = createConfiguredCodeMapService({ ...env, QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS: undefined })!;
    const flat = await noSupplemental.refresh(request);
    const flatSwift = flat.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(flatSwift?.semanticIndexedFileCount, 150);
    assert.deepEqual(flatSwift?.semanticFileGapReasons, [{ reason: "file_limit", fileCount: 50 }]);

    const actual = await service.refresh(request);
    const swift = actual.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(swift?.semanticEligibleFileCount, 200);
    assert.equal(swift?.semanticIndexedFileCount, 200);
    assert.ok(actual.graph.nodes.some(node => node.kind === "function" && node.location?.path === "File153.swift"));
    assert.ok(actual.graph.nodes.some(node => node.kind === "function" && node.location?.path === "MacHost/File199.swift"));

    const refreshChild = createIsolatedCodeMapRefreshExecutor({
      ...env, QUESTBOARD_CODE_MAP_STORAGE_ROOT: join(temp, "worker-storage"),
    }, { timeoutMs: 14_000 });
    const child = await refreshChild(request);
    assert.equal(child.mode, "full");
    assert.equal(child.nodeCount, actual.graph.nodes.length);

    await writeFile(join(supplemental, "OverBudget.swift"), "func budget() {}\n");
    await assert.rejects(service.refresh(request), error => {
      assert.match(reasons(error), budgetExceeded);
      return true;
    });
    assert.equal(service.getCached(target)?.graph.indexedAt, actual.graph.indexedAt);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS validates bounds, raises default, and flows into in-process and isolated refreshes", {
  skip: process.platform === "win32", timeout: 20_000,
}, async () => {
  assert.equal(DEFAULT_SOURCEKIT_MAX_FUNCTIONS, 20_000);
  assert.equal(resolveSourceKitMaxFunctions({}), 20_000);
  assert.equal(resolveSourceKitMaxFunctions({ QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "  " }), 20_000);
  assert.equal(resolveSourceKitMaxFunctions({ QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "100" }), 100);
  assert.equal(resolveSourceKitMaxFunctions({ QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "35000" }), 35_000);
  assert.equal(resolveSourceKitMaxFunctions({ QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "100000" }), 100_000);
  for (const raw of ["0", "99", "100001", "1e4", "200.5", "-100", "invalid"]) {
    assert.throws(
      () => resolveSourceKitMaxFunctions({ QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: raw }),
      /QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS/,
    );
    assert.throws(
      () => createConfiguredCodeMapService({
        QUESTBOARD_CODE_MAP: "1",
        QUESTBOARD_CODE_MAP_PROVIDER: "sourcekit-lsp",
        QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: raw,
      }),
      /QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS/,
    );
  }
  const filtered = isolatedCodeMapEnv({
    QUESTBOARD_CODE_MAP: "1",
    QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "40000",
    UNRELATED_VALUE: "discarded",
  });
  assert.equal(filtered.QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS, "40000");

  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-fn-budget-")));
  try {
    const rootPath = join(temp, "source");
    const store = join(temp, "storage");
    const executable = join(temp, "fixture-lsp");
    await mkdir(rootPath, { recursive: true });
    await writeFile(join(rootPath, "buildServer.json"), "{}");
    await writeFile(executable, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");
let buffer = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const index = buffer.indexOf("\r\n\r\n");
    if (index < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, index).toString())[1]);
    if (buffer.length < index + 4 + length) return;
    const msg = JSON.parse(buffer.subarray(index + 4, index + 4 + length).toString());
    buffer = buffer.subarray(index + 4 + length);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result;
    if (msg.method === "initialize")
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    if (msg.method === "textDocument/documentSymbol") {
      const lines = fs.readFileSync(fileURLToPath(msg.params.textDocument.uri), "utf8").split(/\r?\n/);
      result = [];
      for (let line = 0; line < lines.length; line++) {
        const match = /^func (fn\d+)\(\)/.exec(lines[line]);
        if (!match) continue;
        const range = { start: { line, character: 5 }, end: { line, character: 5 + match[1].length } };
        result.push({ name: match[1] + "()", kind: 12, range, selectionRange: range });
      }
    }
    if (msg.method === "textDocument/prepareCallHierarchy") {
      const { line, character } = msg.params.position;
      const lines = fs.readFileSync(fileURLToPath(msg.params.textDocument.uri), "utf8").split(/\r?\n/);
      const match = /^func (fn\d+)\(\)/.exec(lines[line] || "");
      const name = (match ? match[1] : "fn") + "()";
      const range = { start: { line, character }, end: { line, character: character + name.length - 2 } };
      result = [{ name, kind: 12, range, selectionRange: range, uri: msg.params.textDocument.uri }];
    }
    if (msg.method === "callHierarchy/outgoingCalls") result = [];
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o700 });
    await writeFile(join(rootPath, "A.swift"),
      Array.from({ length: 60 }, (_, i) => `func fn${i}() {}`).join("\n") + "\n");
    await writeFile(join(rootPath, "B.swift"),
      Array.from({ length: 60 }, (_, i) => `func fn${i + 60}() {}`).join("\n") + "\n");

    const baseEnv = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: store,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
    };
    const request = { projectId: target, rootPath };

    const capped = await createConfiguredCodeMapService({
      ...baseEnv, QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "100",
    })!.refresh(request);
    const cappedSwift = capped.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(cappedSwift?.semanticFunctionDiagnostics?.attemptedCount, 100);
    assert.equal(cappedSwift?.semanticIndexedFileCount, 1);
    assert.deepEqual(cappedSwift?.semanticFileGapReasons, [{ reason: "function_limit", fileCount: 1 }]);

    const expanded = await createConfiguredCodeMapService({
      ...baseEnv, QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "150",
    })!.refresh(request);
    const expandedSwift = expanded.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(expandedSwift?.semanticFunctionDiagnostics?.attemptedCount, 120);
    assert.equal(expandedSwift?.semanticIndexedFileCount, 2);
    assert.equal(expandedSwift?.semanticFileGapReasons, undefined);

    const workerRefresh = createIsolatedCodeMapRefreshExecutor({
      ...baseEnv,
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: join(temp, "worker-storage"),
      QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "150",
    }, { timeoutMs: 14_000 });
    const receipt = await workerRefresh(request);
    assert.equal(receipt.mode, "full");
    assert.equal(receipt.nodeCount, expanded.graph.nodes.length);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift file, file-size, and local-definition budgets validate bounds and apply via env vars", {
  skip: process.platform === "win32", timeout: 20_000,
}, async () => {
  assert.equal(DEFAULT_SOURCEKIT_MAX_FILES, 150);
  assert.equal(resolveSourceKitMaxFiles({}), 150);
  assert.equal(resolveSourceKitMaxFiles({ QUESTBOARD_SOURCEKIT_MAX_FILES: "10" }), 10);
  assert.equal(resolveSourceKitMaxFiles({ QUESTBOARD_SOURCEKIT_MAX_FILES: "5000" }), 5_000);
  for (const raw of ["9", "5001", "150.5", "-1", "bad"]) {
    assert.throws(() => resolveSourceKitMaxFiles({ QUESTBOARD_SOURCEKIT_MAX_FILES: raw }), /QUESTBOARD_SOURCEKIT_MAX_FILES/);
  }

  assert.equal(DEFAULT_SOURCEKIT_MAX_FILE_KIB, 768);
  assert.equal(resolveSourceKitMaxFileKiB({}), 768);
  assert.equal(resolveSourceKitMaxFileKiB({ QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "64" }), 64);
  assert.equal(resolveSourceKitMaxFileKiB({ QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "16384" }), 16_384);
  for (const raw of ["63", "16385", "1e3", "bad"]) {
    assert.throws(() => resolveSourceKitMaxFileKiB({ QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: raw }), /QUESTBOARD_SOURCEKIT_MAX_FILE_KIB/);
  }

  assert.equal(DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS, 256);
  assert.equal(resolveSourceKitLocalDefMaxRequests({}), 256);
  assert.equal(resolveSourceKitLocalDefMaxRequests({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS: "0" }), 0);
  assert.equal(resolveSourceKitLocalDefMaxRequests({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS: "10000" }), 10_000);
  for (const raw of ["-1", "10001", "1.5", "bad"]) {
    assert.throws(
      () => resolveSourceKitLocalDefMaxRequests({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS: raw }),
      /QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS/,
    );
  }

  assert.equal(DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS, 20_000);
  assert.equal(resolveSourceKitLocalDefTimeoutMs({}), 20_000);
  assert.equal(resolveSourceKitLocalDefTimeoutMs({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS: "1000" }), 1_000);
  assert.equal(resolveSourceKitLocalDefTimeoutMs({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS: "300000" }), 300_000);
  for (const raw of ["999", "300001", "2e4", "bad"]) {
    assert.throws(
      () => resolveSourceKitLocalDefTimeoutMs({ QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS: raw }),
      /QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS/,
    );
  }

  const temp = await realpath(await mkdtemp(join(tmpdir(), "qb-swift-env-budgets-")));
  try {
    const rootPath = join(temp, "source");
    const store = join(temp, "storage");
    const executable = join(temp, "fixture-lsp");
    await mkdir(rootPath, { recursive: true });
    await writeFile(join(rootPath, "buildServer.json"), "{}");
    await writeFile(executable, "#!" + process.execPath + "\n" + String.raw`
const point = character => ({ line: 0, character });
const range = { start: point(5), end: point(11) };
const name = "budget()";
let buffer = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const index = buffer.indexOf("\r\n\r\n");
    if (index < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, index).toString())[1]);
    if (buffer.length < index + 4 + length) return;
    const msg = JSON.parse(buffer.subarray(index + 4, index + 4 + length).toString());
    buffer = buffer.subarray(index + 4 + length);
    if (msg.method === "exit") process.exit(0);
    if (!Object.hasOwn(msg, "id")) continue;
    let result;
    if (msg.method === "initialize")
      result = { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } };
    if (msg.method === "textDocument/documentSymbol")
      result = [{ name, kind: 12, range, selectionRange: range }];
    if (msg.method === "textDocument/prepareCallHierarchy")
      result = [{ name, kind: 12, range, selectionRange: range, uri: msg.params.textDocument.uri }];
    if (msg.method === "callHierarchy/outgoingCalls") result = [];
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\r\n\r\n" + reply);
  }
});
`, { mode: 0o700 });
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      writeFile(
        join(rootPath, "F" + String(i).padStart(2, "0") + ".swift"),
        i === 0 ? "func budget() {}\n" + " ".repeat(80 * 1024) : "func budget() {}\n",
      )));

    const baseEnv = {
      ...process.env,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "sourcekit-lsp",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: store,
      QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: executable,
    };
    const request = { projectId: target, rootPath };

    const tight = await createConfiguredCodeMapService({
      ...baseEnv,
      QUESTBOARD_SOURCEKIT_MAX_FILES: "10",
      QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "64",
    })!.refresh(request);
    const tightSwift = tight.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(tightSwift?.semanticIndexedFileCount, 9);
    assert.deepEqual(tightSwift?.semanticFileGapReasons, [
      { reason: "file_limit", fileCount: 2 },
      { reason: "file_size_or_content_limit", fileCount: 1 },
    ]);

    const expanded = await createConfiguredCodeMapService({
      ...baseEnv,
      QUESTBOARD_SOURCEKIT_MAX_FILES: "20",
      QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "128",
    })!.refresh(request);
    const expandedSwift = expanded.graph.coverage?.languages.find(lang => lang.language === "swift");
    assert.equal(expandedSwift?.semanticIndexedFileCount, 12);
    assert.equal(expandedSwift?.semanticFileGapReasons, undefined);

    const workerRefresh = createIsolatedCodeMapRefreshExecutor({
      ...baseEnv,
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: join(temp, "worker-storage"),
      QUESTBOARD_SOURCEKIT_MAX_FILES: "20",
      QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "128",
    }, { timeoutMs: 14_000 });
    const receipt = await workerRefresh(request);
    assert.equal(receipt.mode, "full");
    assert.equal(receipt.nodeCount, expanded.graph.nodes.length);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Swift runtime settings report configured, unset, and invalid numeric Swift budgets", async () => {
  const { executeQuestBoardAgentTool } = await import("../src/adapters/agent-tools.js");
  const { QuestBoardService } = await import("../src/application/quest-board-service.js");
  const { SqliteQuestBoardRepository } = await import("../src/storage/sqlite/sqlite-quest-board-repository.js");
  const keys = [
    "QUESTBOARD_SOURCEKIT_MAX_FILES",
    "QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS",
    "QUESTBOARD_SOURCEKIT_MAX_FILE_KIB",
    "QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS",
    "QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS",
  ] as const;
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const service = new QuestBoardService(new SqliteQuestBoardRepository());
  try {
    for (const k of keys) delete process.env[k];
    process.env.QUESTBOARD_SOURCEKIT_MAX_FILES = "400";
    process.env.QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS = "30000";
    process.env.QUESTBOARD_SOURCEKIT_MAX_FILE_KIB = "99999"; // out of range -> invalid
    const { runtimeSettings: settings } = await executeQuestBoardAgentTool(
      { service }, "questboard_get_code_map_runtime_settings", {},
    ) as { runtimeSettings: { environment: { numeric: Record<string, { state: string; value?: number; defaultValue: number }> } } };
    assert.deepEqual(settings.environment.numeric.QUESTBOARD_SOURCEKIT_MAX_FILES,
      { state: "configured", value: 400, defaultValue: 150 });
    assert.deepEqual(settings.environment.numeric.QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS,
      { state: "configured", value: 30000, defaultValue: 20000 });
    assert.deepEqual(settings.environment.numeric.QUESTBOARD_SOURCEKIT_MAX_FILE_KIB,
      { state: "invalid", defaultValue: 768 });
    assert.deepEqual(settings.environment.numeric.QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
      { state: "unset", defaultValue: 256 });
    assert.deepEqual(settings.environment.numeric.QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
      { state: "unset", defaultValue: 20000 });
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
