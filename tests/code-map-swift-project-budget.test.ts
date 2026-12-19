import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConfiguredCodeMapService } from "../src/server/code-map-config.js";
import { createIsolatedCodeMapRefreshExecutor } from "../src/server/code-map-isolated-refresh.js";
import { isolatedCodeMapEnv } from "../src/server/code-map-isolated-env.js";

const target = "00000000-0000-4000-8000-000000000001";
const other = "11111111-1111-4111-8111-111111111111";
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

test("Swift budget settings do not affect configuration of TypeScript and PHP providers", () => {
  for (const provider of ["scip-typescript", "scip-php"] as const) {
    const service = createConfiguredCodeMapService({
      QUESTBOARD_CODE_MAP: "1", QUESTBOARD_CODE_MAP_PROVIDER: provider,
      [setting]: "not a Swift budget configuration",
    });
    assert.equal(service?.providerId, provider);
  }
});

// Exercise the real provider and disposable worker with a small stdio LSP
// fixture, without requiring Xcode, real index stores, or a running daemon.
test("Swift defaults to 200 with and without supplemental contexts, preserving explicit scoped limits", {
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
      [setting]: undefined,
    };
    const request = { projectId: target, rootPath };
    const service = createConfiguredCodeMapService(env)!;
    const configuredLimit = (maxFiles: number, path = rootPath) => ({
      ...env, [setting]: JSON.stringify({ [target]: { rootPath: path, maxFiles } }),
    });
    const rejectsForBudget = (operation: Promise<unknown>) => assert.rejects(operation, error => {
      assert.match(reasons(error), budgetExceeded);
      return true;
    });
    const swiftCoverage = (result: Awaited<ReturnType<typeof service.refresh>>) =>
      result.graph.coverage?.languages.find(lang => lang.language === "swift");

    // A lower explicit limit remains valid and applies only to supplemental runs.
    const lower = configuredLimit(150);
    await rejectsForBudget(createConfiguredCodeMapService(lower)!.refresh(request));
    const noSupplemental = createConfiguredCodeMapService({
      ...lower, QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS: undefined,
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: join(temp, "flat-storage"),
    })!;
    const flat = swiftCoverage(await noSupplemental.refresh(request));
    assert.equal(flat?.semanticEligibleFileCount, 200);
    assert.equal(flat?.semanticIndexedFileCount, 200);
    assert.equal(flat?.semanticFileGapReasons, undefined);

    const actual = await service.refresh(request);
    const swift = swiftCoverage(actual);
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
    await rejectsForBudget(service.refresh(request));
    assert.equal(service.getCached(target)?.graph.indexedAt, actual.graph.indexedAt);
    await rejectsForBudget(refreshChild(request));
    const flatOver = swiftCoverage(await noSupplemental.refresh(request));
    assert.equal(flatOver?.semanticEligibleFileCount, 201);
    assert.equal(flatOver?.semanticIndexedFileCount, 200);
    assert.deepEqual(flatOver?.semanticFileGapReasons, [{ reason: "file_limit", fileCount: 1 }]);

    // Neither a different project ID nor an alias in place of the canonical root inherits a higher limit.
    const higher = createConfiguredCodeMapService(configuredLimit(256))!;
    await rejectsForBudget(higher.refresh({ projectId: other, rootPath }));
    const wrongRoot = createConfiguredCodeMapService(configuredLimit(256, alias))!;
    await rejectsForBudget(wrongRoot.refresh(request));
    const expanded = swiftCoverage(await higher.refresh(request));
    assert.equal(expanded?.semanticEligibleFileCount, 201);
    assert.equal(expanded?.semanticIndexedFileCount, 201);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
