import { createHash, randomUUID } from "node:crypto";
import type {
  Activity,
  ActivityType,
  ActorRef,
  Artifact,
  ArtifactType,
  BoardEntityType,
  BoardNodePosition,
  Claim,
  FlowWorkGroup,
  FlowWorkGroupMembership,
  FlowWorkGroupMemberType,
  InvestigationItem,
  InvestigationItemLink,
  InvestigationItemTaskLink,
  InvestigationNode,
  Project,
  ProjectStatus,
  Relation,
  RelationEntityType,
  Task,
  TaskPriority,
  TaskStatus,
} from "../core/domain.js";
import { defaultTaskGoal, defaultTaskNext, defaultTaskNow } from "../core/domain.js";
import { normalizeCodeMapExcludedPaths } from "./code-map-path-scope.js";
import { findVacantFlowGroupPosition, flowLayoutDigest, flowLayoutScene, planFlowArrangement, measuredFlowArrangement, type FlowArrangeOptions, type FlowLayoutChange } from "./flow-visual-layout.js";
import type { FlowDomGeometry } from "../adapters/mcp/flow-capture.js";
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
import type { ConcurrencyDiagnosticEvent, ConcurrencyDiagnosticSink } from "../observability/concurrency-log.js";
import { NOOP_CONCURRENCY_DIAGNOSTIC_SINK } from "../observability/concurrency-log.js";
import type { MutationRequest, QuestBoardRepository, TaskListFilter, TaskListSummary } from "./quest-board-repository.js";
import type { TaskHierarchySnapshot } from "./task-hierarchy.js";
import {
  assertCanAddTaskHierarchyEdge,
  buildTaskHierarchySnapshot,
  canonicalTaskHierarchyRelation,
  taskHierarchyEdgeFromRelation,
} from "./task-hierarchy.js";

const MAX_INTERNAL_UPDATE_ATTEMPTS = 4;

export interface CreateProjectInput {
  name: string;
  description?: string;
  rootPath?: string;
  codeMapExcludedPaths?: string[];
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  rootPath?: string;
  codeMapExcludedPaths?: string[];
  status?: ProjectStatus;
}

export interface CreateTaskInput {
  projectId: string;
  title: string;
  description?: string;
  goal?: string;
  now?: string;
  next?: string;
  blocked?: string;
  guardrail?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
}

export interface UpdateTaskInput {
  expectedRevision?: number;
  title?: string;
  description?: string;
  goal?: string;
  now?: string;
  next?: string;
  blocked?: string;
  guardrail?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
}

export interface MutationOptions {
  requestId?: string;
}

export interface DeleteRevisionOptions extends MutationOptions {
  expectedRevision?: number;
}

export interface ReleaseTaskOptions extends MutationOptions {
  claimId?: string;
}

export interface TaskResumeCapsule {
  taskId: string;
  projectId: string;
  revision: number;
  status: TaskStatus;
  goal: string;
  now: string;
  next: string;
  nextTaskId?: string;
  blocked?: string;
  guardrail?: string;
}

export type CheckpointActivityType = "note_added" | "agent_handoff";

export interface CheckpointActivityInput {
  type: CheckpointActivityType;
  summary: string;
}

export interface CheckpointTaskInput {
  now: string;
  next: string;
  blocked?: string | null;
  guardrail?: string | null;
  activity?: CheckpointActivityInput;
}

export interface CreateArtifactInput {
  taskId: string;
  type: ArtifactType;
  title: string;
  locator: string;
  description?: string;
}

export interface CreateRelationInput {
  fromType: RelationEntityType;
  fromId: string;
  toType: RelationEntityType;
  toId: string;
  kind: string;
  label?: string;
}

export interface SetBoardPositionInput {
  entityType: BoardEntityType;
  entityId: string;
  x: number;
  y: number;
}

export interface CreateInvestigationNodeInput {
  projectId: string;
  title: string;
  description?: string;
  kind?: string;
}

export interface UpdateInvestigationNodeInput {
  expectedRevision?: number;
  title?: string;
  description?: string;
  kind?: string;
}

export interface CreateFlowWorkGroupInput {
  projectId: string;
  title: string;
  goal?: string;
  parentGroupId?: string;
  linkedTaskId?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  collapsed?: boolean;
}

export interface UpdateFlowWorkGroupInput {
  expectedRevision?: number;
  title?: string;
  goal?: string;
  parentGroupId?: string | null;
  linkedTaskId?: string | null;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  collapsed?: boolean;
}

export interface SetFlowWorkGroupMembershipInput {
  groupId: string;
  entityType: FlowWorkGroupMemberType;
  entityId: string;
}

export interface CreateInvestigationItemInput {
  nodeId: string;
  title: string;
  description?: string;
}

export interface UpdateInvestigationItemInput {
  expectedRevision?: number;
  title?: string;
  description?: string;
  sortOrder?: number;
}
export interface AttachExistingTaskToInvestigationInput {
  nodeId: string;
  taskId: string;
  title?: string;
  description?: string;
}

export interface ReorderInvestigationItemsInput {
  nodeId: string;
  orderedItemIds: string[];
}

export type MigrationBatchOperation =
  | ({ type: "attach_existing_task" } & AttachExistingTaskToInvestigationInput)
  | { type: "delete_relation"; relationId: string }
  | { type: "delete_task"; taskId: string; expectedRevision?: number }
  | { type: "delete_investigation_node"; nodeId: string; expectedRevision?: number }
  | { type: "delete_investigation_item"; itemId: string; expectedRevision?: number }
  | ({ type: "reorder_investigation_items" } & ReorderInvestigationItemsInput);

export interface ApplyMigrationBatchInput {
  projectId: string;
  operations: MigrationBatchOperation[];
}

export interface MigrationBatchResult {
  applied: number;
  results: Array<Record<string, unknown>>;
}


export interface CreateInvestigationItemLinkInput {
  fromItemId: string;
  toNodeId: string;
  label?: string;
  kind?: string;
}

export type CreateInvestigationLinkedTaskInput = Omit<CreateTaskInput, "projectId">;

export interface InvestigationGraphSnapshot {
  nodes: InvestigationNode[];
  items: InvestigationItem[];
  itemLinks: InvestigationItemLink[];
  itemTaskLinks: InvestigationItemTaskLink[];
  flowWorkGroups: FlowWorkGroup[];
  flowWorkGroupMemberships: FlowWorkGroupMembership[];
  tasks: Task[];
  claims: Claim[];
  artifacts: Artifact[];
  relations: Relation[];
  positions: BoardNodePosition[];
}

/** A bounded, direct-members-only projection of the persisted Investigation Graph. */
export interface FlowWorkGroupGraph {
  group: FlowWorkGroup;
  nodes: InvestigationNode[];
  items: InvestigationItem[];
  itemLinks: InvestigationItemLink[];
  memberships: FlowWorkGroupMembership[];
}

export class FlowWorkGroupGraphTooLargeError extends Error {
  readonly code = "flow_graph_too_large";
  constructor() {
    super("Flow Work Group graph exceeds the 64 KiB response limit; split the group into smaller direct memberships");
  }
}


type Now = () => string;
type IdFactory = () => string;

export class QuestBoardService {
  private diagnosticContext: { daemonGenerationId?: string; databaseId?: string } = {};
  private projectChanged: ((project: Project) => void) | undefined;

  constructor(
    private readonly repository: QuestBoardRepository,
    private readonly now: Now = () => new Date().toISOString(),
    private readonly newId: IdFactory = randomUUID,
    private readonly diagnostics: ConcurrencyDiagnosticSink = NOOP_CONCURRENCY_DIAGNOSTIC_SINK,
  ) {}

  setDiagnosticContext(context: { daemonGenerationId?: string; databaseId?: string }): void {
    this.diagnosticContext = { ...context };
  }

  /** Fire after the SQLite mutation commits, never from inside its transaction. */
  setProjectChangeListener(listener?: (project: Project) => void): void {
    this.projectChanged = listener;
  }

  private notifyProjectChanged(project: Project): void {
    try { this.projectChanged?.(project); }
    catch { /* File watching must never invalidate an already committed mutation. */ }
  }

  createProject(input: CreateProjectInput, actor: ActorRef, options: MutationOptions = {}): Project {
    const project = this.runMutation("project.create", actor, options, input, undefined, () => {
      const timestamp = this.now();
      const rootPath = input.rootPath?.trim();
      const project: Project = {
        id: this.newId(),
        name: requiredText(input.name, "Project name"),
        description: input.description?.trim() ?? "",
        status: "active",
        createdAt: timestamp,
        updatedAt: timestamp,
        codeMapExcludedPaths: normalizeCodeMapExcludedPaths(input.codeMapExcludedPaths ?? []),
        ...(rootPath ? { rootPath } : {}),
      };

      this.repository.createProject(project);
      return project;
    });
    this.notifyProjectChanged(project);
    return project;
  }

  getProject(projectId: string): Project {
    const project = this.repository.getProject(projectId);
    if (!project) throw new EntityNotFoundError("Project", projectId);
    return project;
  }

  listProjects(): Project[] {
    return this.repository.listProjects();
  }

