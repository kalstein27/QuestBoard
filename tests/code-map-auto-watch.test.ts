import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { CodeMapAutoRefreshCoordinator } from "../src/server/code-map-auto-refresh.js";
import { scanCodeMapManifest } from "../src/server/code-map-manifest-scanner.js";
import { codeMapAutoRefreshPersistence, type QuestBoardCodeMapConfig } from "../src/server/code-map-config.js";
import { QuestBoardService } from "../src/application/quest-board-service.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";
import type { CodeMapService } from "../src/application/code-map-service.js";
import type { CodeIndexRequest } from "../src/application/code-intelligence.js";
import type { CodeMapManifestScanResult } from "../src/server/code-map-manifest-scanner.js";

const actor = { id: "fixture", provider: "test" };
const tick = () => sleep(30);
const config = (root: string): QuestBoardCodeMapConfig => ({
  provider: "scip-php", executable: "unused", storageRoot: join(root, "storage"),
});

class FakeRefresh {
  readonly calls: CodeIndexRequest[] = [];
  receipt?: { jobId: string; state: "running" | "succeeded" | "failed"; finishedAt?: string };
  startRefresh(request: CodeIndexRequest) {
    this.calls.push(request);
    this.receipt = { jobId: "test-" + this.calls.length, state: "running" };
    return this.receipt;
  }
  refreshJob() { return this.receipt; }
  finish(state: "succeeded" | "failed" = "succeeded") {
    if (this.receipt) {
      this.receipt.state = state;
      this.receipt.finishedAt = new Date().toISOString();
    }
  }
}

class FakeWatcher extends EventEmitter {
  closed = false;
  close() { this.closed = true; }
  change(name: string | null) { if (!this.closed) this.emit("change", "change", name); }
}

test("auto Code Map starts exactly one full index after project registration and does not touch unrelated files", async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-auto-start-"));
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  const refresh = new FakeRefresh();
  const watchers: FakeWatcher[] = [];
  let scans = 0;
  const inspectedHints: string[][] = [];
  let result: CodeMapManifestScanResult = { kind: "full", reason: "no_snapshot" };
  const coordinator = new CodeMapAutoRefreshCoordinator({
    listProjects: () => repo.listProjects(),
    refresh: refresh as unknown as Pick<CodeMapService, "startRefresh" | "refreshJob">,
    config: config(root), debounceMs: 5, reconcileMs: 60_000,
    scan: async request => { scans++; inspectedHints.push([...request.hintPaths ?? []]); return result; },
    watch: () => { const watcher = new FakeWatcher(); watchers.push(watcher); return watcher; },
  });
  try {
    coordinator.start();
    service.setProjectChangeListener(project => coordinator.projectChanged(project));
    const project = service.createProject({ name: "Initial", rootPath: root }, actor);
    await tick();
    assert.equal(scans, 1);
    assert.equal(refresh.calls.length, 1);
    assert.equal(refresh.calls[0]?.changes, undefined);
    assert.equal(refresh.calls[0]?.projectId, project.id);
    assert.equal(watchers.length, 1);
    watchers[0]?.change("node_modules/package.js");
    watchers[0]?.change(".env");
    await tick();
    assert.equal(scans, 1, "ignored changes must not start a source scan");
    watchers[0]?.change("src/main.ts");
    watchers[0]?.change("src/main.ts");
    watchers[0]?.change("src/main.ts");
    await tick();
    assert.equal(refresh.calls.length, 1, "in-flight refresh must be reused");
    refresh.finish();
    result = { kind: "current", changedPathCount: 0 };
    coordinator.reconcileProjects();
    await tick();
    assert.equal(refresh.calls.length, 1, "fresh index must not run again");
    assert.deepEqual(inspectedHints.at(-1), [],
      "a watch hint already covered by the successful refresh must not force a second full index");
    service.updateProject(project.id, { description: "metadata only" }, actor);
    await tick();
    assert.equal(watchers.length, 1, "metadata-only changes must not replace a watcher");
  } finally {
    coordinator.stop();
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(watchers.every(watcher => watcher.closed), "shutdown must close every watcher");
});

