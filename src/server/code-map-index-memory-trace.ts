import { execFile } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

// Opt-in only. A disposable index process can own a second SourceKit process
// group, so a single worker's maxRSS misses most of the observed system peak.
const ps = promisify(execFile);
const INTERVAL_MS = 500;
const MAX_SAMPLES = 2_000;
type Kind = "index" | "sourcekit" | "compiler" | "scip" | "php" | "other";
type ProcessRow = { pid: number; ppid: number; pgid: number; rssMiB: number; kind: Kind };

function kindOf(name: string): Kind {
  const executable = basename(name).toLowerCase();
  if (/sourcekit|xcrun/.test(executable)) return "sourcekit";
  if (/swift|clang|xcode-build-server|xcodebuild|^ld$/.test(executable)) return "compiler";
  if (/scip/.test(executable)) return "scip";
  if (/^php(?:\d|$|-)/.test(executable)) return "php";
  return "other";
}

function processRows(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]), ppid = Number(match[2]), pgid = Number(match[3]);
    const rssKiB = Number(match[4]);
    if (!pid || !pgid || !Number.isSafeInteger(rssKiB)) continue;
    rows.push({ pid, ppid, pgid, rssMiB: +(rssKiB / 1024).toFixed(1), kind: kindOf(match[5]!) });
  }
  return rows;
}

export interface IndexMemoryTraceSummary {
  path: string;
  sampleCount: number;
  sampleErrors: number;
  peakProcessTreeRssMiB: number;
  peakTreeAndDaemonRssMiB: number;
}

/** Observational process-tree RSS recorder. Never changes index outcomes. */
export function startIndexMemoryTrace(
  env: NodeJS.ProcessEnv, storageRoot: string, projectId: string, token: string, indexPid: number,
): { finish: (terminal: { state: "succeeded" | "failed"; childMaxRssMiB?: number }) => Promise<IndexMemoryTraceSummary | undefined> } | undefined {
  if (env.QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE !== "1" || process.platform === "win32" || !indexPid)
    return undefined;

  const path = join(storageRoot, "diagnostics", "index-memory-" + token + ".jsonl");
  const started = performance.now();
  const ownedGroups = new Set([indexPid]);
  let sampleCount = 0, sampleErrors = 0;
  let peakTree = 0, peakWithDaemon = 0, finished = false;
  let writeFailed = false;
  let pendingSample: Promise<void> | undefined;
  let writes: Promise<void> = mkdir(join(storageRoot, "diagnostics"), {
    recursive: true, mode: 0o700,
  })
    .then(() => writeFile(path, JSON.stringify({
      event: "start", schemaVersion: 1, projectId, indexPid,
      intervalMs: INTERVAL_MS, startedAt: new Date().toISOString(),
      note: "Sampled RSS sums may double-count shared pages and miss sub-500ms peaks",
    }) + "\n", { flag: "wx", mode: 0o600 }))
    .catch(() => { writeFailed = true; });
  const record = (value: object): void => {
    writes = writes.then(async () => {
      if (writeFailed) return;
      try { await appendFile(path, JSON.stringify(value) + "\n"); }
      catch { writeFailed = true; }
    });
  };
  const sample = (): Promise<void> => {
    if (pendingSample || sampleCount >= MAX_SAMPLES || finished) return pendingSample ?? Promise.resolve();
    const operation = (async () => {
      try {
        const { stdout } = await ps("/bin/ps", ["-axo", "pid=,ppid=,pgid=,rss=,comm="], {
          timeout: 2_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
        });
        const all = processRows(stdout);
        const members = new Set<number>();
        // PGIDs survive reparenting when an xcrun wrapper exits. Learn a
        // detached SourceKit group only after observing its child ancestry.
        for (let pass = 0; pass < 12; pass++) {
          let changed = false;
          for (const row of all) {
            if (members.has(row.pid) || !(ownedGroups.has(row.pgid)
              || row.pid === indexPid || members.has(row.ppid))) continue;
            members.add(row.pid);
            if (!ownedGroups.has(row.pgid)) ownedGroups.add(row.pgid);
            changed = true;
          }
          if (!changed) break;
        }
        const processes = all.filter(row => members.has(row.pid))
          .map(row => ({ ...row, kind: row.pid === indexPid ? "index" as const : row.kind }));
        const totals: Record<Kind, number> = {
          index: 0, sourcekit: 0, compiler: 0, scip: 0, php: 0, other: 0,
        };
        for (const row of processes) totals[row.kind] += row.rssMiB;
        const treeRssMiB = +(processes.reduce((sum, row) => sum + row.rssMiB, 0)).toFixed(1);
        const daemonRssMiB = all.find(row => row.pid === process.pid)?.rssMiB ?? null;
        peakTree = Math.max(peakTree, treeRssMiB);
        peakWithDaemon = Math.max(peakWithDaemon, treeRssMiB + (daemonRssMiB ?? 0));
        sampleCount++;
        record({
          event: "sample", elapsedMs: Math.round(performance.now() - started),
          treeRssMiB, daemonRssMiB, processCount: processes.length,
          byKindMiB: totals, processes,
        });
      } catch {
        sampleErrors++;
      }
    })();
    pendingSample = operation.finally(() => { pendingSample = undefined; });
    return pendingSample;
  };
  void sample();
  const timer = setInterval(() => { void sample(); }, INTERVAL_MS);
  timer.unref();

  return {
    finish: async terminal => {
      if (finished) return undefined;
      finished = true;
      clearInterval(timer);
      await pendingSample;
      const summary: IndexMemoryTraceSummary = {
        path, sampleCount, sampleErrors,
        peakProcessTreeRssMiB: +peakTree.toFixed(1),
        peakTreeAndDaemonRssMiB: +peakWithDaemon.toFixed(1),
      };
      record({ event: "end", state: terminal.state,
        elapsedMs: Math.round(performance.now() - started),
        ...(terminal.childMaxRssMiB !== undefined ? { childMaxRssMiB: terminal.childMaxRssMiB } : {}),
        ...summary, endedAt: new Date().toISOString() });
      await writes;
      return writeFailed ? undefined : summary;
    },
  };
}