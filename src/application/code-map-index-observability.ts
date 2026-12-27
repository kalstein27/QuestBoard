import { AsyncLocalStorage } from "node:async_hooks";

export type CodeMapIndexStage =
  | "file_inventory" | "external_indexer" | "php_lexical_ast"
  | "scip_normalization" | "snapshot_save";

export interface CodeMapIndexerExecution {
  providerId: string;
  configuredExecutable: string;
  invokedExecutable: string;
  source: "environment" | "project_local" | "bundled";
  invocationMode?: "external_indexer" | "explicit_project_files";
  exitCode: number | null;
  elapsedMs: number;
  stdoutTail?: string | undefined;
  stderrTail?: string | undefined;
  artifactBytes?: number;
  artifactSha256?: string;
  artifactUnchanged?: boolean;
  artifactVisibility?: "immediate" | "delayed" | "missing" | "empty" | "unstable";
  artifactWaitMs?: number;
}

export type CodeMapIncrementalDecisionReason =
  | "applied"
  | "cache_hit"
  | "no_baseline"
  | "baseline_degraded"
  | "global_config_changed"
  | "project_exclusion_changed"
  | "external_executable_without_selection"
  | "reparse_limit_exceeded"
  | "incremental_indexer_failed"
  | "declaration_cache_missing"
  | "provider_not_supported"
  | "file_limit_exceeded";

export interface CodeMapIncrementalDecision {
  providerId?: string;
  attempted: boolean;
  applied: boolean;
  reason: CodeMapIncrementalDecisionReason;
  changedFileCount?: number;
  reparseFileCount?: number;
  maxReparseFiles?: number;
}

export interface CodeMapIndexDiagnostics {
  stages: readonly { stage: CodeMapIndexStage; elapsedMs: number; samples: number }[];
  indexers: readonly CodeMapIndexerExecution[];
  incremental?: CodeMapIncrementalDecision;
}

interface Collector {
  stages: Map<CodeMapIndexStage, { elapsedMs: number; samples: number }>;
  indexers: CodeMapIndexerExecution[];
  incremental?: CodeMapIncrementalDecision;
}

const context = new AsyncLocalStorage<Collector>();
const ORDER: readonly CodeMapIndexStage[] = [
  "file_inventory", "external_indexer", "php_lexical_ast", "scip_normalization", "snapshot_save",
];

/** Transient timing context. Never copied into a graph or sampled on a timer. */
export function createCodeMapIndexObserver(): {
  run: <T>(action: () => Promise<T>) => Promise<T>;
  snapshot: () => CodeMapIndexDiagnostics;
} {
  const collector: Collector = { stages: new Map(), indexers: [] };
  return {
    run: action => context.run(collector, action),
    snapshot: () => ({
      stages: ORDER.flatMap(stage => {
        const value = collector.stages.get(stage);
        return value ? [{ stage, elapsedMs: Math.round(value.elapsedMs), samples: value.samples }] : [];
      }),
      indexers: collector.indexers.map(value => ({ ...value })),
      ...(collector.incremental ? { incremental: { ...collector.incremental } } : {}),
    }),
  };
}

export function recordCodeMapIncrementalDecision(decision: CodeMapIncrementalDecision): void {
  const collector = context.getStore();
  if (!collector) return;
  collector.incremental = { ...decision };
}

export function currentCodeMapIncrementalDecision(): CodeMapIncrementalDecision | undefined {
  return context.getStore()?.incremental;
}

export function measureCodeMapIndexStage<T>(stage: CodeMapIndexStage, action: () => Promise<T>): Promise<T>;
export function measureCodeMapIndexStage<T>(stage: CodeMapIndexStage, action: () => T): T;
export function measureCodeMapIndexStage<T>(
  stage: CodeMapIndexStage, action: () => T | Promise<T>,
): T | Promise<T> {
  const collector = context.getStore();
  if (!collector) return action();
  const started = performance.now();
  const record = (): void => {
    const value = collector.stages.get(stage) ?? { elapsedMs: 0, samples: 0 };
    value.elapsedMs += Math.max(0, performance.now() - started);
    value.samples++;
    collector.stages.set(stage, value);
  };
  try {
    const value = action();
    if (value instanceof Promise) return value.finally(record);
    record();
    return value;
  } catch (error) {
    record();
    throw error;
  }
}

/** Output is untrusted: never expose raw diagnostic lines, tokens or local paths. */
function boundedDiagnosticTail(value: string): string | undefined {
  const lines = value.slice(-2048).split(/\r?\n/).slice(-6);
  const sanitized = lines.join("\n")
    .replace(/(?:https?:\/\/|wss?:\/\/)[^\s@/]+@/gi, "[credential]@")
    .replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "[redacted]")
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:Users|home)\/)[^\s"'<>]+/g, "[local-path]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/[A-Za-z0-9_+/=-]{80,}/g, "[long-value]");
  return sanitized.slice(-512) || undefined;
}

export async function observeCodeMapIndexer(
  meta: Pick<CodeMapIndexerExecution, "providerId" | "configuredExecutable" | "invokedExecutable" | "source" | "invocationMode">,
  action: () => Promise<{ stdout: string; stderr: string; exitCode: number }>,
): Promise<void> {
  const collector = context.getStore();
  const started = performance.now();
  let execution: { stdout: string; stderr: string; exitCode: number } | undefined;
  try { execution = await action(); }
  catch (error) {
    const detail = (error as { result?: typeof execution } | null)?.result;
    if (detail && typeof detail.exitCode === "number") execution = detail;
    throw error;
  } finally {
    if (collector && collector.indexers.length < 4) {
      collector.indexers.push({
        ...meta,
        exitCode: execution?.exitCode ?? null,
        elapsedMs: Math.round(Math.max(0, performance.now() - started)),
        ...(execution?.stdout ? { stdoutTail: boundedDiagnosticTail(execution.stdout) } : {}),
        ...(execution?.stderr ? { stderrTail: boundedDiagnosticTail(execution.stderr) } : {}),
      });
    }
  }
}

export function recordCodeMapIndexArtifact(
  providerId: string, artifact: Pick<CodeMapIndexerExecution,
    "artifactBytes" | "artifactSha256" | "artifactUnchanged" | "artifactVisibility" | "artifactWaitMs">,
): void {
  const entry = context.getStore()?.indexers.slice().reverse().find(run => run.providerId === providerId);
  if (entry) Object.assign(entry, artifact);
}

export function indexDiagnosticsFromError(error: unknown): CodeMapIndexDiagnostics | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { indexDiagnostics?: CodeMapIndexDiagnostics }).indexDiagnostics;
  return value && Array.isArray(value.stages) && Array.isArray(value.indexers) ? value : undefined;
}
