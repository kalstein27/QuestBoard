import assert from "node:assert/strict";
import test from "node:test";
import { CODE_GRAPH_SCHEMA_VERSION, type CodeIntelligenceProvider } from "../src/application/code-intelligence.js";
import { CodeMapService } from "../src/application/code-map-service.js";
import { writeCodeMapRefreshLog } from "../src/server/code-map-refresh-log.js";

async function terminal(service: CodeMapService, projectId: string) {
  for (let i = 0; i < 100; i++) {
    const receipt = service.refreshJob(projectId);
    if (receipt?.state !== "running") return receipt;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Refresh did not finish");
}

test("daemon Code Map JSONL logs exactly one start and one terminal event per job", async () => {
  let fails = false;
  const provider: CodeIntelligenceProvider = {
    providerId: "fixture-log",
    capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: false },
    async indexProject(request) {
      if (fails) throw new Error("SECRET_DAEMON_LOG_SENTINEL /Users/" + "private/path");
      return {
        schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        projectId: request.projectId,
        rootPath: request.rootPath,
        indexedAt: new Date().toISOString(),
        nodes: [],
        relations: [],
      };
    },
  };
  const service = new CodeMapService(provider);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const output = {
    log: (line: string) => stdout.push(line),
    error: (line: string) => stderr.push(line),
  };
  service.setRefreshLogSink(event => writeCodeMapRefreshLog(event, output));
  const request = { projectId: "project-r2", rootPath: "/workspace/r2" };
  const first = service.startRefresh(request);
  assert.equal(service.startRefresh(request).jobId, first.jobId);
  assert.equal((await terminal(service, request.projectId))?.state, "succeeded");
  assert.equal(stdout.length, 2);
  assert.equal(stderr.length, 0);
  const started = JSON.parse(stdout[0]!) as Record<string, unknown>;
  const succeeded = JSON.parse(stdout[1]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(started), ["event", "jobId", "projectId", "phase", "elapsedMs", "result"]);
  assert.equal(started.event, "code_map_refresh");
  assert.equal(started.jobId, first.jobId);
  assert.equal(started.projectId, request.projectId);
  assert.equal(started.phase, "queued");
  assert.equal(started.elapsedMs, 0);
  assert.equal(started.result, "started");
  assert.equal(succeeded.jobId, first.jobId);
  assert.equal(succeeded.phase, "complete");
  assert.equal(succeeded.result, "succeeded");
  assert.ok(typeof succeeded.elapsedMs === "number" && succeeded.elapsedMs >= 0);

  fails = true;
  const second = service.startRefresh(request);
  assert.notEqual(second.jobId, first.jobId);
  assert.equal((await terminal(service, request.projectId))?.state, "failed");
  assert.equal(stdout.length, 3, "failed jobs emit only their start to stdout");
  assert.equal(stderr.length, 1);
  const failed = JSON.parse(stderr[0]!) as Record<string, unknown>;
  assert.equal(failed.jobId, second.jobId);
  assert.equal(failed.result, "failed");
  assert.equal(failed.phase, "complete");
  assert.equal(failed.errorCode, "refresh_failed");
  assert.doesNotMatch([...stdout, ...stderr].join("\n"), /SECRET_DAEMON_LOG_SENTINEL|\/Users\/private/);
});

test("malformed identifiers and error codes are redacted in one-line JSONL", () => {
  const messages: string[] = [];
  const output = {
    log: (line: string) => messages.push(line),
    error: (line: string) => messages.push(line),
  };
  writeCodeMapRefreshLog({
    jobId: "refresh-valid", projectId: "/Users/" + "private/secret",
    state: "failed", phase: "complete", elapsedMs: 7,
    errorCode: "secret\nPRIVATE_VALUE",
  }, output);
  assert.equal(messages.length, 1);
  const event = JSON.parse(messages[0]!) as Record<string, unknown>;
  assert.equal(event.jobId, "refresh-valid");
  assert.equal(event.projectId, "[redacted]");
  assert.equal(event.errorCode, "unknown");
  assert.equal(event.elapsedMs, 7);
  assert.doesNotMatch(messages[0]!, /\/Users\/private|PRIVATE_VALUE|\n/);
});

test("a failing logger never changes a completed refresh outcome", async () => {
  const service = new CodeMapService({
    providerId: "fixture-log",
    capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: false },
    async indexProject(request) {
      return {
        schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        projectId: request.projectId,
        rootPath: request.rootPath,
        indexedAt: new Date().toISOString(),
        nodes: [], relations: [],
      };
    },
  });
  service.setRefreshLogSink(() => { throw new Error("logging unavailable"); });
  service.startRefresh({ projectId: "sink-failure", rootPath: "/workspace/fixture" });
  assert.equal((await terminal(service, "sink-failure"))?.state, "succeeded");
});
