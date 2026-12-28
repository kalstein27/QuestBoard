import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, statSync, existsSync, symlinkSync, copyFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createConfiguredCodeMapRuntime } from "../src/server/code-map-config.js";
import {
  FileSystemCodeMapPersistedSnapshotStore,
  FileSystemCodeMapSourceStateProvider,
} from "../src/adapters/code-intelligence/code-map-persistence.js";
import { DirtyManifestTracker } from "../src/adapters/code-intelligence/code-map-file-watcher.js";
import { isolatedCodeMapEnv, isolatedWorkerExit } from "../src/server/code-map-isolated-env.js";
import {
  resolveIsolatedRefreshTimeoutMs,
  resolveIsolatedRefreshConcurrency,
  resolveIsolatedRefreshIdleTimeoutMs,
  createIsolatedCodeMapRefreshExecutor,
  stopIsolatedCodeMapRefreshWorkers,
} from "../src/server/code-map-isolated-refresh.js";
import type { CodeMapManualRelationReader } from "../src/application/code-map-augmentation.js";
import type { QuestBoardRepository } from "../src/application/quest-board-repository.js";
import type { CodeMapService } from "../src/application/code-map-service.js";

const TEST_TIMEOUT_MS = 40_000;

test("G1/G5 worker environment and timeout use explicit bounded settings", () => {
  const env = isolatedCodeMapEnv({
    PATH: "/empty", QUESTBOARD_PHP_EXECUTABLE: "/tools/php",
    QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION: "1",
    QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES: "250",
    QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE: "/tools/sourcekit-lsp",
    QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS: '[{"sourcePrefixes":["MacHost/"],"logsPath":"MacLogs"}]',
    QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE: "/tools/xcode-build-server",
    QUESTBOARD_SOURCEKIT_MAX_FILES: "500",
    QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: "30000",
    QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: "2048",
    QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS: "512",
    QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS: "45000",
    UNRELATED_SECRET: "must not be inherited",
  });
  assert.equal(env.QUESTBOARD_PHP_EXECUTABLE, "/tools/php");
  assert.equal(env.QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION, "1");
  assert.equal(env.QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES, "250");
  assert.equal(env.QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE, "/tools/sourcekit-lsp");
  assert.equal(env.QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS,
    '[{"sourcePrefixes":["MacHost/"],"logsPath":"MacLogs"}]');
  assert.equal(env.QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE, "/tools/xcode-build-server");
  assert.equal(env.QUESTBOARD_SOURCEKIT_MAX_FILES, "500");
  assert.equal(env.QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS, "30000");
  assert.equal(env.QUESTBOARD_SOURCEKIT_MAX_FILE_KIB, "2048");
  assert.equal(env.QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS, "512");
  assert.equal(env.QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS, "45000");
  assert.equal(env.UNRELATED_SECRET, undefined);
  assert.equal(resolveIsolatedRefreshTimeoutMs({}), 240_000);
  assert.equal(resolveIsolatedRefreshTimeoutMs({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: "600000" }), 600_000);
  assert.equal(resolveIsolatedRefreshTimeoutMs({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: "600000" }, 200), 200);
  assert.equal(resolveIsolatedRefreshTimeoutMs({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: "1800000" }), 1_800_000);
  for (const raw of ["99", "1800001", "1e4", "invalid"]) {
    assert.throws(() => resolveIsolatedRefreshTimeoutMs({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: raw }), /REFRESH_TIMEOUT_MS/);
  }
  const oom = isolatedWorkerExit("refresh", null, "SIGABRT", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");
  assert.match(oom.message, /heap out of memory/);
  assert.match(oom.message, /QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB/);
  assert.match(oom.message, /SIGABRT/);
  assert.doesNotMatch(isolatedWorkerExit("refresh", 1, null, "other failure").message, /heap out of memory/);
});

test("G1/G2 actual isolated PHP refresh uses the explicit executable without PHP on PATH", { timeout: TEST_TIMEOUT_MS }, async t => {
  const autoload = process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if (!autoload || process.platform === "win32") { t.skip("POSIX native SCIP fixture unavailable"); return; }
  const vendor = dirname(realpathSync.native(autoload));
  if (!existsSync(join(vendor, "bin/scip-php")) || !existsSync(join(dirname(vendor), "composer.lock"))) {
    t.skip("Native SCIP fixture unavailable"); return;
  }
  const temp = mkdtempSync(join(tmpdir(), "qb-g1-php-"));
  try {
    const root = join(temp, "project");
    const storage = join(temp, "storage");
    const emptyPath = join(temp, "empty-path");
    mkdirSync(root); mkdirSync(emptyPath); mkdirSync(join(root, "src"));
    symlinkSync(vendor, join(root, "vendor"), "dir");
    copyFileSync(join(dirname(vendor), "composer.lock"), join(root, "composer.lock"));
    writeFileSync(join(root, "composer.json"), JSON.stringify({ name: "questboard/g1-fixture", autoload: { classmap: ["src/"] } }));
    writeFileSync(join(root, "src", "Sample.php"), "<?php final class Sample { public function go(): void {} }");
    const php = execFileSync("php", ["-r", "echo PHP_BINARY;"], { encoding: "utf8" }).trim();
    const indexer = join(temp, "scip-explicit");
    // The native indexer has its own explicit launcher; the separate AST
    // extraction must get QUESTBOARD_PHP_EXECUTABLE through the worker env.
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    writeFileSync(indexer, "#!/bin/sh\nexec " + quote(php) + " " + quote(join(vendor, "bin/scip-php")) + ' "$@"\n', { mode: 0o700 });
    const env = { HOME: process.env.HOME, PATH: emptyPath, QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php", QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
      QUESTBOARD_SCIP_PHP_EXECUTABLE: indexer, QUESTBOARD_PHP_EXECUTABLE: php };
    const request = { projectId: "explicit-php", rootPath: realpathSync.native(root) };
    const good = await createIsolatedCodeMapRefreshExecutor(env)(request);
    assert.ok(good.nodeCount > 2);
    await assert.rejects(createIsolatedCodeMapRefreshExecutor({
      ...env, QUESTBOARD_PHP_EXECUTABLE: join(emptyPath, "missing-php"),
    })(request), /Executable spawn failed \(ENOENT\): missing-php/);
    await assert.rejects(createIsolatedCodeMapRefreshExecutor({
      ...env, QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: "100",
    })({ ...request, projectId: "timeout-php" }), /timed out after 100 ms/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

async function terminal(service: CodeMapService, projectId: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const receipt = service.refreshJob(projectId);
    if (receipt?.state !== "running") return receipt;
    await sleep(25);
  }
  throw new Error("Isolated refresh did not reach a terminal state");
}

test("isolated Code Map refresh publishes a pinned file-only snapshot without graph IPC", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-isolated-php-root-"));
  const storage = mkdtempSync(join(tmpdir(), "qb-isolated-php-storage-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "composer.json"), '{"name":"example/isolated"}\n');
    writeFileSync(join(root, "src", "Handler.php"), "<?php final class Handler {}\n");
    const projectId = "isolated-php-fixture";
    const canonicalRoot = realpathSync.native(root);
    let scope: string[] = [];
    let changeScopeAtPublication = false;
    const snapshotDirectory = join(storage, "snapshots", createHash("sha256").update(projectId).digest("hex"));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
      QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE: "1",
    };
    const projectReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => {
        if (changeScopeAtPublication && existsSync(snapshotDirectory)
          && readdirSync(snapshotDirectory).some(file => file.endsWith(".staged"))) scope = ["src"];
        return id === projectId ? { id, rootPath: canonicalRoot, codeMapExcludedPaths: scope } : undefined;
      },
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const service = createConfiguredCodeMapRuntime(env, projectReader).service!;
    let childMaxRssMiB: number | undefined;
    let tracePath: string | undefined;
    service.setIsolatedRefreshExecutor(createIsolatedCodeMapRefreshExecutor(env, {
      timeoutMs: 20_000,
      onProcessMetrics: (metrics) => {
        childMaxRssMiB = metrics.childMaxRssMiB;
        tracePath = metrics.tracePath;
      },
    }));
    const first = service.startRefresh({ projectId, rootPath: canonicalRoot });
    const repeated = service.startRefresh({ projectId, rootPath: canonicalRoot });
    assert.equal(repeated.jobId, first.jobId, "repeat while running reuses the exact job");
    const done = await terminal(service, projectId);
    assert.equal(done?.state, "succeeded", JSON.stringify(done?.error));
    assert.ok(done?.indexedAt);
    assert.ok(done?.diagnostics?.stages.some(stage => stage.stage === "file_inventory"));
    assert.ok(done?.diagnostics?.stages.some(stage => stage.stage === "snapshot_save"));
    assert.deepEqual(done?.diagnostics?.indexers, [], "no external indexer executed");
    assert.ok(childMaxRssMiB && childMaxRssMiB > 0, "child process RSS metric is present");
    assert.ok(tracePath, "Opt-in trace path is reported");
    const diagnostics = join(storage, "diagnostics");
    assert.equal(readdirSync(diagnostics).length, 1);
    assert.equal(statSync(tracePath).mode & 0o777, 0o600);
    const trace = readFileSync(tracePath, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event: string; state?: string;
        sampleCount?: number; childMaxRssMiB?: number; processCount?: number });
    assert.equal(trace[0]?.event, "start");
    assert.ok(trace.some(entry => entry.event === "sample" && (entry.processCount ?? 0) >= 1));
    assert.equal(trace.at(-1)?.event, "end");
    assert.equal(trace.at(-1)?.state, "succeeded");
    assert.equal(trace.at(-1)?.sampleCount, trace.filter(entry => entry.event === "sample").length);
    assert.equal(trace.at(-1)?.childMaxRssMiB, childMaxRssMiB);
    const snapshot = service.getCached(projectId);
    assert.ok(snapshot);
    assert.ok(snapshot.graph.nodes.some((node) =>
      node.kind === "file" && node.location?.path === "src/Handler.php"));
    assert.equal(snapshot.graph.relations.length, 0, "no installed SCIP: no invented calls");
    assert.ok(service.snapshotIdentity(projectId)?.snapshotId);
    assert.equal(service.refreshJob(projectId)?.nodeCount, snapshot.graph.nodes.length);
    const restored = createConfiguredCodeMapRuntime(env, projectReader).service!;
    assert.deepEqual(restored.refreshJob(projectId)?.diagnostics, done?.diagnostics,
      "stage diagnostics remain available after a daemon restart");
    assert.equal(restored.snapshotIdentity(projectId)?.snapshotId,
      service.snapshotIdentity(projectId)?.snapshotId, "persisted snapshot is reusable after process exit");
    assert.equal(restored.getCached(projectId)?.graph.nodes.length, snapshot.graph.nodes.length);
    const oldRevision = service.snapshotRevisionToken(projectId);
    writeFileSync(join(root, "src", "Handler.php"), "<?php final class Handler { public int $v = 1; }\n");
    changeScopeAtPublication = true;
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const rejected = await terminal(service, projectId);
    assert.equal(rejected?.state, "failed", JSON.stringify(rejected));
    assert.match(rejected?.error?.message ?? "", /Project root or index scope changed/);
    assert.deepEqual(scope, ["src"]);
    assert.equal(service.snapshotRevisionToken(projectId), oldRevision, "staged worker must not replace last-good");
    assert.ok(!readdirSync(snapshotDirectory).some(file => file.endsWith(".staged")));
    const traces = readdirSync(diagnostics);
    assert.equal(traces.length, 2, "Failed refresh also writes a new terminal trace");
    const failedTrace = traces.filter(name => join(diagnostics, name) !== tracePath)[0]!;
    const failedEnd = readFileSync(join(diagnostics, failedTrace), "utf8").trim().split("\n").at(-1)!;
    assert.equal((JSON.parse(failedEnd) as { state: string }).state, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
});

test("failed isolated refresh does not overwrite unrelated last-good snapshots", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-isolated-last-good-"));
  const storage = mkdtempSync(join(tmpdir(), "qb-isolated-last-good-cache-"));
  try {
    writeFileSync(join(root, "composer.json"), '{"name":"example/preserved"}\n');
    writeFileSync(join(root, "Main.php"), "<?php class Main {}\n");
    const projectId = "isolated-last-good";
    const wrongProject = "registered-invalid-root";
    const canonicalRoot = realpathSync.native(root);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
    };
    const projectReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === projectId ? { id, rootPath: canonicalRoot }
        : id === wrongProject ? { id, rootPath: join(canonicalRoot, "Main.php") } : undefined,
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const service = createConfiguredCodeMapRuntime(env, projectReader).service!;
    service.setIsolatedRefreshExecutor(createIsolatedCodeMapRefreshExecutor(env, { timeoutMs: 20_000 }));
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    assert.equal((await terminal(service, projectId))?.state, "succeeded");
    const beforeId = service.snapshotIdentity(projectId)?.snapshotId
      ?? (service.getCached(projectId), service.snapshotIdentity(projectId)?.snapshotId);
    assert.ok(beforeId);
    assert.throws(() => service.startRefresh({ projectId: "nonexistent-isolated-project", rootPath: canonicalRoot }),
      /Project root or index scope changed/);
    // Existing path that is a file, not a directory: passes the parent's
    // storage-root guard but fails inside the isolated index subprocess.
    service.startRefresh({ projectId: wrongProject, rootPath: join(canonicalRoot, "Main.php") });
    const failed = await terminal(service, wrongProject);
    assert.equal(failed?.state, "failed");
    assert.equal(service.getCached(projectId)?.graph.projectId, projectId);
    assert.equal(service.snapshotIdentity(projectId)?.snapshotId, beforeId);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
});

test("isolated Code Map executes a real TypeScript SCIP indexer in the child", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-isolated-real-ts-"));
  const storage = mkdtempSync(join(tmpdir(), "qb-isolated-real-ts-cache-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", strict: true },
      include: ["src/**/*.ts"],
    }));
    writeFileSync(join(root, "src", "handler.ts"),
      "export function helper(): number { return 42; }\nexport function handler(): number { return helper(); }\n");
    const canonicalRoot = realpathSync.native(root);
    const projectId = "isolated-ts-semantic";
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-typescript",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
      QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE: join(process.cwd(), "node_modules", ".bin", "scip-typescript"),
    };
    const projectReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === projectId ? { id, rootPath: canonicalRoot } : undefined,
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const service = createConfiguredCodeMapRuntime(env, projectReader).service!;
    service.setIsolatedRefreshExecutor(createIsolatedCodeMapRefreshExecutor(env, { timeoutMs: 25_000 }));
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const done = await terminal(service, projectId);
    assert.equal(done?.state, "succeeded", JSON.stringify(done?.error));
    assert.ok((done?.nodeCount ?? 0) > 2);
    assert.ok(done?.diagnostics?.stages.some(stage => stage.stage === "external_indexer"));
    assert.ok(done?.diagnostics?.stages.some(stage => stage.stage === "scip_normalization"));
    const indexerRun = done?.diagnostics?.indexers.find(run => run.providerId === "scip-typescript");
    assert.equal(indexerRun?.exitCode, 0);
    assert.ok((indexerRun?.elapsedMs ?? 0) > 0);
    assert.ok((indexerRun?.artifactBytes ?? 0) > 0);
    assert.match(indexerRun?.artifactSha256 ?? "", /^[0-9a-f]{64}$/);
    const restored = service.getCached(projectId);
    assert.ok(restored);
    assert.ok(restored.graph.nodes.some((node) => node.name === "handler"));
    assert.ok(restored.graph.relations.some((edge) => edge.kind === "calls"));
    assert.ok(restored.graph.providerRuns?.some((run) => run.providerId === "scip-typescript"));

    // Immediate no-op isolated refresh must short-circuit via snapshot-meta to a 0-load, 0-write cache-hit.
    const meta = new FileSystemCodeMapPersistedSnapshotStore(storage).loadMetadata(projectId);
    assert.ok(meta, "published isolated snapshot must persist revision-pinned snapshot-meta sidecar");
    const revBeforeCacheHit = service.snapshotRevisionToken(projectId);
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const hit = await terminal(service, projectId);
    assert.equal(hit?.state, "succeeded", JSON.stringify(hit?.error));
    assert.equal(hit?.mode, "cache-hit");
    assert.equal(hit?.changedCodeNodeCount, 0);
    assert.equal(hit?.incremental?.reason, "cache_hit");
    assert.equal(hit?.diagnostics?.stages.some(stage => stage.stage === "snapshot_save") ?? false, false,
      "0-write cache-hit must skip snapshot_save");
    const hitInventoryStage = hit?.diagnostics?.stages.find(stage => stage.stage === "file_inventory");
    assert.equal(hitInventoryStage?.samples, 1,
      "0-load metadata cache-hit must run only the single manifest check without loading snapshot.json or re-listing inventory");
    assert.equal(service.snapshotRevisionToken(projectId), revBeforeCacheHit,
      "0-write cache-hit must preserve exact on-disk snapshot inode and mtime");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
});