  updateProject(projectId: string, patch: UpdateProjectInput, actor: ActorRef, options: MutationOptions = {}): Project {
    const project = this.runMutation("project.update", actor, options, { projectId, patch }, undefined, () => {
      const current = this.getProject(projectId);
      const timestamp = this.now();
      const rootPath = patch.rootPath !== undefined ? patch.rootPath.trim() : current.rootPath;
      const updated: Project = {
        id: current.id,
        name: patch.name !== undefined ? requiredText(patch.name, "Project name") : current.name,
        description: patch.description !== undefined ? patch.description.trim() : current.description,
        status: patch.status ?? current.status,
        createdAt: current.createdAt,
        updatedAt: timestamp,
        codeMapExcludedPaths: patch.codeMapExcludedPaths !== undefined
          ? normalizeCodeMapExcludedPaths(patch.codeMapExcludedPaths)
          : current.codeMapExcludedPaths ?? [],
        ...(rootPath ? { rootPath } : {}),
      };

      this.repository.updateProject(updated);
      return updated;
    });
    this.notifyProjectChanged(project);
    return project;
  }

  editCodeMapExcludedPaths(projectId: string, mode: "add" | "remove", paths: readonly string[],
    actor: ActorRef, options: MutationOptions = {}): Project {
    const normalized = normalizeCodeMapExcludedPaths(paths);
    const project = this.runMutation("project.code_map_exclusions.edit", actor, options, { projectId, mode, paths: normalized }, undefined, () => {
      const current = this.getProject(projectId);
      const existing = new Set(current.codeMapExcludedPaths ?? []);
      for (const path of normalized) {
        if (mode === "add") existing.add(path);
        else existing.delete(path);
      }
      const updated = { ...current, codeMapExcludedPaths: normalizeCodeMapExcludedPaths([...existing]), updatedAt: this.now() };
      this.repository.updateProject(updated);
      return updated;
    });
    this.notifyProjectChanged(project);
    return project;
  }

  createTask(input: CreateTaskInput, actor: ActorRef, options: MutationOptions = {}): Task {
    return this.runMutation("task.create", actor, options, input, undefined, () => {
      if (!this.repository.getProject(input.projectId)) {
        throw new EntityNotFoundError("Project", input.projectId);
      }

      const timestamp = this.now();
      const title = requiredText(input.title, "Task title");
      const description = input.description?.trim() ?? "";
      const status = input.status ?? "inbox";
      const blocked = optionalText(input.blocked);
      const guardrail = optionalText(input.guardrail);
      if (blocked && status !== "blocked") {
        throw new TypeError("Task blocked details require status blocked");
      }
      const task: Task = {
        id: this.newId(),
        projectId: input.projectId,
        title,
        description,
        goal: input.goal !== undefined ? requiredText(input.goal, "Task goal") : defaultTaskGoal(title, description),
        now: input.now !== undefined ? requiredText(input.now, "Task now") : defaultTaskNow(status),
        next: input.next !== undefined ? requiredText(input.next, "Task next") : defaultTaskNext(status),
        ...(blocked ? { blocked } : {}),
        ...(guardrail ? { guardrail } : {}),
        status,
        priority: input.priority ?? "normal",
        tags: normalizeTags(input.tags ?? []),
        createdBy: actor.id,
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
      };

      this.repository.createTask(
        task,
        this.activityFor(task, actor, "task_created", "Task created", undefined, task.revision, timestamp),
      );
      return task;
    });
  }

  getTask(taskId: string, options: { diagnoseRead?: boolean } = {}): Task {
    const task = this.repository.getTask(taskId);
    if (!task) throw new EntityNotFoundError("Task", taskId);
    if (options.diagnoseRead) {
      this.log({
        event: "task.read",
        operation: "task.get",
        taskId,
        actualRevision: task.revision,
      });
    }
    return task;
  }

  resumeTask(taskId: string): TaskResumeCapsule {
    const task = this.getTask(taskId);
    const nextTaskId = this.resolveNextTaskId(task);
    return {
      taskId: task.id,
      projectId: task.projectId,
      revision: task.revision,
      status: task.status,
      goal: task.goal,
      now: task.now,
      next: task.next,
      ...(nextTaskId ? { nextTaskId } : {}),
      ...(task.blocked ? { blocked: task.blocked } : {}),
      ...(task.guardrail ? { guardrail: task.guardrail } : {}),
    };
  }

  checkpointTask(
    taskId: string,
    input: CheckpointTaskInput,
    actor: ActorRef,
    options: MutationOptions = {},
  ): TaskResumeCapsule {
    return this.runMutation("task.checkpoint", actor, options, { taskId, input }, taskId, () => {
      for (let attempt = 1; attempt <= MAX_INTERNAL_UPDATE_ATTEMPTS; attempt += 1) {
        const current = this.getTask(taskId);
        const timestamp = this.now();
        const blocked = checkpointOptionalText(current.blocked, input.blocked, "Task blocked details");
        if (blocked && current.status !== "blocked") {
          throw new TypeError("Task blocked details require status blocked");
        }
        const guardrail = checkpointOptionalText(current.guardrail, input.guardrail, "Task guardrail");
        const updated: Task = {
          id: current.id,
          projectId: current.projectId,
          title: current.title,
          description: current.description,
          goal: current.goal,
          now: requiredText(input.now, "Task now"),
          next: requiredText(input.next, "Task next"),
          ...(blocked ? { blocked } : {}),
          ...(guardrail ? { guardrail } : {}),
          status: current.status,
          priority: current.priority,
          tags: current.tags,
          createdBy: current.createdBy,
          createdAt: current.createdAt,
          updatedAt: timestamp,
          revision: current.revision + 1,
        };
        const activity = input.activity
          ? this.activityFor(
              updated,
              actor,
              checkpointActivityType(input.activity.type),
              requiredText(input.activity.summary, "Checkpoint activity summary"),
              current.revision,
              updated.revision,
              timestamp,
            )
          : undefined;

        try {
          this.repository.updateTask(updated, activity, current.revision);
          this.log({
            event: "task.checkpoint.applied",
            operation: "task.checkpoint",
            actorId: actor.id,
            actorProvider: actor.provider,
            taskId,
            requestId: options.requestId,
            expectedRevision: current.revision,
            actualRevision: updated.revision,
            attempt,
          });
          return {
            taskId: updated.id,
            projectId: updated.projectId,
            revision: updated.revision,
            status: updated.status,
            goal: updated.goal,
            now: updated.now,
            next: updated.next,
            ...(updated.blocked ? { blocked: updated.blocked } : {}),
            ...(updated.guardrail ? { guardrail: updated.guardrail } : {}),
          };
        } catch (error) {
          if (!(error instanceof RevisionConflictError) || attempt === MAX_INTERNAL_UPDATE_ATTEMPTS) {
            throw error;
          }
          this.log({
            event: "task.checkpoint.retry",
            operation: "task.checkpoint",
            actorId: actor.id,
            actorProvider: actor.provider,
            taskId,
            requestId: options.requestId,
            expectedRevision: error.expectedRevision,
            actualRevision: error.actualRevision,
            attempt,
          });
        }
      }
      throw new Error("Task checkpoint retry loop exhausted");
    });
  }

  getTaskClaim(taskId: string): Claim | undefined {
    this.getTask(taskId);
    const claim = this.repository.getClaim(taskId);
    return claim?.state === "active" ? claim : undefined;
  }

  listTasks(filter: TaskListFilter = {}): Task[] {
    return this.repository.listTasks(filter);
  }

  listTaskSummaries(filter: TaskListFilter = {}): TaskListSummary[] {
    return this.repository.listTaskSummaries(filter);
  }

  getTaskHierarchy(projectId: string): TaskHierarchySnapshot {
    this.getProject(projectId);
    return buildTaskHierarchySnapshot(
      projectId,
      this.repository.listTasks({ projectId }),
      this.repository.listProjectRelations(projectId),
    );
  }

