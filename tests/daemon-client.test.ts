import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { QuestBoardDaemonClient, resolveQuestBoardDaemonUrl } from "../src/adapters/daemon-client.js";
import { CodeMapResourceError } from "../src/application/code-map-resource-error.js";
import {
  pinQuestBoardDaemonIdentity,
  QUESTBOARD_DAEMON_PROTOCOL,
  readPinnedQuestBoardDaemonIdentity,
} from "../src/server/daemon-identity.js";

test("daemon client prefers explicit QUESTBOARD_DAEMON_URL", () => {
  assert.equal(
    resolveQuestBoardDaemonUrl({ QUESTBOARD_DAEMON_URL: "http://127.0.0.1:4999/" }, "100.70.80.90"),
    "http://127.0.0.1:4999",
  );
});

test("daemon client auto-discovers the active Tailnet address", () => {
  assert.equal(
    resolveQuestBoardDaemonUrl({ QUESTBOARD_PORT: "4318" }, "100.70.80.90"),
    "http://100.70.80.90:4318",
  );
});

test("daemon client falls back to localhost when Tailnet is unavailable", () => {
  assert.equal(resolveQuestBoardDaemonUrl({}, null), "http://127.0.0.1:4317");
});
test("daemon client preserves safe apply diagnostics on actual HTTP 403", async () => {
  const previous = process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
  const fixtureValue = ["local", "fixture", "token"].join("-");
  process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = fixtureValue;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", (async (
    _url: string | URL | Request, init?: RequestInit,
  ) => {
    assert.equal(init?.redirect, "error");
    assert.equal((init?.headers as Record<string, string>)["x-questboard-source-structure-apply-token"], fixtureValue);
    return new Response(JSON.stringify({ error: {
      code: "source_structure_apply_unauthorized", message: "Not authorized",
    } }), { status: 403, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    await assert.rejects(client.callAgentTool("questboard_apply_source_structure_flow_sync"),
      (error: unknown) => error instanceof Error
        && "code" in error && error.code === "source_structure_apply_unauthorized"
        && error.message.includes("client token: configured")
        && error.message.includes("header sent: true")
        && !error.message.includes(fixtureValue));
  } finally {
    if (previous === undefined) delete process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
    else process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = previous;
  }
});
test("existing Source Structure relabel uses the same localhost-only token boundary", async () => {
  const previous = process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
  const token = ["local", "test", "value"].join("-");
  process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = token;
  const seen: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    seen.push(headers["x-questboard-source-structure-apply-token"] ?? "");
    return new Response(JSON.stringify({ error: {
      code: "source_structure_apply_unauthorized", message: "Permission denied",
    } }));
  }) as typeof fetch;
  try {
    const local = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
    await assert.rejects(local.callAgentTool("questboard_relabel_source_structure_flow"));
    const remote = new QuestBoardDaemonClient("http://100.80.90.100:4317", fetchImpl);
    await assert.rejects(remote.callAgentTool("questboard_relabel_source_structure_flow"));
    assert.deepEqual(seen, [token, ""]);
  } finally {
    if (previous === undefined) delete process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
    else process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = previous;
  }
});
test("local apply authorization diagnostics reveal presence and header delivery, never token value", async () => {
  const previous = process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
  const fixtureValue = ["fixture", "auth", "value"].join("-");
  const seen: Array<Record<string, string>> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init?.headers as Record<string, string>);
    if (String(init?.body).includes("mcp-proxy")) throw new Error("Unexpected payload");
    if (String(init?.body).includes("sessionId")) return new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, result: {
        isError: true, structuredContent: { error: { code: "source_structure_apply_unauthorized" } },
      },
    }));
    return new Response(JSON.stringify({ error: {
      code: "source_structure_apply_unauthorized", message: "Apply permission denied",
    } }));
  }) as typeof fetch;
  try {
    process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = fixtureValue;
    const local = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
    await assert.rejects(local.callAgentTool("questboard_apply_source_structure_flow_sync"),
      error => error instanceof Error && error.message.includes("header sent: true")
        && !error.message.includes(fixtureValue));
    assert.equal(seen[0]!["x-questboard-source-structure-apply-token"], fixtureValue);
    const msg = { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "questboard_apply_source_structure_flow_sync", arguments: {} } };
    const mcp = await local.forwardMcp("auth-diagnostic", msg) as any;
    assert.equal(mcp.result.structuredContent.clientApplyTokenDiagnostic.clientToken, "configured");
    assert.equal(mcp.result.structuredContent.clientApplyTokenDiagnostic.tokenHeaderSent, true);
    const remote = new QuestBoardDaemonClient("http://100.64.80.90:4317", fetchImpl);
    const denied = await remote.forwardMcp("auth-diagnostic", msg) as any;
    assert.equal(denied.result.structuredContent.clientApplyTokenDiagnostic.tokenHeaderSent, false);
    assert.equal(seen[2]!["x-questboard-source-structure-apply-token"], undefined);
    delete process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
    await assert.rejects(local.callAgentTool("questboard_apply_source_structure_flow_sync"),
      error => error instanceof Error && error.message.includes("client token: unset")
        && error.message.includes("header sent: false"));
  } finally {
    if (previous === undefined) delete process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN;
    else process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN = previous;
  }
});