test("isolated refresh supports bounded cross-project concurrency and accurate queued-to-indexing phase", { timeout: TEST_TIMEOUT_MS }, async () => {
  assert.equal(resolveIsolatedRefreshConcurrency({}), 2);
  assert.equal(resolveIsolatedRefreshConcurrency({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY: "3" }), 3);
  assert.equal(resolveIsolatedRefreshConcurrency({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY: "4" }, 1), 1);
  assert.throws(() => resolveIsolatedRefreshConcurrency({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY: "0" }), RangeError);
  assert.throws(() => resolveIsolatedRefreshConcurrency({ QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_CONCURRENCY: "5" }), RangeError);

  const rootA = mkdtempSync(join(tmpdir(), "qb-iso-conc-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "qb-iso-conc-b-"));
  const storage = mkdtempSync(join(tmpdir(), "qb-iso-conc-cache-"));
  try {
    writeFileSync(join(rootA, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(rootB, "b.ts"), "export const b = 2;\n");
    const canonA = realpathSync.native(rootA);
    const canonB = realpathSync.native(rootB);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
    };
    const projectReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) =>
        id === "proj-a" ? { id, rootPath: canonA }
          : id === "proj-b" ? { id, rootPath: canonB } : undefined,
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const service = createConfiguredCodeMapRuntime(env, projectReader).service!;

    // Verify phase stays "queued" until the executor invokes onStart when a slot opens.
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const starts: string[] = [];
    const realExecutor = createIsolatedCodeMapRefreshExecutor(env, { timeoutMs: 20_000, maxConcurrent: 1 });
    service.setIsolatedRefreshExecutor(async (request, assertCurrent, onStart) => {
      if (request.projectId === "proj-a") {
        starts.push("proj-a");
        onStart?.();
        await gateA;
        return realExecutor(request, assertCurrent);
      }
      // Wait for proj-a to finish before invoking onStart, simulating a 1-slot queue.
      await gateA;
      starts.push("proj-b");
      return realExecutor(request, assertCurrent, onStart);
    });

    service.startRefresh({ projectId: "proj-a", rootPath: canonA });
    service.startRefresh({ projectId: "proj-b", rootPath: canonB });
    await sleep(30);
    assert.equal(service.refreshJob("proj-a")?.phase, "indexing", "active job must be in indexing phase");
    assert.equal(service.refreshJob("proj-b")?.phase, "queued", "waiting job must stay in queued phase");
    releaseA();
    const [doneA, doneB] = await Promise.all([terminal(service, "proj-a"), terminal(service, "proj-b")]);
    assert.equal(doneA?.state, "succeeded", JSON.stringify(doneA?.error));
    assert.equal(doneB?.state, "succeeded", JSON.stringify(doneB?.error));
    assert.deepEqual(starts, ["proj-a", "proj-b"]);

    // Verify default 2-slot executor runs two distinct projects concurrently without errors.
    const service2 = createConfiguredCodeMapRuntime(env, projectReader).service!;
    service2.setIsolatedRefreshExecutor(createIsolatedCodeMapRefreshExecutor(env, { timeoutMs: 20_000, maxConcurrent: 2 }));
    service2.startRefresh({ projectId: "proj-a", rootPath: canonA });
    service2.startRefresh({ projectId: "proj-b", rootPath: canonB });
    const [parA, parB] = await Promise.all([terminal(service2, "proj-a"), terminal(service2, "proj-b")]);
    assert.equal(parA?.state, "succeeded", JSON.stringify(parA?.error));
    assert.equal(parB?.state, "succeeded", JSON.stringify(parB?.error));
    assert.equal(parA?.mode, "cache-hit");
    assert.equal(parB?.mode, "cache-hit");
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
});

test("Phase B: persistent isolated refresh worker (--keep-alive) reuses PID across refreshes and respawns cleanly after kill", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-phase-b-keepalive-"));
  const storage = mkdtempSync(join(tmpdir(), "qb-phase-b-storage-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "A.ts"), "export const a = 1;\n");
    const canonicalRoot = realpathSync.native(root);
    const projectId = "proj-keepalive";
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      QUESTBOARD_CODE_MAP: "1",
      QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php",
      QUESTBOARD_CODE_MAP_STORAGE_ROOT: storage,
      QUESTBOARD_CODE_MAP_REFRESH_WORKER_IDLE_MS: "30000",
    };
    assert.equal(resolveIsolatedRefreshIdleTimeoutMs(env, 0), 30_000);
    assert.throws(() => resolveIsolatedRefreshIdleTimeoutMs({ QUESTBOARD_CODE_MAP_REFRESH_WORKER_IDLE_MS: "-1" }), RangeError);

    const projectReader = {
      listCodeMapManualRelations: () => [],
      getProject: (id: string) => id === projectId ? { id, rootPath: canonicalRoot } : undefined,
    } as unknown as CodeMapManualRelationReader & Pick<QuestBoardRepository, "getProject">;
    const service = createConfiguredCodeMapRuntime(env, projectReader).service!;
    const startedWorkers: Array<{ pid: number; keepAlive: boolean }> = [];
    service.setIsolatedRefreshExecutor(createIsolatedCodeMapRefreshExecutor(env, {
      timeoutMs: 20_000,
      idleTimeoutMs: 30_000,
      onWorkerStarted: (info) => startedWorkers.push({ pid: info.pid, keepAlive: info.keepAlive }),
    }));

    // 1. Initial refresh spawns 1 keep-alive worker.
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const first = await terminal(service, projectId);
    assert.equal(first?.state, "succeeded", JSON.stringify(first?.error));
    assert.equal(startedWorkers.length, 1);
    assert.equal(startedWorkers[0]?.keepAlive, true);

    // 2. Unchanged refresh reuses exact same resident worker PID (zero fork overhead).
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const second = await terminal(service, projectId);
    assert.equal(second?.state, "succeeded", JSON.stringify(second?.error));
    assert.equal(second?.mode, "cache-hit");
    assert.equal(startedWorkers.length, 1, "cache-hit must reuse resident worker without forking");

    // 3. File edit reuses exact same resident worker PID and publishes updated snapshot.
    writeFileSync(join(root, "src", "B.ts"), "export const b = 2;\n");
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const third = await terminal(service, projectId);
    assert.equal(third?.state, "succeeded", JSON.stringify(third?.error));
    assert.equal(startedWorkers.length, 1, "subsequent refresh must reuse resident worker without forking");
    assert.ok((third?.nodeCount ?? 0) > (first?.nodeCount ?? 0));

    // 4. Killing the resident worker causes the next refresh to respawn cleanly.
    const oldPid = startedWorkers[0]!.pid;
    try { process.kill(oldPid, "SIGKILL"); } catch { /* ignore */ }
    await sleep(50);
    service.startRefresh({ projectId, rootPath: canonicalRoot });
    const fourth = await terminal(service, projectId);
    assert.equal(fourth?.state, "succeeded", JSON.stringify(fourth?.error));
    assert.equal(startedWorkers.length, 2, "must spawn fresh worker after unexpected exit");
    assert.notEqual(startedWorkers[1]?.pid, oldPid);
  } finally {
    stopIsolatedCodeMapRefreshWorkers();
    rmSync(root, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
});

test("Phase B: DirtyManifestTracker avoids full scans on unchanged/single-file edits and fails closed on directory creation or invalidation", async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-phase-b-watcher-"));
  const fallback = new FileSystemCodeMapSourceStateProvider();
  const tracker = new DirtyManifestTracker({ fallback });
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "One.php"), "<?php class One {}\n");
    writeFileSync(join(root, "src", "Two.php"), "<?php class Two {}\n");
    const canonicalRoot = realpathSync.native(root);

    // 1. Initial scan hydrates entryMap and attaches watcher.
    const m1 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 1);
    assert.equal(tracker.stats.fastScans, 0);
    assert.deepEqual(m1, fallback.sourceManifest(canonicalRoot, []));

    // 2. Second scan with no edits hits fast path with 0 full rescans.
    const m2 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 1);
    assert.equal(tracker.stats.fastScans, 1);
    assert.equal(m2.fingerprint, m1.fingerprint);

    // 3. Modifying One.php (hinted via markDirty to avoid OS FSEvents coalescing flakiness) updates exact manifest in fast path!
    writeFileSync(join(root, "src", "One.php"), "<?php class One { public int $x = 1; }\n");
    tracker.markDirty(canonicalRoot, ["src/One.php"]);
    const m3 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 1, "single-file edit must not trigger a full directory scan");
    assert.equal(tracker.stats.fastScans, 2);
    assert.notEqual(m3.fingerprint, m1.fingerprint);
    assert.deepEqual(m3, fallback.sourceManifest(canonicalRoot, []), "fast manifest must match full fallback byte-for-byte");

    // 4. Deleting Two.php updates exact manifest in fast path!
    rmSync(join(root, "src", "Two.php"));
    tracker.markDirty(canonicalRoot, ["src/Two.php"]);
    const m4 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 1);
    assert.deepEqual(m4, fallback.sourceManifest(canonicalRoot, []));

    // 5. Creating a new subdirectory fails closed to full rescan so nested files are never missed!
    mkdirSync(join(root, "src", "Nested"));
    writeFileSync(join(root, "src", "Nested", "Three.php"), "<?php class Three {}\n");
    tracker.markDirty(canonicalRoot, ["src/Nested"]);
    const m5 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 2, "new directory must fail closed to a full rescan");
    assert.deepEqual(m5, fallback.sourceManifest(canonicalRoot, []));

    // 6. Explicit invalidate() fails closed to full rescan.
    tracker.invalidate(canonicalRoot);
    const m6 = tracker.sourceManifest(canonicalRoot, []);
    assert.equal(tracker.stats.fullScans, 3);
    assert.equal(m6.fingerprint, m5.fingerprint);
  } finally {
    tracker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