  updateTask(taskId: string, patch: UpdateTaskInput, actor: ActorRef, options: MutationOptions = {}): Task {
    const explicitExpectedRevision = patch.expectedRevision === undefined
      ? undefined
      : requireRevision(patch.expectedRevision);
    return this.runMutation("task.update", actor, options, { taskId, patch }, taskId, () => {
      for (let attempt = 1; attempt <= MAX_INTERNAL_UPDATE_ATTEMPTS; attempt += 1) {
        const current = this.getTask(taskId);
        if (explicitExpectedRevision !== undefined && current.revision !== explicitExpectedRevision) {
          this.log({
            event: "task.update.conflict",
            operation: "task.update",
            actorId: actor.id,
            actorProvider: actor.provider,
            taskId,
            requestId: options.requestId,
            expectedRevision: explicitExpectedRevision,
            actualRevision: current.revision,
            attempt,
          });
          throw new RevisionConflictError(taskId, explicitExpectedRevision, current.revision);
        }

        const expectedRevision = explicitExpectedRevision ?? current.revision;
        const timestamp = this.now();
        const title = patch.title !== undefined ? requiredText(patch.title, "Task title") : current.title;
        const description = patch.description !== undefined ? patch.description.trim() : current.description;
        const status = patch.status ?? current.status;
        const priority = patch.priority ?? current.priority;
        const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : current.tags;
        const goal = patch.goal !== undefined
          ? requiredText(patch.goal, "Task goal")
          : current.goal === defaultTaskGoal(current.title, current.description)
            ? defaultTaskGoal(title, description)
            : current.goal;
        const now = patch.now !== undefined
          ? requiredText(patch.now, "Task now")
          : current.now === defaultTaskNow(current.status)
            ? defaultTaskNow(status)
            : current.now;
        const next = patch.next !== undefined
          ? requiredText(patch.next, "Task next")
          : current.next === defaultTaskNext(current.status)
            ? defaultTaskNext(status)
            : current.next;
        const requestedBlocked = patch.blocked !== undefined ? optionalText(patch.blocked) : undefined;
        if (requestedBlocked && status !== "blocked") {
          throw new TypeError("Task blocked details require status blocked");
        }
        const blocked = status === "blocked" ? requestedBlocked ?? current.blocked : undefined;
        const guardrail = patch.guardrail !== undefined ? optionalText(patch.guardrail) : current.guardrail;
        const updated: Task = {
          id: current.id,
          projectId: current.projectId,
          title,
          description,
          goal,
          now,
          next,
          ...(blocked ? { blocked } : {}),
          ...(guardrail ? { guardrail } : {}),
          status,
          priority,
          tags,
          createdBy: current.createdBy,
          createdAt: current.createdAt,
          updatedAt: timestamp,
          revision: current.revision + 1,
        };
        const statusChanged = current.status !== updated.status;
        const type: ActivityType = statusChanged ? "status_changed" : "task_updated";
        const summary = statusChanged
          ? `Task status changed from ${current.status} to ${updated.status}`
          : "Task updated";

        try {
          this.repository.updateTask(
            updated,
            this.activityFor(updated, actor, type, summary, current.revision, updated.revision, timestamp),
            expectedRevision,
          );
          this.log({
            event: "task.update.applied",
            operation: "task.update",
            actorId: actor.id,
            actorProvider: actor.provider,
            taskId,
            requestId: options.requestId,
            expectedRevision,
            actualRevision: updated.revision,
            attempt,
          });
          return updated;
        } catch (error) {
          if (!(error instanceof RevisionConflictError) || explicitExpectedRevision !== undefined || attempt === MAX_INTERNAL_UPDATE_ATTEMPTS) {
            if (error instanceof RevisionConflictError) {
              this.log({
                event: "task.update.conflict",
                operation: "task.update",
                actorId: actor.id,
                actorProvider: actor.provider,
                taskId,
                requestId: options.requestId,
                expectedRevision: error.expectedRevision,
                actualRevision: error.actualRevision,
                attempt,
              });
            }
            throw error;
          }
          this.log({
            event: "task.update.retry",
            operation: "task.update",
            actorId: actor.id,
            actorProvider: actor.provider,
            taskId,
            requestId: options.requestId,
            expectedRevision: error.expectedRevision,
            actualRevision: error.actualRevision,
            attempt,
          });
        }
      }
      throw new Error("Task update retry loop exhausted");
    });
  }

  deleteTask(taskId: string, actor: ActorRef, options: DeleteRevisionOptions = {}): void {
    const explicitRevision = options.expectedRevision === undefined ? undefined : requireRevision(options.expectedRevision);
    this.runMutation("task.delete", actor, options, { taskId, expectedRevision: explicitRevision }, taskId, () => {
      const current = this.getTask(taskId);
      if (explicitRevision !== undefined && current.revision !== explicitRevision) {
        throw new RevisionConflictError(taskId, explicitRevision, current.revision);
      }
      this.repository.deleteTask(taskId);
      return null;
    });
  }

  claimTask(taskId: string, actor: ActorRef, options: MutationOptions = {}): Claim {
    return this.runMutation("task.claim", actor, options, { taskId }, taskId, () => {
      const task = this.getTask(taskId);
      const currentClaim = this.repository.getClaim(taskId);
      if (currentClaim?.state === "active") {
        if (currentClaim.agentId === actor.id) return currentClaim;
        this.log({
          event: "claim.conflict",
          operation: "task.claim",
          actorId: actor.id,
          actorProvider: actor.provider,
          taskId,
          claimId: currentClaim.id,
          requestId: options.requestId,
          detail: "claimed-by-other-actor",
        });
        throw new ClaimConflictError(taskId, currentClaim.agentId);
      }

      const timestamp = this.now();
      const claim: Claim = {
        id: this.newId(),
        taskId,
        agentId: actor.id,
        state: "active",
        claimedAt: timestamp,
      };
      const claimed = this.repository.claimTask(
        claim,
        this.activityFor(task, actor, "task_claimed", `Task claimed by ${actor.id}`, task.revision, task.revision, timestamp),
      );
      this.log({
        event: "claim.acquired",
        operation: "task.claim",
        actorId: actor.id,
        actorProvider: actor.provider,
        taskId,
        claimId: claimed.id,
        requestId: options.requestId,
      });
      return claimed;
    });
  }

  releaseTask(taskId: string, actor: ActorRef, options: ReleaseTaskOptions = {}): Claim {
    return this.runMutation("task.release", actor, options, { taskId, claimId: options.claimId }, taskId, () => {
      const task = this.getTask(taskId);
      const claim = this.repository.getClaim(taskId);
      if (!claim || claim.state !== "active") throw new ClaimNotFoundError(taskId);
      if (claim.agentId !== actor.id) {
        throw new ClaimOwnershipError(taskId, claim.agentId, actor.id);
      }
      if (options.claimId !== undefined && options.claimId !== claim.id) {
        this.log({
          event: "claim.release.stale",
          operation: "task.release",
          actorId: actor.id,
          actorProvider: actor.provider,
          taskId,
          claimId: options.claimId,
          requestId: options.requestId,
          detail: "claim-generation-changed",
        });
        throw new ClaimGenerationConflictError(taskId, options.claimId, claim.id);
      }

      const timestamp = this.now();
      const released = this.repository.releaseClaim(
        taskId,
        actor.id,
        claim.id,
        timestamp,
        this.activityFor(task, actor, "task_released", `Task released by ${actor.id}`, task.revision, task.revision, timestamp),
      );
      this.log({
        event: "claim.released",
        operation: "task.release",
        actorId: actor.id,
        actorProvider: actor.provider,
        taskId,
        claimId: claim.id,
        requestId: options.requestId,
      });
      return released;
    });
  }

  appendTaskActivity(taskId: string, type: ActivityType, summary: string, actor: ActorRef, options: MutationOptions = {}): Activity {
    return this.runMutation("activity.append", actor, options, { taskId, type, summary }, taskId, () => {
      const task = this.getTask(taskId);
      const timestamp = this.now();
      const activity = this.activityFor(
        task,
        actor,
        type,
        requiredText(summary, "Activity summary"),
        task.revision,
        task.revision,
        timestamp,
      );
      this.repository.appendActivity(activity);
      return activity;
    });
  }

  listTaskActivity(taskId: string): Activity[] {
    this.getTask(taskId);
    return this.repository.listTaskActivity(taskId);
  }

  createArtifact(input: CreateArtifactInput, actor: ActorRef, options: MutationOptions = {}): Artifact {
    return this.runMutation("artifact.create", actor, options, input, input.taskId, () => {
      const task = this.getTask(input.taskId);
      const timestamp = this.now();
      const artifact: Artifact = {
        id: this.newId(),
        projectId: task.projectId,
        taskId: task.id,
        type: input.type,
        title: requiredText(input.title, "Artifact title"),
        locator: requiredText(input.locator, "Artifact locator"),
        description: input.description?.trim() ?? "",
        createdBy: actor.id,
        createdAt: timestamp,
      };

      this.repository.createArtifact(
        artifact,
        this.activityFor(
          task,
          actor,
          "artifact_attached",
          `Artifact attached: ${artifact.title}`,
          task.revision,
          task.revision,
          timestamp,
        ),
      );
      return artifact;
    });
  }

  getArtifact(artifactId: string): Artifact {
    const artifact = this.repository.getArtifact(artifactId);
    if (!artifact) throw new EntityNotFoundError("Artifact", artifactId);
    return artifact;
  }

  listTaskArtifacts(taskId: string): Artifact[] {
    this.getTask(taskId);
    return this.repository.listTaskArtifacts(taskId);
  }

  listProjectArtifacts(projectId: string): Artifact[] {
    this.getProject(projectId);
    return this.repository.listProjectArtifacts(projectId);
  }

  deleteArtifact(artifactId: string, actor: ActorRef, options: MutationOptions = {}): void {
    this.runMutation("artifact.delete", actor, options, { artifactId }, undefined, () => {
      this.getArtifact(artifactId);
      this.repository.deleteArtifact(artifactId);
      return null;
    });
  }