test("daemon client keeps Code Map refresh alive beyond the ordinary request timeout", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => await new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      result: { structuredContent: { refresh: { mode: "full" } } },
    }), { status: 200, headers: { "content-type": "application/json" } })), 30);
    const signal = init?.signal;
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("request aborted"));
    }, { once: true });
  })) as typeof fetch;
  const client = new QuestBoardDaemonClient(
    "http://127.0.0.1:4317",
    fetchImpl,
    { requestTimeoutMs: 5, longRunningRequestTimeoutMs: 100 },
  );

  const result = await client.forwardMcp("refresh-session", {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "questboard_refresh_code_map",
      arguments: { projectId: "project-a" },
    },
  }) as { result: { structuredContent: { refresh: { mode: string } } } };

  assert.equal(result.result.structuredContent.refresh.mode, "full");
});

for (const tool of ["questboard_query_code_map", "questboard_get_code_map_provider_capabilities"]) {
test("H1 slow MCP read returns retry without cancelling or duplicating the cold read: " + tool, async () => {
  let calls = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (calls === 1) await gate;
    assert.equal(init?.signal?.aborted, false);
    const { message } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { ready: true } } }));
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  const msg = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool } });
  const first = await client.forwardMcp("cold", msg(1)) as any;
  assert.equal(first.result.structuredContent.error.code, "code_map_read_pending");
  assert.equal(first.id, 1);
  const retry = await client.forwardMcp("cold", msg(2)) as any;
  assert.equal(retry.id, 2);
  assert.equal(calls, 1);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  const ready = await client.forwardMcp("cold", msg(3)) as any;
  assert.equal(ready.id, 3);
  assert.equal(ready.result.structuredContent.ready, true);
  assert.equal(calls, 2);
});
}

test("slow MCP read retains its actual failure for the same session and arguments exactly once", async () => {
  let calls = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const diagnostic = { code: "read_worker_heap_exhausted", currentValue: 512, recommendedValue: 768 };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (calls === 1) await gate;
    const { message } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: calls === 1 ? { isError: true, structuredContent: { error: diagnostic } }
        : { structuredContent: { ready: true } } }));
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  const msg = (id: number, projectId = "a") => ({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "questboard_query_code_map", arguments: { projectId } } });
  const first = await client.forwardMcp("session-a", msg(1)) as any;
  assert.equal(first.result.structuredContent.error.code, "code_map_read_pending");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  const otherSession = await client.forwardMcp("session-b", msg(9)) as any;
  assert.equal(otherSession.result.structuredContent.ready, true);
  const otherArgs = await client.forwardMcp("session-a", msg(10, "b")) as any;
  assert.equal(otherArgs.result.structuredContent.ready, true);
  const retry = await client.forwardMcp("session-a", msg(2)) as any;
  assert.equal(retry.id, 2);
  assert.deepEqual(retry.result.structuredContent.error, diagnostic);
  assert.equal(calls, 3, "late failure must not trigger a second expensive read");
  await client.forwardMcp("session-a", msg(3));
  assert.equal(calls, 4);
});

test("late resource status is delivered with size and error; proxy deadline covers maximum worker timeout", async t => {
  const timeout = AbortSignal.timeout;
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { deadlines.push(ms); return timeout(ms); });
  let finish!: () => void;
  let calls = 0;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const codeMap = { indexed: null, snapshotSize: { bytes: 10 }, snapshotReadError: { code: "read_worker_timeout" } };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const { message } = JSON.parse(String(init?.body));
    if (calls === 2) await gate;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { codeMap } } }));
  }) as typeof fetch;
  const msg = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "questboard_get_code_map_status", arguments: { projectId: "a" } } });
  const normal = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await normal.forwardMcp("a", msg(1));
  assert.ok(deadlines[0]! > 120000);
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  const pending = await client.forwardMcp("a", msg(2)) as any;
  assert.equal(pending.result.structuredContent.error.code, "code_map_read_pending");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  const actual = await client.forwardMcp("a", msg(3)) as any;
  assert.equal(actual.id, 3);
  assert.deepEqual(actual.result.structuredContent.codeMap, codeMap);
  assert.equal(calls, 2);
});

