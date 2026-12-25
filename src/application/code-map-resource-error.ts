export type CodeMapResourceCode = "read_worker_heap_exhausted" | "refresh_worker_heap_exhausted"
  | "read_worker_timeout" | "refresh_worker_timeout" | "snapshot_size_limit_exceeded"
  | "code_map_client_request_timeout";

export interface CodeMapResourceDiagnostic {
  code: CodeMapResourceCode;
  message: string;
  environmentVariable?: string;
  currentValue: number;
  recommendedValue?: number;
  elapsedMs?: number;
  snapshotBytes?: number;
}

/** Only locally constructed or explicitly validated resource diagnostics cross a boundary. */
export class CodeMapResourceError extends Error {
  constructor(readonly diagnostic: CodeMapResourceDiagnostic) {
    super(diagnostic.message);
    this.name = "CodeMapResourceError";
  }
}

export function workerHeapError(kind: "read" | "refresh", heapMiB: number, elapsedMs: number,
  exitCode: number | null, signal: string | null): CodeMapResourceError {
  const environmentVariable = kind === "read" ? "QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB"
    : "QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB";
  const recommendedValue = Math.min(4096, Math.ceil(heapMiB * 1.5));
  return new CodeMapResourceError({
    code: kind === "read" ? "read_worker_heap_exhausted" : "refresh_worker_heap_exhausted",
    message: `Isolated Code Map ${kind} failed (exitCode=${exitCode ?? "none"}, signal=${signal ?? "none"}): JavaScript heap out of memory; raise ${environmentVariable} if host memory permits`,
    environmentVariable, currentValue: heapMiB, elapsedMs,
    ...(recommendedValue > heapMiB ? { recommendedValue } : {}),
  });
}

export function workerTimeoutError(kind: "read" | "refresh", limitMs: number, elapsedMs: number): CodeMapResourceError {
  const environmentVariable = kind === "read" ? "QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS" : "QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS";
  const recommendedValue = Math.min(kind === "read" ? 120000 : 1800000, Math.ceil(Math.max(limitMs, elapsedMs) * 1.5));
  return new CodeMapResourceError({
    code: kind === "read" ? "read_worker_timeout" : "refresh_worker_timeout",
    message: `Isolated Code Map ${kind} timed out after ${limitMs} ms (elapsed ${elapsedMs} ms; ${environmentVariable})`,
    currentValue: limitMs, elapsedMs, environmentVariable,
    ...(recommendedValue > limitMs ? { recommendedValue } : {}),
  });
}

/** Client-side deadline only: never infer that the daemon read worker timed out. */
export function clientReadTimeoutError(limitMs: number, elapsedMs: number): CodeMapResourceError {
  const recommendedValue = Math.min(120_000, Math.max(30_000, Math.ceil(limitMs * 1.5)));
  return new CodeMapResourceError({
    code: "code_map_client_request_timeout",
    message: `Code Map client request timed out after ${limitMs} ms; retry the same read shortly. The daemon worker's terminal state is unknown (client setting: QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS or explicit requestTimeoutMs)`,
    environmentVariable: "QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS",
    currentValue: limitMs,
    elapsedMs,
    ...(recommendedValue > limitMs ? { recommendedValue } : {}),
  });
}

export function snapshotSizeError(bytes: number, limitBytes: number): CodeMapResourceError {
  const currentValue = limitBytes / 1048576;
  const recommendedValue = Math.min(2048, Math.ceil(bytes / 1048576 * 1.25));
  return new CodeMapResourceError({ code: "snapshot_size_limit_exceeded",
    message: "Persisted Code Map snapshot exceeds the size limit; review QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB",
    environmentVariable: "QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB", currentValue, snapshotBytes: bytes,
    ...(recommendedValue > currentValue && bytes <= 2048 * 1048576 ? { recommendedValue } : {}),
  });
}

/** Reconstruct only the snapshot-size error from numeric IPC fields; never trust child text. */
export function snapshotSizeErrorFromReply(value: unknown): CodeMapResourceError | undefined {
  if (!value || typeof value !== "object") return undefined;
  const d = value as Partial<CodeMapResourceDiagnostic>;
  if (d.code !== "snapshot_size_limit_exceeded" || !Number.isSafeInteger(d.snapshotBytes)
    || !Number.isInteger(d.currentValue) || d.currentValue! < 16 || d.currentValue! > 2048
    || d.snapshotBytes! <= d.currentValue! * 1048576) return undefined;
  return snapshotSizeError(d.snapshotBytes!, d.currentValue! * 1048576);
}

export function findCodeMapResourceError(error: unknown): CodeMapResourceError | undefined {
  for (let i = 0; i < 4 && error instanceof Error; i++, error = error.cause) {
    if (error instanceof CodeMapResourceError) return error;
  }
  return undefined;
}