  createRelation(input: CreateRelationInput, actor: ActorRef, options: MutationOptions = {}): Relation {
    return this.runMutation("relation.create", actor, options, input, undefined, () => {
      const kind = requiredText(input.kind, "Relation kind");
      const canonicalHierarchy = canonicalTaskHierarchyRelation({ ...input, kind });
      const normalizedInput: CreateRelationInput = canonicalHierarchy
        ? { ...canonicalHierarchy, ...(input.label !== undefined ? { label: input.label } : {}) }
        : { ...input, kind };

      if (normalizedInput.fromType === normalizedInput.toType && normalizedInput.fromId === normalizedInput.toId) {
        throw new TypeError("Relation endpoints must be different");
      }

      const from = this.resolveRelationEndpoint(normalizedInput.fromType, normalizedInput.fromId);
      const to = this.resolveRelationEndpoint(normalizedInput.toType, normalizedInput.toId);
      if (from.projectId !== to.projectId) {
        throw new TypeError("Relation endpoints must belong to the same project");
      }

      if (canonicalHierarchy) {
        assertCanAddTaskHierarchyEdge(
          canonicalHierarchy.fromId,
          canonicalHierarchy.toId,
          this.repository.listProjectRelations(from.projectId),
        );
      }

      const timestamp = this.now();
      const relation: Relation = {
        id: this.newId(),
        projectId: from.projectId,
        fromType: normalizedInput.fromType,
        fromId: normalizedInput.fromId,
        toType: normalizedInput.toType,
        toId: normalizedInput.toId,
        kind: normalizedInput.kind,
        label: input.label?.trim() ?? "",
        createdBy: actor.id,
        createdAt: timestamp,
      };

      this.repository.createRelation(
        relation,
        this.activityFor(
          from.task,
          actor,
          "relation_added",
          `Relation added: ${relation.kind}`,
          from.task.revision,
          from.task.revision,
          timestamp,
        ),
      );
      return relation;
    });
  }

  listTaskRelations(taskId: string): Relation[] {
    this.getTask(taskId);
    return this.repository.listTaskRelations(taskId);
  }

  listProjectRelations(projectId: string): Relation[] {
    this.getProject(projectId);
    return this.repository.listProjectRelations(projectId);
  }

  deleteRelation(relationId: string, actor: ActorRef, options: MutationOptions = {}): void {
    this.runMutation("relation.delete", actor, options, { relationId }, undefined, () => {
      this.repository.deleteRelation(relationId);
      return null;
    });
  }

  createFlowWorkGroup(input: CreateFlowWorkGroupInput, actor: ActorRef, options: MutationOptions = {}): FlowWorkGroup {
    return this.runMutation("flow.work-group.create", actor, options, input, undefined, () => {
      this.getProject(input.projectId);
      if (input.parentGroupId) this.assertFlowWorkGroupParent(input.projectId, undefined, input.parentGroupId);
      if (input.linkedTaskId) this.assertTaskBelongsToProject(input.linkedTaskId, input.projectId);
      const parent = input.parentGroupId ? this.getFlowWorkGroup(input.parentGroupId) : undefined;
      const width = requireFlowWorkGroupDimension(input.width ?? Math.min(760,
        parent ? Math.max(220, parent.width - 40) : 760), "width", 220);
      const height = requireFlowWorkGroupDimension(input.height ?? Math.min(460,
        parent ? Math.max(140, parent.height - 100) : 460), "height", 140);
      const scene = input.x === undefined || input.y === undefined
        ? flowLayoutScene(input.projectId, this.getInvestigationGraph(input.projectId))
        : null;
      const vacant = scene
        ? findVacantFlowGroupPosition(this.repository.listFlowWorkGroups(input.projectId),
            width, height, input.parentGroupId,
            scene.elements.filter(e => e.entityType !== "flow_work_group" &&
              (parent ? e.groupId === parent.id : !e.groupId)))
        : null;
      const timestamp = this.now();
      const group: FlowWorkGroup = {
        id: this.newId(),
        projectId: input.projectId,
        title: requiredText(input.title, "Flow work group title"),
        goal: input.goal?.trim() ?? "",
        x: requireFiniteCoordinate(input.x ?? vacant?.x ?? 60, "x"),
        y: requireFiniteCoordinate(input.y ?? vacant?.y ?? 70, "y"),
        width,
        height,
        collapsed: input.collapsed ?? false,
        createdBy: actor.id,
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
        ...(input.parentGroupId ? { parentGroupId: input.parentGroupId } : {}),
        ...(input.linkedTaskId ? { linkedTaskId: input.linkedTaskId } : {}),
      };
      if (parent && (group.x + width + 20 > parent.x + parent.width ||
          group.y + height + 20 > parent.y + parent.height)) {
        const expanded = {
          ...parent,
          width: Math.max(parent.width, group.x + width + 20 - parent.x),
          height: Math.max(parent.height, group.y + height + 20 - parent.y),
          revision: parent.revision + 1, updatedAt: timestamp,
        };
        this.repository.updateFlowWorkGroup(expanded, parent.revision);
      }
      return this.repository.createFlowWorkGroup(group);
    });
  }

  getFlowWorkGroup(groupId: string): FlowWorkGroup {
    const group = this.repository.getFlowWorkGroup(groupId);
    if (!group) throw new EntityNotFoundError("FlowWorkGroup", groupId);
    return group;
  }
  getFlowWorkGroupGraph(groupId: string): FlowWorkGroupGraph {
    const group = this.getFlowWorkGroup(groupId);
    const memberships = this.repository.listFlowWorkGroupMemberships(group.projectId)
      .filter((membership) => membership.groupId === group.id);
    const nodeIds = new Set(memberships
      .filter((membership) => membership.entityType === "investigation_node")
      .map((membership) => membership.entityId));
    const nodes = this.repository.listInvestigationNodes(group.projectId)
      .filter((node) => nodeIds.has(node.id));
    const items = this.repository.listInvestigationItems(group.projectId)
      .filter((item) => nodeIds.has(item.nodeId));
    const itemIds = new Set(items.map((item) => item.id));
    // Preserve outbound edges even when their target node is outside this group.
    const itemLinks = this.repository.listInvestigationItemLinks(group.projectId)
      .filter((link) => itemIds.has(link.fromItemId));
    const graph: FlowWorkGroupGraph = { group, nodes, items, itemLinks, memberships };
    if (memberships.length > 128 || nodes.length > 128 || items.length > 256 ||
        itemLinks.length > 256 || Buffer.byteLength(JSON.stringify(graph), "utf8") > 64 * 1024) {
      throw new FlowWorkGroupGraphTooLargeError();
    }
    return graph;
  }


  listFlowWorkGroups(projectId: string): FlowWorkGroup[] {
    this.getProject(projectId);
    return this.repository.listFlowWorkGroups(projectId);
  }

  updateFlowWorkGroup(groupId: string, patch: UpdateFlowWorkGroupInput, actor: ActorRef, options: MutationOptions = {}): FlowWorkGroup {
    const explicitRevision = patch.expectedRevision === undefined ? undefined : requireRevision(patch.expectedRevision);
    return this.runMutation("flow.work-group.update", actor, options, { groupId, patch }, undefined, () => {
      for (let attempt = 1; attempt <= MAX_INTERNAL_UPDATE_ATTEMPTS; attempt += 1) {
        const current = this.getFlowWorkGroup(groupId);
        if (explicitRevision !== undefined && current.revision !== explicitRevision) {
          throw new EntityRevisionConflictError("FlowWorkGroup", groupId, explicitRevision, current.revision);
        }
        const parentGroupId = patch.parentGroupId === undefined ? current.parentGroupId : patch.parentGroupId || undefined;
        const linkedTaskId = patch.linkedTaskId === undefined ? current.linkedTaskId : patch.linkedTaskId || undefined;
        if (parentGroupId) this.assertFlowWorkGroupParent(current.projectId, current.id, parentGroupId);
        if (linkedTaskId) this.assertTaskBelongsToProject(linkedTaskId, current.projectId);
        const updated: FlowWorkGroup = {
          ...current,
          title: patch.title === undefined ? current.title : requiredText(patch.title, "Flow work group title"),
          goal: patch.goal === undefined ? current.goal : patch.goal.trim(),
          x: patch.x === undefined ? current.x : requireFiniteCoordinate(patch.x, "x"),
          y: patch.y === undefined ? current.y : requireFiniteCoordinate(patch.y, "y"),
          width: patch.width === undefined ? current.width : requireFlowWorkGroupDimension(patch.width, "width", 220),
          height: patch.height === undefined ? current.height : requireFlowWorkGroupDimension(patch.height, "height", 140),
          collapsed: patch.collapsed ?? current.collapsed,
          updatedAt: this.now(),
          revision: current.revision + 1,
        };
        if (parentGroupId) updated.parentGroupId = parentGroupId;
        else delete updated.parentGroupId;
        if (linkedTaskId) updated.linkedTaskId = linkedTaskId;
        else delete updated.linkedTaskId;
        try {
          this.repository.updateFlowWorkGroup(updated, explicitRevision ?? current.revision);
          return updated;
        } catch (error) {
          if (!(error instanceof EntityRevisionConflictError) || explicitRevision !== undefined || attempt === MAX_INTERNAL_UPDATE_ATTEMPTS) throw error;
        }
      }
      throw new Error("Flow work group update retry loop exhausted");
    });
  }