test("Code Map read timeout permits retry but mutation timeout preserves unknown state", async () => {
  const fetchImpl = (async () => {
    throw new DOMException("timeout", "TimeoutError");
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await assert.rejects(client.callAgentTool("questboard_get_code_map_provider_capabilities"), /retry the same read/);
  await assert.rejects(client.callAgentTool("questboard_update_task"), /terminal state is unknown/);
});

test("client read deadline is a typed client diagnostic, never a read worker timeout", async () => {
  const fetchImpl = (async () => {
    throw new DOMException("timeout", "TimeoutError");
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  await assert.rejects(
    client.callAgentTool("questboard_query_code_map", { projectId: "a" }),
    error => {
      assert.ok(error instanceof CodeMapResourceError);
      assert.equal(error.diagnostic.code, "code_map_client_request_timeout");
      assert.equal(error.diagnostic.environmentVariable, "QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS");
      assert.equal(error.diagnostic.currentValue, 1000);
      assert.ok((error.diagnostic.elapsedMs ?? -1) >= 0);
      assert.ok((error.diagnostic.recommendedValue ?? 0) > 1000);
      assert.match(error.message, /retry the same read/);
      assert.doesNotMatch(error.message, /read_worker_timeout/);
      return true;
    },
  );
  const message = { jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "questboard_query_code_map", arguments: { projectId: "a" } } };
  const forwarded = await client.forwardMcp("client-timeout", message) as any;
  assert.equal(forwarded.id, 7);
  assert.equal(forwarded.result.isError, true);
  assert.equal(forwarded.result.structuredContent.error.code, "code_map_client_request_timeout");
  assert.equal(forwarded.result.structuredContent.error.currentValue, 1000);
});

test("late client deadline is replayed once to the same MCP read without repeating the timed-out request", async () => {
  let calls = 0;
  let signalAborted!: () => void;
  const aborted = new Promise<void>(resolve => { signalAborted = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          signalAborted();
          reject(init.signal?.reason);
        }, { once: true });
      });
    }
    const { message } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: message.id, result: { structuredContent: { ready: true } },
    }));
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  const msg = (id: number, projectId = "a") => ({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "questboard_query_code_map", arguments: { projectId } } });
  const first = await client.forwardMcp("session-r3", msg(1)) as any;
  assert.equal(first.result.structuredContent.error.code, "code_map_read_pending");
  await aborted;
  await new Promise(resolve => setImmediate(resolve));
  const retry = await client.forwardMcp("session-r3", msg(2)) as any;
  assert.equal(retry.id, 2);
  assert.equal(retry.result.structuredContent.error.code, "code_map_client_request_timeout");
  assert.equal(retry.result.structuredContent.error.currentValue, 1000);
  assert.equal(calls, 1, "the deadline is reported without starting another expensive read");
  const next = await client.forwardMcp("session-r3", msg(3)) as any;
  assert.equal(next.result.structuredContent.ready, true);
  assert.equal(calls, 2, "the failed read can be retried after its one-shot error is consumed");
});

