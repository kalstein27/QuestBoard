import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { QuestBoardDaemonClient } from "../src/adapters/daemon-client.js";
import { runQuestBoardMcpProxyStdio } from "../src/adapters/mcp/mcp-proxy.js";
import { MCP_TOOL_CATALOG_REVISION } from "../src/adapters/mcp/mcp-server.js";
import { QUESTBOARD_AGENT_TOOLS } from "../src/adapters/agent-tools.js";
import { QuestBoardService } from "../src/application/quest-board-service.js";
import { createQuestBoardHttpServer } from "../src/server/http-api.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";

type Rpc = {
  jsonrpc: string;
  id?: number;
  method?: string;
  result?: {
    capabilities?: { tools?: { listChanged?: boolean } };
    tools?: Array<{ name: string; inputSchema?: object }>;
    result?: string;
  };
};

const revision = (letter: string) => letter.repeat(64);

class SwappableDaemon {
  current = revision("a");
  tools: Array<{ name: string; inputSchema?: object }> = [{ name: "old_tool", inputSchema: { type: "object" } }];
  unavailable = false;
  catalogUnavailable = false;
  async getMcpToolCatalogRevision(): Promise<string> {
    if (this.unavailable || this.catalogUnavailable) throw new Error("daemon restarting");
    return this.current;
  }
  async forwardMcp(_sessionId: string, value: unknown): Promise<unknown | null> {
    if (this.unavailable) throw new Error("daemon restarting");
    const message = value as Rpc & { params?: { name?: string } };
    switch (message.method) {
      case "initialize":
        return { jsonrpc: "2.0", id: message.id, result: {
          protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "questboard", version: "0.0.0" },
        } };
      case "notifications/initialized":
        return null;
      case "tools/list":
        return { jsonrpc: "2.0", id: message.id, result: { tools: this.tools } };
      case "tools/call":
        return { jsonrpc: "2.0", id: message.id, result: { result: message.params?.name } };
      default:
        return { jsonrpc: "2.0", id: message.id, result: {} };
    }
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting for " + what);
}

function openProxy(daemon: SwappableDaemon, sessionId: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Rpc[] = [];
  let buffer = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      messages.push(JSON.parse(buffer.slice(0, newline)) as Rpc);
      buffer = buffer.slice(newline + 1);
    }
  });
  const running = runQuestBoardMcpProxyStdio(daemon, input, output, sessionId, {
    catalogPollIntervalMs: 20,
  });
  const send = (method: string, id?: number, params?: object) =>
    input.write(JSON.stringify({
      jsonrpc: "2.0", method, ...(id === undefined ? {} : { id }),
      ...(params ? { params } : {}),
    }) + "\n");
  return {
    messages,
    send,
    async initialize() {
      send("initialize", 1, { protocolVersion: "2025-06-18" });
      await until(() => messages.some(message => message.id === 1), "initialize");
      send("notifications/initialized");
    },
    async close() {
      input.end();
      await running;
      output.destroy();
    },
  };
}
const notifications = (messages: Rpc[]) =>
  messages.filter(m => m.method === "notifications/tools/list_changed");

