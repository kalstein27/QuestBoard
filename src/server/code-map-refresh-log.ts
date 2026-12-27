import type { CodeMapRefreshLogEvent } from "../application/code-map-service.js";

/** One bounded JSONL record per lifecycle transition, never raw worker output. */
export function writeCodeMapRefreshLog(
  event: CodeMapRefreshLogEvent,
  output: Pick<Console, "log" | "error"> = console,
): void {
  const identifier = (value: string) => /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : "[redacted]";
  const line = JSON.stringify({
    event: "code_map_refresh",
    jobId: identifier(event.jobId),
    projectId: identifier(event.projectId),
    phase: event.phase,
    elapsedMs: Math.max(0, Math.round(event.elapsedMs)),
    result: event.state === "running" ? "started" : event.state,
    ...(event.incremental ? {
      incremental: {
        ...(event.incremental.providerId ? { providerId: identifier(event.incremental.providerId) } : {}),
        attempted: event.incremental.attempted,
        applied: event.incremental.applied,
        reason: event.incremental.reason,
        ...(event.incremental.changedFileCount !== undefined ? { changedFileCount: event.incremental.changedFileCount } : {}),
        ...(event.incremental.reparseFileCount !== undefined ? { reparseFileCount: event.incremental.reparseFileCount } : {}),
        ...(event.incremental.maxReparseFiles !== undefined ? { maxReparseFiles: event.incremental.maxReparseFiles } : {}),
      },
    } : {}),
    ...(event.errorCode
      ? { errorCode: /^[a-z][a-z0-9_]{0,63}$/.test(event.errorCode) ? event.errorCode : "unknown" }
      : {}),
  });
  if (event.state === "failed") output.error(line);
  else output.log(line);
}