  deleteFlowWorkGroup(groupId: string, actor: ActorRef, options: DeleteRevisionOptions = {}): void {
    const explicitRevision = options.expectedRevision === undefined ? undefined : requireRevision(options.expectedRevision);
    this.runMutation("flow.work-group.delete", actor, options, { groupId, expectedRevision: explicitRevision }, undefined, () => {
      const current = this.getFlowWorkGroup(groupId);
      if (explicitRevision !== undefined && current.revision !== explicitRevision) {
        throw new EntityRevisionConflictError("FlowWorkGroup", groupId, explicitRevision, current.revision);
      }
      this.repository.deleteFlowWorkGroup(groupId);
      return null;
    });
  }

  setFlowWorkGroupMembership(input: SetFlowWorkGroupMembershipInput, actor: ActorRef, options: MutationOptions = {}): FlowWorkGroupMembership {
    return this.runMutation("flow.work-group.member.set", actor, options, input, undefined, () => {
      const group = this.getFlowWorkGroup(input.groupId);
      const entityProjectId = this.resolveFlowWorkGroupMemberProject(input.entityType, input.entityId);
      if (entityProjectId !== group.projectId) throw new TypeError("Flow work group member must belong to the same project");
      return this.repository.setFlowWorkGroupMembership({
        projectId: group.projectId,
        groupId: group.id,
        entityType: input.entityType,
        entityId: input.entityId,
        createdBy: actor.id,
        createdAt: this.now(),
      });
    });
  }

  removeFlowWorkGroupMembership(input: SetFlowWorkGroupMembershipInput, actor: ActorRef, options: MutationOptions = {}): void {
    this.runMutation("flow.work-group.member.remove", actor, options, input, undefined, () => {
      const group = this.getFlowWorkGroup(input.groupId);
      const entityProjectId = this.resolveFlowWorkGroupMemberProject(input.entityType, input.entityId);
      if (entityProjectId !== group.projectId) throw new TypeError("Flow work group member must belong to the same project");
      this.repository.deleteFlowWorkGroupMembership(group.id, input.entityType, input.entityId);
      return null;
    });
  }

  createInvestigationNode(input: CreateInvestigationNodeInput, actor: ActorRef, options: MutationOptions = {}): InvestigationNode {
    return this.runMutation("investigation.node.create", actor, options, input, undefined, () => {
      this.getProject(input.projectId);
      const timestamp = this.now();
      const kind = input.kind?.trim();
      const node: InvestigationNode = {
        id: this.newId(),
        projectId: input.projectId,
        title: requiredText(input.title, "Investigation node title"),
        description: input.description?.trim() ?? "",
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
        ...(kind ? { kind } : {}),
      };
      this.repository.createInvestigationNode(node);
      return node;
    });
  }

  getInvestigationNode(nodeId: string): InvestigationNode {
    const node = this.repository.getInvestigationNode(nodeId);
    if (!node) throw new EntityNotFoundError("InvestigationNode", nodeId);
    return node;
  }
  /** Bounded one-card read, including ungrouped cards, without hydrating the project Flow. */
  getInvestigationNodeDetail(nodeId: string) {
    const node = this.getInvestigationNode(nodeId);
    const items = this.repository.listInvestigationNodeItems(nodeId);
    const itemLinks = this.repository.listInvestigationNodeItemLinks(nodeId);
    const position = this.repository.listBoardPositions(node.projectId)
      .find(p => p.entityType === "investigation_node" && p.entityId === nodeId) ?? null;
    const memberships = this.repository.listFlowWorkGroupMemberships(node.projectId)
      .filter(m => m.entityType === "investigation_node" && m.entityId === nodeId);
    const result = { node, items, itemLinks, position, memberships };
    if (items.length > 128 || itemLinks.length > 128
      || Buffer.byteLength(JSON.stringify(result), "utf8") > 64 * 1024) {
      throw new RangeError("Investigation node detail exceeds 64 KiB/128 item limit");
    }
    return result;
  }

  listInvestigationNodes(projectId: string): InvestigationNode[] {
    this.getProject(projectId);
    return this.repository.listInvestigationNodes(projectId);
  }

  updateInvestigationNode(nodeId: string, patch: UpdateInvestigationNodeInput, actor: ActorRef, options: MutationOptions = {}): InvestigationNode {
    const explicitRevision = patch.expectedRevision === undefined ? undefined : requireRevision(patch.expectedRevision);
    return this.runMutation("investigation.node.update", actor, options, { nodeId, patch }, undefined, () => {
      for (let attempt = 1; attempt <= MAX_INTERNAL_UPDATE_ATTEMPTS; attempt += 1) {
        const current = this.getInvestigationNode(nodeId);
        if (explicitRevision !== undefined && current.revision !== explicitRevision) {
          throw new EntityRevisionConflictError("InvestigationNode", nodeId, explicitRevision, current.revision);
        }
        const kind = patch.kind !== undefined ? patch.kind.trim() : current.kind;
        const updated: InvestigationNode = {
          ...current,
          ...(patch.title !== undefined ? { title: requiredText(patch.title, "Investigation node title") } : {}),
          ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
          updatedAt: this.now(),
          revision: current.revision + 1,
          ...(kind ? { kind } : {}),
        };
        if (!kind) delete updated.kind;
        try {
          this.repository.updateInvestigationNode(updated, explicitRevision ?? current.revision);
          return updated;
        } catch (error) {
          if (!(error instanceof EntityRevisionConflictError) || explicitRevision !== undefined || attempt === MAX_INTERNAL_UPDATE_ATTEMPTS) throw error;
        }
      }
      throw new Error("Investigation node update retry loop exhausted");
    });
  }

  deleteInvestigationNode(nodeId: string, actor: ActorRef, options: DeleteRevisionOptions = {}): void {
    const explicitRevision = options.expectedRevision === undefined ? undefined : requireRevision(options.expectedRevision);
    this.runMutation("investigation.node.delete", actor, options, { nodeId, expectedRevision: explicitRevision }, undefined, () => {
      const current = this.getInvestigationNode(nodeId);
      if (explicitRevision !== undefined && current.revision !== explicitRevision) {
        throw new EntityRevisionConflictError("InvestigationNode", nodeId, explicitRevision, current.revision);
      }
      this.repository.deleteInvestigationNode(nodeId);
      return null;
    });
  }

  createInvestigationItem(input: CreateInvestigationItemInput, actor: ActorRef, options: MutationOptions = {}): InvestigationItem {
    return this.runMutation("investigation.item.create", actor, options, input, undefined, () => {
      const parent = this.getInvestigationNode(input.nodeId);
      const timestamp = this.now();
      const item: InvestigationItem = {
        id: this.newId(),
        nodeId: parent.id,
        title: requiredText(input.title, "Investigation item title"),
        description: input.description?.trim() ?? "",
        sortOrder: nextSortOrder(this.repository.listInvestigationNodeItems(parent.id)),
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
      };
      this.repository.createInvestigationItem(item);
      return item;
    });
  }

  getInvestigationItem(itemId: string): InvestigationItem {
    const item = this.repository.getInvestigationItem(itemId);
    if (!item) throw new EntityNotFoundError("InvestigationItem", itemId);
    return item;
  }

  listInvestigationItems(projectId: string): InvestigationItem[] {
    this.getProject(projectId);
    return this.repository.listInvestigationItems(projectId);
  }

  updateInvestigationItem(itemId: string, patch: UpdateInvestigationItemInput, actor: ActorRef, options: MutationOptions = {}): InvestigationItem {
    const explicitRevision = patch.expectedRevision === undefined ? undefined : requireRevision(patch.expectedRevision);
    return this.runMutation("investigation.item.update", actor, options, { itemId, patch }, undefined, () => {
      for (let attempt = 1; attempt <= MAX_INTERNAL_UPDATE_ATTEMPTS; attempt += 1) {
        const current = this.getInvestigationItem(itemId);
        if (explicitRevision !== undefined && current.revision !== explicitRevision) {
          throw new EntityRevisionConflictError("InvestigationItem", itemId, explicitRevision, current.revision);
        }
        const updated: InvestigationItem = {
          ...current,
          ...(patch.title !== undefined ? { title: requiredText(patch.title, "Investigation item title") } : {}),
          ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
          ...(patch.sortOrder !== undefined ? { sortOrder: requireNonNegativeInteger(patch.sortOrder, "sortOrder") } : {}),
          updatedAt: this.now(),
          revision: current.revision + 1,
        };
        try {
          this.repository.updateInvestigationItem(updated, explicitRevision ?? current.revision);
          return updated;
        } catch (error) {
          if (!(error instanceof EntityRevisionConflictError) || explicitRevision !== undefined || attempt === MAX_INTERNAL_UPDATE_ATTEMPTS) throw error;
        }
      }
      throw new Error("Investigation item update retry loop exhausted");
    });
  }

  deleteInvestigationItem(itemId: string, actor: ActorRef, options: DeleteRevisionOptions = {}): void {
    const explicitRevision = options.expectedRevision === undefined ? undefined : requireRevision(options.expectedRevision);
    this.runMutation("investigation.item.delete", actor, options, { itemId, expectedRevision: explicitRevision }, undefined, () => {
      const current = this.getInvestigationItem(itemId);
      if (explicitRevision !== undefined && current.revision !== explicitRevision) {
        throw new EntityRevisionConflictError("InvestigationItem", itemId, explicitRevision, current.revision);
      }
      this.repository.deleteInvestigationItem(itemId);
      return null;
    });
  }