test("slow subsystem relation read does not block a different ordinary Code Map read", async () => {
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  let calls = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls++;
    const { message } = JSON.parse(String(init?.body));
    if (message.params.name === "questboard_query_code_map_subsystems") await slowGate;
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: message.id, result: { structuredContent: { ready: true } },
    }));
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl,
    { requestTimeoutMs: 1000 });
  const msg = (id: number, name: string) => ({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name, arguments: { projectId: "large-php" } },
  });
  const first = await client.forwardMcp("concurrent-reads",
    msg(1, "questboard_query_code_map_subsystems")) as any;
  assert.equal(first.result.structuredContent.error.code, "code_map_read_pending");
  try {
    const ordinary = await client.forwardMcp("concurrent-reads",
      msg(2, "questboard_query_code_map")) as any;
    assert.equal(ordinary.result.structuredContent.ready, true);
    assert.equal(calls, 2, "the unrelated read starts while the heavy one is pending");
    const duplicate = await client.forwardMcp("concurrent-reads",
      msg(3, "questboard_query_code_map_subsystems")) as any;
    assert.equal(duplicate.result.structuredContent.error.code, "code_map_read_pending");
    assert.equal(calls, 2, "the same heavy read is never duplicated");
  } finally {
    releaseSlow();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test("daemon read worker timeout remains unchanged when the client receives a response", async () => {
  const workerError = {
    code: "read_worker_timeout",
    environmentVariable: "QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS",
    currentValue: 20000, elapsedMs: 20004, recommendedValue: 30006,
  };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const { message } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: message.id,
      result: { isError: true, structuredContent: { error: workerError } },
    }));
  }) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl, { requestTimeoutMs: 1000 });
  const response = await client.forwardMcp("worker-r3", { jsonrpc: "2.0", id: 2,
    method: "tools/call", params: { name: "questboard_query_code_map", arguments: { projectId: "a" } },
  }) as any;
  assert.deepEqual(response.result.structuredContent.error, workerError);
});

test("daemon identity pin refuses a different database for the same profile", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "questboard-daemon-identity-"));
  const identityPath = join(tempRoot, "daemon-identity.json");
  const first = daemonIdentity("database-a", "workspace-a");
  try {
    assert.deepEqual(pinQuestBoardDaemonIdentity(first, identityPath), first);
    assert.deepEqual(pinQuestBoardDaemonIdentity(first, identityPath), first);
    assert.throws(
      () => pinQuestBoardDaemonIdentity(
        daemonIdentity("database-b", "workspace-a"),
        identityPath,
      ),
      /daemon identity mismatch/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("daemon identity pin refuses another canonical workspace for the same database id", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "questboard-daemon-workspace-identity-"));
  const identityPath = join(tempRoot, "daemon-identity.json");
  const first = daemonIdentity("database-a", "workspace-a");
  try {
    pinQuestBoardDaemonIdentity(first, identityPath);
    assert.throws(
      () => pinQuestBoardDaemonIdentity(daemonIdentity("database-a", "workspace-b"), identityPath),
      /daemon identity mismatch/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("daemon identity pin safely upgrades a legacy v1 profile for the same database", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "questboard-daemon-legacy-identity-"));
  const identityPath = join(tempRoot, "daemon-identity.json");
  const current = daemonIdentity("database-a", "workspace-a");
  try {
    await writeFile(identityPath, `${JSON.stringify({ protocol: "questboard-daemon-v1", databaseId: "database-a" })}\n`, "utf8");
    assert.deepEqual(pinQuestBoardDaemonIdentity(current, identityPath), current);
    assert.deepEqual(readPinnedQuestBoardDaemonIdentity(identityPath), current);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("daemon client refuses a healthy QuestBoard daemon backed by a different database", async () => {
  const expected = daemonIdentity("database-a", "workspace-a");
  const received = daemonIdentity("database-b", "workspace-a");
  const fetchImpl = (async () => new Response(JSON.stringify({
    status: "ok",
    daemon: received,
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await assert.rejects(
    client.assertHealthy(expected),
    /databaseId expected database-a/,
  );
});

test("daemon client refuses the same database id from a different canonical workspace", async () => {
  const expected = daemonIdentity("database-a", "workspace-a");
  const received = daemonIdentity("database-a", "workspace-b");
  const fetchImpl = (async () => new Response(JSON.stringify({ status: "ok", daemon: received }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await assert.rejects(client.assertHealthy(expected), /workspacePath expected/);
});

test("daemon client accepts an exact protocol, database, workspace, and database-path identity", async () => {
  const expected = daemonIdentity("database-a", "workspace-a");
  const fetchImpl = (async () => new Response(JSON.stringify({ status: "ok", daemon: expected }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await client.assertHealthy(expected);
});

test("daemon client refuses legacy health responses without daemon identity", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ status: "ok" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  const client = new QuestBoardDaemonClient("http://127.0.0.1:4317", fetchImpl);
  await assert.rejects(
    client.assertHealthy(daemonIdentity("database-a", "workspace-a")),
    /does not expose the required questboard-daemon-v2 identity/,
  );
});

function daemonIdentity(databaseId: string, workspaceName: string) {
  const workspacePath = join(tmpdir(), workspaceName);
  return {
    protocol: QUESTBOARD_DAEMON_PROTOCOL,
    databaseId,
    workspacePath,
    databasePath: join(workspacePath, ".questboard", "questboard.sqlite"),
  } as const;
}
