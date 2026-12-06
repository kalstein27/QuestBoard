import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  describeQuestBoardError,
  executeQuestBoardAgentTool,
  QUESTBOARD_AGENT_TOOLS,
  type QuestBoardAgentToolRuntime,
} from "../agent-tools.js";

const SUPPORTED_PROTOCOL_VERSION = "2025-06-18";
/** Fingerprint the exact catalog served by tools/list, including argument schemas. */
export const MCP_TOOL_CATALOG_REVISION = createHash("sha256")
  .update(JSON.stringify(QUESTBOARD_AGENT_TOOLS))
  .digest("hex");
const MUTATING_TOOLS = new Set([
  "questboard_create_project",
  "questboard_update_project",
  "questboard_set_code_map_excluded_paths",
  "questboard_checkpoint_task",
  "questboard_create_task",
  "questboard_update_task",
  "questboard_delete_task",
  "questboard_claim_task",
  "questboard_release_task",
  "questboard_add_activity",
  "questboard_add_artifact",
  "questboard_delete_artifact",
  "questboard_add_relation",
  "questboard_delete_relation",
  "questboard_apply_flow_visual_layout",
  "questboard_apply_project_flow_arrangement",
  "questboard_create_flow_work_group",
  "questboard_update_flow_work_group",
  "questboard_delete_flow_work_group",
  "questboard_set_flow_work_group_member",
  "questboard_remove_flow_work_group_member",
  "questboard_create_investigation_node",
  "questboard_update_investigation_node",
  "questboard_delete_investigation_node",
  "questboard_add_investigation_item",
  "questboard_update_investigation_item",
  "questboard_delete_investigation_item",
  "questboard_link_task_to_investigation_item",
  "questboard_unlink_task_from_investigation_item",
  "questboard_create_task_for_investigation_item",
  "questboard_link_investigation_item_to_node",
  "questboard_unlink_investigation_item_from_node",
  "questboard_attach_existing_task_to_investigation",
  "questboard_reorder_investigation_items",
  "questboard_create_code_map_manual_relation",
  "questboard_update_code_map_manual_relation",
  "questboard_delete_code_map_manual_relation",
  "questboard_attach_task_code_scope",
  "questboard_detach_task_code_scope",
  "questboard_relink_task_code_scope",
  "questboard_create_task_for_code_scope",
  "questboard_apply_code_map_investigation_sync",
  "questboard_apply_source_structure_flow_sync",
  "questboard_apply_migration_batch",
]);

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export interface QuestBoardMcpHandler {
  handle(message: unknown): JsonRpcResponse | null | Promise<JsonRpcResponse | null>;
}

export function createQuestBoardMcpHandler(
  runtime: QuestBoardAgentToolRuntime,
  sessionId: string = randomUUID(),
): QuestBoardMcpHandler {
  return {
    handle(message: unknown): JsonRpcResponse | null | Promise<JsonRpcResponse | null> {
      let request: JsonRpcRequest;
      try {
        request = parseRequest(message);
      } catch (error) {
        return rpcError(null, -32600, error instanceof Error ? error.message : "Invalid request");
      }

      if (request.id === undefined) {
        if (request.method === "notifications/initialized" || request.method === "notifications/cancelled") {
          return null;
        }
        return null;
      }
      const requestId = request.id;

      try {
        switch (request.method) {
          case "initialize": {
            optionalObject(request.params);
            return rpcSuccess(requestId, {
              protocolVersion: SUPPORTED_PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "questboard", version: "0.0.0" },
              instructions: "QuestBoard is a local shared work board. Claims are coordination signals, not mutation locks. Include a neutral actor on mutations; revision/idempotency coordination is handled internally.",
            });
          }
          case "ping":
            return rpcSuccess(requestId, {});
          case "tools/list":
            return rpcSuccess(requestId, { tools: QUESTBOARD_AGENT_TOOLS });
          case "tools/call": {
            const params = requireObject(request.params, "tools/call params");
            const name = requireText(params.name, "tool name");
            const rawArgs = requireObject(params.arguments ?? {}, "tool arguments");
            const args = MUTATING_TOOLS.has(name) && rawArgs.requestId === undefined
              ? { ...rawArgs, requestId: automaticMutationRequestId(sessionId, requestId, name, rawArgs) }
              : rawArgs;
            try {
              const result = executeQuestBoardAgentTool(runtime, name, args);
              if (isPromiseLike(result)) {
                return result.then(
                  (resolved) => rpcSuccess(requestId, toolResult(resolved, name)),
                  (error) => rpcSuccess(requestId, toolError(describeQuestBoardError(error))),
                );
              }
              return rpcSuccess(requestId, toolResult(result, name));
            } catch (error) {
              const described = describeQuestBoardError(error);
              return rpcSuccess(requestId, toolError(described));
            }
          }
          default:
            return rpcError(requestId, -32601, `Method not found: ${request.method}`);
        }
      } catch (error) {
        return rpcError(
          requestId,
          -32602,
          error instanceof Error ? error.message : "Invalid method parameters",
        );
      }
    },
  };
}

