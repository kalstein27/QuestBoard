import { findCodeMapResourceError, type CodeMapResourceDiagnostic } from "../application/code-map-resource-error.js";
import type {
  ActivityType,
  ActorRef,
  ArtifactType,
  RelationEntityType,
  TaskPriority,
  TaskStatus,
} from "../core/domain.js";
import { ARTIFACT_TYPES, FLOW_WORK_GROUP_MEMBER_TYPES, RELATION_ENTITY_TYPES, TASK_PRIORITIES, TASK_STATUSES } from "../core/domain.js";
import {
  ClaimConflictError,
  ClaimGenerationConflictError,
  ClaimNotFoundError,
  ClaimOwnershipError,
  EntityRevisionConflictError,
  EntityNotFoundError,
  MutationRequestConflictError,
  RevisionConflictError,
} from "../core/errors.js";
import type {
  ApplyMigrationBatchInput,
  CheckpointTaskInput,
  AttachExistingTaskToInvestigationInput,
  MigrationBatchOperation,
  CreateArtifactInput,
  CreateInvestigationItemInput,
  CreateInvestigationItemLinkInput,
  CreateInvestigationLinkedTaskInput,
  CreateInvestigationNodeInput,
  CreateProjectInput,
  UpdateProjectInput,
  CreateRelationInput,
  CreateTaskInput,
  QuestBoardService,
  UpdateInvestigationItemInput,
  UpdateInvestigationNodeInput,
  UpdateTaskInput,
} from "../application/quest-board-service.js";
import {
  CodeMapInvestigationSyncError,
  type CodeMapInvestigationSyncSelection,
  type CodeMapInvestigationSyncService,
} from "../application/code-map-investigation-sync.js";
import { CODE_NODE_KINDS, CODE_RELATION_KINDS } from "../application/code-intelligence.js";
import type { CodeMapService } from "../application/code-map-service.js";
import { CodeMapAugmentationError, type CodeMapAugmentationService } from "../application/code-map-augmentation.js";
import {
  CODE_SCOPE_BINDING_KINDS,
  CodeScopeBindingError,
  type CodeScopeBindingService,
} from "../application/code-scope-binding.js";
import {
  CodeProviderLifecycleError,
  type CodeMapProviderCapabilityReport,
} from "../application/code-map-provider-registry.js";
import { recommendCodeMapNextAction } from "../application/code-map-next-action.js";
import { flowLayoutScene, planFlowArrangement, withMeasuredFlowGeometry, type FlowLayoutChange, type FlowLayoutScene } from "../application/flow-visual-layout.js";
import { captureFlowView, measureFlowView, FlowCaptureError } from "./mcp/flow-capture.js";
import { renderFlowPng } from "./mcp/flow-png-render.js";
import { renderFlowSvg } from "./mcp/flow-svg-render.js";
import { AGENT_FOCUS_SURFACES, AGENT_NAVIGATION_INTENTS, type AgentFocusService } from "../application/agent-focus.js";
import {
  CODE_MAP_HIERARCHY_DIRECTIONS,
  CODE_MAP_QUERY_DIRECTIONS,
  CODE_MAP_QUERY_MAX_DEPTH,
  CODE_MAP_QUERY_MAX_LIMIT,
  CODE_MAP_QUERY_MAX_SEEDS,
  CODE_MAP_QUERY_OPERATIONS,
  CODE_MAP_RELATION_SEMANTICS,
  CodeMapQueryError,
  type CodeMapQueryInput,
} from "../application/code-map-query.js";
import {
  CODE_MAP_CONTINUATION_MAX_LIMIT,
  type CodeMapContinuationQueryInput,
} from "../application/code-map-continuation.js";
import {
  CODE_SOURCE_SUBSYSTEM_QUERY_OPERATIONS,
  type CodeSourceSubsystemQueryInput,
} from "../application/code-map-subsystem-read.js";
import { CODE_SOURCE_SUBSYSTEM_RELATION_KINDS } from "../application/code-map-subsystems.js";
import { boundCodeMapSubsystemOverview, summarizeCodeMapSubsystemPage } from "../application/code-map-subsystem-transport.js";
import type { SourceStructureFlowSyncService } from "../application/source-structure-flow-sync.js";
import {
  SourceStructureChannelError,
  listSourceStructureCandidates,
  listSourceStructureCandidatesAsync,
  resolveSourceStructureSelection,
  sourceStructureApplyActor,
  sourceStructureApplyRequestFields,
  sourceStructureChannelSelection,
  type SourceStructureApplyAuthority,
} from "../application/source-structure-channel.js";
import { SourceStructureSelectionError } from "../application/source-structure-sync-graph.js";
import { sourceStructurePreviewOptions, sourceStructureApplyOptions, sourceStructurePlacementOptions, sourceStructureRecreateDetachedOption } from "../application/source-structure-channel.js";
import { SourceStructureBindingConflict } from "../application/source-structure-binding.js";


const CLIENT_ACTIVITY_TYPES = ["note_added", "agent_handoff"] as const satisfies readonly ActivityType[];
/** Small transport-only representations; full preview remains available on request. */
function compactSourceStructurePreview(preview: import("../application/source-structure-flow-sync.js").SourceStructureFlowPreview) {
  return {
    projectId: preview.projectId, snapshotId: preview.snapshotId,
    sourceIndexedAt: preview.sourceIndexedAt, selectionKey: preview.selectionKey,
    selectionFingerprint: preview.selectionFingerprint,
    expectedSelectionRevision: preview.expectedSelectionRevision,
    counts: preview.counts, placement: preview.placement,
    omittedEligibleRelationCount: preview.selection.omittedEligibleRelationCount,
    nodes: preview.nodes.map(node => ({
      state: node.state, pathPrefix: node.pathPrefix ?? node.title,
      fileCount: node.fileCount, symbolCount: node.symbolCount,
      ...(node.reason ? { reason: node.reason } : {}),
    })),
    relations: preview.relations.map(relation => ({
      state: relation.state, fromPathPrefix: relation.fromPathPrefix,
      toPathPrefix: relation.toPathPrefix, kind: relation.relationKind,
      evidenceCount: relation.evidenceCount,
      ...(relation.reason ? { reason: relation.reason } : {}),
    })),
  };
}

// Leave room for MCP's compatibility text and structured representations.
const AGENT_LIST_MAX_BYTES = 128 * 1024;
const AGENT_LIST_MAX_LIMIT = 100;

function agentListPage<T>(key: string, rows: readonly T[], args: Record<string, unknown>) {
  const limit = args.limit === undefined ? 50 : requirePositiveInteger(args, "limit");
  const offset = args.offset === undefined ? 0 : args.offset;
  if (limit > AGENT_LIST_MAX_LIMIT) throw new TypeError("limit must be at most 100");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError("offset must be a nonnegative integer");
  }
  const selected: T[] = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (bytes + rowBytes > AGENT_LIST_MAX_BYTES) {
      if (!selected.length) throw new QuestBoardRemoteToolError(
        "response_too_large", "A single list entry exceeds the response budget. Use view=summary and read individual task details only when needed.");
      break;
    }
    selected.push(row);
    bytes += rowBytes;
  }
  const next = offset + selected.length;
  return {
    [key]: selected,
    page: { offset, limit, total: rows.length, returned: selected.length,
      nextOffset: next < rows.length ? next : null },
  };
}

function compactTitle(title: string) {
  const points = Array.from(title);
  return { title: points.slice(0, 256).join(""), ...(points.length > 256 ? { titleTruncated: true } : {}) };
}

export interface QuestBoardAgentToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface QuestBoardAgentToolContext {
  service: QuestBoardService;
  /** Transport-owned cancellation; never accepted through tool JSON. */
  readAbortSignal?: AbortSignal;
  codeMapService?: CodeMapService;
  codeMapInvestigationSyncService?: CodeMapInvestigationSyncService;
  sourceStructureFlowSyncService?: SourceStructureFlowSyncService;
  /** Snapshot of the daemon's startup authentication configuration; no secret. */
  sourceStructureApplyTokenState?: "configured" | "unset";
  /** Trusted runtime-only permission. Never constructed from an MCP tool argument. */
  sourceStructureApplyAuthority?: SourceStructureApplyAuthority;
  codeMapAugmentationService?: CodeMapAugmentationService;
  codeScopeBindingService?: CodeScopeBindingService;
  agentFocusService?: AgentFocusService;
}

export type QuestBoardAgentToolRuntime = QuestBoardService | QuestBoardAgentToolContext;

export class QuestBoardRemoteToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "QuestBoardRemoteToolError";
  }
}

const actorSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1, description: "Stable neutral actor id." },
    provider: { type: "string", minLength: 1, description: "Neutral provider/client identifier." },
    displayName: { type: "string" },
  },
  required: ["id", "provider"],
} as const;

