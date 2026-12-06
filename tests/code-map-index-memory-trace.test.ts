import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startIndexMemoryTrace } from "../src/server/code-map-index-memory-trace.js";

test("disabled Code Map memory sampling creates no diagnostic artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "qb-memory-disabled-"));
  try {
    assert.equal(startIndexMemoryTrace({}, root, "project", "disabled", process.pid), undefined);
    assert.equal(existsSync(join(root, "diagnostics")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory trace follows a detached child process group after its index parent exits", {
  timeout: 15_000, skip: process.platform === "win32",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-memory-child-group-"));
  const marker = join(root, "helper.pid");
  let indexPid: number | undefined;
  let helperPid: number | undefined;
  try {
    const script = [
      'const {spawn}=require("node:child_process");',
      'const {writeFileSync}=require("node:fs");',
      'const helper=spawn(process.execPath,["-e","setInterval(()=>{},10000)"],{detached:true,stdio:"ignore"});',
      'writeFileSync(process.env.QB_TEST_HELPER_PID,String(helper.pid));',
      'setTimeout(()=>process.exit(0),700);',
    ].join("\n");
    const index = spawn(process.execPath, ["-e", script], {
      detached: true, stdio: "ignore", env: { ...process.env, QB_TEST_HELPER_PID: marker },
    });
    indexPid = index.pid;
    assert.ok(indexPid);
    const trace = startIndexMemoryTrace({ QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE: "1" },
      root, "memory-group-project", "detached-fixture", indexPid);
    assert.ok(trace);
    await sleep(1450);
    helperPid = Number(readFileSync(marker, "utf8"));
    const summary = await trace.finish({ state: "succeeded" });
    assert.ok(summary && summary.sampleErrors === 0);
    assert.equal(statSync(join(root, "diagnostics")).mode & 0o777, 0o700);
    assert.equal(statSync(summary.path).mode & 0o777, 0o600);
    const lines = readFileSync(summary.path, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as {
        event: string; elapsedMs?: number; treeRssMiB?: number;
        processes?: Array<{ pid: number }>;
      });
    const samples = lines.filter(row => row.event === "sample");
    assert.ok(samples.some(row => row.processes?.some(p => p.pid === indexPid)));
    assert.ok(samples.some(row => row.processes?.some(p => p.pid === helperPid)));
    assert.ok(samples.some(row => (row.elapsedMs ?? 0) >= 900
      && row.processes?.some(p => p.pid === helperPid)
      && !row.processes?.some(p => p.pid === indexPid)),
    "The detached group remains attributed after the index parent exits");
    assert.ok((summary.peakProcessTreeRssMiB ?? 0) > 0);
    assert.equal(lines.at(-1)?.event, "end");
  } finally {
    for (const pid of [indexPid, helperPid]) if (pid) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* owned group already exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});