export async function runQuestBoardMcpStdio(
  runtime: QuestBoardAgentToolRuntime,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const handler = createQuestBoardMcpHandler(runtime);
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });

  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      writeMessage(output, rpcError(null, -32700, "Parse error"));
      continue;
    }
    const response = await handler.handle(message);
    if (response) writeMessage(output, response);
  }
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return value instanceof Promise;
}

function parseRequest(message: unknown): JsonRpcRequest {
  const value = requireObject(message, "JSON-RPC request");
  if (value.jsonrpc !== "2.0") throw new TypeError("jsonrpc must equal 2.0");
  const method = requireText(value.method, "method");
  const id = value.id;
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") {
    throw new TypeError("id must be a string, number, or null");
  }
  return {
    jsonrpc: "2.0",
    method,
    ...(id !== undefined ? { id } : {}),
    ...(value.params !== undefined ? { params: value.params } : {}),
  };
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalObject(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return requireObject(value, "params");
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function automaticMutationRequestId(
  sessionId: string,
  rpcId: string | number | null,
  toolName: string,
  args: Record<string, unknown>,
): string {
  const digest = createHash("sha256")
    .update(stableJson({ id: rpcId, tool: toolName, arguments: args }))
    .digest("hex")
    .slice(0, 32);
  return `mcp:${sessionId}:${digest}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function rpcSuccess(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcError {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function toolResult(value: unknown, name: string): Record<string, unknown> {
  if ((name === "questboard_capture_flow_view" || name === "questboard_generate_flow_image") &&
      value && typeof value === "object" &&
      "kind" in value && (value.kind === "flow_png_capture" || value.kind === "flow_generated_png" ||
        value.kind === "flow_generated_svg") &&
      "imageBase64" in value && typeof value.imageBase64 === "string") {
    const { imageBase64, ...measurements } = value as { imageBase64: string; [key: string]: unknown };
    return {
      content: [{ type: "image",
        mimeType: value.kind === "flow_generated_svg" ? "image/svg+xml" : "image/png",
        data: imageBase64 }],
      structuredContent: measurements,
    };
  }
  const text = JSON.stringify(value);
  // The full graph is a legacy Web/HTTP surface. Keep small MCP graphs
  // compatible, but direct large agent reads to bounded discovery tools.
  if (name === "questboard_get_investigation_graph" &&
      Buffer.byteLength(text, "utf8") > 128 * 1024) {
    return toolError({ code: "response_too_large",
      message: "Full graph exceeds the agent response budget. Use questboard_list_flow_work_groups with projectId, then questboard_get_flow_work_group_graph with groupId. For tasks use questboard_list_tasks with view=summary and follow page.nextOffset." });
  }
  return {
    content: [{ type: "text", text }],
    structuredContent: value,
  };
}

function toolError(error: { code: string; message: string }): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify({ error }) }],
    structuredContent: { error },
    isError: true,
  };
}

function writeMessage(output: Writable, response: JsonRpcResponse): void {
  output.write(`${JSON.stringify(response)}\n`);
}