const migrationOperationSchema = {
  oneOf: [
    {
      type: "object", additionalProperties: false,
      properties: {
        type: { const: "attach_existing_task" },
        nodeId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
      },
      required: ["type", "nodeId", "taskId"],
    },
    {
      type: "object", additionalProperties: false,
      properties: { type: { const: "delete_relation" }, relationId: { type: "string", minLength: 1 } },
      required: ["type", "relationId"],
    },
    {
      type: "object", additionalProperties: false,
      properties: {
        type: { const: "delete_task" },
        taskId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["type", "taskId"],
    },
    {
      type: "object", additionalProperties: false,
      properties: {
        type: { const: "delete_investigation_node" },
        nodeId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["type", "nodeId"],
    },
    {
      type: "object", additionalProperties: false,
      properties: {
        type: { const: "delete_investigation_item" },
        itemId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["type", "itemId"],
    },
    {
      type: "object", additionalProperties: false,
      properties: {
        type: { const: "reorder_investigation_items" },
        nodeId: { type: "string", minLength: 1 },
        orderedItemIds: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", minLength: 1 } },
      },
      required: ["type", "nodeId", "orderedItemIds"],
    },
  ],
} as const;

export const QUESTBOARD_AGENT_TOOLS = [
  {
    name: "questboard_list_projects",
    description: "List QuestBoard projects.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "questboard_create_project",
    description: "Create a QuestBoard project and record the neutral actor that created it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1 },
        description: { type: "string" },
        rootPath: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["name", "actor"],
    },
  },
  {
    name: "questboard_update_project",
    description: "Update selected Project metadata fields, using the same transaction as HTTP PATCH. Omitted fields are preserved. An empty rootPath clears it; changing rootPath requires a fresh Code Map index before using it. No source changes or implicit refresh.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
        description: { type: "string" },
        rootPath: { type: "string" },
        status: { type: "string", enum: ["active", "archived"] },
        codeMapExcludedPaths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 259 } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "actor"],
    },
  },
  {
    name: "questboard_get_code_map_runtime_settings",
    description: "Read bounded Code Map runtime settings and daemon environment configuration indicators. No arbitrary environment lookup, secret values, filesystem paths, or index refresh. Client-side MCP timeout is configured separately.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "questboard_set_code_map_excluded_paths",
    description: "Replace (default), add or remove project Code Map excluded directory/file prefixes and globs. Add/remove is atomic; remove matches exact normalized rules. Saved for future indexes; does not reindex or change source/Git.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        excludedPaths: { type: "array", maxItems: 64, uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 259 } },
        mode: { type: "string", enum: ["replace", "add", "remove"] },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "excludedPaths", "actor"],
    },
  },
  {
    name: "questboard_list_tasks",
    description: "List tasks filtered by project and status. Prefer view=summary (IDs, titles, status, priority and revision only) for discovery, then questboard_get_task_resume for one task. Large results are paged; follow page.nextOffset until null. Explicit limit (1-100) and offset enable paging.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        status: { type: "string", enum: TASK_STATUSES },
        view: { type: "string", enum: ["summary", "full"] },
        limit: { type: "integer", minimum: 1, maximum: AGENT_LIST_MAX_LIMIT },
        offset: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "questboard_get_task",
    description: "Read one task and its current claim.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_get_task_resume",
    description: "Canonical read-only Resume Capsule lookup for one explicit task. Returns only the minimal continuity state and does not load Activity, Investigation, Code Map, Artifacts, Relations, or Code Scope.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_resume_task",
    description: "Legacy compatibility alias for questboard_get_task_resume. Reads the same minimal Resume Capsule without loading Activity, Investigation, Code Map, Artifacts, Relations, or Code Scope.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_checkpoint_task",
    description: "Update one Task's current Now/Next continuity in one call, optionally set or explicitly clear Blocked/Guardrail, and append one meaningful note or handoff Activity.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        now: { type: "string", minLength: 1 },
        next: { type: "string", minLength: 1 },
        blocked: { oneOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
        guardrail: { oneOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
        activity: {
          type: "object",
          additionalProperties: false,
          properties: {
            type: { type: "string", enum: CLIENT_ACTIVITY_TYPES },
            summary: { type: "string", minLength: 1 },
          },
          required: ["type", "summary"],
        },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "now", "next", "actor"],
    },
  },
  {
    name: "questboard_create_task",
    description: "Create a task and record the neutral actor that created it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        goal: { type: "string", minLength: 1 },
        now: { type: "string", minLength: 1 },
        next: { type: "string", minLength: 1 },
        blocked: { type: "string" },
        guardrail: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        tags: { type: "array", items: { type: "string" } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "title", "actor"],
    },
  },
  {
    name: "questboard_update_task",
    description: "Update task fields and append the matching Activity entry.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1, description: "Optional strict-CAS compatibility check. Usually omit it." },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        goal: { type: "string", minLength: 1 },
        now: { type: "string", minLength: 1 },
        next: { type: "string", minLength: 1 },
        blocked: { type: "string" },
        guardrail: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        tags: { type: "array", items: { type: "string" } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "actor"],
    },
  },
  {
    name: "questboard_delete_task",
    description: "Permanently delete a Task and its task-owned attachments/claims/relations while preserving Activity rows as project history.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "actor"],
    },
  },
  {
    name: "questboard_get_claim",
    description: "Read the current active claim for a task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_claim_task",
    description: "Claim a task as a cooperative coordination signal; claims do not block normal task mutations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 }, requestId: { type: "string", minLength: 8, maxLength: 128 }, actor: actorSchema },
      required: ["taskId", "actor"],
    },
  },
  {
    name: "questboard_release_task",
    description: "Release a task claim owned by the supplied actor.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        claimId: { type: "string", minLength: 1, description: "Optional opaque claim identity for stale-release protection." },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "actor"],
    },
  },
  {
    name: "questboard_list_activity",
    description: "List append-only Activity history for one task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_add_activity",
    description: "Append a note or agent handoff Activity to one task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        type: { type: "string", enum: CLIENT_ACTIVITY_TYPES },
        summary: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "type", "summary", "actor"],
    },
  },
  {
    name: "questboard_list_artifacts",
    description: "List evidence artifacts attached to one task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_get_artifact",
    description: "Read one evidence artifact.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { artifactId: { type: "string", minLength: 1 } },
      required: ["artifactId"],
    },
  },
  {
    name: "questboard_add_artifact",
    description: "Attach a file, URL, commit, screenshot, operation, log, or other evidence artifact to a task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string", minLength: 1 },
        type: { type: "string", enum: ARTIFACT_TYPES },
        title: { type: "string", minLength: 1 },
        locator: { type: "string", minLength: 1 },
        description: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["taskId", "type", "title", "locator", "actor"],
    },
  },
  {
    name: "questboard_delete_artifact",
    description: "Permanently delete an evidence Artifact and any Relation edges or board position that reference it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        artifactId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["artifactId", "actor"],
    },
  },
  {
    name: "questboard_list_relations",
    description: "List Task/Artifact relations that touch one task or its attached artifacts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
    },
  },
  {
    name: "questboard_add_relation",
    description: "Create a vendor-neutral directed relation between Task/Artifact endpoints in the same project.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        fromType: { type: "string", enum: RELATION_ENTITY_TYPES },
        fromId: { type: "string", minLength: 1 },
        toType: { type: "string", enum: RELATION_ENTITY_TYPES },
        toId: { type: "string", minLength: 1 },
        kind: { type: "string", minLength: 1 },
        label: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["fromType", "fromId", "toType", "toId", "kind", "actor"],
    },
  },
  {
    name: "questboard_delete_relation",
    description: "Permanently delete one Task/Artifact relation by relation id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        relationId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["relationId", "actor"],
    },
  },
  {
    name: "questboard_get_investigation_graph",
    description: "Read the full project flow graph for small projects only. For large projects use questboard_list_flow_work_groups, then questboard_get_flow_work_group_graph for a specific group; use questboard_list_tasks with view=summary for task discovery.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { projectId: { type: "string", minLength: 1 } },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_get_investigation_node",
    description: "Read one Investigation/Source Structure Flow node, its item descriptions and outbound links without reading the full project graph; supports ungrouped nodes.",
    inputSchema: { type: "object", additionalProperties: false,
      properties: { nodeId: { type: "string", minLength: 1 } }, required: ["nodeId"] },
  },
  {
    name: "questboard_list_flow_work_groups",
    description: "Discover Work Group IDs, titles, parent groups and linked tasks without reading the full project graph. Follow page.nextOffset until null, then query one group with questboard_get_flow_work_group_graph.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: AGENT_LIST_MAX_LIMIT },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_get_flow_work_group_graph",
    description: "Read only one Flow Work Group's direct Investigation Nodes, Items, directed outbound Item Links and memberships, without loading the full project graph.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { groupId: { type: "string", minLength: 1 } },
      required: ["groupId"],
    },
  },
  {
    name: "questboard_get_flow_visual_layout",
    description: "Read paginated Flow spatial geometry, connections, groups and overlap candidates. Default geometryMode=estimated is fast and browser-free: overlapCount/overlaps are unverified candidates, not proof of actual overlap or its absence; possible height-only group escapes are not asserted. Follow overlapVerificationRequest with geometryMode=browser_dom before moving cards to fix a reported overlap. Browser DOM provides measured rectangles and boundary checks without a screenshot (requires Chrome or Edge on the daemon host; slower). If measurement fails, estimated results remain unverified. Page elements and connections until nextOffset is null.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        viewportWidth: { type: "integer", minimum: 320, maximum: 3840 },
        geometryMode: { type: "string", enum: ["estimated", "browser_dom"] },
        limit: { type: "integer", minimum: 1, maximum: 80 },
        offset: { type: "integer", minimum: 0 },
        connectionLimit: { type: "integer", minimum: 1, maximum: 100 },
        connectionOffset: { type: "integer", minimum: 0 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_capture_flow_view",
    description: "Capture actual QuestBoard Flow as PNG. zoom (0.001..2.5, 1=100%) selects the Web map projection at that exact scale, centered from the initial fit, with fresh LOD decisions and readable screen labels. Mutually exclusive with detail=overview/cards/full (default full). All respect saved folding. Returns projection-visible DOM geometry and directed connections, not viewport-clipped geometry or complete arrangement measurements; map captures also return zoom, pan and painted group displayBounds. Read-only, requires local Chrome or Edge.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        viewportWidth: { type: "integer", minimum: 400, maximum: 1920 },
        viewportHeight: { type: "integer", minimum: 320, maximum: 1200 },
        detail: { type: "string", enum: ["overview", "cards", "full"] },
        zoom: { type: "number", minimum: 0.001, maximum: 2.5, description: "Exact map zoom multiplier; 0.1 = 10%, 1 = 100%. Do not combine with detail." },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_generate_flow_image",
    description: "Generate a browser-free Flow diagram from persisted scene data. detail=overview/cards/full (default full) follows Web visibility, saved folding and directed connection aggregation. Default format=png; format=svg needs no rasterization dependency. Returns visible geometry and connection counts; approximate geometry, not browser DOM measurement.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        format: { type: "string", enum: ["png", "svg"] },
        detail: { type: "string", enum: ["overview", "cards", "full"] },
        width: { type: "integer", minimum: 320, maximum: 8192 },
        height: { type: "integer", minimum: 320, maximum: 8192 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_arrange_flow_visual_layout",
    description: "Preview a Flow arrangement without modifying data. grid/flow default to estimated geometry; browser_dom measures Chrome/Edge rectangles (viewportWidth 400..1920, default 1440). resolve_overlaps defaults to browser_dom and moves only colliding elements or their group subtrees, preserves aligned order and arrow direction, never resizes groups; unresolved issues are reported. Estimated overlap repair is preview-only. Changes are paginated up to 100; measured continuation requires expectedArrangementDigest. Apply with identical options and both preview digests. Measurement failure never falls back to estimates.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", enum: ["grid", "flow", "resolve_overlaps"] },
        groupId: { type: "string", minLength: 1 },
        columns: { type: "integer", minimum: 1, maximum: 8 },
        resizeGroup: { type: "boolean" },
        geometryMode: { type: "string", enum: ["estimated", "browser_dom"] },
        viewportWidth: { type: "integer", minimum: 400, maximum: 1920 },
        expectedArrangementDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
        changeLimit: { type: "integer", minimum: 1, maximum: 100 },
        changeOffset: { type: "integer", minimum: 0 },
      },
      required: ["projectId", "mode"],
    },
  },
  {
    name: "questboard_apply_flow_visual_layout",
    description: "Atomically apply up to 100 explicit Flow card positions and group positions/sizes over MCP without a browser. Validate all IDs, ownership and revisions first. Set expectedLayoutDigest from get_flow_visual_layout to reject stale layout. Never changes semantic relationships.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        expectedLayoutDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
        changes: {
          type: "array", minItems: 1, maxItems: 100,
          items: {
            type: "object", additionalProperties: false,
            properties: {
              entityType: { type: "string", enum: ["task", "artifact", "investigation_node", "flow_work_group"] },
              entityId: { type: "string", minLength: 1 },
              x: { type: "number", minimum: 0, maximum: 20000 },
              y: { type: "number", minimum: 0, maximum: 20000 },
              width: { type: "number", minimum: 220, maximum: 20000 },
              height: { type: "number", minimum: 140, maximum: 20000 },
              expectedRevision: { type: "integer", minimum: 1 },
            },
            required: ["entityType", "entityId", "x", "y"],
          },
        },
        actor: actorSchema,
        requestId: { type: "string", minLength: 8, maxLength: 128 },
      },
      required: ["projectId", "changes", "actor"],
    },
  },
  {
    name: "questboard_apply_project_flow_arrangement",
    description: "Atomically apply project-wide or group-scoped grid/flow/resolve_overlaps arrangement, including more than 100 elements. resolve_overlaps requires browser_dom (default for that mode); grid/flow default to estimated. Pass identical options and viewportWidth plus both expectedLayoutDigest and expectedArrangementDigest for measured previews; remeasurement or scene mismatch rejects the write. No silent fallback, partial chunk writes or semantic relation changes.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", enum: ["grid", "flow", "resolve_overlaps"] },
        groupId: { type: "string", minLength: 1 },
        columns: { type: "integer", minimum: 1, maximum: 8 },
        resizeGroup: { type: "boolean" },
        geometryMode: { type: "string", enum: ["estimated", "browser_dom"] },
        viewportWidth: { type: "integer", minimum: 400, maximum: 1920 },
        expectedArrangementDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
        expectedLayoutDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
        actor: actorSchema,
        requestId: { type: "string", minLength: 8, maxLength: 128 },
      },
      required: ["projectId", "mode", "actor"],
    },
  },
  {
    name: "questboard_create_flow_work_group",
    description: "Create a first-class visual/spatial Flow Work Group. Groups may be nested independently of canonical Task hierarchy.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        goal: { type: "string" },
        parentGroupId: { type: "string", minLength: 1 },
        linkedTaskId: { type: "string", minLength: 1 },
        x: { type: "number" }, y: { type: "number" },
        width: { type: "number", minimum: 220 }, height: { type: "number", minimum: 140 },
        collapsed: { type: "boolean" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "title", "actor"],
    },
  },
  {
    name: "questboard_update_flow_work_group",
    description: "Update a visual Flow Work Group, including nesting, optional linked Task, bounds, and collapse state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        groupId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1 }, goal: { type: "string" },
        parentGroupId: { oneOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
        linkedTaskId: { oneOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
        x: { type: "number" }, y: { type: "number" },
        width: { type: "number", minimum: 220 }, height: { type: "number", minimum: 140 },
        collapsed: { type: "boolean" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["groupId", "actor"],
    },
  },
  {
    name: "questboard_delete_flow_work_group",
    description: "Delete one visual Flow Work Group without deleting canonical Tasks or Investigation Nodes; child groups become top-level.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        groupId: { type: "string", minLength: 1 }, expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 }, actor: actorSchema,
      },
      required: ["groupId", "actor"],
    },
  },
  {
    name: "questboard_set_flow_work_group_member",
    description: "Assign one canonical Task or Investigation Node directly to a visual Flow Work Group. Reassignment replaces its previous visual Group membership.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        groupId: { type: "string", minLength: 1 },
        entityType: { type: "string", enum: FLOW_WORK_GROUP_MEMBER_TYPES },
        entityId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 }, actor: actorSchema,
      },
      required: ["groupId", "entityType", "entityId", "actor"],
    },
  },
  {
    name: "questboard_remove_flow_work_group_member",
    description: "Remove one Task or Investigation Node from its specified visual Flow Work Group without deleting the entity.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        groupId: { type: "string", minLength: 1 },
        entityType: { type: "string", enum: FLOW_WORK_GROUP_MEMBER_TYPES },
        entityId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 }, actor: actorSchema,
      },
      required: ["groupId", "entityType", "entityId", "actor"],
    },
  },
  {
    name: "questboard_create_investigation_node",
    description: "Create a standalone Investigation Node representing a project flow, component, responsibility, idea, or TODO cluster.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        kind: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "title", "actor"],
    },
  },
  {
    name: "questboard_update_investigation_node",
    description: "Update an Investigation Node title, description, or kind.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nodeId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        kind: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["nodeId", "actor"],
    },
  },
  {
    name: "questboard_delete_investigation_node",
    description: "Delete an Investigation Node and its contained Items/graph links; linked canonical Tasks are preserved. Source Structure nodes become detached and require an explicit recreateDetached:true preview/apply to restore.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nodeId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["nodeId", "actor"],
    },
  },
  {
    name: "questboard_add_investigation_item",
    description: "Add a titled, described Item inside an Investigation Node.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nodeId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["nodeId", "title", "actor"],
    },
  },
  {
    name: "questboard_update_investigation_item",
    description: "Update an Investigation Item title or description.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        itemId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["itemId", "actor"],
    },
  },
  {
    name: "questboard_delete_investigation_item",
    description: "Delete an Investigation Item and its graph/task links; canonical Tasks and Nodes are preserved.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        itemId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["itemId", "actor"],
    },
  },
  {
    name: "questboard_link_task_to_investigation_item",
    description: "Link an existing canonical QuestBoard Task to an Investigation Item without duplicating the Task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        itemId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["itemId", "taskId", "actor"],
    },
  },
  {
    name: "questboard_unlink_task_from_investigation_item",
    description: "Remove an Investigation Item-to-Task link without deleting the canonical Task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        itemId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["itemId", "taskId", "actor"],
    },
  },
  {
    name: "questboard_create_task_for_investigation_item",
    description: "Create a canonical QuestBoard Task and immediately link it to an Investigation Item.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        itemId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        tags: { type: "array", items: { type: "string" } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["itemId", "title", "actor"],
    },
  },
  {
    name: "questboard_link_investigation_item_to_node",
    description: "Create a directed project-flow link from one Investigation Item to another Investigation Node.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        fromItemId: { type: "string", minLength: 1 },
        toNodeId: { type: "string", minLength: 1 },
        label: { type: "string" },
        kind: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["fromItemId", "toNodeId", "actor"],
    },
  },
  {
    name: "questboard_unlink_investigation_item_from_node",
    description: "Remove one Investigation Item-to-Node flow link by link id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        linkId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["linkId", "actor"],
    },
  },
  {
    name: "questboard_attach_existing_task_to_investigation",
    description: "Atomically create a new Investigation Item for an existing canonical Task and link the Task to it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nodeId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["nodeId", "taskId", "actor"],
    },
  },
  {
    name: "questboard_reorder_investigation_items",
    description: "Atomically replace the complete Item order inside one Investigation Node.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nodeId: { type: "string", minLength: 1 },
        orderedItemIds: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", minLength: 1 } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["nodeId", "orderedItemIds", "actor"],
    },
  },
  {
    name: "questboard_query_code_map",
    description: "Query an already indexed raw Code Map through a bounded read surface. Prefer questboard_get_code_map_status as the first lifecycle read and use this tool when status recommends query. Supports node search/exact lookup, containment hierarchy, callers/callees/references (PHP callers include unresolvedSameNameCallSiteCount, callersMayBeIncomplete and optional receiverClass filter based on exact AST call-site evidence), bounded neighborhoods, and project-local raw-calls-only call_trace traversal without returning the full project graph. Default neighborhood navigation hides broad depends_on edges to SCIP external symbols; includeExternalDependencies=true or explicit relationKinds including depends_on restores those raw edges. call_trace supports nodeId/direction/depth/limit and compact=true short facts with offset pagination (nonzero offsets require expectedSnapshotId, expectedSourceIndexedAt and expectedRelationSetId) and excludes external or missing-location nodes without treating that scope filter as truncation. Returned node IDs are raw CodeGraphSnapshot IDs (`code:node:*`) and are distinct from architecture projection IDs used by Investigation sync.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        expectedSnapshotId: { type: "string", minLength: 1 },
        operation: { type: "string", enum: [...CODE_MAP_QUERY_OPERATIONS] },
        query: { type: "string" },
        path: { type: "string" },
        kinds: { type: "array", uniqueItems: true, items: { type: "string", enum: [...CODE_NODE_KINDS] } },
        language: { type: "string" },
        nodeId: { type: "string", minLength: 1 },
        canonicalIdentity: { type: "string", minLength: 1 },
        direction: { type: "string", enum: ["incoming", "outgoing", "both", "parents", "children"] },
        relationKinds: { type: "array", uniqueItems: true, items: { type: "string", enum: [...CODE_RELATION_KINDS] } },
        includeExternalDependencies: { type: "boolean", description: "Neighborhood only: include broad depends_on edges to external SCIP symbols. Default false; explicit relationKinds including depends_on also includes them." },
        semantic: { type: "string", enum: [...CODE_MAP_RELATION_SEMANTICS] },
        receiverClass: { type: "string", minLength: 1, description: "A1: semantic callers only. Filter evidence by the AST-proven invocation receiver, including inherited static calls. Full PHP class name preferred." },
        compact: { type: "boolean", description: "relations, neighborhood and call_trace: return compactNodes/compactRelations instead of verbose raw facts; up to 8 evidence locations per edge with evidenceCount." },
        includeImplementations: { type: "boolean", description: "call_trace and relations callers/callees: separate dispatchTrace paths follow original calls across explicit method-level implements/overrides. Incoming follows declarations, outgoing implementations; bridges are possible dispatch, never confirmed calls. Raw results and counts stay unchanged. Do not combine with receiverClass." },
        dispatchOffset: { type: "integer", minimum: 0, maximum: 20000, description: "Independent dispatchTrace page offset. Use dispatchTrace.nextOffset with includeImplementations=true, expectedSnapshotId, expectedSourceIndexedAt and expectedDispatchSetId; keep the original seed, direction and depth." },
        expectedDispatchSetId: { type: "string", minLength: 1, description: "dispatchTrace.dispatchSetId from page zero. Independent of raw relation paging and manual relations." },
        includeTotalCount: { type: "boolean", description: "call_trace only: true opts into paged traversal and an exact count of unique reachable project-local raw calls within the requested direction/depth. May scan the full reachable graph; default bounded pages return totalCount=null when traversal stops early; totalCountLowerBound reports distinct edges actually observed." },
        offset: { type: "integer", minimum: 0, maximum: 9007199254740991, description: "list_files, relations or call_trace continuation offset (call_trace maximum 20000). Nonzero offsets require snapshot pins; relations and call_trace also require expectedRelationSetId." },
        expectedSourceIndexedAt: { type: "string", minLength: 1, description: "Source indexedAt returned by the first page." },
        expectedRelationSetId: { type: "string", minLength: 1, description: "relations/call_trace continuation: relationSetId from the first page. Pins filters and manual call overlays; restart at offset 0 if changed." },
        nodeIds: { type: "array", minItems: 1, maxItems: CODE_MAP_QUERY_MAX_SEEDS, uniqueItems: true, items: { type: "string", minLength: 1 } },
        depth: { type: "integer", minimum: 1, maximum: CODE_MAP_QUERY_MAX_DEPTH },
        limit: { type: "integer", minimum: 1, maximum: CODE_MAP_QUERY_MAX_LIMIT },
      },
      required: ["projectId", "operation"],
    },
  },
  {
    name: "questboard_query_code_map_continuations",
    description: "Navigate a source-registration raw-owner gap without inventing a call edge. Preserves registration-handler→wrapper and enclosing-owner→downstream as separate raw calls facts; the handoff is explicitly navigation-only. Offset pages require both expectedSourceIndexedAt and expectedSnapshotId from the first page.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        nodeId: { type: "string", minLength: 1 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: CODE_MAP_CONTINUATION_MAX_LIMIT },
        expectedSnapshotId: { type: "string", minLength: 1 },
        expectedSourceIndexedAt: { type: "string", minLength: 1 },
      },
      required: ["projectId", "nodeId"],
    },
  },
  {
    name: "questboard_get_code_map_subsystems",
    description: "Read a response-byte-bounded Source subsystems / Calls overview without the raw graph. Set summaryOnly=true for a paged paths/counts-only view without notable nodes or evidence samples; continue with exact snapshot, sourceIndexedAt and queryId pins. Large detailed responses omit samples; retrieve full details using questboard_query_code_map_subsystems. Calls are evidence-backed.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        summaryOnly: { type: "boolean", description: "Return only a paged subsystem list with paths and counts." },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 24 },
        directoryDepth: { type: "integer", minimum: 1, maximum: 4 },
        expectedSnapshotId: { type: "string", minLength: 1 },
        expectedSourceIndexedAt: { type: "string", minLength: 1 },
        expectedQueryId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_query_code_map_subsystems",
    description: "Page and filter the full evidence-backed source-subsystem candidate universe without changing the bounded Phase 7 GET surface. list_subsystems filters by case-sensitive pathPrefix; includeNotableNodes=false allows compact pages up to 24, while full-detail pages retain their 12-group limit; list_relations filters by case-sensitive fromPathPrefix/toPathPrefix and raw structural relationKinds. Offset pages require both expectedSourceIndexedAt and expectedSnapshotId from the first page; unknown or changed exact identity fails closed.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        operation: { type: "string", enum: [...CODE_SOURCE_SUBSYSTEM_QUERY_OPERATIONS] },
        pathPrefix: { type: "string" },
        fromPathPrefix: { type: "string" },
        toPathPrefix: { type: "string" },
        relationKinds: { type: "array", uniqueItems: true, items: { type: "string", enum: [...CODE_SOURCE_SUBSYSTEM_RELATION_KINDS] } },
        includeNotableNodes: { type: "boolean", description: "B2: list_subsystems only. Set false to omit verbose notableNodes and request up to 24 compact groups; full-detail pages preserve the prior 12-group limit." },
        directoryDepth: { type: "integer", minimum: 1, maximum: 4, description: "Override directory grouping depth for this read; repeat it on subsequent pages and Source Structure selection." },
        expectedQueryId: { type: "string", minLength: 1, description: "Required for nonzero offset: queryId from the first page; repeat the original grouping depth and filters." },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 24 },
        expectedSourceIndexedAt: { type: "string", minLength: 1 },
        expectedSnapshotId: { type: "string", minLength: 1 },
      },
      required: ["projectId", "operation"],
    },
  },
  {
    name: "questboard_get_code_map_status",
    description: "Canonical first read for Code Map lifecycle work. Reports indexed/freshness state, detected language summary, provider requirement/availability, legacyProjection (compatibility lens only, measuresSourceStructure=false), and one machine-actionable recommendedNextAction without returning the full graph. Source Structure quality is not evaluated in status; use questboard_get_code_map_subsystems for evidence-backed structure. Follow recommendedNextAction; use questboard_get_code_map_provider_capabilities only when detailed language coverage or install options are needed.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_refresh_code_map",
    description: "Start or reuse one background Code Map refresh for the canonical Project rootPath when status recommends refresh. Automatically selects zero-write cache-hit, manifest-based incremental indexing (TypeScript/JavaScript SHA-256 short-circuit, PHP project-local native bridge or opt-in external selection wrapper via QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION=1, and Swift on macOS), or full refresh across macOS, Windows, and Linux, and preserves mid-index work with bounded automatic catch-up. Returns a bounded receipt immediately with lastGoodSnapshotAvailable and recommendedNextAction, normally questboard_get_code_map_refresh_status. Never installs providers and never accepts a caller-supplied rootPath override.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_get_code_map_refresh_status",
    description: "Read the latest bounded Code Map refresh receipt and follow its recommendedNextAction. While running, call this tool again rather than replaying refresh. On succeeded, re-read questboard_get_code_map_status. On failed, inspect the bounded error and lastGoodSnapshotAvailable, then re-read status so a preserved snapshot can remain queryable.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_get_code_map_provider_capabilities",
    description: "Detailed provider drill-down. Before the first index it preflights project languages; after indexing it reports per-language discovered/eligible/indexed/excluded counts, semantic gaps, provider requirement (required/not_needed/unknown), availability, and trusted install options. It never installs anything. Follow recommendedNextAction and request installation only for a provider reported as required.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_request_code_map_provider_install",
    description: "Return a trusted approval-required external-host install plan only for a provider needed by this project. QuestBoard cannot execute the installation, and this tool never installs packages or triggers indexing. not_needed and unknown requirements are rejected. After the external host completes the approved install, call the returned nextAfterExternalInstall tool to re-check provider availability before refresh.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        providerId: { type: "string", minLength: 1 },
      },
      required: ["projectId", "providerId"],
    },
  },
  {
    name: "questboard_list_code_scope_bindings",
    description: "List persistent Task-to-CodeScope bindings. Bindings remain readable after restart before reindex and report active, stale, or unindexed state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        codeNodeId: { type: "string", minLength: 1 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_attach_task_code_scope",
    description: "Attach an existing Task to one exact indexed CodeScope without changing the Task domain model.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        codeNodeId: { type: "string", minLength: 1 },
        kind: { type: "string", enum: [...CODE_SCOPE_BINDING_KINDS] },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "taskId", "codeNodeId", "actor"],
    },
  },
  {
    name: "questboard_detach_task_code_scope",
    description: "Detach one persistent Task-to-CodeScope binding without deleting the Task or Code node.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        bindingId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["bindingId", "actor"],
    },
  },
  {
    name: "questboard_relink_task_code_scope",
    description: "Relink one stale/relinkable persistent Task-to-CodeScope binding only when the current Code Map has one conservative unique target. Ambiguous targets remain stale.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        bindingId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["bindingId", "actor"],
    },
  },
  {
    name: "questboard_create_task_for_code_scope",
    description: "Atomically create a Task and bind it to one exact indexed CodeScope. Targetless Tasks remain supported through ordinary Task creation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        codeNodeId: { type: "string", minLength: 1 },
        kind: { type: "string", enum: [...CODE_SCOPE_BINDING_KINDS] },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        goal: { type: "string", minLength: 1 },
        now: { type: "string", minLength: 1 },
        next: { type: "string", minLength: 1 },
        status: { type: "string", enum: [...TASK_STATUSES] },
        priority: { type: "string", enum: [...TASK_PRIORITIES] },
        tags: { type: "array", uniqueItems: true, items: { type: "string" } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "codeNodeId", "title", "actor"],
    },
  },
  {
    name: "questboard_get_agent_focus",
    description: "Read ephemeral agent focus for a project. Focus is process-memory only and is not a claim, authorization grant, Task Activity, or durable history.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { projectId: { type: "string", minLength: 1 } },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_set_agent_focus",
    description: "Publish one meaningful ephemeral Agent Follow location for a session. Use navigate/focus only for user-visible Quest/Flow/Code movement, inspect for explicit background context, and idle to clear. Code targets must be raw code:node:* IDs; derived code-map:node:* architecture IDs are not interchangeable. This never writes Task Activity/history.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        sessionId: { type: "string", minLength: 1, maxLength: 128, description: "Opaque bounded agent/session identity; never place prompts, secrets, or tool arguments here." },
        sequence: { type: "integer", minimum: 1 },
        activeSurface: { type: "string", enum: [...AGENT_FOCUS_SURFACES] },
        navigationIntent: { type: "string", enum: [...AGENT_NAVIGATION_INTENTS] },
        taskId: { type: "string", minLength: 1 },
        workGroupId: { type: "string", minLength: 1 },
        flowNodeId: { type: "string", minLength: 1 },
        codeScopeId: { type: "string", minLength: 1 },
      },
      required: ["projectId", "sessionId"],
    },
  },
  {
    name: "questboard_clear_agent_focus",
    description: "Clear one session's ephemeral agent focus without touching canonical work state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        sessionId: { type: "string", minLength: 1 },
      },
      required: ["projectId", "sessionId"],
    },
  },
  {
    name: "questboard_list_code_map_manual_relations",
    description: "List persistent manual Code Map relation augmentations with active/stale state and explicit manual provenance.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { projectId: { type: "string", minLength: 1 } },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_create_code_map_manual_relation",
    description: "Create a persistent manual relation between two exact indexed Code Map nodes without modifying provider-derived facts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        fromCodeNodeId: { type: "string", minLength: 1 },
        toCodeNodeId: { type: "string", minLength: 1 },
        relationKind: { type: "string", enum: [...CODE_RELATION_KINDS] },
        label: { type: "string" },
        rationale: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "fromCodeNodeId", "toCodeNodeId", "relationKind", "actor"],
    },
  },
  {
    name: "questboard_update_code_map_manual_relation",
    description: "Update one manual Code Map relation using exact endpoints and optional revision CAS. Stale endpoints are never fuzzy-relinked.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        relationId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        fromCodeNodeId: { type: "string", minLength: 1 },
        toCodeNodeId: { type: "string", minLength: 1 },
        relationKind: { type: "string", enum: [...CODE_RELATION_KINDS] },
        label: { type: "string" },
        rationale: { type: "string" },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["relationId", "actor"],
    },
  },
  {
    name: "questboard_delete_code_map_manual_relation",
    description: "Delete one persistent manual Code Map relation using optional revision CAS; provider-derived relations are never touched.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        relationId: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["relationId", "actor"],
    },
  },
  {
    name: "questboard_list_source_structure_candidates",
    description: "List a bounded pinned page of source subsystems for explicitly selected Source Structure Flow sync; read-only. No source body is returned.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        offset: { type: "integer", minimum: 0, maximum: 1000000 },
        limit: { type: "integer", minimum: 1, maximum: 12 },
        pathPrefix: { type: "string", maxLength: 256 },
        directoryDepth: { type: "integer", minimum: 1, maximum: 4 },
        expectedQueryId: { type: "string", minLength: 1, maxLength: 128 },
        expectedSnapshotId: { type: "string", minLength: 1, maxLength: 256 },
        expectedSourceIndexedAt: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_preview_source_structure_flow_sync",
    description: "Preview bounded Source Structure Flow changes from server-owned normalized Code Map facts. Requires an exact page/pin and selected subsystem IDs; never writes Flow.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        selectionKey: { type: "string", minLength: 1, maxLength: 512 },
        offset: { type: "integer", minimum: 0, maximum: 1000000 },
        limit: { type: "integer", minimum: 1, maximum: 12 },
        pathPrefix: { type: "string", maxLength: 256 },
        directoryDepth: { type: "integer", minimum: 1, maximum: 4 },
        expectedQueryId: { type: "string", minLength: 1, maxLength: 128 },
        selectedSubsystemIds: { type: "array", minItems: 1, maxItems: 12,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        selectedRawAnchorIds: { type: "array", maxItems: 12,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        selectedRelationIds: { type: "array", maxItems: 24,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        summaryOnly: { type: "boolean" },
        recreateDetached: { type: "boolean", description: "Explicitly preview recreating only fully detached Source Structure owned cards and relations." },
        anchor: { type: "object", additionalProperties: false, required: ["x", "y"],
          properties: { x: { type: "number" }, y: { type: "number" } } },
        groupId: { type: "string", minLength: 1, maxLength: 128 },
        createGroup: { type: "object", additionalProperties: false, required: ["title"],
          properties: { title: { type: "string", minLength: 1, maxLength: 120 } } },
        expectedSnapshotId: { type: "string", minLength: 1, maxLength: 256 },
        expectedSourceIndexedAt: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["projectId", "selectionKey", "selectedSubsystemIds",
        "expectedSnapshotId", "expectedSourceIndexedAt"],
    },
  },
  {
    name: "questboard_apply_source_structure_flow_sync",
    description: "Atomically apply an exact Source Structure preview ONLY when the host transport separately verifies actor identity and project mutation permission; otherwise fail closed.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        selectionKey: { type: "string", minLength: 1, maxLength: 512 },
        offset: { type: "integer", minimum: 0, maximum: 1000000 },
        limit: { type: "integer", minimum: 1, maximum: 12 },
        pathPrefix: { type: "string", maxLength: 256 },
        directoryDepth: { type: "integer", minimum: 1, maximum: 4 },
        expectedQueryId: { type: "string", minLength: 1, maxLength: 128 },
        selectedSubsystemIds: { type: "array", minItems: 1, maxItems: 12,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        selectedRawAnchorIds: { type: "array", maxItems: 12,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        selectedRelationIds: { type: "array", maxItems: 24,
          uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
        expectedSnapshotId: { type: "string", minLength: 1, maxLength: 256 },
        expectedSourceIndexedAt: { type: "string", minLength: 1, maxLength: 128 },
        expectedSelectionFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
        expectedSelectionRevision: { oneOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
        approved: { const: true },
        includePreview: { type: "boolean" },
        recreateDetached: { type: "boolean", description: "Explicitly replace only fully detached Source Structure targets; never modify surviving manual Flow objects." },
        relationLabels: { type: "object", additionalProperties: { type: "string", minLength: 1, maxLength: 64 }, maxProperties: 12 },
        anchor: { type: "object", additionalProperties: false, required: ["x", "y"],
          properties: { x: { type: "number" }, y: { type: "number" } } },
        groupId: { type: "string", minLength: 1, maxLength: 128 },
        createGroup: { type: "object", additionalProperties: false, required: ["title"],
          properties: { title: { type: "string", minLength: 1, maxLength: 120 } } },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "selectionKey", "selectedSubsystemIds", "expectedSnapshotId",
        "expectedSourceIndexedAt", "expectedSelectionFingerprint",
        "expectedSelectionRevision", "approved", "requestId", "actor"],
    },
  },
  {
    name: "questboard_relabel_source_structure_flow",
    description: "Preview or explicitly apply display-label-only changes to existing Source Structure relation items/links under one selectionKey. No Code Map graph download, relinking, layout changes or ownership takeover. Apply requires the same transport authentication as Source Structure apply.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        selectionKey: { type: "string", minLength: 1, maxLength: 512 },
        mode: { type: "string", enum: ["preview", "apply"] },
        relationLabels: { type: "object", minProperties: 1, maxProperties: 12,
          additionalProperties: { type: "string", minLength: 1, maxLength: 64 } },
        approved: { const: true }, requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "selectionKey", "mode", "relationLabels"],
    },
  },
  {
    name: "questboard_preview_code_map_investigation_sync",
    description: "Preview extraction/synchronization of Code Map architecture projection nodes and relations into the Investigation graph without mutating it. Partial selection uses architecture node IDs returned by a full sync preview, not raw CodeGraphSnapshot IDs from questboard_query_code_map.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        codeNodeIds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
          description: "Architecture projection node IDs returned by preview.nodes[].codeNodeId. Raw CodeGraphSnapshot node IDs are not accepted.",
        },
        includeRelations: { type: "boolean" },
        recreateDetached: { type: "boolean" },
      },
      required: ["projectId"],
    },
  },
  {
    name: "questboard_apply_code_map_investigation_sync",
    description: "Apply a previously previewed Code Map architecture projection to Investigation sync transactionally using the exact projection fingerprint. Partial selection uses architecture node IDs returned by preview.nodes[].codeNodeId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        codeNodeIds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
          description: "Architecture projection node IDs returned by preview.nodes[].codeNodeId. Raw CodeGraphSnapshot node IDs are not accepted.",
        },
        includeRelations: { type: "boolean" },
        recreateDetached: { type: "boolean" },
        expectedProjectionFingerprint: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "expectedProjectionFingerprint", "actor"],
    },
  },
  {
    name: "questboard_apply_migration_batch",
    description: "Apply an all-or-nothing project migration batch for existing-Task attachment, legacy cleanup, and Item reorder.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string", minLength: 1 },
        operations: { type: "array", minItems: 1, maxItems: 200, items: migrationOperationSchema },
        requestId: { type: "string", minLength: 8, maxLength: 128 },
        actor: actorSchema,
      },
      required: ["projectId", "operations", "actor"],
    },
  },
] as const satisfies readonly QuestBoardAgentToolDefinition[];

