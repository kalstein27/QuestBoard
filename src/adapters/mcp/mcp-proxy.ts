import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { QuestBoardDaemonClient } from "../daemon-client.js";
import type { LocalUpdateTools } from "./update-tools.js";

interface JsonRpcEnvelope {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
}

export interface QuestBoardMcpProxyOptions {
  /** Explicitly configured local supervisor only; never daemon-forwarded. */
  updateTools?: LocalUpdateTools;
  /** Testing override; production checks the small daemon fingerprint every 5s. */
  catalogPollIntervalMs?: number;
}

export async function runQuestBoardMcpProxyStdio(
  client: Pick<QuestBoardDaemonClient, "forwardMcp" | "getMcpToolCatalogRevision">,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  sessionId: string = randomUUID(),
  options: QuestBoardMcpProxyOptions = {},
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  let catalogRevision: string | undefined;
  let initialized = false;
  let negotiated = false;
  let initialCatalogUnavailable = false;
  let closed = false;
  let polling = false;
  let watcher: ReturnType<typeof setInterval> | undefined;
  const checkCatalog = async () => {
    if (closed || !initialized || polling) return;
    polling = true;
    try {
      const revision = await client.getMcpToolCatalogRevision();
      if (closed) return;
      if (revision !== catalogRevision) {
        const changed = catalogRevision !== undefined;
        catalogRevision = revision;
        // An initialize-time outage leaves no trustworthy baseline. Notify
        // on first recovery so the client can still discover newly added tools.
        if (changed || initialCatalogUnavailable) {
          writeMessage(output, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          initialCatalogUnavailable = false;
        }
      }
    } catch {
      // A daemon restart or transient outage is not an MCP session failure.
      // Retain the last known revision and retry on the next tick.
    } finally {
      polling = false;
    }
  };
  try {
    for await (const line of lines) {
    if (!line.trim()) continue;

    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      writeMessage(output, rpcError(null, -32700, "Parse error"));
      continue;
    }

    try {
      const method = (message as JsonRpcEnvelope | null)?.method;
      if (method === "initialize") {
        try {
          catalogRevision = await client.getMcpToolCatalogRevision();
          initialCatalogUnavailable = false;
        } catch {
          initialCatalogUnavailable = true;
        }
      }
      const localResponse: unknown = options.updateTools ? await options.updateTools.handle(message, negotiated) : undefined;
      const response: unknown = localResponse !== undefined ? localResponse : await client.forwardMcp(sessionId, message);
      if (method === "initialize") {
        negotiated = Boolean(response && typeof response === "object" &&
          "result" in response && response.result && typeof response.result === "object");
      }
      if (response !== null) {
        writeMessage(output, method === "initialize"
          ? advertiseToolListChanges(response)
          : method === "tools/list" && options.updateTools
            ? options.updateTools.appendCatalog(response) : response);
      }
      if (method === "notifications/initialized" && negotiated && !initialized) {
        initialized = true;
        watcher = setInterval(() => { void checkCatalog(); },
          Math.max(20, options.catalogPollIntervalMs ?? 5_000));
        watcher.unref();
      }
    } catch (error) {
      writeMessage(output, rpcError(
        requestIdFrom(message),
        -32001,
        error instanceof Error ? error.message : "QuestBoard daemon request failed",
      ));
    }
  }
  } finally {
    closed = true;
    if (watcher) clearInterval(watcher);
    lines.close();
  }
}

/** Only the live stdio proxy advertises notifications. The in-daemon handler
 * serves a static catalog and does not claim dynamic-list support itself. */
function advertiseToolListChanges(response: unknown): unknown {
  if (!response || typeof response !== "object" || !("result" in response)) return response;
  const envelope = response as { result?: unknown };
  if (!envelope.result || typeof envelope.result !== "object") return response;
  const result = envelope.result as { capabilities?: Record<string, unknown> };
  const capabilities = result.capabilities ?? {};
  const tools = capabilities.tools;
  return {
    ...response,
    result: {
      ...result,
      capabilities: {
        ...capabilities,
        tools: {
          ...(tools && typeof tools === "object" ? tools : {}),
          listChanged: true,
        },
      },
    },
  };
}

function requestIdFrom(message: unknown): string | number | null {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return null;
  const id = (message as JsonRpcEnvelope).id;
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function writeMessage(output: Writable, response: unknown): void {
  output.write(`${JSON.stringify(response)}\n`);
}
