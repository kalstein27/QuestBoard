import { createHash } from "node:crypto";
import { DEFAULT_QUESTBOARD_PORT, parseQuestBoardPort } from "../server/runtime.js";
import { findTailscaleIpv4 } from "../server/network.js";
import {
  QUESTBOARD_DAEMON_PROTOCOL,
  readPinnedQuestBoardDaemonIdentity,
  type QuestBoardDaemonIdentity,
} from "../server/daemon-identity.js";
import { QuestBoardRemoteToolError } from "./agent-tools.js";
import { clientReadTimeoutError, CodeMapResourceError } from "../application/code-map-resource-error.js";

const configuredTimeoutMs = Number(process.env.QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS ?? "5000");
const DEFAULT_REQUEST_TIMEOUT_MS = Number.isSafeInteger(configuredTimeoutMs)
  && configuredTimeoutMs >= 1000 && configuredTimeoutMs <= 120000 ? configuredTimeoutMs : 5_000;
const LONG_RUNNING_REQUEST_TIMEOUT_MS = 120_000;
// The remote daemon may allow a read worker up to 120s. Leave room for
// daemon admission/IPC and HTTP response delivery, independently of its env.
const CODE_MAP_READ_REQUEST_TIMEOUT_MS = 135_000;
const DAEMON_CLIENT_HEADER = "x-questboard-daemon-client";
const SOURCE_STRUCTURE_APPLY_TOOL = "questboard_apply_source_structure_flow_sync";
const SOURCE_STRUCTURE_RELABEL_TOOL = "questboard_relabel_source_structure_flow";
const isSourceStructureMutation = (name: string | undefined) =>
  name === SOURCE_STRUCTURE_APPLY_TOOL || name === SOURCE_STRUCTURE_RELABEL_TOOL;
const LONG_RUNNING_AGENT_TOOLS = new Set([
  "questboard_refresh_code_map",
  "questboard_capture_flow_view",
  "questboard_get_flow_visual_layout",
]);
// A cold isolated snapshot load may exceed the ordinary 5s RPC deadline.
// Keep that budget for unrelated work; only graph-heavy reads get headroom.
const CODE_MAP_READ_AGENT_TOOLS = new Set([
  "questboard_get_code_map_status",
  "questboard_get_code_map_refresh_status",
  "questboard_get_code_map_provider_capabilities",
  "questboard_query_code_map",
  "questboard_query_code_map_continuations",
  "questboard_query_code_map_subsystems",
  "questboard_get_code_map_subsystems",
]);

export interface QuestBoardDaemonClientOptions {
  requestTimeoutMs?: number;
  longRunningRequestTimeoutMs?: number;
}

export class QuestBoardDaemonClient {
  readonly baseUrl: string;
  private readonly pendingSlowReads = new Map<string, Promise<unknown>>();
  private readonly lateReadFailures = new Map<string, { expiresAt: number; response: Record<string, unknown> }>();

  constructor(
    baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly options: QuestBoardDaemonClientOptions = {},
  ) {
    this.baseUrl = normalizeDaemonUrl(baseUrl);
  }