test("existing generic MCP session advertises list changes, re-lists new tools and schemas without reconnect", async () => {
  const daemon = new SwappableDaemon();
  const client = openProxy(daemon, "unchanged-stdio-session");
  try {
    await client.initialize();
    assert.equal(client.messages.find(m => m.id === 1)?.result?.capabilities?.tools?.listChanged, true);
    client.send("tools/list", 2);
    await until(() => client.messages.some(m => m.id === 2), "initial tools/list");
    assert.deepEqual(client.messages.find(m => m.id === 2)?.result?.tools?.map(t => t.name), ["old_tool"]);
    await sleep(65);
    assert.equal(notifications(client.messages).length, 0, "initial catalog is not a change");
    daemon.current = revision("b");
    daemon.tools.push({ name: "new_tool", inputSchema: { type: "object", properties: { step: { type: "integer" } } } });
    await until(() => notifications(client.messages).length === 1, "list-changed notification");
    client.send("tools/list", 3);
    await until(() => client.messages.some(m => m.id === 3), "refreshed tools/list");
    assert.deepEqual(client.messages.find(m => m.id === 3)?.result?.tools?.map(t => t.name), [
      "old_tool", "new_tool",
    ]);
    client.send("tools/call", 4, { name: "new_tool", arguments: {} });
    await until(() => client.messages.some(m => m.id === 4), "new tool call");
    assert.equal(client.messages.find(m => m.id === 4)?.result?.result, "new_tool");

    // Changes of a tool schema, with no change in names, must also be visible.
    daemon.current = revision("c");
    daemon.tools[1] = { name: "new_tool", inputSchema: {
      type: "object", properties: { afterUpdate: { type: "string" } },
    } };
    await until(() => notifications(client.messages).length === 2, "schema-change notification");
    client.send("tools/list", 5);
    await until(() => client.messages.some(m => m.id === 5), "updated tool schema");
    assert.deepEqual(client.messages.find(m => m.id === 5)?.result?.tools?.[1]?.inputSchema,
      { type: "object", properties: { afterUpdate: { type: "string" } } });
    await sleep(75);
    assert.equal(notifications(client.messages).length, 2, "same revision must not re-notify");
    daemon.current = revision("d");
    daemon.tools.pop();
    await until(() => notifications(client.messages).length === 3, "removed-tool notification");
    client.send("tools/list", 6);
    await until(() => client.messages.some(m => m.id === 6), "tool removal re-list");
    assert.deepEqual(client.messages.find(m => m.id === 6)?.result?.tools?.map(t => t.name), ["old_tool"]);
  } finally {
    await client.close();
  }
});

test("a temporarily missing revision endpoint recovers without restarting the established session", async () => {
  const daemon = new SwappableDaemon();
  daemon.catalogUnavailable = true;
  const client = openProxy(daemon, "initial-revision-unavailable");
  try {
    await client.initialize();
    assert.equal(client.messages.find(m => m.id === 1)?.result?.capabilities?.tools?.listChanged, true);
    daemon.current = revision("b");
    daemon.catalogUnavailable = false;
    await until(() => notifications(client.messages).length === 1, "first revision after upgrade");
    await sleep(65);
    assert.equal(notifications(client.messages).length, 1, "recovery must notify just once");
  } finally {
    await client.close();
  }
});

test("multiple sessions recover after daemon downtime, and closed sessions do not receive notifications", async () => {
  const daemon = new SwappableDaemon();
  const first = openProxy(daemon, "agent-a");
  const second = openProxy(daemon, "agent-b");
  try {
    await first.initialize();
    await second.initialize();
    daemon.unavailable = true;
    daemon.current = revision("e");
    await sleep(80);
    assert.equal(notifications(first.messages).length, 0);
    assert.equal(notifications(second.messages).length, 0);
    daemon.unavailable = false;
    await until(() => notifications(first.messages).length === 1 &&
      notifications(second.messages).length === 1, "both restored sessions");
    await first.close();
    daemon.current = revision("f");
    await until(() => notifications(second.messages).length === 2, "other session after one closed");
    assert.equal(notifications(first.messages).length, 1, "closed proxy must stay quiet");
  } finally {
    await second.close();
  }
});

test("revision is exact daemon tools/list schema hash and private endpoint stays header-scoped", async () => {
  const repository = new SqliteQuestBoardRepository();
  const service = new QuestBoardService(repository);
  const server = createQuestBoardHttpServer(service);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = "http://127.0.0.1:" + address.port;
    const forbidden = await fetch(baseUrl + "/_questboard/mcp-tools-revision");
    assert.notEqual(forbidden.status, 200, "untrusted browser request must not read bridge metadata");
    const expected = createHash("sha256").update(JSON.stringify(QUESTBOARD_AGENT_TOOLS)).digest("hex");
    assert.equal(MCP_TOOL_CATALOG_REVISION, expected);
    const client = new QuestBoardDaemonClient(baseUrl);
    assert.equal(await client.getMcpToolCatalogRevision(), expected);
    const response = await client.forwardMcp("revision-test", {
      jsonrpc: "2.0", id: 1, method: "tools/list",
    }) as { result?: { tools: unknown[] } };
    assert.equal(response.result?.tools?.length, QUESTBOARD_AGENT_TOOLS.length);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    repository.close();
  }
});