  attachExistingTaskToInvestigation(
    input: AttachExistingTaskToInvestigationInput,
    actor: ActorRef,
    options: MutationOptions = {},
  ): { item: InvestigationItem; link: InvestigationItemTaskLink } {
    return this.runMutation("investigation.item.task.attach-existing", actor, options, input, input.taskId, () => {
      const node = this.getInvestigationNode(input.nodeId);
      const task = this.getTask(input.taskId);
      if (node.projectId !== task.projectId) {
        throw new TypeError("Investigation Node and Task must belong to the same project");
      }
      const timestamp = this.now();
      const item: InvestigationItem = {
        id: this.newId(),
        nodeId: node.id,
        title: requiredText(input.title ?? task.title, "Investigation item title"),
        description: input.description?.trim() ?? task.description,
        sortOrder: nextSortOrder(this.repository.listInvestigationNodeItems(node.id)),
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
      };
      this.repository.createInvestigationItem(item);
      const link: InvestigationItemTaskLink = { itemId: item.id, taskId: task.id, sortOrder: 0, createdAt: timestamp };
      return { item, link: this.repository.createInvestigationItemTaskLink(link) };
    });
  }

  reorderInvestigationItems(
    nodeId: string,
    orderedItemIds: string[],
    actor: ActorRef,
    options: MutationOptions = {},
  ): InvestigationItem[] {
    return this.runMutation("investigation.items.reorder", actor, options, { nodeId, orderedItemIds }, undefined, () => {
      this.getInvestigationNode(nodeId);
      const current = this.repository.listInvestigationNodeItems(nodeId);
      const uniqueIds = new Set(orderedItemIds);
      if (uniqueIds.size !== orderedItemIds.length) throw new TypeError("orderedItemIds must not contain duplicates");
      if (orderedItemIds.length !== current.length || current.some((item) => !uniqueIds.has(item.id))) {
        throw new TypeError("orderedItemIds must contain every Item in the Node exactly once");
      }
      const byId = new Map(current.map((item) => [item.id, item]));
      const updated: InvestigationItem[] = [];
      for (let sortOrder = 0; sortOrder < orderedItemIds.length; sortOrder += 1) {
        const itemId = orderedItemIds[sortOrder];
        if (itemId === undefined) throw new TypeError("orderedItemIds contains an invalid position");
        const item = byId.get(itemId);
        if (!item) throw new EntityNotFoundError("InvestigationItem", itemId);
        if (item.sortOrder === sortOrder) {
          updated.push(item);
          continue;
        }
        const next: InvestigationItem = {
          ...item,
          sortOrder,
          updatedAt: this.now(),
          revision: item.revision + 1,
        };
        this.repository.updateInvestigationItem(next, item.revision);
        updated.push(next);
      }
      return updated;
    });
  }

  applyMigrationBatch(
    input: ApplyMigrationBatchInput,
    actor: ActorRef,
    options: MutationOptions = {},
  ): MigrationBatchResult {
    return this.runMutation("migration.batch", actor, options, input, undefined, () => {
      this.getProject(input.projectId);
      const results: Array<Record<string, unknown>> = [];
      for (const operation of input.operations) {
        switch (operation.type) {
          case "attach_existing_task": {
            const node = this.getInvestigationNode(operation.nodeId);
            const task = this.getTask(operation.taskId);
            if (node.projectId !== input.projectId || task.projectId !== input.projectId) {
              throw new TypeError("Migration operation must stay inside the requested project");
            }
            results.push(this.attachExistingTaskToInvestigation(operation, actor));
            break;
          }
          case "delete_relation": {
            const relation = this.repository.listProjectRelations(input.projectId).find((candidate) => candidate.id === operation.relationId);
            if (!relation) throw new EntityNotFoundError("Relation", operation.relationId);
            this.deleteRelation(operation.relationId, actor);
            results.push({ deletedRelationId: operation.relationId });
            break;
          }
          case "delete_task": {
            const task = this.getTask(operation.taskId);
            if (task.projectId !== input.projectId) throw new TypeError("Migration operation must stay inside the requested project");
            this.deleteTask(operation.taskId, actor, operation.expectedRevision === undefined
              ? {}
              : { expectedRevision: operation.expectedRevision });
            results.push({ deletedTaskId: operation.taskId });
            break;
          }
          case "delete_investigation_node": {
            const node = this.getInvestigationNode(operation.nodeId);
            if (node.projectId !== input.projectId) throw new TypeError("Migration operation must stay inside the requested project");
            this.deleteInvestigationNode(operation.nodeId, actor, operation.expectedRevision === undefined
              ? {}
              : { expectedRevision: operation.expectedRevision });
            results.push({ deletedNodeId: operation.nodeId });
            break;
          }
          case "delete_investigation_item": {
            const item = this.getInvestigationItem(operation.itemId);
            const node = this.getInvestigationNode(item.nodeId);
            if (node.projectId !== input.projectId) throw new TypeError("Migration operation must stay inside the requested project");
            this.deleteInvestigationItem(operation.itemId, actor, operation.expectedRevision === undefined
              ? {}
              : { expectedRevision: operation.expectedRevision });
            results.push({ deletedItemId: operation.itemId });
            break;
          }
          case "reorder_investigation_items": {
            const node = this.getInvestigationNode(operation.nodeId);
            if (node.projectId !== input.projectId) throw new TypeError("Migration operation must stay inside the requested project");
            results.push({ items: this.reorderInvestigationItems(operation.nodeId, operation.orderedItemIds, actor) });
            break;
          }
        }
      }
      return { applied: results.length, results };
    });
  }

  linkTaskToInvestigationItem(itemId: string, taskId: string, actor: ActorRef, options: MutationOptions = {}): InvestigationItemTaskLink {
    return this.runMutation("investigation.item.task.link", actor, options, { itemId, taskId }, taskId, () => {
      const item = this.getInvestigationItem(itemId);
      const node = this.getInvestigationNode(item.nodeId);
      const task = this.getTask(taskId);
      if (node.projectId !== task.projectId) throw new TypeError("Investigation item and Task must belong to the same project");
      const current = this.repository.listInvestigationItemTaskLinks(node.projectId).filter((link) => link.itemId === itemId);
      const existing = current.find((link) => link.taskId === taskId);
      if (existing) return existing;
      const link: InvestigationItemTaskLink = { itemId, taskId, sortOrder: nextSortOrder(current), createdAt: this.now() };
      return this.repository.createInvestigationItemTaskLink(link);
    });
  }

  unlinkTaskFromInvestigationItem(itemId: string, taskId: string, actor: ActorRef, options: MutationOptions = {}): void {
    this.runMutation("investigation.item.task.unlink", actor, options, { itemId, taskId }, taskId, () => {
      this.getInvestigationItem(itemId);
      this.getTask(taskId);
      this.repository.deleteInvestigationItemTaskLink(itemId, taskId);
      return null;
    });
  }

  createTaskForInvestigationItem(itemId: string, input: CreateInvestigationLinkedTaskInput, actor: ActorRef, options: MutationOptions = {}): { task: Task; link: InvestigationItemTaskLink } {
    return this.runMutation("investigation.item.task.create", actor, options, { itemId, input }, undefined, () => {
      const item = this.getInvestigationItem(itemId);
      const node = this.getInvestigationNode(item.nodeId);
      const task = this.createTask({ ...input, projectId: node.projectId }, actor);
      const current = this.repository.listInvestigationItemTaskLinks(node.projectId).filter((link) => link.itemId === itemId);
      const link: InvestigationItemTaskLink = { itemId, taskId: task.id, sortOrder: nextSortOrder(current), createdAt: this.now() };
      return { task, link: this.repository.createInvestigationItemTaskLink(link) };
    });
  }

  createInvestigationItemLink(input: CreateInvestigationItemLinkInput, actor: ActorRef, options: MutationOptions = {}): InvestigationItemLink {
    return this.runMutation("investigation.item.node.link", actor, options, input, undefined, () => {
      const item = this.getInvestigationItem(input.fromItemId);
      const fromNode = this.getInvestigationNode(item.nodeId);
      const toNode = this.getInvestigationNode(input.toNodeId);
      if (fromNode.projectId !== toNode.projectId) throw new TypeError("Investigation link endpoints must belong to the same project");
      if (fromNode.id === toNode.id) throw new TypeError("Investigation item cannot link back to its own Node");
      const link: InvestigationItemLink = {
        id: this.newId(),
        projectId: fromNode.projectId,
        fromItemId: item.id,
        toNodeId: toNode.id,
        label: input.label?.trim() ?? "",
        kind: input.kind?.trim() || "flow",
        createdBy: actor.id,
        createdAt: this.now(),
      };
      this.repository.createInvestigationItemLink(link);
      return link;
    });
  }

  removeInvestigationItemLink(linkId: string, actor: ActorRef, options: MutationOptions = {}): void {
    this.runMutation("investigation.item.node.unlink", actor, options, { linkId }, undefined, () => {
      this.repository.deleteInvestigationItemLink(linkId);
      return null;
    });
  }