  async assertHealthy(
    expectedIdentity: QuestBoardDaemonIdentity = readPinnedQuestBoardDaemonIdentity(),
  ): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/health`, {
        headers: { [DAEMON_CLIENT_HEADER]: "1" },
        signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw daemonUnavailable(this.baseUrl, error);
    }
    if (!response.ok) {
      throw new Error(`QuestBoard daemon health check failed with HTTP ${response.status} at ${this.baseUrl}`);
    }
    const payload = await response.json() as {
      status?: unknown;
      daemon?: {
        protocol?: unknown;
        databaseId?: unknown;
        workspacePath?: unknown;
        databasePath?: unknown;
      };
    };
    if (payload.status !== "ok") {
      throw new Error(`QuestBoard daemon returned an invalid health response at ${this.baseUrl}`);
    }
    if (!isDaemonIdentity(payload.daemon)) {
      throw new Error(
        `QuestBoard daemon at ${this.baseUrl} does not expose the required ${QUESTBOARD_DAEMON_PROTOCOL} identity. `
        + "Restart the intended shared daemon with the current QuestBoard build.",
      );
    }

    const received = payload.daemon;
    const mismatch = identityMismatchFields(expectedIdentity, received);
    if (mismatch.length > 0) {
      throw new Error(
        `QuestBoard daemon identity mismatch at ${this.baseUrl}: ${mismatch.join(", ")}. `
        + "Refusing to attach to a different QuestBoard workspace/database.",
      );
    }
  }

  async callAgentTool(name: string, input: unknown = {}): Promise<unknown> {
    const response = await this.postJson(
      "/_questboard/agent-tool",
      { name, arguments: input },
      this.requestTimeoutMs(name),
      CODE_MAP_READ_AGENT_TOOLS.has(name),
      isSourceStructureMutation(name),
    );
    const payload = await response.json() as {
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (payload.error) {
      const code = typeof payload.error.code === "string" ? payload.error.code : "internal_error";
      const message = typeof payload.error.message === "string" ? payload.error.message : "QuestBoard daemon tool call failed";
      const diagnostic = isSourceStructureMutation(name) && code === "source_structure_apply_unauthorized"
        ? ` (client token: ${this.applyTokenDiagnostic().clientToken}; header sent: ${this.applyTokenDiagnostic().tokenHeaderSent}; check daemon status with questboard_get_code_map_runtime_settings)`
        : "";
      throw new QuestBoardRemoteToolError(code, message + diagnostic);
    }
    return payload.result;
  }

  async forwardMcp(sessionId: string, message: unknown): Promise<unknown | null> {
    const tool = mcpToolName(message);
    const timeoutMs = this.requestTimeoutMs(tool);
    const id = (message as { id?: unknown } | null)?.id;
    const request = async () => {
      try {
        const response = await this.postJson("/_questboard/mcp-proxy", { sessionId, message }, timeoutMs,
          tool !== undefined && CODE_MAP_READ_AGENT_TOOLS.has(tool),
          isSourceStructureMutation(tool));
        if (response.status === 204) return null;
        const body = await response.json() as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
        if (isSourceStructureMutation(tool) && body.result?.isError === true) {
          const structured = body.result.structuredContent ?? {};
          return { ...body, result: { ...body.result,
            structuredContent: { ...structured, clientApplyTokenDiagnostic: this.applyTokenDiagnostic() } } };
        }
        return body;
      } catch (error) {
        // Preserve the client's own deadline in the same bounded MCP resource
        // error envelope. A daemon-origin read_worker_timeout is left untouched.
        if (error instanceof CodeMapResourceError
          && error.diagnostic.code === "code_map_client_request_timeout"
          && tool !== undefined && CODE_MAP_READ_AGENT_TOOLS.has(tool)
          && (typeof id === "number" || typeof id === "string")) {
          return {
            jsonrpc: "2.0", id,
            result: {
              isError: true,
              content: [{ type: "text", text: error.message }],
              structuredContent: { error: error.diagnostic },
            },
          };
        }
        throw error;
      }
    };
    // Only read-only Code Map tools may outlive this MCP reply. A timed-out
    // cold read keeps its HTTP connection and can populate the resident worker.
    // Never replay or detach a mutation.
    if (!tool || !CODE_MAP_READ_AGENT_TOOLS.has(tool) || (typeof id !== "number" && typeof id !== "string")) return request();
    const key = createHash("sha256").update(JSON.stringify([sessionId, (message as { params: unknown }).params])).digest("hex");
    for (const [itemKey, item] of this.lateReadFailures) {
      if (item.expiresAt <= Date.now()) this.lateReadFailures.delete(itemKey);
    }
    const late = this.lateReadFailures.get(key);
    if (late) {
      const response = late.response;
      this.lateReadFailures.delete(key);
      return { ...response, id };
    }
    const retry = () => ({
      jsonrpc: "2.0", id,
      result: {
        isError: true,
        content: [{ type: "text", text: "Code Map read is preparing or still running; retry the same read shortly." }],
        structuredContent: { error: { code: "code_map_read_pending", retryable: true, retryAfterMs: 1000 } },
      },
    });
    if (this.pendingSlowReads.has(key)) return retry();
    if (this.pendingSlowReads.size >= 8) {
      return { jsonrpc: "2.0", id, result: {
        isError: true,
        content: [{ type: "text", text: "Code Map client read concurrency limit (8) reached; retry later." }],
        structuredContent: { error: { code: "code_map_client_read_busy", retryable: true, retryAfterMs: 1000 } },
      } };
    }
    const pending = request();
    this.pendingSlowReads.set(key, pending);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Symbol("read-pending");
    try {
      const result = await Promise.race([pending, new Promise<typeof deadline>(resolve => {
        timer = setTimeout(() => resolve(deadline), Math.min(3500, Math.max(1, Math.floor(timeoutMs * 0.7))));
      })]);
      if (result !== deadline) {
        this.pendingSlowReads.delete(key);
        return result;
      }
      const clear = () => {
        if (this.pendingSlowReads.get(key) === pending) this.pendingSlowReads.delete(key);
      };
      void pending.then(value => {
        // Keep bounded per-request failures, never a stale successful snapshot.
        // Deliver once to the same session/tool/arguments with the retry's ID.
        const response = value as (Record<string, unknown> & { result?: {
          isError?: boolean;
          structuredContent?: { codeMap?: { snapshotReadError?: unknown }; refresh?: {
            state?: string; lastGoodSnapshotVerificationError?: unknown;
          } };
        } }) | null;
        const content = response?.result?.structuredContent;
        if (response?.id === id && response.jsonrpc === "2.0"
          && (response.result?.isError === true || response.error || content?.codeMap?.snapshotReadError
            || content?.refresh?.state === "failed" || content?.refresh?.lastGoodSnapshotVerificationError)
          && Buffer.byteLength(JSON.stringify(response)) <= 64 * 1024) {
          if (this.lateReadFailures.size >= 8) {
            const oldest = this.lateReadFailures.keys().next().value;
            if (oldest !== undefined) this.lateReadFailures.delete(oldest);
          }
          this.lateReadFailures.set(key, { response, expiresAt: Date.now() + 120_000 });
        }
        clear();
      }, clear);
      return retry();
    } catch (error) {
      this.pendingSlowReads.delete(key);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Re-fetch only the daemon catalog fingerprint, not all tool definitions. */
  async getMcpToolCatalogRevision(): Promise<string> {
    const response = await this.fetchImpl(`${this.baseUrl}/_questboard/mcp-tools-revision`, {
      headers: { [DAEMON_CLIENT_HEADER]: "1" },
      signal: AbortSignal.timeout(Math.max(1_000, Math.min(5_000,
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS))),
    });
    if (!response.ok) throw new Error(`QuestBoard MCP catalog unavailable (HTTP ${response.status})`);
    const payload = await response.json() as { revision?: unknown };
    if (typeof payload.revision !== "string" || !/^[0-9a-f]{64}$/.test(payload.revision)) {
      throw new Error("QuestBoard MCP catalog revision is invalid");
    }
    return payload.revision;
  }

  private requestTimeoutMs(toolName: string | undefined): number {
    if (toolName && CODE_MAP_READ_AGENT_TOOLS.has(toolName)) {
      return this.options.requestTimeoutMs ?? Math.max(DEFAULT_REQUEST_TIMEOUT_MS, CODE_MAP_READ_REQUEST_TIMEOUT_MS);
    }
    return toolName && LONG_RUNNING_AGENT_TOOLS.has(toolName)
      ? (this.options.longRunningRequestTimeoutMs ?? LONG_RUNNING_REQUEST_TIMEOUT_MS)
      : (this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  }
  private applyTokenDiagnostic(): { clientToken: "configured" | "unset"; tokenHeaderSent: boolean } {
    const target = new URL(this.baseUrl);
    return {
      clientToken: process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN ? "configured" : "unset",
      tokenHeaderSent: Boolean(process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN
        && target.protocol === "http:"
        && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)),
    };
  }

  private async postJson(pathname: string, body: unknown, timeoutMs: number, readOnly = false,
    sourceStructureApply = false): Promise<Response> {
    let response: Response;
    const started = readOnly ? performance.now() : 0;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [DAEMON_CLIENT_HEADER]: "1",
          ...(sourceStructureApply && this.applyTokenDiagnostic().tokenHeaderSent
            ? { "x-questboard-source-structure-apply-token": process.env.QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN! }
            : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        if (readOnly) throw clientReadTimeoutError(timeoutMs, Math.round(performance.now() - started));
        throw new Error(
          `QuestBoard daemon request timed out after ${timeoutMs}ms at ${this.baseUrl}${pathname}; `
          + "the daemon may still be processing the operation and its terminal state is unknown",
          { cause: error },
        );
      }
      throw daemonUnavailable(this.baseUrl, error);
    }
    if (!response.ok) {
      if (sourceStructureApply && response.status === 403) {
        const payload = await response.json().catch(() => undefined) as
          | { error?: { code?: unknown } } | undefined;
        if (payload?.error?.code === "source_structure_apply_unauthorized") {
          const diagnostic = this.applyTokenDiagnostic();
          throw new QuestBoardRemoteToolError("source_structure_apply_unauthorized",
            "Source Structure apply denied"
            + ` (client token: ${diagnostic.clientToken}; header sent: ${diagnostic.tokenHeaderSent}; `
            + "check daemon status with questboard_get_code_map_runtime_settings)");
        }
      }
      throw new Error(`QuestBoard daemon request failed with HTTP ${response.status} at ${this.baseUrl}${pathname}`);
    }
    return response;
  }
}

function mcpToolName(message: unknown): string | undefined {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return undefined;
  const envelope = message as { method?: unknown; params?: unknown };
  if (envelope.method !== "tools/call") return undefined;
  if (envelope.params === null || typeof envelope.params !== "object" || Array.isArray(envelope.params)) return undefined;
  const name = (envelope.params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

export function resolveQuestBoardDaemonUrl(
  env: NodeJS.ProcessEnv = process.env,
  tailscaleIpv4: string | null | undefined = findTailscaleIpv4(),
): string {
  const configured = env.QUESTBOARD_DAEMON_URL?.trim();
  if (configured) return normalizeDaemonUrl(configured);
  const port = env.QUESTBOARD_PORT === undefined
    ? DEFAULT_QUESTBOARD_PORT
    : parseQuestBoardPort(env.QUESTBOARD_PORT);
  const host = tailscaleIpv4 ?? "127.0.0.1";
  return `http://${host}:${port}`;
}

function isDaemonIdentity(value: unknown): value is QuestBoardDaemonIdentity {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.protocol === QUESTBOARD_DAEMON_PROTOCOL
    && typeof candidate.databaseId === "string"
    && candidate.databaseId.trim().length > 0
    && typeof candidate.workspacePath === "string"
    && candidate.workspacePath.trim().length > 0
    && typeof candidate.databasePath === "string"
    && candidate.databasePath.trim().length > 0;
}

function identityMismatchFields(
  expected: QuestBoardDaemonIdentity,
  received: QuestBoardDaemonIdentity,
): string[] {
  const mismatch: string[] = [];
  if (received.protocol !== expected.protocol) mismatch.push(`protocol expected ${expected.protocol}, received ${received.protocol}`);
  if (received.databaseId !== expected.databaseId) mismatch.push(`databaseId expected ${expected.databaseId}, received ${received.databaseId}`);
  if (received.workspacePath !== expected.workspacePath) mismatch.push(`workspacePath expected ${expected.workspacePath}, received ${received.workspacePath}`);
  if (received.databasePath !== expected.databasePath) mismatch.push(`databasePath expected ${expected.databasePath}, received ${received.databasePath}`);
  return mismatch;
}

function normalizeDaemonUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("QUESTBOARD_DAEMON_URL must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("QUESTBOARD_DAEMON_URL must use http or https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError("QUESTBOARD_DAEMON_URL must not include credentials, query, or fragment components");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

function daemonUnavailable(baseUrl: string, cause: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : "";
  return new Error(`QuestBoard daemon is unavailable at ${baseUrl}${detail}`);
}