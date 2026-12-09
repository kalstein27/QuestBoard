import { randomUUID } from "node:crypto";
import type { ActorRef } from "../../core/domain.js";
import type { QuestBoardService } from "../../application/quest-board-service.js";
import {
  describeQuestBoardError,
  executeQuestBoardAgentTool,
} from "../agent-tools.js";

export interface QuestBoardCliIo {
  stdout(value: string): void;
  stderr(value: string): void;
}

export interface QuestBoardCliOptions {
  defaultActor?: ActorRef;
  io?: QuestBoardCliIo;
}

export type QuestBoardAgentToolInvoker = (name: string, input?: unknown) => unknown | Promise<unknown>;

const DEFAULT_ACTOR: ActorRef = { id: "cli:local", provider: "cli" };

export async function runQuestBoardCli(
  target: QuestBoardService | QuestBoardAgentToolInvoker,
  argv: readonly string[],
  options: QuestBoardCliOptions = {},
): Promise<number> {
  const io = options.io ?? {
    stdout: (value: string) => process.stdout.write(`${value}\n`),
    stderr: (value: string) => process.stderr.write(`${value}\n`),
  };
  const execute: QuestBoardAgentToolInvoker = typeof target === "function"
    ? target
    : (name, input) => executeQuestBoardAgentTool(target, name, input);

  try {
    const parsed = parseArgs(argv);
    if (parsed.positionals.length === 0 || parsed.positionals[0] === "help" || parsed.flags.has("help")) {
      io.stdout(helpText());
      return 0;
    }

    const actor = actorFrom(parsed.flags, options.defaultActor ?? DEFAULT_ACTOR);
    const requestId = parsed.flags.get("request-id") ?? `cli:${randomUUID()}`;
    const command = parsed.positionals[0];
    let result: unknown;

    switch (command) {
      case "projects":
        result = await execute("questboard_list_projects");
        break;
      case "tasks":
        result = await execute("questboard_list_tasks", compact({
          projectId: parsed.flags.get("project"),
          status: parsed.flags.get("status"),
        }));
        break;
      case "task":
        result = await execute("questboard_get_task", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "resume":
        result = await execute("questboard_resume_task", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "checkpoint": {
        const blocked = checkpointClearableFlag(parsed.flags, "blocked", "clear-blocked");
        const guardrail = checkpointClearableFlag(parsed.flags, "guardrail", "clear-guardrail");
        const activityType = parsed.flags.get("activity-type");
        const summary = parsed.flags.get("summary");
        if ((activityType === undefined) !== (summary === undefined)) {
          throw new TypeError("--activity-type and --summary must be provided together");
        }
        result = await execute("questboard_checkpoint_task", compact({
          taskId: positional(parsed.positionals, 1, "task id"),
          now: requiredFlag(parsed.flags, "now"),
          next: requiredFlag(parsed.flags, "next"),
          blocked,
          guardrail,
          activity: activityType && summary ? { type: activityType, summary } : undefined,
          requestId,
          actor,
        }));
        break;
      }
      case "create-task":
        result = await execute("questboard_create_task", compact({
          projectId: requiredFlag(parsed.flags, "project"),
          title: requiredFlag(parsed.flags, "title"),
          description: parsed.flags.get("description"),
          goal: parsed.flags.get("goal"),
          now: parsed.flags.get("now"),
          next: parsed.flags.get("next"),
          blocked: parsed.flags.get("blocked"),
          guardrail: parsed.flags.get("guardrail"),
          status: parsed.flags.get("status"),
          priority: parsed.flags.get("priority"),
          tags: splitTags(parsed.flags.get("tags")),
          requestId,
          actor,
        }));
        break;
      case "update-task":
        result = await execute("questboard_update_task", compact({
          taskId: positional(parsed.positionals, 1, "task id"),
          expectedRevision: optionalPositiveIntegerFlag(parsed.flags, "revision"),
          title: parsed.flags.get("title"),
          description: parsed.flags.get("description"),
          goal: parsed.flags.get("goal"),
          now: parsed.flags.get("now"),
          next: parsed.flags.get("next"),
          blocked: parsed.flags.get("blocked"),
          guardrail: parsed.flags.get("guardrail"),
          status: parsed.flags.get("status"),
          priority: parsed.flags.get("priority"),
          tags: parsed.flags.has("tags") ? splitTags(parsed.flags.get("tags")) : undefined,
          requestId,
          actor,
        }));
        break;
      case "claim":
        result = await execute("questboard_claim_task", {
          taskId: positional(parsed.positionals, 1, "task id"),
          requestId,
          actor,
        });
        break;
      case "release":
        result = await execute("questboard_release_task", {
          taskId: positional(parsed.positionals, 1, "task id"),
          claimId: parsed.flags.get("claim-id"),
          requestId,
          actor,
        });
        break;
      case "claim-status":
        result = await execute("questboard_get_claim", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "activity":
        result = await execute("questboard_list_activity", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "add-activity":
        result = await execute("questboard_add_activity", {
          taskId: positional(parsed.positionals, 1, "task id"),
          type: requiredFlag(parsed.flags, "type"),
          summary: requiredFlag(parsed.flags, "summary"),
          requestId,
          actor,
        });
        break;
      case "artifacts":
        result = await execute("questboard_list_artifacts", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "artifact":
        result = await execute("questboard_get_artifact", {
          artifactId: positional(parsed.positionals, 1, "artifact id"),
        });
        break;
      case "add-artifact":
        result = await execute("questboard_add_artifact", compact({
          taskId: positional(parsed.positionals, 1, "task id"),
          type: requiredFlag(parsed.flags, "type"),
          title: requiredFlag(parsed.flags, "title"),
          locator: requiredFlag(parsed.flags, "locator"),
          description: parsed.flags.get("description"),
          requestId,
          actor,
        }));
        break;
      case "relations":
        result = await execute("questboard_list_relations", {
          taskId: positional(parsed.positionals, 1, "task id"),
        });
        break;
      case "add-relation":
        result = await execute("questboard_add_relation", compact({
          fromType: requiredFlag(parsed.flags, "from-type"),
          fromId: requiredFlag(parsed.flags, "from"),
          toType: requiredFlag(parsed.flags, "to-type"),
          toId: requiredFlag(parsed.flags, "to"),
          kind: requiredFlag(parsed.flags, "kind"),
          label: parsed.flags.get("label"),
          requestId,
          actor,
        }));
        break;
      case "source-structure-candidates":
        result = await execute("questboard_list_source_structure_candidates", compact({
          projectId: requiredFlag(parsed.flags, "project"),
          offset: optionalBoundedIntegerFlag(parsed.flags, "offset", 0, 1000000),
          limit: optionalBoundedIntegerFlag(parsed.flags, "limit", 1, 12),
          directoryDepth: optionalBoundedIntegerFlag(parsed.flags, "directory-depth", 1, 4),
          pathPrefix: parsed.flags.get("path-prefix"),
          expectedSnapshotId: parsed.flags.get("snapshot"),
          expectedQueryId: parsed.flags.get("query-id"),
          expectedSourceIndexedAt: parsed.flags.get("indexed-at"),
        }));
        break;
      case "source-structure-preview":
        result = await execute("questboard_preview_source_structure_flow_sync",
          { ...sourceStructureFlags(parsed.flags),
            ...sourceStructurePlacementFlags(parsed.flags),
            ...(parsed.flags.has("summary-only") ? { summaryOnly: true } : {}),
            ...(parsed.flags.has("recreate-detached") ? { recreateDetached: true } : {}) });
        break;
      case "source-structure-apply": {
        if (!parsed.flags.has("approved")) {
          throw new TypeError("Source Structure apply requires explicit --approved");
        }
        if (!parsed.flags.has("request-id")) {
          throw new TypeError("Source Structure apply requires explicit --request-id");
        }
        const hasRevision = parsed.flags.has("selection-revision");
        const newSelection = parsed.flags.has("new-selection");
        if (hasRevision === newSelection) {
          throw new TypeError("Choose --selection-revision N or --new-selection");
        }
        result = await execute("questboard_apply_source_structure_flow_sync", {
          ...sourceStructureFlags(parsed.flags),
          ...sourceStructurePlacementFlags(parsed.flags),
          ...(parsed.flags.has("recreate-detached") ? { recreateDetached: true } : {}),
          expectedSelectionFingerprint: requiredFlag(parsed.flags, "selection-fingerprint"),
          expectedSelectionRevision: newSelection ? null : requiredPositiveIntegerFlag(parsed.flags, "selection-revision"),
          ...(parsed.flags.has("include-preview") ? { includePreview: true } : {}),
          ...(parsed.flags.has("relation-labels")
            ? { relationLabels: JSON.parse(requiredFlag(parsed.flags, "relation-labels")) as unknown } : {}),
          actor, requestId: requiredFlag(parsed.flags, "request-id"), approved: true,
        });
        break;
      }
      case "flow-node":
        result = await execute("questboard_get_investigation_node",
          { nodeId: positional(parsed.positionals, 1, "node id") });
        break;
      case "source-structure-relabel": {
        const mode = parsed.flags.get("mode") ?? "preview";
        if (!["preview", "apply"].includes(mode)) throw new TypeError("--mode must be preview or apply");
        if (mode === "apply" && (!parsed.flags.has("approved") || !parsed.flags.has("request-id"))) {
          throw new TypeError("Relabel apply requires --approved and --request-id");
        }
        result = await execute("questboard_relabel_source_structure_flow", {
          projectId: requiredFlag(parsed.flags, "project"),
          selectionKey: requiredFlag(parsed.flags, "selection-key"),
          mode, relationLabels: JSON.parse(requiredFlag(parsed.flags, "relation-labels")) as unknown,
          ...(mode === "apply" ? { approved: true, actor,
            requestId: requiredFlag(parsed.flags, "request-id") } : {}),
        });
        break;
      }
      default:
        throw new TypeError(`Unknown command: ${command}`);
    }

    io.stdout(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    io.stderr(JSON.stringify({ error: describeQuestBoardError(error) }, null, 2));
    return 1;
  }
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) continue;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    if (["help", "clear-blocked", "clear-guardrail", "approved", "new-selection",
      "summary-only", "include-preview", "recreate-detached"].includes(key)) {
      flags.set(key, "true");
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new TypeError(`--${key} requires a value`);
    flags.set(key, value);
    index += 1;
  }
  return { positionals, flags };
}

function actorFrom(flags: Map<string, string>, fallback: ActorRef): ActorRef {
  return {
    id: flags.get("actor-id") ?? fallback.id,
    provider: flags.get("actor-provider") ?? fallback.provider,
    ...(fallback.displayName ? { displayName: fallback.displayName } : {}),
  };
}

function compact<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function splitTags(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((tag) => tag.trim()).filter(Boolean);
}

function optionalBoundedIntegerFlag(
  flags: Map<string, string>, key: string, min: number, max: number,
): number | undefined {
  if (!flags.has(key)) return undefined;
  const number = Number(requiredFlag(flags, key));
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new TypeError(`--${key} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function sourceStructureFlags(flags: Map<string, string>): Record<string, unknown> {
  const csv = (key: string): string[] | undefined => {
    const value = flags.get(key);
    if (value === undefined) return undefined;
    return value.split(",").map((item) => item.trim());
  };
  return compact({
    projectId: requiredFlag(flags, "project"),
    selectionKey: requiredFlag(flags, "selection-key"),
    offset: optionalBoundedIntegerFlag(flags, "offset", 0, 1000000),
    limit: optionalBoundedIntegerFlag(flags, "limit", 1, 12),
    directoryDepth: optionalBoundedIntegerFlag(flags, "directory-depth", 1, 4),
    pathPrefix: flags.get("path-prefix"),
    selectedSubsystemIds: csv("subsystems") ?? [],
    selectedRawAnchorIds: csv("anchors"),
    selectedRelationIds: csv("relations"),
    expectedSnapshotId: requiredFlag(flags, "snapshot"),
    expectedQueryId: flags.get("query-id"),
    expectedSourceIndexedAt: requiredFlag(flags, "indexed-at"),
  });
}
function sourceStructurePlacementFlags(flags: Map<string, string>): Record<string, unknown> {
  const hasX = flags.has("anchor-x"), hasY = flags.has("anchor-y");
  if (hasX !== hasY) throw new TypeError("--anchor-x and --anchor-y must be used together");
  return compact({
    anchor: hasX ? { x: Number(requiredFlag(flags, "anchor-x")),
      y: Number(requiredFlag(flags, "anchor-y")) } : undefined,
    groupId: flags.get("group-id"),
    createGroup: flags.has("create-group") ? { title: requiredFlag(flags, "create-group") } : undefined,
  });
}

function checkpointClearableFlag(
  flags: Map<string, string>,
  key: string,
  clearKey: string,
): string | null | undefined {
  if (flags.has(key) && flags.has(clearKey)) {
    throw new TypeError(`--${key} and --${clearKey} cannot be used together`);
  }
  if (flags.has(clearKey)) return null;
  return flags.get(key);
}

function requiredFlag(flags: Map<string, string>, key: string): string {
  const value = flags.get(key);
  if (!value?.trim()) throw new TypeError(`--${key} is required`);
  return value;
}

function requiredPositiveIntegerFlag(flags: Map<string, string>, key: string): number {
  const raw = requiredFlag(flags, key);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`--${key} must be a positive integer`);
  return value;
}

function optionalPositiveIntegerFlag(flags: Map<string, string>, key: string): number | undefined {
  if (!flags.has(key)) return undefined;
  return requiredPositiveIntegerFlag(flags, key);
}

function positional(values: readonly string[], index: number, label: string): string {
  const value = values[index];
  if (!value?.trim()) throw new TypeError(`${label} is required`);
  return value;
}

function helpText(): string {
  return [
    "QuestBoard CLI",
    "",
    "  projects",
    "  tasks [--project ID] [--status STATUS]",
    "  task TASK_ID",
    "  resume TASK_ID",
    "  checkpoint TASK_ID --now TEXT --next TEXT [--blocked TEXT | --clear-blocked] [--guardrail TEXT | --clear-guardrail] [--activity-type note_added|agent_handoff --summary TEXT]",
    "  create-task --project ID --title TITLE [--description TEXT] [--goal TEXT] [--now TEXT] [--next TEXT] [--blocked TEXT] [--guardrail TEXT] [--status STATUS] [--priority PRIORITY] [--tags a,b]",
    "  update-task TASK_ID [--revision N] [--title TITLE] [--description TEXT] [--goal TEXT] [--now TEXT] [--next TEXT] [--blocked TEXT] [--guardrail TEXT] [--status STATUS] [--priority PRIORITY] [--tags a,b]",
    "  claim TASK_ID [--actor-id ID] [--actor-provider PROVIDER]",
    "  release TASK_ID [--claim-id CLAIM_ID] [--actor-id ID] [--actor-provider PROVIDER]",
    "  claim-status TASK_ID",
    "  activity TASK_ID",
    "  add-activity TASK_ID --type note_added|agent_handoff --summary TEXT [--actor-id ID] [--actor-provider PROVIDER]",
    "  artifacts TASK_ID",
    "  artifact ARTIFACT_ID",
    "  add-artifact TASK_ID --type file|url|commit|screenshot|operation|log|other --title TITLE --locator VALUE [--description TEXT]",
    "  relations TASK_ID",
    "  add-relation --from-type task|artifact --from ID --to-type task|artifact --to ID --kind KIND [--label TEXT]",
    "  source-structure-candidates --project ID [--offset N --limit N --path-prefix RELATIVE --snapshot PIN --indexed-at TIME]",
    "  source-structure-preview --project ID --selection-key KEY --subsystems ID[,ID] --snapshot PIN --indexed-at TIME [--anchors ID[,ID] --relations ID[,ID] --offset N --limit N --path-prefix RELATIVE --summary-only --recreate-detached]",
    "  source-structure-apply (same selection flags) --selection-fingerprint SHA256 (--new-selection | --selection-revision N) --approved --request-id ID [--include-preview] [--relation-labels JSON] [--recreate-detached]",
    "    Placement: [--anchor-x NUMBER --anchor-y NUMBER | --group-id ID | --create-group TITLE]. Use matching options for preview/apply.",
    "  source-structure-relabel --project ID --selection-key KEY --relation-labels JSON [--mode preview|apply] [--approved --request-id ID]",
    "  flow-node NODE_ID  (one node, its item descriptions and outbound links)",
    "  Source Structure apply additionally requires a separately authenticated daemon-side permission. CLI --actor-* flags alone are never authorization.",
    "",
    "  Mutations generate an idempotency request id automatically. Use --request-id ID only to replay/debug an exact request.",
  ].join("\n");
}
