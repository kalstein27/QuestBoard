import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";
import type {
  CodeMapSourceManifest,
  CodeMapSourceStateProvider,
} from "../../application/code-map-persistence.js";
import { isCodeMapPathExcluded } from "../../application/code-map-path-scope.js";
import {
  DEFAULT_CODE_MAP_IGNORED_DIRECTORIES,
  safeCodeMapPath,
} from "./file-inventory.js";

const MAX_DIRTY_BEFORE_OVERFLOW = 512;
const MAX_RECENT_PATHS = 32;

const OVERFLOW_TRIGGER_BASENAMES = new Set([
  ".gitignore",
  ".gitattributes",
  "composer.json",
  "composer.lock",
  "questboard-code-map.json",
]);

interface WatchedRootState {
  readonly canonicalRoot: string;
  readonly excludedPaths: readonly string[];
  readonly excludeComposerVendor: boolean;
  readonly isGitRepo: boolean;
  entryMap: Map<string, string>;
  cachedManifest: CodeMapSourceManifest;
  dirtyPaths: Set<string>;
  recentPaths: string[];
  overflowed: boolean;
  watcher: FSWatcher | undefined;
}

function isGitIgnored(canonicalRoot: string, relativePath: string): "ignored" | "tracked_or_allowed" | "error" {
  try {
    execFileSync("git", ["-C", canonicalRoot, "check-ignore", "-q", "--", relativePath], {
      timeout: 5_000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return "ignored";
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return "tracked_or_allowed";
    return "error";
  }
}

function isGitRepositoryRoot(canonicalRoot: string): boolean {
  try {
    const top = execFileSync("git", ["-C", canonicalRoot, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return realpathSync.native(top) === canonicalRoot;
  } catch {
    return false;
  }
}

function parseManifestEntries(manifest: CodeMapSourceManifest): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of manifest.entries) {
    const idx = entry.indexOf("\0");
    if (idx <= 0) continue;
    map.set(entry.slice(0, idx), entry.slice(idx + 1));
  }
  return map;
}

function buildManifestFromEntryMap(entryMap: ReadonlyMap<string, string>, truncated: boolean): CodeMapSourceManifest {
  const sortedPaths = [...entryMap.keys()].sort();
  const entries: string[] = new Array(sortedPaths.length);
  const hash = createHash("sha256");
  for (let i = 0; i < sortedPaths.length; i++) {
    const path = sortedPaths[i]!;
    const entry = `${path}\0${entryMap.get(path)!}`;
    entries[i] = entry;
    hash.update(entry).update("\n");
  }
  return {
    fingerprint: hash.digest("hex"),
    entries,
    truncated,
  };
}

function recordRecentPath(recentPaths: string[], path: string): void {
  const idx = recentPaths.indexOf(path);
  if (idx >= 0) recentPaths.splice(idx, 1);
  recentPaths.unshift(path);
  if (recentPaths.length > MAX_RECENT_PATHS) {
    recentPaths.length = MAX_RECENT_PATHS;
  }
}

export interface DirtyManifestTrackerOptions {
  /** Underlying full-scan provider used on initial hydration and fail-closed overflow recovery. */
  fallback: CodeMapSourceStateProvider;
  ignoredDirectories?: ReadonlySet<string>;
  maxFiles?: number;
}

/**
 * OS-file-watcher-backed CodeMapSourceStateProvider.
 *
 * Uses native recursive fs.watch (ReadDirectoryChangesW on Windows, FSEvents on macOS)
 * to track only mutated relative paths between refreshes. Any watcher error,
 * missing filename, directory creation/rename, VCS/config mutation, or event
 * storm (> 512 paths) fails closed into a full fallback manifest scan.
 */
export class DirtyManifestTracker implements CodeMapSourceStateProvider {
  readonly #fallback: CodeMapSourceStateProvider;
  readonly #ignoredDirectories: ReadonlySet<string>;
  readonly #maxFiles: number;
  readonly #roots = new Map<string, WatchedRootState>();
  #fullScanCount = 0;
  #fastScanCount = 0;

  constructor(options: DirtyManifestTrackerOptions) {
    this.#fallback = options.fallback;
    this.#ignoredDirectories = options.ignoredDirectories ?? DEFAULT_CODE_MAP_IGNORED_DIRECTORIES;
    this.#maxFiles = options.maxFiles ?? 50_000;
  }

  /** Observability counters for tests and diagnostics. */
  get stats(): { fullScans: number; fastScans: number; activeWatchers: number } {
    let activeWatchers = 0;
    for (const state of this.#roots.values()) {
      if (state.watcher && !state.overflowed) activeWatchers++;
    }
    return { fullScans: this.#fullScanCount, fastScans: this.#fastScanCount, activeWatchers };
  }

  rootIdentity(rootPath: string): string {
    return this.#fallback.rootIdentity(rootPath);
  }

  sourceManifestFingerprint(rootPath: string, excludedPaths?: readonly string[]): string {
    return this.sourceManifest(rootPath, excludedPaths).fingerprint;
  }

  /** Allows callers to explicitly hint mutated paths (e.g. from editor/RPC) for zero-latency lstat verification. */
  markDirty(rootPath: string, relativePaths: readonly string[]): void {
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync.native(resolve(rootPath));
    } catch {
      return;
    }
    for (const state of this.#roots.values()) {
      if (state.canonicalRoot !== canonicalRoot) continue;
      for (const raw of relativePaths) {
        const rel = raw.replaceAll("\\", "/").replace(/^\.\//, "");
        if (!rel) continue;
        state.dirtyPaths.add(rel);
        if (state.dirtyPaths.size > MAX_DIRTY_BEFORE_OVERFLOW) {
          state.overflowed = true;
          break;
        }
      }
    }
  }

  /** Forces the next sourceManifest() call for a root to run a full scan (fail-closed reset). */
  invalidate(rootPath?: string): void {
    if (!rootPath) {
      for (const state of this.#roots.values()) state.overflowed = true;
      return;
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync.native(resolve(rootPath));
    } catch {
      return;
    }
    for (const state of this.#roots.values()) {
      if (state.canonicalRoot === canonicalRoot) state.overflowed = true;
    }
  }

  close(): void {
    for (const state of this.#roots.values()) {
      try { state.watcher?.close(); } catch { /* ignore */ }
      state.watcher = undefined;
    }
    this.#roots.clear();
  }

  #startWatcher(state: WatchedRootState): void {
    try { state.watcher?.close(); } catch { /* ignore */ }
    state.watcher = undefined;
    try {
      const watcher = watch(state.canonicalRoot, { recursive: true }, (_eventType, rawFilename) => {
        if (state.overflowed) return;
        if (!rawFilename) {
          state.overflowed = true;
          return;
        }
        const rel = String(rawFilename).replaceAll("\\", "/").replace(/^\.\//, "");
        if (!rel) {
          state.overflowed = true;
          return;
        }
        const segments = rel.split("/");
        const first = segments[0]!;
        if (first === ".git") {
          // Branch switch, index update, or gitignore change: fail closed to full scan.
          state.overflowed = true;
          return;
        }
        if (state.excludeComposerVendor && (first === "vendor" || rel.startsWith("vendor/"))) {
          return;
        }
        if (segments.some((segment) => this.#ignoredDirectories.has(segment))) {
          return;
        }
        const base = segments.at(-1)!.toLowerCase();
        if (OVERFLOW_TRIGGER_BASENAMES.has(base)) {
          state.overflowed = true;
          return;
        }
        state.dirtyPaths.add(rel);
        if (state.dirtyPaths.size > MAX_DIRTY_BEFORE_OVERFLOW) {
          state.overflowed = true;
        }
      });
      watcher.on("error", () => {
        state.overflowed = true;
        try { watcher.close(); } catch { /* ignore */ }
        if (state.watcher === watcher) state.watcher = undefined;
      });
      watcher.unref();
      state.watcher = watcher;
    } catch {
      // Recursive fs.watch unsupported (e.g. older Linux kernels): fall back cleanly to full scans.
      state.watcher = undefined;
      state.overflowed = true;
    }
  }

  #fullRescan(key: string, canonicalRoot: string, excludedPaths: readonly string[]): CodeMapSourceManifest {
    this.#fullScanCount++;
    const existing = this.#roots.get(key);
    const manifest = this.#fallback.sourceManifest!(canonicalRoot, excludedPaths);
    if (manifest.truncated) {
      if (existing) {
        try { existing.watcher?.close(); } catch { /* ignore */ }
        this.#roots.delete(key);
      }
      return manifest;
    }
    const excludeComposerVendor = existsSync(join(canonicalRoot, "composer.json"))
      && existsSync(join(canonicalRoot, "composer.lock"));
    const state: WatchedRootState = existing ?? {
      canonicalRoot,
      excludedPaths: [...excludedPaths],
      excludeComposerVendor,
      isGitRepo: isGitRepositoryRoot(canonicalRoot),
      entryMap: new Map(),
      cachedManifest: manifest,
      dirtyPaths: new Set(),
      recentPaths: [],
      overflowed: false,
      watcher: undefined,
    };
    state.entryMap = parseManifestEntries(manifest);
    state.cachedManifest = manifest;
    state.dirtyPaths.clear();
    state.overflowed = false;
    this.#roots.set(key, state);
    if (!state.watcher) {
      this.#startWatcher(state);
    }
    return manifest;
  }

  sourceManifest(rootPath: string, excludedPaths: readonly string[] = []): CodeMapSourceManifest {
    const canonicalRoot = realpathSync.native(resolve(rootPath));
    const key = JSON.stringify([canonicalRoot, excludedPaths]);
    const state = this.#roots.get(key);
    if (!state || state.overflowed || !state.watcher) {
      return this.#fullRescan(key, canonicalRoot, excludedPaths);
    }

    const toVerify = new Set<string>(state.dirtyPaths);
    for (const recent of state.recentPaths) toVerify.add(recent);
    state.dirtyPaths.clear();

    if (toVerify.size === 0) {
      this.#fastScanCount++;
      return state.cachedManifest;
    }

    let changed = false;
    for (const rel of toVerify) {
      if (!safeCodeMapPath(rel)
        || isCodeMapPathExcluded(rel, state.excludedPaths)
        || (state.excludeComposerVendor && rel.startsWith("vendor/"))
        || rel.split("/").some((segment) => this.#ignoredDirectories.has(segment))) {
        if (state.entryMap.delete(rel)) {
          changed = true;
          recordRecentPath(state.recentPaths, rel);
        }
        continue;
      }

      const full = resolve(canonicalRoot, rel);
      let stat;
      try {
        stat = lstatSync(full, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (state.entryMap.delete(rel)) {
            changed = true;
            recordRecentPath(state.recentPaths, rel);
          }
          continue;
        }
        state.overflowed = true;
        return this.#fullRescan(key, canonicalRoot, excludedPaths);
      }

      if (stat.isDirectory()) {
        // Directory created or renamed: fail closed so nested files are never missed.
        state.overflowed = true;
        return this.#fullRescan(key, canonicalRoot, excludedPaths);
      }
      if (!stat.isFile()) {
        if (state.entryMap.delete(rel)) {
          changed = true;
          recordRecentPath(state.recentPaths, rel);
        }
        continue;
      }

      const isNewPath = !state.entryMap.has(rel);
      if (isNewPath && state.isGitRepo) {
        const ignored = isGitIgnored(canonicalRoot, rel);
        if (ignored === "ignored") continue;
        if (ignored === "error") {
          state.overflowed = true;
          return this.#fullRescan(key, canonicalRoot, excludedPaths);
        }
      }

      const value = `${stat.size}\0${stat.mtimeNs}`;
      if (state.entryMap.get(rel) !== value) {
        if (isNewPath && state.entryMap.size >= this.#maxFiles) {
          state.overflowed = true;
          return this.#fullRescan(key, canonicalRoot, excludedPaths);
        }
        state.entryMap.set(rel, value);
        changed = true;
        recordRecentPath(state.recentPaths, rel);
      }
    }

    this.#fastScanCount++;
    if (!changed) {
      return state.cachedManifest;
    }
    state.cachedManifest = buildManifestFromEntryMap(state.entryMap, false);
    return state.cachedManifest;
  }
}