test("auto Code Map handles scope changes, archived projects, watcher failure and missing roots", async () => {
  const temp = mkdtempSync(join(tmpdir(), "qb-auto-rebind-"));
  const rootA = join(temp, "a"), rootB = join(temp, "b");
  mkdirSync(rootA); mkdirSync(rootB);
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  const refresh = new FakeRefresh();
  const watchers: FakeWatcher[] = [];
  const errors: string[] = [];
  let inspections = 0;
  const coordinator = new CodeMapAutoRefreshCoordinator({
    listProjects: () => repo.listProjects(),
    refresh: refresh as unknown as Pick<CodeMapService, "startRefresh" | "refreshJob">,
    config: config(temp), debounceMs: 4, reconcileMs: 60_000,
    scan: async () => { inspections++; return { kind: "current", changedPathCount: 0 }; },
    onError: (_, code) => errors.push(code),
    watch: () => { const watcher = new FakeWatcher(); watchers.push(watcher); return watcher; },
  });
  try {
    const project = service.createProject({ name: "Rebind", rootPath: rootA }, actor);
    coordinator.start();
    await tick();
    assert.equal(inspections, 1);
    service.setProjectChangeListener(p => coordinator.projectChanged(p));
    service.updateProject(project.id, { rootPath: rootB }, actor);
    await tick();
    assert.equal(watchers[0]?.closed, true);
    assert.equal(watchers[1]?.closed, false);
    service.editCodeMapExcludedPaths(project.id, "add", ["generated/**"], actor);
    await tick();
    assert.equal(watchers[1]?.closed, true);
    assert.equal(watchers[2]?.closed, false);
    watchers[2]?.emit("error", new Error("watch failed"));
    assert.equal(watchers[2]?.closed, true);
    assert.ok(errors.includes("watcher_unavailable"));
    coordinator.reconcileProjects();
    await tick();
    assert.equal(watchers.length, 4, "periodic reconciliation must restore a dead watcher");
    // Replacing a directory at the same absolute path changes its inode;
    // the old watcher must not remain pinned to the renamed checkout.
    renameSync(rootB, rootB + "-old");
    mkdirSync(rootB);
    coordinator.reconcileProjects();
    await tick();
    assert.equal(watchers[3]?.closed, true);
    assert.equal(watchers.length, 5);
    service.updateProject(project.id, { status: "archived" }, actor);
    assert.equal(watchers[4]?.closed, true);
    service.updateProject(project.id, { status: "active", rootPath: join(temp, "missing") }, actor);
    assert.ok(errors.includes("project_root_unavailable"));
    assert.equal(refresh.calls.length, 0);
  } finally {
    coordinator.stop();
    repo.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("manual refresh finishing during a manifest scan never causes a redundant automatic full index", async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-auto-manual-race-"));
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  const project = service.createProject({ name: "Manual race", rootPath: root }, actor);
  const refresh = new FakeRefresh();
  let completeScan!: (result: CodeMapManifestScanResult) => void;
  let runs = 0;
  const coordinator = new CodeMapAutoRefreshCoordinator({
    listProjects: () => repo.listProjects(),
    refresh: refresh as unknown as Pick<CodeMapService, "startRefresh" | "refreshJob">,
    config: config(root), debounceMs: 4, reconcileMs: 60_000,
    watch: () => new FakeWatcher(),
    scan: async () => {
      runs++;
      return runs === 1 ? new Promise(resolve => { completeScan = resolve; })
        : { kind: "current", changedPathCount: 0 };
    },
  });
  try {
    coordinator.start();
    await tick();
    assert.equal(runs, 1);
    refresh.startRefresh({ projectId: project.id, rootPath: realpathSync.native(root) });
    refresh.finish();
    completeScan({ kind: "full", reason: "stale_worker_baseline" });
    await sleep(1100);
    assert.equal(runs, 2, "new receipt requires a new baseline inspection");
    assert.equal(refresh.calls.length, 1, "older worker result must never trigger a second full index");
  } finally {
    coordinator.stop();
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("manifest worker checks pinned snapshot, detects rename/delete and refuses same-metadata event certainty", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "qb-auto-manifest-"));
  const root = join(tmp, "source"), storage = join(tmp, "storage");
  const cfg = config(tmp), projectId = "manifest-fixture";
  mkdirSync(root); mkdirSync(join(root, "src"));
  const source = join(root, "src", "Entry.ts");
  writeFileSync(source, "export const n = 1;\n");
  try {
    const request = { projectId, rootPath: realpathSync.native(root),
      excludedPaths: [], config: cfg };
    assert.equal((await scanCodeMapManifest(request)).kind, "full");
    const persistence = codeMapAutoRefreshPersistence(cfg);
    const manifest = persistence.sourceState.sourceManifest!(request.rootPath, []);
    persistence.store.save(projectId, {
      formatVersion: 1,
      graphSchemaVersion: 1,
      projectId,
      rootIdentity: persistence.sourceState.rootIdentity(request.rootPath),
      providerConfigFingerprint: persistence.providerConfigFingerprint,
      sourceManifest: manifest,
      sourceManifestFingerprint: manifest.fingerprint,
      indexedExcludedPaths: [],
      persistedAt: "2026-12-09T00:00:00.000Z",
      snapshotId: "fixture-snapshot",
      graphDigest: "fixture-digest",
      graph: { schemaVersion: 1, projectId, rootPath: request.rootPath,
        indexedAt: "2026-12-09T00:00:00.000Z", nodes: [], relations: [] },
    } as Parameters<typeof persistence.store.save>[1]);
    assert.equal((await scanCodeMapManifest(request)).kind, "current");
    assert.deepEqual(await scanCodeMapManifest({ ...request, hintPaths: ["src/Entry.ts"] }),
      { kind: "full", reason: "unverified_same_metadata_watch_event" });
    assert.equal((await scanCodeMapManifest({ ...request, hintPaths: ["ignored-file.php"] })).kind, "current");
    writeFileSync(source, "export const n = 123;\n");
    const changed = await scanCodeMapManifest(request);
    assert.equal(changed.kind, "changed");
    if (changed.kind === "changed") assert.deepEqual(changed.changedPaths, ["src/Entry.ts"]);
    renameSync(source, join(root, "src", "Renamed.ts"));
    const renamed = await scanCodeMapManifest(request);
    assert.equal(renamed.kind, "changed");
    if (renamed.kind === "changed") assert.equal(renamed.changedPathCount, 2);
    unlinkSync(join(root, "src", "Renamed.ts"));
    const removed = await scanCodeMapManifest(request);
    assert.equal(removed.kind, "changed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("project mutation notification fires after commit and cannot invalidate an already saved change", () => {
  const repo = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repo);
  let observed = false;
  service.setProjectChangeListener(project => {
    observed = Boolean(repo.getProject(project.id));
    throw new Error("listener failure");
  });
  try {
    const project = service.createProject({ name: "Persisted" }, actor);
    assert.equal(observed, true);
    assert.equal(service.getProject(project.id).name, "Persisted");
  } finally { repo.close(); }
});
