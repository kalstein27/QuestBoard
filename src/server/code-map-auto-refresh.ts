import { watch, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Project } from "../core/domain.js";
import type { CodeMapService } from "../application/code-map-service.js";
import { normalizeCodeMapExcludedPaths, isCodeMapPathExcluded } from "../application/code-map-path-scope.js";
import { safeCodeMapPath } from "../adapters/code-intelligence/file-inventory.js";
import type { QuestBoardCodeMapConfig } from "./code-map-config.js";
import {
  scanCodeMapManifest, type CodeMapManifestScanRequest, type CodeMapManifestScanResult,
} from "./code-map-manifest-scanner.js";

type RefreshService = Pick<CodeMapService, "startRefresh" | "refreshJob">;
type WatchHandle = {
  close(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
};
type WatchFactory = (
  rootPath: string, changed: (event: string, filename: string | Buffer | null) => void,
) => WatchHandle;

export interface CodeMapAutoRefreshOptions {
  listProjects: () => readonly Project[];
  refresh: RefreshService;
  config: QuestBoardCodeMapConfig;
  scan?: (input: CodeMapManifestScanRequest, signal: AbortSignal) => Promise<CodeMapManifestScanResult>;
  watch?: WatchFactory;
  debounceMs?: number;
  reconcileMs?: number;
  onError?: (projectId: string, code: string) => void;
}

interface WatchedProject {
  project: Project;
  canonicalRoot: string;
  key: string;
  watcher?: WatchHandle;
  timer?: NodeJS.Timeout;
  abort?: AbortController;
  scanning: boolean;
  retryAfter: number;
  lastFailedJobId?: string;
  hinted: Set<string>;
  ambiguousHint: boolean;
  lastHintAt?: number;
  rescan: boolean;
}

/**
 * Opt-in daemon owner of initial/full Code Map refresh. The watcher just wakes
 * a disposable manifest worker. No graph load, git command or file traversal
 * is performed in a filesystem event callback or the Node daemon loop.
 *
 * Triggers `startRefresh`, which automatically selects zero-write cache-hit,
 * manifest-based incremental indexing, or full refresh on macOS, Windows, and Linux.
 */
export class CodeMapAutoRefreshCoordinator {
  readonly #options: CodeMapAutoRefreshOptions;
  readonly #projects = new Map<string, WatchedProject>();
  readonly #debounceMs: number;
  readonly #reconcileMs: number;
  #reconciler: NodeJS.Timeout | undefined;
  #started = false;

  constructor(options: CodeMapAutoRefreshOptions) {
    this.#options = options;
    this.#debounceMs = options.debounceMs ?? 2000;
    this.#reconcileMs = options.reconcileMs ?? 300_000;
    if (!Number.isFinite(this.#debounceMs) || this.#debounceMs < 0 ||
      !Number.isFinite(this.#reconcileMs) || this.#reconcileMs < 100) {
      throw new TypeError("Invalid Code Map automatic refresh timings");
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.reconcileProjects();
    this.#reconciler = setInterval(() => this.reconcileProjects(), this.#reconcileMs);
    this.#reconciler.unref();
  }

  /** The project mutation's DB transaction has already committed. */
  projectChanged(project: Project): void {
    if (!this.#started) return;
    this.#register(project);
  }

  reconcileProjects(): void {
    if (!this.#started) return;
    const projects = this.#options.listProjects();
    const ids = new Set(projects.map(project => project.id));
    for (const [id, entry] of this.#projects) {
      if (!ids.has(id)) this.#remove(entry);
    }
    for (const project of projects) {
      const entry = this.#register(project);
      if (entry) this.#schedule(entry, 0);
    }
  }

  stop(): void {
    this.#started = false;
    if (this.#reconciler) clearInterval(this.#reconciler);
    this.#reconciler = undefined;
    for (const entry of this.#projects.values()) this.#dispose(entry);
    this.#projects.clear();
  }

  #remove(entry: WatchedProject): void {
    this.#dispose(entry);
    this.#projects.delete(entry.project.id);
  }

  #dispose(entry: WatchedProject): void {
    if (entry.timer) clearTimeout(entry.timer);
    delete entry.timer;
    entry.abort?.abort();
    delete entry.abort;
    entry.watcher?.close();
    delete entry.watcher;
  }

  #register(project: Project): WatchedProject | undefined {
    const previous = this.#projects.get(project.id);
    if (project.status !== "active" || !project.rootPath) {
      if (previous) this.#remove(previous);
      return undefined;
    }
    let root: string;
    let rootDevice: string;
    let rootInode: string;
    try {
      root = realpathSync.native(resolve(project.rootPath));
      const metadata = statSync(root, { bigint: true });
      if (!metadata.isDirectory()) throw new Error("Project root is not a directory");
      rootDevice = String(metadata.dev);
      rootInode = String(metadata.ino);
    }
    catch {
      if (previous) this.#remove(previous);
      this.#options.onError?.(project.id, "project_root_unavailable");
      return undefined;
    }
    const paths = normalizeCodeMapExcludedPaths(project.codeMapExcludedPaths ?? []);
    // Watches on some systems are inode-bound. Directory replacement at the
    // same canonical path must replace the watcher during reconciliation.
    const key = JSON.stringify([root, rootDevice, rootInode, paths]);
    if (previous?.key === key) {
      previous.project = project;
      if (!previous.watcher) this.#attachWatcher(previous);
      return previous;
    }
    if (previous) this.#remove(previous);
    const entry: WatchedProject = {
      project, canonicalRoot: root, key, scanning: false,
      retryAfter: 0, hinted: new Set(), ambiguousHint: false, rescan: false,
    };
    this.#projects.set(project.id, entry);
    this.#attachWatcher(entry);
    this.#schedule(entry, 0);
    return entry;
  }

  #attachWatcher(entry: WatchedProject): void {
    if (entry.watcher || !this.#started) return;
    const factory = this.#options.watch ?? ((root, changed) =>
      watch(root, { recursive: true }, changed));
    try {
      const watcher = factory(entry.canonicalRoot, (_event, filename) => {
        if (!this.#isCurrent(entry)) return;
        const relativePath = filename == null ? undefined
          : (Buffer.isBuffer(filename) ? filename.toString("utf8") : filename)
            .replaceAll("\\", "/").replace(/^\.\//, "");
        if (relativePath !== undefined) {
          if (!safeCodeMapPath(relativePath) ||
            isCodeMapPathExcluded(relativePath, entry.project.codeMapExcludedPaths ?? [])) return;
          if (entry.hinted.size < 128) entry.hinted.add(relativePath);
          else entry.ambiguousHint = true;
        } else entry.ambiguousHint = true;
        entry.lastHintAt = Date.now();
        this.#schedule(entry);
      });
      entry.watcher = watcher;
      watcher.on("error", () => {
        if (!this.#isCurrent(entry)) return;
        watcher.close();
        delete entry.watcher;
        this.#options.onError?.(entry.project.id, "watcher_unavailable");
        this.#schedule(entry, 0);
      });
    } catch {
      this.#options.onError?.(entry.project.id, "watcher_unavailable");
      // Periodic source-manifest reconciliation still works without a watcher.
    }
  }

  #isCurrent(entry: WatchedProject): boolean {
    return this.#started && this.#projects.get(entry.project.id) === entry;
  }

  #schedule(entry: WatchedProject, delay = this.#debounceMs): void {
    if (!this.#isCurrent(entry)) return;
    if (entry.scanning) { entry.rescan = true; return; }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      delete entry.timer;
      void this.#inspect(entry);
    }, delay);
    entry.timer.unref();
  }

  async #inspect(entry: WatchedProject): Promise<void> {
    if (!this.#isCurrent(entry) || entry.scanning) return;
    // A pending index is already making progress. Poll only its bounded receipt,
    // not the file tree or a new manifest worker every second.
    const receipt = this.#options.refresh.refreshJob(entry.project.id);
    if (receipt?.state === "running") {
      this.#schedule(entry, 1500);
      return;
    }
    if (receipt?.state === "failed" && receipt.jobId !== entry.lastFailedJobId) {
      entry.lastFailedJobId = receipt.jobId;
      entry.retryAfter = Date.now() + 60_000;
      this.#options.onError?.(entry.project.id, "refresh_failed");
    }
    if (receipt?.state === "succeeded") entry.retryAfter = 0;
    if (Date.now() < entry.retryAfter) {
      this.#schedule(entry, entry.retryAfter - Date.now());
      return;
    }
    entry.scanning = true;
    entry.rescan = false;
    const controller = new AbortController();
    entry.abort = controller;
    // An event before a completed index is already represented by its exact
    // saved manifest. Keep same-metadata suspicion only for later events.
    const accountedFor = receipt?.state === "succeeded" && entry.lastHintAt !== undefined
      && !!receipt.finishedAt && Date.parse(receipt.finishedAt) >= entry.lastHintAt;
    const hintPaths = accountedFor ? [] : [...entry.hinted];
    const ambiguousHint = !accountedFor && entry.ambiguousHint;
    entry.hinted.clear();
    entry.ambiguousHint = false;
    delete entry.lastHintAt;
    try {
      const scan = await (this.#options.scan ?? scanCodeMapManifest)({
        projectId: entry.project.id,
        rootPath: entry.canonicalRoot,
        excludedPaths: normalizeCodeMapExcludedPaths(entry.project.codeMapExcludedPaths ?? []),
        config: this.#options.config,
        hintPaths,
        ambiguousHint,
      }, controller.signal);
      if (!this.#isCurrent(entry)) return;
      if (scan.kind === "current") return;
      // A manual refresh may have started (or even finished) while the
      // worker was reading the old persisted manifest. Re-inspect the new
      // baseline instead of launching a redundant full index.
      const latest = this.#options.refresh.refreshJob(entry.project.id);
      if (latest?.state === "running" ||
        latest?.state === "succeeded" && latest.jobId !== receipt?.jobId) {
        entry.rescan = true;
        return;
      }
      try {
        this.#options.refresh.startRefresh({
          projectId: entry.project.id,
          rootPath: entry.canonicalRoot,
          excludedPaths: normalizeCodeMapExcludedPaths(entry.project.codeMapExcludedPaths ?? []),
        });
        // A change during the refresh must be reconciled after it settles.
        entry.rescan = true;
      } catch {
        entry.retryAfter = Date.now() + 60_000;
        this.#options.onError?.(entry.project.id, "refresh_start_failed");
      }
    } catch {
      if (this.#isCurrent(entry) && !controller.signal.aborted) {
        // A failed scan has established nothing. Keep even same-mtime hints
        // across retry rather than incorrectly declaring the source current.
        for (const path of hintPaths) entry.hinted.add(path);
        entry.ambiguousHint ||= ambiguousHint;
        if (entry.lastHintAt === undefined) entry.lastHintAt = Date.now();
        entry.retryAfter = Date.now() + 60_000;
        entry.rescan = true;
        this.#options.onError?.(entry.project.id, "manifest_scan_failed");
      }
    } finally {
      if (entry.abort === controller) delete entry.abort;
      entry.scanning = false;
      if (this.#isCurrent(entry) && entry.rescan) {
        entry.rescan = false;
        this.#schedule(entry, 1000);
      }
    }
  }
}