  getInvestigationGraph(projectId: string): InvestigationGraphSnapshot {
    this.getProject(projectId);
    return {
      nodes: this.repository.listInvestigationNodes(projectId),
      items: this.repository.listInvestigationItems(projectId),
      itemLinks: this.repository.listInvestigationItemLinks(projectId),
      itemTaskLinks: this.repository.listInvestigationItemTaskLinks(projectId),
      flowWorkGroups: this.repository.listFlowWorkGroups(projectId),
      flowWorkGroupMemberships: this.repository.listFlowWorkGroupMemberships(projectId),
      tasks: this.repository.listTasks({ projectId }),
      claims: this.repository.listProjectClaims(projectId),
      artifacts: this.repository.listProjectArtifacts(projectId),
      relations: this.repository.listProjectRelations(projectId),
      positions: this.repository.listBoardPositions(projectId),
    };
  }

  listBoardPositions(projectId: string): BoardNodePosition[] {
    this.getProject(projectId);
    return this.repository.listBoardPositions(projectId);
  }

  setBoardPosition(projectId: string, input: SetBoardPositionInput, actor: ActorRef, options: MutationOptions = {}): BoardNodePosition {
    return this.runMutation("board.position", actor, options, { projectId, input }, undefined, () => {
      this.getProject(projectId);
      const entityProjectId = this.resolveBoardEntityProject(input.entityType, input.entityId);
      if (entityProjectId !== projectId) {
        throw new TypeError("Board node must belong to the requested project");
      }
      const position: BoardNodePosition = {
        projectId,
        entityType: input.entityType,
        entityId: input.entityId,
        x: requireFiniteCoordinate(input.x, "x"),
        y: requireFiniteCoordinate(input.y, "y"),
        updatedBy: actor.id,
        updatedAt: this.now(),
      };
      return this.repository.upsertBoardPosition(position);
    });
  }