export type QuestBoardAgentToolName = (typeof QUESTBOARD_AGENT_TOOLS)[number]["name"];

export function executeQuestBoardAgentTool(
  runtime: QuestBoardAgentToolRuntime,
  name: string,
  input: unknown = {},
): unknown {
  const context = normalizeAgentToolRuntime(runtime);
  const service = context.service;
  const args = requireObject(input, "arguments");

  switch (name) {
    case "questboard_list_projects":
      return { projects: service.listProjects() };
    case "questboard_create_project": {
      const inputValue: CreateProjectInput = {
        name: requireString(args, "name"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "rootPath"),
      };
      return { project: service.createProject(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_update_project": {
      const patch: UpdateProjectInput = {
        ...optionalStringProperty(args, "name"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "rootPath"),
        ...optionalEnumProperty(args, "status", ["active", "archived"] as const),
        ...optionalStringArrayProperty(args, "codeMapExcludedPaths"),
      };
      if (!Object.keys(patch).length) throw new TypeError("At least one project field is required");
      return { project: service.updateProject(requireString(args, "projectId"), patch, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_get_code_map_runtime_settings": {
      return { runtimeSettings: codeMapRuntimeSettings(context.codeMapService,
        context.sourceStructureApplyTokenState ?? "unknown") };
    }
    case "questboard_set_code_map_excluded_paths": {
      const excludedPaths = args.excludedPaths;
      if (!Array.isArray(excludedPaths) || !excludedPaths.every(value => typeof value === "string")) {
        throw new TypeError("excludedPaths must be an array of strings");
      }
      const mode = optionalEnum(args, "mode", ["replace", "add", "remove"] as const) ?? "replace";
      if (mode !== "replace") return { project: service.editCodeMapExcludedPaths(requireString(args, "projectId"),
        mode, excludedPaths as string[], requireActor(args), mutationOptions(args)) };
      return { project: service.updateProject(requireString(args, "projectId"),
        { codeMapExcludedPaths: excludedPaths as string[] }, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_list_tasks": {
      const projectId = optionalString(args, "projectId");
      const status = optionalEnum(args, "status", TASK_STATUSES);
      const view = optionalEnum(args, "view", ["summary", "full"] as const);
      const filter = {
          ...(projectId !== undefined ? { projectId } : {}),
          ...(status !== undefined ? { status } : {}),
      };
      if (view === "summary") {
        // Do not load full continuity JSON, descriptions and tags just to
        // discard them during bounded Task discovery.
        return agentListPage("tasks", service.listTaskSummaries(filter).map(task => ({
          id: task.id, projectId: task.projectId, ...compactTitle(task.title),
          status: task.status, priority: task.priority, revision: task.revision, updatedAt: task.updatedAt,
        })), args);
      }
      const tasks = service.listTasks(filter);
      // Preserve the legacy response for small unpaged reads. Never send an
      // unbounded list through agent transports, even when no limit is supplied.
      if (args.limit === undefined && args.offset === undefined &&
          tasks.length <= AGENT_LIST_MAX_LIMIT &&
          Buffer.byteLength(JSON.stringify({ tasks }), "utf8") <= AGENT_LIST_MAX_BYTES) return { tasks };
      return agentListPage("tasks", tasks, args);
    }
    case "questboard_get_task": {
      const taskId = requireString(args, "taskId");
      return { task: service.getTask(taskId, { diagnoseRead: true }), claim: service.getTaskClaim(taskId) ?? null };
    }
    case "questboard_get_task_resume":
    case "questboard_resume_task":
      return { resume: service.resumeTask(requireString(args, "taskId")) };
    case "questboard_checkpoint_task": {
      const inputValue: CheckpointTaskInput = {
        now: requireString(args, "now"),
        next: requireString(args, "next"),
      };
      if ("blocked" in args) inputValue.blocked = args.blocked === null ? null : requireString(args, "blocked");
      if ("guardrail" in args) inputValue.guardrail = args.guardrail === null ? null : requireString(args, "guardrail");
      if ("activity" in args) {
        const activity = requireObject(args.activity, "activity");
        inputValue.activity = {
          type: requireEnum(activity, "type", CLIENT_ACTIVITY_TYPES),
          summary: requireString(activity, "summary"),
        };
      }
      return {
        resume: service.checkpointTask(
          requireString(args, "taskId"),
          inputValue,
          requireActor(args),
          mutationOptions(args),
        ),
      };
    }
    case "questboard_create_task": {
      const inputValue: CreateTaskInput = {
        projectId: requireString(args, "projectId"),
        title: requireString(args, "title"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "goal"),
        ...optionalStringProperty(args, "now"),
        ...optionalStringProperty(args, "next"),
        ...optionalStringProperty(args, "blocked"),
        ...optionalStringProperty(args, "guardrail"),
        ...optionalEnumProperty(args, "status", TASK_STATUSES),
        ...optionalEnumProperty(args, "priority", TASK_PRIORITIES),
        ...optionalStringArrayProperty(args, "tags"),
      };
      return { task: service.createTask(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_update_task": {
      const patch: UpdateTaskInput = {
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        ...optionalStringProperty(args, "title"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "goal"),
        ...optionalStringProperty(args, "now"),
        ...optionalStringProperty(args, "next"),
        ...optionalStringProperty(args, "blocked"),
        ...optionalStringProperty(args, "guardrail"),
        ...optionalEnumProperty(args, "status", TASK_STATUSES),
        ...optionalEnumProperty(args, "priority", TASK_PRIORITIES),
        ...optionalStringArrayProperty(args, "tags"),
      };
      return { task: service.updateTask(requireString(args, "taskId"), patch, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_task":
      service.deleteTask(requireString(args, "taskId"), requireActor(args), {
        ...mutationOptions(args),
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
      });
      return { deleted: true };
    case "questboard_get_claim": {
      const taskId = requireString(args, "taskId");
      return { claim: service.getTaskClaim(taskId) ?? null };
    }
    case "questboard_claim_task":
      return { claim: service.claimTask(requireString(args, "taskId"), requireActor(args), mutationOptions(args)) };
    case "questboard_release_task":
      return {
        claim: service.releaseTask(requireString(args, "taskId"), requireActor(args), {
          ...mutationOptions(args),
          ...optionalStringProperty(args, "claimId"),
        }),
      };
    case "questboard_list_activity":
      return { activities: service.listTaskActivity(requireString(args, "taskId")) };
    case "questboard_add_activity":
      return {
        activity: service.appendTaskActivity(
          requireString(args, "taskId"),
          requireEnum(args, "type", CLIENT_ACTIVITY_TYPES),
          requireString(args, "summary"),
          requireActor(args),
          mutationOptions(args),
        ),
      };
    case "questboard_list_artifacts":
      return { artifacts: service.listTaskArtifacts(requireString(args, "taskId")) };
    case "questboard_get_artifact":
      return { artifact: service.getArtifact(requireString(args, "artifactId")) };
    case "questboard_add_artifact": {
      const inputValue: CreateArtifactInput = {
        taskId: requireString(args, "taskId"),
        type: requireEnum(args, "type", ARTIFACT_TYPES) as ArtifactType,
        title: requireString(args, "title"),
        locator: requireString(args, "locator"),
        ...optionalStringProperty(args, "description"),
      };
      return { artifact: service.createArtifact(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_artifact":
      service.deleteArtifact(requireString(args, "artifactId"), requireActor(args), mutationOptions(args));
      return { deleted: true };
    case "questboard_list_relations":
      return { relations: service.listTaskRelations(requireString(args, "taskId")) };
    case "questboard_add_relation": {
      const inputValue: CreateRelationInput = {
        fromType: requireEnum(args, "fromType", RELATION_ENTITY_TYPES) as RelationEntityType,
        fromId: requireString(args, "fromId"),
        toType: requireEnum(args, "toType", RELATION_ENTITY_TYPES) as RelationEntityType,
        toId: requireString(args, "toId"),
        kind: requireString(args, "kind"),
        ...optionalStringProperty(args, "label"),
      };
      return { relation: service.createRelation(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_relation":
      service.deleteRelation(requireString(args, "relationId"), requireActor(args), mutationOptions(args));
      return { deleted: true };
    case "questboard_get_investigation_graph":
      return service.getInvestigationGraph(requireString(args, "projectId"));
    case "questboard_get_investigation_node":
      return service.getInvestigationNodeDetail(requireString(args, "nodeId"));
    case "questboard_list_flow_work_groups":
      return agentListPage("groups", service.listFlowWorkGroups(requireString(args, "projectId")).map(group => ({
        id: group.id, ...compactTitle(group.title), parentGroupId: group.parentGroupId,
        linkedTaskId: group.linkedTaskId, revision: group.revision,
      })), args);
    case "questboard_get_flow_work_group_graph":
      return service.getFlowWorkGroupGraph(requireString(args, "groupId"));
    case "questboard_get_flow_visual_layout": {
      const projectId = requireString(args, "projectId");
      const viewportWidth = args.viewportWidth === undefined ? 1440 : requirePositiveInteger(args, "viewportWidth");
      if (viewportWidth < 320 || viewportWidth > 3840) throw new TypeError("viewportWidth must be within 320..3840");
      const scene = flowLayoutScene(projectId, service.getInvestigationGraph(projectId), viewportWidth);
      const elementArgs = { limit: args.limit ?? 30, offset: args.offset ?? 0 };
      const connectionArgs = { limit: args.connectionLimit ?? 60, offset: args.connectionOffset ?? 0 };
      const toPage = (layout: FlowLayoutScene, measured: boolean) => {
        const elements = agentListPage("elements", layout.elements, elementArgs);
        const connections = agentListPage("connections", layout.connections, connectionArgs);
        return {
          projectId, layoutDigest: layout.digest, graphMode: layout.graphMode,
          geometry: { unit: "unscaled_canvas_css_px",
            cardDimensions: measured ? "browser_dom" : "estimated",
            groupDimensions: measured ? "browser_dom" : "persisted",
            overlapAccuracy: measured ? "browser_dom" : "conservative_estimate",
            overlapVerification: measured ? "browser_dom_verified" : "unverified",
            viewportWidthAssumption: viewportWidth },
          bounds: layout.bounds, overlapCount: layout.overlaps.length, overlaps: layout.overlaps.slice(0, 30),
          ...(!measured && layout.overlaps.length > 0 ? {
            overlapWarning: "Estimated overlap candidates may be false positives. Verify with browser_dom before changing positions; if measurement fails, the candidates remain unverified.",
            overlapVerificationRequest: {
              tool: "questboard_get_flow_visual_layout",
              arguments: { projectId, viewportWidth, geometryMode: "browser_dom" },
            },
          } : {}),
          ...(layout.cleanupWarning ? { cleanupWarning: layout.cleanupWarning } : {}),
          ...elements, connectionPage: connections.page, connections: connections.connections,
        };
      };
      if (args.geometryMode === undefined || args.geometryMode === "estimated") return toPage(scene, false);
      if (args.geometryMode !== "browser_dom") throw new TypeError("Unknown Flow geometry mode");
      // Verify the canonical scene did not change while Chrome was rendering.
      return measureFlowView(projectId, { viewportWidth }).then(dom => {
        const current = flowLayoutScene(projectId, service.getInvestigationGraph(projectId), viewportWidth);
        if (current.digest !== scene.digest) throw new TypeError("Flow changed during DOM measurement; reload the layout");
        return toPage(withMeasuredFlowGeometry(current, dom), true);
      });
    }
    case "questboard_capture_flow_view": {
      const projectId = requireString(args, "projectId");
      service.getProject(projectId);
      const zoom = args.zoom;
      if (zoom !== undefined && (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom < 0.001 || zoom > 2.5))
        throw new TypeError("zoom must be a number within 0.001..2.5");
      if (zoom !== undefined && args.detail !== undefined) throw new TypeError("Specify either zoom or detail, not both");
      return captureFlowView(projectId, {
        ...(zoom === undefined ? { detail: args.detail === undefined ? "full" as const : requireEnum(args, "detail", ["overview", "cards", "full"] as const) } : { zoom }),
        ...(args.viewportWidth === undefined ? {} : { viewportWidth: requirePositiveInteger(args, "viewportWidth") }),
        ...(args.viewportHeight === undefined ? {} : { viewportHeight: requirePositiveInteger(args, "viewportHeight") }),
      });
    }
    case "questboard_generate_flow_image": {
      const projectId = requireString(args, "projectId");
      service.getProject(projectId);
      const width = args.width === undefined ? undefined : requirePositiveInteger(args, "width");
      const height = args.height === undefined ? undefined : requirePositiveInteger(args, "height");
      if (width !== undefined && (width < 320 || width > 8192)) {
        throw new TypeError("width must be 320..8192");
      }
      if (height !== undefined && (height < 320 || height > 8192)) {
        throw new TypeError("height must be 320..8192");
      }
      const graph = service.getInvestigationGraph(projectId);
      const scene = flowLayoutScene(projectId, graph);
      const viewport = {
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
      };
      const presentation = { graph, detail: args.detail === undefined ? "full" as const : requireEnum(args, "detail", ["overview", "cards", "full"] as const) };
      if (args.format === "svg") {
        const { svg, ...metadata } = renderFlowSvg(scene, viewport, presentation);
        if (Buffer.byteLength(svg, "utf8") > 1024 * 1024) {
          throw new TypeError("Generated Flow SVG exceeds the 1 MiB MCP image budget");
        }
        return { ...metadata, imageBase64: Buffer.from(svg, "utf8").toString("base64") };
      }
      if (args.format !== undefined && args.format !== "png") throw new TypeError("Unknown Flow image format");
      return renderFlowPng(scene, viewport, presentation);
    }
    case "questboard_arrange_flow_visual_layout": {
      const projectId = requireString(args, "projectId");
      const mode = requireEnum(args, "mode", ["grid", "flow", "resolve_overlaps"] as const);
      const options = {
        mode,
        ...optionalStringProperty(args, "groupId"),
        ...optionalPositiveIntegerProperty(args, "columns"),
        ...optionalBooleanProperty(args, "resizeGroup"),
      };
      const changeLimit = args.changeLimit === undefined ? 100 : requirePositiveInteger(args, "changeLimit");
      const changeOffset = args.changeOffset === undefined ? 0 : requireFiniteNumber(args, "changeOffset");
      if (!Number.isInteger(changeOffset) || changeOffset < 0) {
        throw new TypeError("changeOffset must be a non-negative integer");
      }
      if (changeLimit > 100) throw new TypeError("changeLimit must be at most 100");
      const geometryMode = args.geometryMode === undefined ? (mode === "resolve_overlaps" ? "browser_dom" : "estimated")
        : requireEnum(args, "geometryMode", ["estimated", "browser_dom"] as const);
      const expectedArrangementDigest = optionalString(args, "expectedArrangementDigest");
      const page = (plan: { layoutDigest: string; warnings: string[]; changes: FlowLayoutChange[];
        arrangementDigest?: string; cleanupWarning?: string }) => {
        if (expectedArrangementDigest !== undefined && expectedArrangementDigest !== plan.arrangementDigest) {
          throw new TypeError("Flow browser geometry or arrangement options changed since preview; preview again");
        }
        const nextOffset = changeOffset + changeLimit < plan.changes.length ? changeOffset + changeLimit : null;
        return {
          preview: true, mode, layoutDigest: plan.layoutDigest, warnings: plan.warnings,
          changeCount: plan.changes.length,
          changePage: { offset: changeOffset, limit: changeLimit, total: plan.changes.length, nextOffset },
          changes: plan.changes.slice(changeOffset, changeOffset + changeLimit),
          ...(plan.arrangementDigest ? { geometryMode, viewportWidth: args.viewportWidth ?? 1440,
            arrangementDigest: plan.arrangementDigest } : {}),
          ...(plan.cleanupWarning ? { cleanupWarning: plan.cleanupWarning } : {}),
        };
      };
      if (geometryMode === "browser_dom") {
        const width = args.viewportWidth === undefined ? 1440 : requirePositiveInteger(args, "viewportWidth");
        if (width < 400 || width > 1920) throw new TypeError("viewportWidth must be within 400..1920");
        if (changeOffset > 0 && !expectedArrangementDigest) {
          throw new TypeError("Measured arrangement continuation requires expectedArrangementDigest");
        }
        return service.previewMeasuredFlowArrangement(projectId, options, width,
          () => measureFlowView(projectId, { viewportWidth: width })).then(page);
      }
      if (args.viewportWidth !== undefined || expectedArrangementDigest !== undefined) {
        throw new TypeError("viewportWidth and expectedArrangementDigest require geometryMode=browser_dom");
      }
      const scene = flowLayoutScene(projectId, service.getInvestigationGraph(projectId));
      const plan = planFlowArrangement(scene, options);
      if (mode === "resolve_overlaps") plan.warnings.unshift(
        "Estimated overlap repair is unverified and preview-only. Use geometryMode=browser_dom before applying.");
      return page({ layoutDigest: scene.digest, ...plan });
    }
    case "questboard_apply_flow_visual_layout": {
      const projectId = requireString(args, "projectId");
      if (!Array.isArray(args.changes)) throw new TypeError("changes must be an array");
      const changes: FlowLayoutChange[] = args.changes.map(value => {
        const change = requireObject(value, "Flow layout change");
        return {
          entityType: requireEnum(change, "entityType",
            ["task", "artifact", "investigation_node", "flow_work_group"] as const),
          entityId: requireString(change, "entityId"),
          x: requireFiniteNumber(change, "x"),
          y: requireFiniteNumber(change, "y"),
          ...optionalFiniteNumberProperty(change, "width"),
          ...optionalFiniteNumberProperty(change, "height"),
          ...optionalPositiveIntegerProperty(change, "expectedRevision"),
        };
      });
      return service.applyFlowLayout(projectId, changes, requireActor(args),
        mutationOptions(args), optionalString(args, "expectedLayoutDigest"));
    }
    case "questboard_apply_project_flow_arrangement": {
      const projectId = requireString(args, "projectId");
      const mode = requireEnum(args, "mode", ["grid", "flow", "resolve_overlaps"] as const);
      const arrangement = {
        mode, ...optionalStringProperty(args, "groupId"), ...optionalPositiveIntegerProperty(args, "columns"),
        ...optionalBooleanProperty(args, "resizeGroup"),
      };
      const geometryMode = args.geometryMode === undefined ? (mode === "resolve_overlaps" ? "browser_dom" : "estimated")
        : requireEnum(args, "geometryMode", ["estimated", "browser_dom"] as const);
      if (geometryMode === "browser_dom") {
        const width = args.viewportWidth === undefined ? 1440 : requirePositiveInteger(args, "viewportWidth");
        if (width < 400 || width > 1920) throw new TypeError("viewportWidth must be within 400..1920");
        return service.applyMeasuredFlowArrangement(projectId, arrangement, width,
          () => measureFlowView(projectId, { viewportWidth: width }), requireActor(args), mutationOptions(args),
          requireString(args, "expectedLayoutDigest"), requireString(args, "expectedArrangementDigest"));
      }
      if (args.viewportWidth !== undefined || args.expectedArrangementDigest !== undefined) {
        throw new TypeError("viewportWidth and expectedArrangementDigest require geometryMode=browser_dom");
      }
      return service.arrangeProjectFlowLayout(projectId, arrangement, requireActor(args), mutationOptions(args),
        optionalString(args, "expectedLayoutDigest"));
    }
    case "questboard_create_flow_work_group": {
      const inputValue = {
        projectId: requireString(args, "projectId"),
        title: requireString(args, "title"),
        ...optionalStringProperty(args, "goal"),
        ...optionalStringProperty(args, "parentGroupId"),
        ...optionalStringProperty(args, "linkedTaskId"),
        ...optionalFiniteNumberProperty(args, "x"),
        ...optionalFiniteNumberProperty(args, "y"),
        ...optionalFiniteNumberProperty(args, "width"),
        ...optionalFiniteNumberProperty(args, "height"),
        ...optionalBooleanProperty(args, "collapsed"),
      };
      return { group: service.createFlowWorkGroup(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_update_flow_work_group": {
      const patch = {
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        ...optionalStringProperty(args, "title"),
        ...optionalStringProperty(args, "goal"),
        ...optionalFiniteNumberProperty(args, "x"),
        ...optionalFiniteNumberProperty(args, "y"),
        ...optionalFiniteNumberProperty(args, "width"),
        ...optionalFiniteNumberProperty(args, "height"),
        ...optionalBooleanProperty(args, "collapsed"),
      } as Parameters<QuestBoardService["updateFlowWorkGroup"]>[1];
      if ("parentGroupId" in args) patch.parentGroupId = args.parentGroupId === null ? null : requireString(args, "parentGroupId");
      if ("linkedTaskId" in args) patch.linkedTaskId = args.linkedTaskId === null ? null : requireString(args, "linkedTaskId");
      return { group: service.updateFlowWorkGroup(requireString(args, "groupId"), patch, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_flow_work_group":
      service.deleteFlowWorkGroup(requireString(args, "groupId"), requireActor(args), {
        ...mutationOptions(args), ...optionalPositiveIntegerProperty(args, "expectedRevision"),
      });
      return { deleted: true };
    case "questboard_set_flow_work_group_member":
      return {
        membership: service.setFlowWorkGroupMembership({
          groupId: requireString(args, "groupId"),
          entityType: requireEnum(args, "entityType", FLOW_WORK_GROUP_MEMBER_TYPES),
          entityId: requireString(args, "entityId"),
        }, requireActor(args), mutationOptions(args)),
      };
    case "questboard_remove_flow_work_group_member":
      service.removeFlowWorkGroupMembership({
        groupId: requireString(args, "groupId"),
        entityType: requireEnum(args, "entityType", FLOW_WORK_GROUP_MEMBER_TYPES),
        entityId: requireString(args, "entityId"),
      }, requireActor(args), mutationOptions(args));
      return { removed: true };
    case "questboard_create_investigation_node": {
      const inputValue: CreateInvestigationNodeInput = {
        projectId: requireString(args, "projectId"),
        title: requireString(args, "title"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "kind"),
      };
      return { node: service.createInvestigationNode(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_update_investigation_node": {
      const patch: UpdateInvestigationNodeInput = {
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        ...optionalStringProperty(args, "title"),
        ...optionalStringProperty(args, "description"),
        ...optionalStringProperty(args, "kind"),
      };
      return { node: service.updateInvestigationNode(requireString(args, "nodeId"), patch, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_investigation_node": {
      const nodeId = requireString(args, "nodeId");
      const sourceOwned = service.getInvestigationNode(nodeId).kind?.startsWith("source-structure/") === true;
      service.deleteInvestigationNode(nodeId, requireActor(args), {
        ...mutationOptions(args),
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
      });
      return { deleted: true, ...(sourceOwned ? {
        warning: "This Source Structure card is now detached. A normal sync will not restore it. "
          + "To rebuild only fully deleted owned cards and links, preview and apply the same pinned selection "
          + "with recreateDetached:true and explicit authorization.",
      } : {}) };
    }
    case "questboard_add_investigation_item": {
      const inputValue: CreateInvestigationItemInput = {
        nodeId: requireString(args, "nodeId"),
        title: requireString(args, "title"),
        ...optionalStringProperty(args, "description"),
      };
      return { item: service.createInvestigationItem(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_update_investigation_item": {
      const patch: UpdateInvestigationItemInput = {
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        ...optionalStringProperty(args, "title"),
        ...optionalStringProperty(args, "description"),
      };
      return { item: service.updateInvestigationItem(requireString(args, "itemId"), patch, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_delete_investigation_item":
      service.deleteInvestigationItem(requireString(args, "itemId"), requireActor(args), {
        ...mutationOptions(args),
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
      });
      return { deleted: true };
    case "questboard_link_task_to_investigation_item":
      return {
        link: service.linkTaskToInvestigationItem(
          requireString(args, "itemId"), requireString(args, "taskId"), requireActor(args), mutationOptions(args),
        ),
      };
    case "questboard_unlink_task_from_investigation_item":
      service.unlinkTaskFromInvestigationItem(
        requireString(args, "itemId"), requireString(args, "taskId"), requireActor(args), mutationOptions(args),
      );
      return { removed: true };
    case "questboard_create_task_for_investigation_item": {
      const inputValue: CreateInvestigationLinkedTaskInput = {
        title: requireString(args, "title"),
        ...optionalStringProperty(args, "description"),
        ...optionalEnumProperty(args, "status", TASK_STATUSES),
        ...optionalEnumProperty(args, "priority", TASK_PRIORITIES),
        ...optionalStringArrayProperty(args, "tags"),
      };
      return service.createTaskForInvestigationItem(requireString(args, "itemId"), inputValue, requireActor(args), mutationOptions(args));
    }
    case "questboard_link_investigation_item_to_node": {
      const inputValue: CreateInvestigationItemLinkInput = {
        fromItemId: requireString(args, "fromItemId"),
        toNodeId: requireString(args, "toNodeId"),
        ...optionalStringProperty(args, "label"),
        ...optionalStringProperty(args, "kind"),
      };
      return { link: service.createInvestigationItemLink(inputValue, requireActor(args), mutationOptions(args)) };
    }
    case "questboard_unlink_investigation_item_from_node":
      service.removeInvestigationItemLink(requireString(args, "linkId"), requireActor(args), mutationOptions(args));
      return { removed: true };
    case "questboard_attach_existing_task_to_investigation": {
      const inputValue: AttachExistingTaskToInvestigationInput = {
        nodeId: requireString(args, "nodeId"),
        taskId: requireString(args, "taskId"),
        ...optionalStringProperty(args, "title"),
        ...optionalStringProperty(args, "description"),
      };
      return service.attachExistingTaskToInvestigation(inputValue, requireActor(args), mutationOptions(args));
    }
    case "questboard_reorder_investigation_items":
      return {
        items: service.reorderInvestigationItems(
          requireString(args, "nodeId"), requireStringArray(args, "orderedItemIds"), requireActor(args), mutationOptions(args),
        ),
      };
    case "questboard_query_code_map":
      return requireCodeMapService(context).queryAsync(
          requireString(args, "projectId"),
          codeMapQueryInput(args),
          context.readAbortSignal,
        ).then((query) => ({ query }));
    case "questboard_query_code_map_continuations":
      return requireCodeMapService(context).queryContinuationsAsync(
          requireString(args, "projectId"),
          codeMapContinuationQueryInput(args),
          context.readAbortSignal,
        ).then((query) => ({ query }));
    case "questboard_get_code_map_subsystems":
      if (optionalBooleanProperty(args, "summaryOnly").summaryOnly === true) {
        return requireCodeMapService(context).querySourceSubsystemsAsync(
          requireString(args, "projectId"),
          codeMapSubsystemQueryInput({ ...args, operation: "list_subsystems", includeNotableNodes: false }),
          context.readAbortSignal,
        ).then(page => ({ subsystems: summarizeCodeMapSubsystemPage(page) }));
      }
      if (["offset", "limit", "directoryDepth", "expectedSnapshotId", "expectedSourceIndexedAt", "expectedQueryId"]
        .some(key => args[key] !== undefined)) {
        throw new CodeMapQueryError("code_map_query_invalid", "overview pagination requires summaryOnly=true");
      }
      return requireCodeMapService(context).sourceSubsystemsAsync(
          requireString(args, "projectId"),
          context.readAbortSignal,
        ).then((subsystems) => ({ subsystems: boundCodeMapSubsystemOverview(subsystems) }));
    case "questboard_query_code_map_subsystems":
      return requireCodeMapService(context).querySourceSubsystemsAsync(
          requireString(args, "projectId"),
          codeMapSubsystemQueryInput(args),
          context.readAbortSignal,
        ).then((query) => ({ query }));
    case "questboard_get_code_map_status":
      return codeMapAgentStatus(context, service, requireString(args, "projectId"))
        .then((codeMap) => ({ codeMap }));
    case "questboard_refresh_code_map":
      return refreshCodeMapForAgent(context, service, requireString(args, "projectId"));
    case "questboard_get_code_map_refresh_status": {
      const projectId = requireString(args, "projectId");
      const project = service.getProject(projectId);
      const codeMap = requireCodeMapService(context);
      const refresh = codeMap.refreshJob(projectId);
      const format = (indexed: boolean | null, verificationError?: CodeMapResourceDiagnostic) => ({
        refresh: refresh
          ? {
              ...refresh,
              lastGoodSnapshotAvailable: indexed,
              ...(verificationError ? { lastGoodSnapshotVerificationError: verificationError } : {}),
              recommendedNextAction: recommendCodeMapNextAction({
                projectId,
                surface: "refresh",
                enabled: true,
                rootPathConfigured: Boolean(project.rootPath),
                indexed: indexed === true,
                refresh,
              }),
            }
          : null,
        ...(!refresh
          ? {
              recommendedNextAction: recommendCodeMapNextAction({
                projectId,
                surface: "refresh",
                enabled: true,
                rootPathConfigured: Boolean(project.rootPath),
                indexed: indexed === true,
              }),
            }
          : {}),
      });
      return withRefreshSnapshotAvailability(codeMap, projectId, format);
    }
    case "questboard_get_code_map_provider_capabilities": {
      const projectId = requireString(args, "projectId");
      const project = service.getProject(projectId);
      const codeMap = requireCodeMapService(context);
      // Reuse the existing bounded status read, which evaluates coverage and
      // freshness inside the pinned reader instead of hydrating the daemon.
      if (codeMap.isolatedReadsEnabled && project.rootPath) {
        return codeMap.snapshotReadSummary(projectId, context.readAbortSignal).then(async summary => {
          const capabilities = summary.indexed ? summary.providerCapabilities
            : await codeMap.unindexedProviderCapabilities(projectId, project.rootPath, project.codeMapExcludedPaths);
          const refresh = codeMap.refreshJob(projectId);
          return { capabilities: capabilities ? {
            ...capabilities,
            recommendedNextAction: recommendCodeMapNextAction({
              projectId, surface: "capabilities", enabled: true,
              rootPathConfigured: true, indexed: summary.indexed,
              ...(summary.snapshotState ?? {}), providerCapabilities: capabilities,
              ...(refresh ? { refresh } : {}),
            }),
          } : capabilities };
        });
      }
      return codeMap
        .providerCapabilitiesWithPreflight(projectId, project.rootPath)
        .then((capabilities) => ({
          capabilities: capabilities
            ? {
                ...capabilities,
                recommendedNextAction: recommendCodeMapNextAction({
                  projectId,
                  surface: "capabilities",
                  enabled: true,
                  rootPathConfigured: Boolean(project.rootPath),
                  indexed: Boolean(codeMap.getCached(projectId)),
                  ...(codeMap.snapshotLifecycleState(projectId) ?? {}),
                  providerCapabilities: capabilities,
                  ...(codeMap.refreshJob(projectId) ? { refresh: codeMap.refreshJob(projectId)! } : {}),
                }),
              }
            : capabilities,
        }));
    }
    case "questboard_request_code_map_provider_install": {
      const projectId = requireString(args, "projectId");
      const project = service.getProject(projectId);
      return requireCodeMapService(context)
        .requestProviderInstall(
          projectId,
          requireString(args, "providerId"),
          project.rootPath,
        )
        .then((installRequest) => ({ installRequest }));
    }
    case "questboard_list_code_scope_bindings":
    {
      const projectId = requireString(args, "projectId");
      const filter = {
        ...optionalStringProperty(args, "taskId"),
        ...optionalStringProperty(args, "codeNodeId"),
      };
      const bindings = requireCodeScopeBindingService(context);
      if (context.codeMapService?.isolatedReadsEnabled) {
        return { codeScopeBindings: bindings.listAnchorsWithoutGraph(projectId)
          .filter(item => filter.taskId === undefined || item.taskId === filter.taskId)
          .filter(item => filter.codeNodeId === undefined || item.codeNodeId === filter.codeNodeId)
          .map(item => ({ ...item, state: "unverified", validation: "not_checked" })) };
      }
      return { codeScopeBindings: bindings.list(projectId, filter) };
    }
    case "questboard_attach_task_code_scope":
    {
      const input = {
        projectId: requireString(args, "projectId"),
        taskId: requireString(args, "taskId"),
        codeNodeId: requireString(args, "codeNodeId"),
        ...optionalEnumProperty(args, "kind", CODE_SCOPE_BINDING_KINDS),
      };
      const actor = requireActor(args), options = mutationOptions(args);
      const bindings = requireCodeScopeBindingService(context);
      if (context.codeMapService?.isolatedReadsEnabled) {
        return context.codeMapService.pinnedNodeForMutation(input.projectId, input.codeNodeId)
          .then((pinned) => ({ codeScopeBinding: bindings.attach(input, actor, options, pinned) }));
      }
      return { codeScopeBinding: bindings.attach(input, actor, options) };
    }
    case "questboard_detach_task_code_scope":
      return requireCodeScopeBindingService(context).detach(
        requireString(args, "bindingId"),
        requireActor(args),
        {
          ...mutationOptions(args),
          ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        },
      );
    case "questboard_relink_task_code_scope":
    {
      const bindingId = requireString(args, "bindingId");
      const actor = requireActor(args);
      const options = {
        ...mutationOptions(args),
        ...optionalPositiveIntegerProperty(args, "expectedRevision"),
      };
      const bindings = requireCodeScopeBindingService(context);
      if (context.codeMapService?.isolatedReadsEnabled) {
        const sourceBinding = bindings.getBindingForRelink(bindingId);
        return context.codeMapService.pinnedRelinkForMutation(sourceBinding)
          .then(trusted => ({ codeScopeBinding:
            bindings.relink(bindingId, actor, options, trusted) }));
      }
      return { codeScopeBinding: bindings.relink(bindingId, actor, options) };
    }
    case "questboard_create_task_for_code_scope":
    {
      const input = {
          projectId: requireString(args, "projectId"),
          codeNodeId: requireString(args, "codeNodeId"),
          ...optionalEnumProperty(args, "kind", CODE_SCOPE_BINDING_KINDS),
          task: {
            title: requireString(args, "title"),
            ...optionalStringProperty(args, "description"),
            ...optionalStringProperty(args, "goal"),
            ...optionalStringProperty(args, "now"),
            ...optionalStringProperty(args, "next"),
            ...optionalEnumProperty(args, "status", TASK_STATUSES),
            ...optionalEnumProperty(args, "priority", TASK_PRIORITIES),
            ...optionalStringArrayProperty(args, "tags"),
          },
      };
      const actor = requireActor(args), options = mutationOptions(args);
      const bindings = requireCodeScopeBindingService(context);
      if (context.codeMapService?.isolatedReadsEnabled) {
        return context.codeMapService.pinnedNodeForMutation(input.projectId, input.codeNodeId)
          .then((pinned) => bindings.createTaskForScope(input, actor, options, pinned));
      }
      return bindings.createTaskForScope(input, actor, options);
    }
    case "questboard_get_agent_focus":
      return {
        focus: requireAgentFocusService(context).latest(requireString(args, "projectId")),
        sessions: requireAgentFocusService(context).list(requireString(args, "projectId")),
      };
    case "questboard_set_agent_focus":
      return {
        focus: requireAgentFocusService(context).set({
          projectId: requireString(args, "projectId"),
          sessionId: requireString(args, "sessionId"),
          ...optionalPositiveIntegerProperty(args, "sequence"),
          ...optionalEnumProperty(args, "activeSurface", AGENT_FOCUS_SURFACES),
          ...optionalEnumProperty(args, "navigationIntent", AGENT_NAVIGATION_INTENTS),
          ...optionalStringProperty(args, "taskId"),
          ...optionalStringProperty(args, "workGroupId"),
          ...optionalStringProperty(args, "flowNodeId"),
          ...optionalStringProperty(args, "codeScopeId"),
        }),
      };
    case "questboard_clear_agent_focus":
      return requireAgentFocusService(context).clear(
        requireString(args, "projectId"),
        requireString(args, "sessionId"),
      );
    case "questboard_list_code_map_manual_relations":
      return {
        manualRelations: requireCodeMapAugmentationService(context).list(requireString(args, "projectId")),
      };
    case "questboard_create_code_map_manual_relation":
      return {
        manualRelation: requireCodeMapAugmentationService(context).create(
          {
            projectId: requireString(args, "projectId"),
            fromCodeNodeId: requireString(args, "fromCodeNodeId"),
            toCodeNodeId: requireString(args, "toCodeNodeId"),
            relationKind: requireEnum(args, "relationKind", CODE_RELATION_KINDS),
            ...optionalStringProperty(args, "label"),
            ...optionalStringProperty(args, "rationale"),
          },
          requireActor(args),
          mutationOptions(args),
        ),
      };
    case "questboard_update_code_map_manual_relation":
      return {
        manualRelation: requireCodeMapAugmentationService(context).update(
          requireString(args, "relationId"),
          {
            ...optionalPositiveIntegerProperty(args, "expectedRevision"),
            ...optionalStringProperty(args, "fromCodeNodeId"),
            ...optionalStringProperty(args, "toCodeNodeId"),
            ...optionalEnumProperty(args, "relationKind", CODE_RELATION_KINDS),
            ...optionalStringProperty(args, "label"),
            ...optionalStringProperty(args, "rationale"),
          },
          requireActor(args),
          mutationOptions(args),
        ),
      };
    case "questboard_delete_code_map_manual_relation":
      return requireCodeMapAugmentationService(context).delete(
        requireString(args, "relationId"),
        requireActor(args),
        {
          ...mutationOptions(args),
          ...optionalPositiveIntegerProperty(args, "expectedRevision"),
        },
      );
    case "questboard_list_source_structure_candidates": {
      const projectId = requireString(args, "projectId");
      service.getProject(projectId);
      const codeMap = requireCodeMapService(context);
      return codeMap.isolatedReadsEnabled
        ? listSourceStructureCandidatesAsync(codeMap, args, context.readAbortSignal).then((candidates) => ({ candidates }))
        : { candidates: listSourceStructureCandidates(codeMap, args) };
    }
    case "questboard_preview_source_structure_flow_sync": {
      const selection = sourceStructureChannelSelection(args);
      const view = sourceStructurePreviewOptions(args);
      const placement = sourceStructurePlacementOptions(args);
      const recreateDetached = sourceStructureRecreateDetachedOption(args);
      const shape = (preview: import("../application/source-structure-flow-sync.js").SourceStructureFlowPreview) =>
        view.summaryOnly ? compactSourceStructurePreview(preview) : preview;
      service.getProject(selection.projectId);
      const codeMap = requireCodeMapService(context);
      const sync = requireSourceStructureFlowSync(context);
      if (codeMap.isolatedReadsEnabled) {
        return codeMap.sourceStructurePreviewGraphAsync(selection.projectId, selection, context.readAbortSignal)
          .then((graph) => ({
            preview: shape(sync.previewTrustedProjection(selection.projectId, selection.selectionKey, graph, placement, recreateDetached)),
          }));
      }
      const pinned = resolveSourceStructureSelection(codeMap, selection);
      return {
        preview: shape(sync.preview(selection.projectId, selection.selectionKey, pinned, placement, recreateDetached)),
      };
    }
    case "questboard_apply_source_structure_flow_sync": {
      const selection = sourceStructureChannelSelection(args);
      const view = sourceStructureApplyOptions(args);
      const placement = sourceStructurePlacementOptions(args);
      const recreateDetached = sourceStructureRecreateDetachedOption(args);
      const shape = (result: import("../application/source-structure-flow-sync.js").SourceStructureApplyOutcome) => {
        if (view.includePreview) return result;
        const { preview: _preview, ...summary } = result;
        return summary;
      };
      service.getProject(selection.projectId);
      const claimedActor = requireActor(args);
      const actor = sourceStructureApplyActor(context.sourceStructureApplyAuthority,
        selection.projectId, claimedActor);
      const fields = sourceStructureApplyRequestFields(args);
      const codeMap = requireCodeMapService(context);
      const sync = requireSourceStructureFlowSync(context);
      if (codeMap.isolatedReadsEnabled) {
        const revision = codeMap.snapshotRevisionToken(selection.projectId);
        return codeMap.sourceStructureApplySourceAsync(selection.projectId, selection, context.readAbortSignal)
          .then(({ selection: pinned, graph }) => {
            context.readAbortSignal?.throwIfAborted();
            const assertCurrent = () => codeMap.assertSnapshotRevision(selection.projectId, revision);
            assertCurrent();
            return { result: shape(sync.apply({
              projectId: selection.projectId, selectionKey: selection.selectionKey,
              selection: pinned,
              expectedSnapshotId: selection.expectedSnapshotId,
              expectedSourceIndexedAt: selection.expectedSourceIndexedAt,
              ...fields, actor, placement, recreateDetached,
              ...(view.relationLabels ? { relationLabels: view.relationLabels } : {}),
            }, { graph, assertCurrent })) };
          });
      }
      const pinned = resolveSourceStructureSelection(codeMap, selection);
      return {
        result: shape(sync.apply({
          projectId: selection.projectId, selectionKey: selection.selectionKey,
          selection: pinned,
          expectedSnapshotId: selection.expectedSnapshotId,
          expectedSourceIndexedAt: selection.expectedSourceIndexedAt,
          ...fields, actor, placement, recreateDetached,
          ...(view.relationLabels ? { relationLabels: view.relationLabels } : {}),
        })),
      };
    }
    case "questboard_relabel_source_structure_flow": {
      const projectId = requireString(args, "projectId");
      const selectionKey = requireString(args, "selectionKey");
      const labels = sourceStructureApplyOptions(args).relationLabels;
      if (!labels || !Object.keys(labels).length) throw new TypeError("relationLabels must not be empty");
      const sync = requireSourceStructureFlowSync(context);
      const mode = requireEnum(args, "mode", ["preview", "apply"] as const);
      if (mode === "preview") return { preview: sync.previewRelabel(projectId, selectionKey, labels) };
      if (args.approved !== true) throw new TypeError("Relabel requires approved:true");
      const actor = sourceStructureApplyActor(context.sourceStructureApplyAuthority,
        projectId, requireActor(args));
      return { result: sync.applyRelabel({ projectId, selectionKey, relationLabels: labels,
        approved: true, actor, requestId: requireString(args, "requestId") }) };
    }
    case "questboard_preview_code_map_investigation_sync": {
      const sync = requireCodeMapInvestigationSyncService(context);
      const projectId = requireString(args, "projectId");
      const selection = codeMapSyncSelection(args);
      if (context.codeMapService?.isolatedReadsEnabled) {
        return context.codeMapService.investigationPreviewSourceAsync(projectId, selection.codeNodeIds, context.readAbortSignal)
          .then((source) => ({ preview: sync.previewTrustedProjection(projectId, source, selection) }));
      }
      return { preview: sync.preview(projectId, selection) };
    }
    case "questboard_apply_code_map_investigation_sync": {
      const sync = requireCodeMapInvestigationSyncService(context);
      const projectId = requireString(args, "projectId");
      const selection = {
        ...codeMapSyncSelection(args),
        expectedProjectionFingerprint: requireString(args, "expectedProjectionFingerprint"),
      };
      const actor = requireActor(args);
      const requestId = requireString(args, "requestId");
      if (context.codeMapService?.isolatedReadsEnabled) {
        const codeMap = context.codeMapService;
        const revision = codeMap.snapshotRevisionToken(projectId);
        return codeMap.investigationPreviewSourceAsync(projectId, selection.codeNodeIds, context.readAbortSignal)
          .then((source) => {
            context.readAbortSignal?.throwIfAborted();
            const assertCurrent = () => codeMap.assertSnapshotRevision(projectId, revision);
            assertCurrent();
            return { result: sync.apply(projectId, selection, actor, requestId,
              { source, assertCurrent }) };
          });
      }
      return {
        result: sync.apply(
          projectId,
          {
            ...selection,
          },
          actor,
          requestId,
        ),
      };
    }
    case "questboard_apply_migration_batch": {
      const inputValue: ApplyMigrationBatchInput = {
        projectId: requireString(args, "projectId"),
        operations: requireArray(args, "operations").map((operation, index) => parseMigrationOperation(operation, index)),
      };
      return service.applyMigrationBatch(inputValue, requireActor(args), mutationOptions(args));
    }
    default:
      throw new TypeError(`Unknown QuestBoard tool: ${name}`);
  }
}

export function describeQuestBoardError(error: unknown): { code: string; message: string } {
  if (error instanceof FlowCaptureError) return error.diagnostic;
  const resource = findCodeMapResourceError(error);
  if (resource) return resource.diagnostic;
  if (error instanceof SourceStructureChannelError) return { code: error.code, message: error.message };
  if (error instanceof SourceStructureSelectionError) return {
    code: error.code, message: "Source Structure selection is invalid or its pinned source changed",
  };
  if (error instanceof SourceStructureBindingConflict) return {
    code: error.code, message: "Source Structure binding or Flow target requires review",
  };
  if (error instanceof QuestBoardRemoteToolError) return { code: error.code, message: error.message };
  if (error instanceof CodeMapQueryError) return { code: error.code, message: error.message };
  if (error instanceof CodeProviderLifecycleError) return { code: error.code, message: error.message };
  if (error instanceof CodeMapAugmentationError) return { code: error.code, message: error.message };
  if (error instanceof CodeScopeBindingError) return { code: error.code, message: error.message };
  if (error instanceof CodeMapInvestigationSyncError) return { code: error.code, message: error.message };
  if (error instanceof EntityNotFoundError) return { code: "not_found", message: error.message };
  if (error instanceof ClaimConflictError) return { code: "claim_conflict", message: error.message };
  if (error instanceof ClaimNotFoundError) return { code: "claim_not_found", message: error.message };
  if (error instanceof ClaimOwnershipError) return { code: "claim_ownership", message: error.message };
  if (error instanceof ClaimGenerationConflictError) return { code: "claim_changed", message: error.message };
  if (error instanceof MutationRequestConflictError) return { code: "request_conflict", message: error.message };
  if (error instanceof RevisionConflictError) return { code: "revision_conflict", message: error.message };
  if (error instanceof EntityRevisionConflictError) return { code: "revision_conflict", message: error.message };
  if (error instanceof Error && "code" in error && error.code === "flow_graph_too_large") {
    return { code: "flow_graph_too_large", message: error.message };
  }
  if (error instanceof TypeError) return { code: "bad_request", message: error.message };
  return { code: "internal_error", message: "Internal error" };
}

function normalizeAgentToolRuntime(runtime: QuestBoardAgentToolRuntime): QuestBoardAgentToolContext {
  if ("service" in runtime) return runtime;
  return { service: runtime };
}

function requireSourceStructureFlowSync(context: QuestBoardAgentToolContext): SourceStructureFlowSyncService {
  if (!context.sourceStructureFlowSyncService) {
    throw new SourceStructureChannelError("source_structure_sync_unavailable",
      "Source Structure sync is not available in this runtime");
  }
  return context.sourceStructureFlowSyncService;
}

function codeMapProviderStatusSummary(report: CodeMapProviderCapabilityReport): Record<string, unknown> {
  return {
    providerHealth: report.health,
    semanticCoverage: report.semanticCoverage,
    ...(report.languages.some(language => language.semanticFileFailures) ? {
      semanticFileFailures: report.languages.flatMap(language => language.semanticFileFailures
        ? [{ language: language.language, ...language.semanticFileFailures }] : []),
    } : {}),
    languageDetection: report.providers.some((provider) => provider.requirement === "unknown")
      ? "unknown"
      : "ready",
    detectedLanguages: report.languages
      .filter((language) => language.discoveredFileCount > 0)
      .map((language) => ({
        language: language.language,
        discoveredFileCount: language.discoveredFileCount,
      })),
    providers: report.providers.map((provider) => ({
      providerId: provider.providerId,
      available: provider.available,
      health: provider.health,
      requirement: provider.requirement,
      requirementReason: provider.requirementReason,
      matchingLanguages: provider.matchingLanguages,
    })),
  };
}

async function codeMapAgentStatus(
  context: QuestBoardAgentToolContext,
  service: QuestBoardService,
  projectId: string,
): Promise<Record<string, unknown>> {
  const project = service.getProject(projectId);
  const codeMap = context.codeMapService;
  const summary = codeMap ? await codeMap.snapshotReadSummary(projectId).catch(error => {
    const resource = findCodeMapResourceError(error);
    if (!resource) throw error;
    // Preserve the status surface even when the graph itself is unreadable.
    // Null means unverified, not missing. Do not advise automatic reindexing.
    const snapshotSize = codeMap.snapshotSize(projectId);
    return { indexed: null, snapshotReadError: resource.diagnostic, ...(snapshotSize ? { snapshotSize } : {}) } as const;
  }) : { indexed: false };
  if (summary.indexed === null && "snapshotReadError" in summary) {
    return {
      projectId, enabled: true, available: true, rootPathConfigured: Boolean(project.rootPath),
      indexed: null, excludedPaths: project.codeMapExcludedPaths ?? [],
      ...(summary.snapshotSize ? { snapshotSize: summary.snapshotSize } : {}),
      snapshotReadError: summary.snapshotReadError,
      ...(codeMap ? {
      provider: codeMap.providerId,
      capabilities: codeMap.capabilities,
      incrementalIndexing: codeMap.incrementalIndexingStatus(projectId, project.rootPath),
    } : {}),
    };
  }
  const snapshotState = 'snapshotState' in summary ? summary.snapshotState : undefined;
  const hydrationDiagnostic = 'hydrationDiagnostic' in summary ? summary.hydrationDiagnostic : undefined;
  const snapshotIdentity = 'snapshotIdentity' in summary ? summary.snapshotIdentity : undefined;
  const providerCapabilities = codeMap && !summary.indexed
    ? await codeMap.unindexedProviderCapabilities(projectId, project.rootPath, project.codeMapExcludedPaths)
    : ('providerCapabilities' in summary ? summary.providerCapabilities : undefined);
  const refresh = codeMap?.refreshJob(projectId);
  const recommendedNextAction = recommendCodeMapNextAction({
    projectId,
    surface: "status",
    enabled: Boolean(codeMap),
    rootPathConfigured: Boolean(project.rootPath),
    indexed: summary.indexed,
    ...(snapshotState ?? {}),
    ...(providerCapabilities ? { providerCapabilities } : {}),
    ...(refresh ? { refresh } : {}),
  });
  return {
    projectId,
    enabled: Boolean(codeMap),
    available: Boolean(codeMap),
    rootPathConfigured: Boolean(project.rootPath),
    indexed: summary.indexed,
    excludedPaths: project.codeMapExcludedPaths ?? [],
    ...("snapshotSize" in summary && summary.snapshotSize ? { snapshotSize: summary.snapshotSize } : {}),
    ...(codeMap ? {
      provider: codeMap.providerId,
      capabilities: codeMap.capabilities,
      incrementalIndexing: codeMap.incrementalIndexingStatus(projectId, project.rootPath),
    } : {}),
    ...(summary.indexed
      ? {
          indexedAt: summary.indexedAt,
          nodeCount: summary.nodeCount,
          relationCount: summary.relationCount,
          legacyProjection: {
            kind: "legacy_six_role",
            quality: summary.projectionQuality,
            measuresSourceStructure: false,
          },
          sourceStructure: {
            qualityStatus: "not_evaluated_in_status",
            overviewTool: "questboard_get_code_map_subsystems",
            queryTool: "questboard_query_code_map_subsystems",
            flowCandidatesTool: "questboard_list_source_structure_candidates",
            directoryDepthRange: [1, 4],
            note: "Legacy projection quality does not measure source-subsystem coverage. Use evidence-backed Source Structure for general projects.",
          },
        }
      : {}),
    ...(snapshotState ?? {}),
    ...(snapshotIdentity ?? {}),
    ...(hydrationDiagnostic ?? {}),
    ...(providerCapabilities ? codeMapProviderStatusSummary(providerCapabilities) : {}),
    recommendedNextAction,
  };
}

function refreshCodeMapForAgent(
  context: QuestBoardAgentToolContext,
  service: QuestBoardService,
  projectId: string,
): { refresh: Record<string, unknown> } | Promise<{ refresh: Record<string, unknown> }> {
  const project = service.getProject(projectId);
  const codeMap = requireCodeMapService(context);
  if (!project.rootPath) {
    throw new QuestBoardRemoteToolError(
      "code_map_root_missing",
      "Project rootPath is required before indexing Code Map",
    );
  }
  const refresh = codeMap.startRefresh({
    projectId, rootPath: project.rootPath,
    excludedPaths: project.codeMapExcludedPaths ?? [],
  });
  const result = (indexed: boolean | null, verificationError?: CodeMapResourceDiagnostic): { refresh: Record<string, unknown> } => ({
    refresh: {
      projectId,
      provider: codeMap.providerId,
      jobId: refresh.jobId,
      state: refresh.state,
      phase: refresh.phase,
      startedAt: refresh.startedAt,
      updatedAt: refresh.updatedAt,
      lastGoodSnapshotAvailable: indexed,
      ...(verificationError ? { lastGoodSnapshotVerificationError: verificationError } : {}),
      recommendedNextAction: recommendCodeMapNextAction({
        projectId,
        surface: "refresh",
        enabled: true,
        rootPathConfigured: true,
        indexed: indexed === true,
        refresh,
      }),
    },
  });
  // Older in-memory service integrations retain a synchronous agent contract.
  // Only the daemon's configured isolated read mode returns a Promise.
  return withRefreshSnapshotAvailability(codeMap, projectId, result);
}

function withRefreshSnapshotAvailability<T>(codeMap: CodeMapService, projectId: string,
  format: (indexed: boolean | null, verificationError?: CodeMapResourceDiagnostic) => T): T | Promise<T> {
  const failed = (error: unknown): T => {
    const resource = findCodeMapResourceError(error);
    if (!resource) throw error;
    return format(null, resource.diagnostic);
  };
  if (codeMap.isolatedReadsEnabled) return codeMap.lastGoodSnapshotAvailableAsync(projectId).then(indexed => format(indexed), failed);
  try { return format(Boolean(codeMap.getCached(projectId))); } catch (error) { return failed(error); }
}

function requireCodeMapService(context: QuestBoardAgentToolContext): CodeMapService {
  if (!context.codeMapService) {
    throw new QuestBoardRemoteToolError(
      "code_map_query_unavailable",
      "Code Map queries are not available in this QuestBoard runtime",
    );
  }
  return context.codeMapService;
}

function requireCodeScopeBindingService(context: QuestBoardAgentToolContext): CodeScopeBindingService {
  if (!context.codeScopeBindingService) {
    throw new QuestBoardRemoteToolError(
      "code_scope_binding_unavailable",
      "Task-to-CodeScope bindings are not available in this QuestBoard runtime",
    );
  }
  return context.codeScopeBindingService;
}

function requireAgentFocusService(context: QuestBoardAgentToolContext): AgentFocusService {
  if (!context.agentFocusService) {
    throw new QuestBoardRemoteToolError(
      "agent_focus_unavailable",
      "Ephemeral Agent Focus is not available in this QuestBoard runtime",
    );
  }
  return context.agentFocusService;
}

function requireCodeMapAugmentationService(context: QuestBoardAgentToolContext): CodeMapAugmentationService {
  if (!context.codeMapAugmentationService) {
    throw new QuestBoardRemoteToolError(
      "code_map_augmentation_unavailable",
      "Code Map manual augmentation is not available in this QuestBoard runtime",
    );
  }
  return context.codeMapAugmentationService;
}

const CODE_MAP_QUERY_INPUT_DIRECTIONS = [
  "incoming",
  "outgoing",
  "both",
  "parents",
  "children",
] as const;

/** Deliberately report configuration indicators rather than raw paths or arbitrary env values. */
function codeMapRuntimeSettings(codeMap: CodeMapService | undefined,
  sourceStructureApplyTokenState: "configured" | "unset" | "unknown") {
  const numeric = (key: string, min: number, max: number, defaultValue: number) => {
    const raw = process.env[key]?.trim();
    if (!raw) return { state: "unset", defaultValue };
    const value = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= min && value <= max
      ? { state: "configured", value, defaultValue } : { state: "invalid", defaultValue };
  };
  const presenceKeys = [
    "QUESTBOARD_CODE_MAP_PROVIDER", "QUESTBOARD_CODE_MAP_PROVIDERS",
    "QUESTBOARD_CODE_MAP_STORAGE_ROOT", "QUESTBOARD_CODE_MAP_EXCLUDE_PREFIXES",
    "QUESTBOARD_SCIP_PHP_EXECUTABLE", "QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE",
    "QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE",
  ];
  return {
    scope: "serving_runtime",
    enabled: Boolean(codeMap),
    providerId: codeMap?.providerId ?? null,
    capabilities: codeMap?.capabilities ?? null,
    isolatedReadEnabled: codeMap?.isolatedReadsEnabled ?? false,
    isolatedRefreshEnabled: codeMap?.isolatedRefreshEnabled ?? false,
    sourceStructureApply: {
      daemonToken: sourceStructureApplyTokenState,
      note: "This reports the daemon startup state, never the token value or client delivery state.",
    },
    // These are current process environment indicators, not a claim about
    // startup-captured settings or options supplied by another process.
    environment: {
      presence: Object.fromEntries(presenceKeys.map(key => [key, Boolean(process.env[key]?.trim())])),
      numeric: {
        QUESTBOARD_CODE_MAP_PHP_STRICT: numeric("QUESTBOARD_CODE_MAP_PHP_STRICT", 0, 1, 0),
        QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB: numeric("QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB", 16, 2048, 128),
        QUESTBOARD_CODE_MAP_ISOLATED_HEAP_MIB: numeric("QUESTBOARD_CODE_MAP_ISOLATED_HEAP_MIB", 64, 4096, 512),
        QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB: numeric("QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB", 64, 4096, 512),
        QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB: numeric("QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB", 64, 4096, 512),
        QUESTBOARD_CODE_MAP_ISOLATED_READ_IDLE_MS: numeric("QUESTBOARD_CODE_MAP_ISOLATED_READ_IDLE_MS", 0, 2147483647, 600000),
        QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS: numeric("QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS", 100, 1800000, 240000),
        QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS: numeric("QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS", 100, 120000, 20000),
        QUESTBOARD_SOURCEKIT_MAX_FILES: numeric("QUESTBOARD_SOURCEKIT_MAX_FILES", 10, 5000, 150),
        QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS: numeric("QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS", 100, 100000, 20000),
        QUESTBOARD_SOURCEKIT_MAX_FILE_KIB: numeric("QUESTBOARD_SOURCEKIT_MAX_FILE_KIB", 64, 16384, 768),
        QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS: numeric("QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS", 0, 10000, 256),
        QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS: numeric("QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS", 1000, 300000, 20000),
      },
      note: "Environment indicators are not effective startup overrides. Specific worker heap settings override the shared heap setting.",
    },
    clientTimeout: { setting: "QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS", scope: "MCP proxy/client process", defaultMs: 5000, minMs: 1000, maxMs: 120000 },
  };
}

function codeMapQueryInput(args: Record<string, unknown>): CodeMapQueryInput {
  const kinds = optionalEnumArray(args, "kinds", CODE_NODE_KINDS);
  const relationKinds = optionalEnumArray(args, "relationKinds", CODE_RELATION_KINDS);
  const nodeIds = "nodeIds" in args ? requireStringArray(args, "nodeIds") : undefined;
  return {
    operation: requireEnum(args, "operation", CODE_MAP_QUERY_OPERATIONS),
    ...optionalStringProperty(args, "expectedSnapshotId"),
    ...optionalStringProperty(args, "query"),
    ...optionalStringProperty(args, "path"),
    ...(kinds ? { kinds } : {}),
    ...optionalStringProperty(args, "language"),
    ...optionalStringProperty(args, "nodeId"),
    ...optionalStringProperty(args, "canonicalIdentity"),
    ...optionalEnumProperty(args, "direction", CODE_MAP_QUERY_INPUT_DIRECTIONS),
    ...(relationKinds ? { relationKinds } : {}),
    ...optionalBooleanProperty(args, "includeExternalDependencies"),
    ...optionalEnumProperty(args, "semantic", CODE_MAP_RELATION_SEMANTICS),
    ...optionalStringProperty(args, "receiverClass"),
    ...optionalBooleanProperty(args, "compact"),
    ...optionalBooleanProperty(args, "includeImplementations"),
    ...optionalFiniteNumberProperty(args, "dispatchOffset"),
    ...optionalStringProperty(args, "expectedDispatchSetId"),
    ...optionalBooleanProperty(args, "includeTotalCount"),
    ...optionalFiniteNumberProperty(args, "offset"),
    ...optionalStringProperty(args, "expectedSourceIndexedAt"),
    ...optionalStringProperty(args, "expectedRelationSetId"),
    ...(nodeIds ? { nodeIds } : {}),
    ...optionalPositiveIntegerProperty(args, "depth"),
    ...optionalPositiveIntegerProperty(args, "limit"),
  };
}

function codeMapContinuationQueryInput(args: Record<string, unknown>): CodeMapContinuationQueryInput {
  return {
    nodeId: requireString(args, "nodeId"),
    ...optionalFiniteNumberProperty(args, "offset"),
    ...optionalPositiveIntegerProperty(args, "limit"),
    ...optionalStringProperty(args, "expectedSnapshotId"),
    ...optionalStringProperty(args, "expectedSourceIndexedAt"),
  };
}

function codeMapSubsystemQueryInput(args: Record<string, unknown>): CodeSourceSubsystemQueryInput {
  const relationKinds = optionalEnumArray(
    args,
    "relationKinds",
    CODE_SOURCE_SUBSYSTEM_RELATION_KINDS,
  );
  return {
    ...optionalBooleanProperty(args, "includeNotableNodes"),
    ...optionalPositiveIntegerProperty(args, "directoryDepth"),
    ...optionalStringProperty(args, "expectedQueryId"),
    operation: requireEnum(args, "operation", CODE_SOURCE_SUBSYSTEM_QUERY_OPERATIONS),
    ...optionalStringProperty(args, "pathPrefix"),
    ...optionalStringProperty(args, "fromPathPrefix"),
    ...optionalStringProperty(args, "toPathPrefix"),
    ...(relationKinds ? { relationKinds } : {}),
    ...optionalFiniteNumberProperty(args, "offset"),
    ...optionalPositiveIntegerProperty(args, "limit"),
    ...optionalStringProperty(args, "expectedSourceIndexedAt"),
    ...optionalStringProperty(args, "expectedSnapshotId"),
  };
}

function requireCodeMapInvestigationSyncService(context: QuestBoardAgentToolContext): CodeMapInvestigationSyncService {
  if (!context.codeMapInvestigationSyncService) {
    throw new QuestBoardRemoteToolError(
      "code_map_sync_unavailable",
      "Code Map to Investigation sync is not available in this QuestBoard runtime",
    );
  }
  return context.codeMapInvestigationSyncService;
}

function codeMapSyncSelection(args: Record<string, unknown>): CodeMapInvestigationSyncSelection {
  return {
    ...optionalStringArrayProperty(args, "codeNodeIds"),
    ...optionalBooleanProperty(args, "includeRelations"),
    ...optionalBooleanProperty(args, "recreateDetached"),
  };
}

function requireActor(args: Record<string, unknown>): ActorRef {
  const actor = requireObject(args.actor, "actor");
  const displayName = optionalString(actor, "displayName");
  return {
    id: requireString(actor, "id"),
    provider: requireString(actor, "provider"),
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireArray(value: Record<string, unknown>, key: string): unknown[] {
  const item = value[key];
  if (!Array.isArray(item)) throw new TypeError(`${key} must be an array`);
  return item;
}

function requireStringArray(value: Record<string, unknown>, key: string): string[] {
  const items = requireArray(value, key);
  if (!items.every((entry) => typeof entry === "string" && entry.trim())) {
    throw new TypeError(`${key} must be an array of non-empty strings`);
  }
  return items as string[];
}

function parseMigrationOperation(value: unknown, index: number): MigrationBatchOperation {
  const operation = requireObject(value, `operations[${index}]`);
  const type = requireString(operation, "type");
  switch (type) {
    case "attach_existing_task":
      return {
        type,
        nodeId: requireString(operation, "nodeId"),
        taskId: requireString(operation, "taskId"),
        ...optionalStringProperty(operation, "title"),
        ...optionalStringProperty(operation, "description"),
      };
    case "delete_relation":
      return { type, relationId: requireString(operation, "relationId") };
    case "delete_task":
      return {
        type,
        taskId: requireString(operation, "taskId"),
        ...optionalPositiveIntegerProperty(operation, "expectedRevision"),
      };
    case "delete_investigation_node":
      return {
        type,
        nodeId: requireString(operation, "nodeId"),
        ...optionalPositiveIntegerProperty(operation, "expectedRevision"),
      };
    case "delete_investigation_item":
      return {
        type,
        itemId: requireString(operation, "itemId"),
        ...optionalPositiveIntegerProperty(operation, "expectedRevision"),
      };
    case "reorder_investigation_items":
      return {
        type,
        nodeId: requireString(operation, "nodeId"),
        orderedItemIds: requireStringArray(operation, "orderedItemIds"),
      };
    default:
      throw new TypeError(`operations[${index}].type is not supported: ${type}`);
  }
}

function requireString(value: Record<string, unknown>, key: string): string {
  const item = value[key];
  if (typeof item !== "string" || !item.trim()) throw new TypeError(`${key} must be a non-empty string`);
  return item;
}

function requireFiniteNumber(value: Record<string, unknown>, key: string): number {
  const item = value[key];
  if (typeof item !== "number" || !Number.isFinite(item)) {
    throw new TypeError(key + " must be a finite number");
  }
  return item;
}

function requirePositiveInteger(value: Record<string, unknown>, key: string): number {
  const item = value[key];
  if (!Number.isSafeInteger(item) || (item as number) < 1) {
    throw new TypeError(`${key} must be a positive integer`);
  }
  return item as number;
}

function optionalPositiveIntegerProperty<K extends string>(
  value: Record<string, unknown>,
  key: K,
): Partial<Record<K, number>> {
  if (!(key in value) || value[key] === undefined) return {};
  return { [key]: requirePositiveInteger(value, key) } as Partial<Record<K, number>>;
}

function optionalFiniteNumberProperty<K extends string>(
  value: Record<string, unknown>,
  key: K,
): Partial<Record<K, number>> {
  if (!(key in value) || value[key] === undefined) return {};
  const item = value[key];
  if (typeof item !== "number" || !Number.isFinite(item)) throw new TypeError(`${key} must be a finite number`);
  return { [key]: item } as Partial<Record<K, number>>;
}

function mutationOptions(args: Record<string, unknown>): { requestId?: string } {
  const requestId = optionalString(args, "requestId");
  return requestId === undefined ? {} : { requestId };
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  if (!(key in value)) return undefined;
  const item = value[key];
  if (typeof item !== "string") throw new TypeError(`${key} must be a string`);
  const normalized = item.trim();
  return normalized || undefined;
}

function optionalStringProperty<K extends string>(
  value: Record<string, unknown>,
  key: K,
): Partial<Record<K, string>> {
  if (!(key in value)) return {};
  const item = value[key];
  if (typeof item !== "string") throw new TypeError(`${key} must be a string`);
  return { [key]: item } as Partial<Record<K, string>>;
}

function optionalStringArrayProperty<K extends string>(
  value: Record<string, unknown>,
  key: K,
): Partial<Record<K, string[]>> {
  if (!(key in value)) return {};
  const item = value[key];
  if (!Array.isArray(item) || !item.every((entry) => typeof entry === "string")) {
    throw new TypeError(`${key} must be an array of strings`);
  }
  return { [key]: item as string[] } as Partial<Record<K, string[]>>;
}

function optionalEnumArray<const T extends readonly string[]>(
  value: Record<string, unknown>,
  key: string,
  values: T,
): T[number][] | undefined {
  if (!(key in value)) return undefined;
  const item = value[key];
  if (!Array.isArray(item) || !item.every((entry) => typeof entry === "string")) {
    throw new TypeError(`${key} must be an array of strings`);
  }
  return item.map((entry) => parseEnum(entry as string, key, values));
}

function optionalBooleanProperty<K extends string>(
  value: Record<string, unknown>,
  key: K,
): Partial<Record<K, boolean>> {
  if (!(key in value)) return {};
  const item = value[key];
  if (typeof item !== "boolean") throw new TypeError(`${key} must be a boolean`);
  return { [key]: item } as Partial<Record<K, boolean>>;
}

function requireEnum<const T extends readonly string[]>(
  value: Record<string, unknown>,
  key: string,
  values: T,
): T[number] {
  const item = requireString(value, key);
  return parseEnum(item, key, values);
}

function optionalEnum<const T extends readonly string[]>(
  value: Record<string, unknown>,
  key: string,
  values: T,
): T[number] | undefined {
  if (!(key in value)) return undefined;
  const item = value[key];
  if (typeof item !== "string") throw new TypeError(`${key} must be a string`);
  return parseEnum(item, key, values);
}

function optionalEnumProperty<K extends string, const T extends readonly string[]>(
  value: Record<string, unknown>,
  key: K,
  values: T,
): Partial<Record<K, T[number]>> {
  const item = optionalEnum(value, key, values);
  return item === undefined ? {} : ({ [key]: item } as Partial<Record<K, T[number]>>);
}

function parseEnum<const T extends readonly string[]>(item: string, key: string, values: T): T[number] {
  if (!(values as readonly string[]).includes(item)) {
    throw new TypeError(`${key} must be one of: ${values.join(", ")}`);
  }
  return item as T[number];
}