  /** One idempotent transaction for browser-free Flow layout changes.
   *  This never edits canonical Task/Investigation Node content or relations.
   */
  applyFlowLayout(
    projectId: string, changes: FlowLayoutChange[], actor: ActorRef,
    options: MutationOptions = {}, expectedLayoutDigest?: string,
  ): { applied: number; layoutDigest: string } {
    if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100) {
      throw new TypeError("Flow layout requires 1 to 100 changes");
    }
    if (expectedLayoutDigest !== undefined && !/^[0-9a-f]{64}$/.test(expectedLayoutDigest)) {
      throw new TypeError("expectedLayoutDigest must be a SHA-256 digest");
    }
    return this.runMutation("flow.layout.apply", actor, options,
      { projectId, changes, expectedLayoutDigest }, undefined,
      () => this.applyFlowLayoutChanges(projectId, changes, actor, expectedLayoutDigest));
  }

  /** Project-wide automatic arrangement stays entirely server-side: no large
   * MCP coordinate payload, no partial chunk commits, and one replay receipt. */
  arrangeProjectFlowLayout(
    projectId: string, arrangement: FlowArrangeOptions,
    actor: ActorRef, options: MutationOptions = {}, expectedLayoutDigest?: string,
  ): { applied: number; changeCount: number; layoutDigest: string; warnings: string[] } {
    if (arrangement.mode === "resolve_overlaps") {
      throw new TypeError("resolve_overlaps apply requires geometryMode=browser_dom and measured preview digests");
    }
    if (expectedLayoutDigest !== undefined && !/^[0-9a-f]{64}$/.test(expectedLayoutDigest)) {
      throw new TypeError("expectedLayoutDigest must be a SHA-256 digest");
    }
    return this.runMutation("flow.layout.arrange-project", actor, options,
      { projectId, arrangement, expectedLayoutDigest }, undefined, () => {
        const scene = flowLayoutScene(projectId, this.getInvestigationGraph(projectId));
        if (expectedLayoutDigest && scene.digest !== expectedLayoutDigest) {
          throw new TypeError("Flow layout changed since preview; reload the visual layout before applying");
        }
        const plan = planFlowArrangement(scene, arrangement);
        if (!plan.changes.length) return {
          applied: 0, changeCount: 0, layoutDigest: scene.digest, warnings: plan.warnings,
        };
        const result = this.applyFlowLayoutChanges(projectId, plan.changes, actor, scene.digest);
        return { ...result, changeCount: plan.changes.length, warnings: plan.warnings };
      });
  }

  /** Browser measurement is performed outside the database transaction.
   *  Pin both the canonical scene and the measured plan before writing. */
  async previewMeasuredFlowArrangement(
    projectId: string, arrangement: FlowArrangeOptions, viewportWidth: number,
    measure: () => Promise<FlowDomGeometry>, expectedLayoutDigest?: string,
  ) {
    const scene = flowLayoutScene(projectId, this.getInvestigationGraph(projectId), viewportWidth);
    if (expectedLayoutDigest !== undefined && scene.digest !== expectedLayoutDigest) {
      throw new TypeError("Flow layout changed since preview; reload the visual layout before applying");
    }
    const dom = await measure();
    if (dom.viewport.width !== viewportWidth) throw new TypeError("Flow measurement viewport changed");
    const current = flowLayoutScene(projectId, this.getInvestigationGraph(projectId), viewportWidth);
    if (current.digest !== scene.digest) throw new TypeError("Flow changed during DOM measurement; reload the layout");
    return { layoutDigest: scene.digest, ...measuredFlowArrangement(current, dom, arrangement),
      ...(dom.cleanupWarning ? { cleanupWarning: dom.cleanupWarning } : {}) };
  }

  async applyMeasuredFlowArrangement(
    projectId: string, arrangement: FlowArrangeOptions, viewportWidth: number,
    measure: () => Promise<FlowDomGeometry>, actor: ActorRef, options: MutationOptions,
    expectedLayoutDigest: string, expectedArrangementDigest: string,
  ): Promise<{ applied: number; changeCount: number; layoutDigest: string; warnings: string[] }> {
    if (!/^[0-9a-f]{64}$/.test(expectedLayoutDigest) || !/^[0-9a-f]{64}$/.test(expectedArrangementDigest)) {
      throw new TypeError("Measured arrangement requires preview layoutDigest and arrangementDigest");
    }
    const operation = "flow.layout.arrange-project";
    const input = { projectId, arrangement, expectedLayoutDigest, geometryMode: "browser_dom",
      viewportWidth, expectedArrangementDigest };
    type Result = { applied: number; changeCount: number; layoutDigest: string; warnings: string[] };
    const request = this.mutationRequest(operation, actor, options, input);
    const replay = (): Result | undefined => {
      if (!request) return undefined;
      const prior = this.repository.readMutationReplay<Result>(request);
      if (prior) this.log({ event: "mutation.replayed", operation, actorId: actor.id,
        actorProvider: actor.provider, requestId: request.requestId });
      return prior?.value;
    };
    const prior = replay();
    if (prior) return prior;
    let plan;
    try {
      plan = await this.previewMeasuredFlowArrangement(projectId, arrangement, viewportWidth, measure, expectedLayoutDigest);
    } catch (error) {
      // A concurrent identical request may have committed while Chrome ran.
      const completed = replay();
      if (completed) return completed;
      throw error;
    }
    return this.runMutation(operation, actor, options, input, undefined, () => {
      if (plan.arrangementDigest !== expectedArrangementDigest) {
        throw new TypeError("Flow browser geometry or arrangement options changed since preview; preview again");
      }
      if (flowLayoutDigest(this.getInvestigationGraph(projectId)) !== expectedLayoutDigest) {
        throw new TypeError("Flow layout changed since preview; reload the visual layout before applying");
      }
      const result = this.applyFlowLayoutChanges(projectId, plan.changes, actor, expectedLayoutDigest);
      return { ...result, changeCount: plan.changes.length, warnings: plan.warnings };
    });
  }

  /** Shared transaction body. The public explicit-coordinate API retains its
   * 100-change limit; only internally calculated project-wide plans bypass it. */
  private applyFlowLayoutChanges(
    projectId: string, changes: FlowLayoutChange[], actor: ActorRef, expectedLayoutDigest?: string,
  ): { applied: number; layoutDigest: string } {
        const snapshot = this.getInvestigationGraph(projectId);
        if (expectedLayoutDigest && flowLayoutDigest(snapshot) !== expectedLayoutDigest) {
          throw new TypeError("Flow layout changed since preview; reload the visual layout before applying");
        }
        const savedPositions = new Map(snapshot.positions.map(p => [p.entityType + ":" + p.entityId, p]));
        const seen = new Set<string>();
        // Validate the complete batch before touching any row.
        const operations = changes.map(change => {
          const entityType = change.entityType;
          const entityId = change.entityId;
          if (typeof entityId !== "string" || !entityId.trim()) throw new TypeError("entityId is required");
          if (!["task", "artifact", "investigation_node", "flow_work_group"].includes(entityType)) {
            throw new TypeError("Unknown Flow layout entity type");
          }
          const key = entityType + ":" + entityId;
          if (seen.has(key)) throw new TypeError("Duplicate Flow layout entity: " + key);
          seen.add(key);
          const x = requireFiniteCoordinate(change.x, "x");
          const y = requireFiniteCoordinate(change.y, "y");
          if (x < 0 || y < 0 || x > 20000 || y > 20000) {
            throw new TypeError("Flow layout coordinates must be within 0..20000");
          }
          if (entityType === "flow_work_group") {
            const group = this.getFlowWorkGroup(entityId);
            if (group.projectId !== projectId) throw new TypeError("Flow group belongs to another project");
            if (change.expectedRevision !== undefined && change.expectedRevision !== group.revision) {
              throw new EntityRevisionConflictError("FlowWorkGroup", entityId, change.expectedRevision, group.revision);
            }
            const width = change.width === undefined ? group.width
              : requireFlowWorkGroupDimension(change.width, "width", 220);
            const height = change.height === undefined ? group.height
              : requireFlowWorkGroupDimension(change.height, "height", 140);
            if (width > 20000 || height > 20000) throw new TypeError("Flow group size exceeds 20000");
            return { type: "group" as const, group, x, y, width, height };
          }
          if (change.width !== undefined || change.height !== undefined ||
              change.expectedRevision !== undefined) {
            throw new TypeError("Card layout changes only accept x/y; card size is browser-derived");
          }
          const owned = this.resolveBoardEntityProject(entityType as BoardEntityType, entityId);
          if (owned !== projectId) throw new TypeError("Flow card belongs to another project");
          return { type: "card" as const, entityType: entityType as BoardEntityType, entityId, x, y };
        });
        let applied = 0;
        const now = this.now();
        for (const op of operations) {
          if (op.type === "group") {
            if (op.group.x === op.x && op.group.y === op.y &&
                op.group.width === op.width && op.group.height === op.height) continue;
            this.repository.updateFlowWorkGroup({
              ...op.group, x: op.x, y: op.y, width: op.width, height: op.height,
              updatedAt: now, revision: op.group.revision + 1,
            }, op.group.revision);
          } else {
            const previous = savedPositions.get(op.entityType + ":" + op.entityId);
            if (previous && previous.x === op.x && previous.y === op.y) continue;
            this.repository.upsertBoardPosition({
              projectId, entityType: op.entityType, entityId: op.entityId,
              x: op.x, y: op.y, updatedBy: actor.id, updatedAt: now,
            });
          }
          applied++;
        }
        return { applied, layoutDigest: flowLayoutDigest(this.getInvestigationGraph(projectId)) };
  }

  private resolveNextTaskId(task: Task): string | undefined {
    if (task.status === "done" || task.next === defaultTaskNext(task.status)) return undefined;

    const childTaskIds = new Set<string>();
    const explicitNextTaskIds = new Set<string>();
    for (const relation of this.repository.listTaskRelations(task.id, { taskToTaskOnly: true })) {
      if (relation.fromType !== "task" || relation.toType !== "task") continue;

      const hierarchyEdge = taskHierarchyEdgeFromRelation(relation);
      if (hierarchyEdge?.parentTaskId === task.id) {
        childTaskIds.add(hierarchyEdge.childTaskId);
      } else if (relation.kind === "next-task" && relation.fromId === task.id) {
        explicitNextTaskIds.add(relation.toId);
      }
    }

    const activeCandidates = [...explicitNextTaskIds]
      .filter((candidateTaskId) => childTaskIds.has(candidateTaskId))
      .map((candidateTaskId) => this.repository.getTask(candidateTaskId))
      .filter(
        (candidate): candidate is Task =>
          candidate !== undefined && candidate.projectId === task.projectId && candidate.status !== "done",
      );

    const activeCandidate = activeCandidates[0];
    return activeCandidates.length === 1 && activeCandidate ? activeCandidate.id : undefined;
  }

  private mutationRequest(operation: string, actor: ActorRef, options: MutationOptions,
    fingerprintInput: unknown): MutationRequest | undefined {
    const requestId = normalizeRequestId(options.requestId);
    return requestId ? {
      requestId, operation, actorId: actor.id,
      fingerprint: mutationFingerprint({ operation, actor: { id: actor.id, provider: actor.provider }, input: fingerprintInput }),
      createdAt: this.now(),
    } : undefined;
  }

  private runMutation<T>(
    operation: string,
    actor: ActorRef,
    options: MutationOptions,
    fingerprintInput: unknown,
    taskId: string | undefined,
    execute: () => T,
  ): T {
    const request = this.mutationRequest(operation, actor, options, fingerprintInput);
    const requestId = request?.requestId;
    try {
      const execution = this.repository.runIdempotentMutation(request, execute);
      if (requestId) {
        this.log({
          event: execution.replayed ? "mutation.replayed" : "mutation.receipt.persisted",
          operation,
          actorId: actor.id,
          actorProvider: actor.provider,
          taskId,
          requestId,
        });
      }
      return execution.value;
    } catch (error) {
      if (error instanceof MutationRequestConflictError) {
        this.log({
          event: "mutation.request.conflict",
          operation,
          actorId: actor.id,
          actorProvider: actor.provider,
          taskId,
          requestId: error.requestId,
          detail: "request-id-reused-with-different-input",
        });
      }
      throw error;
    }
  }

  private log(event: Omit<ConcurrencyDiagnosticEvent, "at">): void {
    this.diagnostics({ at: this.now(), ...this.diagnosticContext, ...event });
  }

  private resolveRelationEndpoint(
    type: RelationEntityType,
    id: string,
  ): { projectId: string; task: Task } {
    if (type === "task") {
      const task = this.getTask(id);
      return { projectId: task.projectId, task };
    }
    const artifact = this.getArtifact(id);
    const task = this.getTask(artifact.taskId);
    return { projectId: artifact.projectId, task };
  }

  private resolveBoardEntityProject(type: BoardEntityType, id: string): string {
    if (type === "investigation_node") return this.getInvestigationNode(id).projectId;
    return this.resolveRelationEndpoint(type, id).projectId;
  }

  private assertTaskBelongsToProject(taskId: string, projectId: string): void {
    if (this.getTask(taskId).projectId !== projectId) throw new TypeError("Task must belong to the same project");
  }

  private assertFlowWorkGroupParent(projectId: string, groupId: string | undefined, parentGroupId: string): void {
    const parent = this.getFlowWorkGroup(parentGroupId);
    if (parent.projectId !== projectId) throw new TypeError("Flow work group parent must belong to the same project");
    if (groupId === undefined) return;
    if (parent.id === groupId) throw new TypeError("Flow work group cannot contain itself");
    const visited = new Set<string>();
    let cursor: FlowWorkGroup | undefined = parent;
    while (cursor) {
      if (cursor.id === groupId) throw new TypeError("Flow work group hierarchy cannot contain a cycle");
      if (visited.has(cursor.id)) throw new TypeError("Flow work group hierarchy contains an existing cycle");
      visited.add(cursor.id);
      cursor = cursor.parentGroupId ? this.repository.getFlowWorkGroup(cursor.parentGroupId) : undefined;
    }
  }

  private resolveFlowWorkGroupMemberProject(type: FlowWorkGroupMemberType, id: string): string {
    if (type === "task") return this.getTask(id).projectId;
    return this.getInvestigationNode(id).projectId;
  }

  private activityFor(
    task: Task,
    actor: ActorRef,
    type: ActivityType,
    summary: string,
    beforeRevision: number | undefined,
    afterRevision: number | undefined,
    timestamp: string,
  ): Activity {
    return {
      id: this.newId(),
      projectId: task.projectId,
      taskId: task.id,
      actorId: actor.id,
      actorProvider: actor.provider,
      type,
      summary,
      createdAt: timestamp,
      ...(beforeRevision !== undefined ? { beforeRevision } : {}),
      ...(afterRevision !== undefined ? { afterRevision } : {}),
    };
  }
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new TypeError(`${label} must not be empty`);
  return normalized;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function checkpointOptionalText(
  current: string | undefined,
  value: string | null | undefined,
  label: string,
): string | undefined {
  if (value === undefined) return current;
  if (value === null) return undefined;
  return requiredText(value, label);
}

function checkpointActivityType(value: CheckpointActivityType): CheckpointActivityType {
  if (value === "note_added" || value === "agent_handoff") return value;
  throw new TypeError("Checkpoint activity type must be note_added or agent_handoff");
}

function requireRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("expectedRevision must be a positive integer");
  }
  return value;
}

function requireNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer`);
  return value;
}

function nextSortOrder(items: readonly { sortOrder: number }[]): number {
  return items.reduce((highest, item) => Math.max(highest, item.sortOrder), -1) + 1;
}

function normalizeRequestId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(normalized)) {
    throw new TypeError("requestId must be 8-128 characters using letters, numbers, dot, underscore, colon, or hyphen");
  }
  return normalized;
}

function mutationFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function requireFiniteCoordinate(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new TypeError(`${label} must be a finite number`);
  return value;
}

function requireFlowWorkGroupDimension(value: number, label: string, minimum: number): number {
  if (!Number.isFinite(value) || value < minimum) {
    throw new TypeError(`${label} must be a finite number >= ${minimum}`);
  }
  return value;
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}