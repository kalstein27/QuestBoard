import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { migrateSourceStructureBindings, SqliteSourceStructureBindingStore } from "./source-structure-binding-store.js";
import type {
  Activity,
  ActivityType,
  Artifact,
  ArtifactType,
  BoardEntityType,
  BoardNodePosition,
  Claim,
  ClaimState,
  FlowWorkGroup,
  FlowWorkGroupMembership,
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
} from "../../core/domain.js";
import { defaultTaskGoal, defaultTaskNext, defaultTaskNow } from "../../core/domain.js";
import {
  ClaimConflictError,
  ClaimGenerationConflictError,
  ClaimNotFoundError,
  ClaimOwnershipError,
  EntityNotFoundError,
  EntityRevisionConflictError,
  MutationRequestConflictError,
  RevisionConflictError,
} from "../../core/errors.js";
import type {
  MutationExecution,
  MutationRequest,
  QuestBoardRepository,
  TaskListFilter,
  TaskListSummary,
} from "../../application/quest-board-repository.js";
import type {
  CodeMapInvestigationBindingState,
  CodeMapInvestigationNodeBinding,
  CodeMapInvestigationRelationBinding,
} from "../../application/code-map-investigation-sync.js";
import {
  assertCodeMapManualRelationRevision,
  type CodeMapManualRelation,
} from "../../application/code-map-augmentation.js";
import {
  assertTaskCodeScopeBindingRevision,
  type TaskCodeScopeBinding,
} from "../../application/code-scope-binding.js";

type ProjectRow = {
  id: string;
  name: string;
  description: string;
  root_path: string | null;
  code_map_excluded_paths_json: string;
  status: ProjectStatus;
  created_at: string;
  updated_at: string;
};

type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  continuity_json: string;
  status: TaskStatus;
  priority: TaskPriority;
  tags_json: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  revision: number;
};

type ClaimRow = {
  claim_id: string | null;
  task_id: string;
  agent_id: string;
  state: ClaimState;
  claimed_at: string;
  released_at: string | null;
};

type MutationReceiptRow = {
  request_id: string;
  operation: string;
  actor_id: string;
  fingerprint: string;
  result_json: string;
  created_at: string;
};

type ActivityRow = {
  id: string;
  project_id: string;
  task_id: string | null;
  actor_id: string;
  actor_provider: string;
  event_type: ActivityType;
  summary: string;
  before_revision: number | null;
  after_revision: number | null;
  created_at: string;
};

type ArtifactRow = {
  id: string;
  project_id: string;
  task_id: string;
  artifact_type: ArtifactType;
  title: string;
  locator: string;
  description: string;
  created_by: string;
  created_at: string;
};

type RelationRow = {
  id: string;
  project_id: string;
  from_type: RelationEntityType;
  from_id: string;
  to_type: RelationEntityType;
  to_id: string;
  kind: string;
  label: string;
  created_by: string;
  created_at: string;
};

type BoardPositionRow = {
  project_id: string;
  entity_type: BoardEntityType;
  entity_id: string;
  x: number;
  y: number;
  updated_by: string;
  updated_at: string;
};

type InvestigationNodeRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  kind: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
};

type InvestigationItemRow = {
  id: string;
  node_id: string;
  title: string;
  description: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  revision: number;
};

type InvestigationItemLinkRow = {
  id: string;
  project_id: string;
  from_item_id: string;
  to_node_id: string;
  label: string;
  kind: string;
  created_by: string;
  created_at: string;
};

type InvestigationItemTaskLinkRow = {
  item_id: string;
  task_id: string;
  sort_order: number;
  created_at: string;
};

type FlowWorkGroupRow = {
  id: string;
  project_id: string;
  parent_group_id: string | null;
  linked_task_id: string | null;
  title: string;
  goal: string;
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  revision: number;
};

type FlowWorkGroupMembershipRow = {
  project_id: string;
  group_id: string;
  entity_type: FlowWorkGroupMembership["entityType"];
  entity_id: string;
  created_by: string;
  created_at: string;
};

type CodeMapInvestigationNodeBindingRow = {
  project_id: string;
  code_node_id: string;
  investigation_node_id: string | null;
  source_kind: CodeMapInvestigationNodeBinding["sourceKind"];
  source_title: string;
  source_fingerprint: string;
  source_indexed_at: string;
  sync_state: CodeMapInvestigationBindingState;
  first_synced_at: string;
  last_synced_at: string;
};

type CodeMapInvestigationRelationBindingRow = {
  project_id: string;
  code_relation_id: string;
  from_code_node_id: string;
  to_code_node_id: string;
  investigation_item_id: string | null;
  investigation_item_link_id: string | null;
  relation_kind: CodeMapInvestigationRelationBinding["relationKind"];
  source_relation_ids_json: string;
  source_fingerprint: string;
  source_indexed_at: string;
  sync_state: CodeMapInvestigationBindingState;
  first_synced_at: string;
  last_synced_at: string;
};

type CodeMapManualRelationRow = {
  id: string;
  project_id: string;
  from_code_node_id: string;
  from_canonical_identity: string;
  to_code_node_id: string;
  to_canonical_identity: string;
  relation_kind: CodeMapManualRelation["relationKind"];
  label: string;
  rationale: string;
  provenance: "manual";
  created_by: string;
  created_by_provider: string;
  created_at: string;
  updated_by: string;
  updated_by_provider: string;
  updated_at: string;
  revision: number;
};
type TaskCodeScopeBindingRow = {
  id: string;
  project_id: string;
  task_id: string;
  code_node_id: string;
  code_canonical_identity: string;
  code_kind: TaskCodeScopeBinding["codeKind"] | null;
  code_language: string | null;
  code_path: string | null;
  code_signature: string | null;
  code_name: string | null;
  kind: TaskCodeScopeBinding["kind"];
  created_by: string;
  created_by_provider: string;
  created_at: string;
  updated_by: string;
  updated_by_provider: string;
  updated_at: string;
  revision: number;
};


export class SqliteQuestBoardRepository implements QuestBoardRepository {
  private readonly db: DatabaseSync;
  readonly sourceStructureBindings: SqliteSourceStructureBindingStore;
  readonly databaseId: string;
  private transactionDepth = 0;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
    this.sourceStructureBindings = new SqliteSourceStructureBindingStore(this.db);
    this.databaseId = this.ensureDatabaseId();
  }

  readMutationReplay<T>(request: MutationRequest): MutationExecution<T> | undefined {
    const existing = this.db
      .prepare("SELECT * FROM mutation_receipts WHERE request_id = ?")
      .get(request.requestId) as MutationReceiptRow | undefined;
    if (!existing) return undefined;
    if (existing.operation !== request.operation || existing.actor_id !== request.actorId ||
        existing.fingerprint !== request.fingerprint) {
      throw new MutationRequestConflictError(request.requestId);
    }
    return { value: JSON.parse(existing.result_json) as T, replayed: true };
  }

  runIdempotentMutation<T>(request: MutationRequest | undefined, operation: () => T): MutationExecution<T> {
    if (!request) {
      return this.transaction(() => ({ value: operation(), replayed: false }));
    }

    return this.transaction(() => {
      const replay = this.readMutationReplay<T>(request);
      if (replay) return replay;

      const value = operation();
      this.db
        .prepare(`
          INSERT INTO mutation_receipts (request_id, operation, actor_id, fingerprint, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          request.requestId,
          request.operation,
          request.actorId,
          request.fingerprint,
          JSON.stringify(value),
          request.createdAt,
        );
      return { value, replayed: false };
    });
  }

  createProject(project: Project): void {
    this.db
      .prepare(`
        INSERT INTO projects (id, name, description, root_path, code_map_excluded_paths_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        project.id,
        project.name,
        project.description,
        project.rootPath ?? null,
        JSON.stringify(project.codeMapExcludedPaths ?? []),
        project.status,
        project.createdAt,
        project.updatedAt,
      );
  }

  getProject(projectId: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
    return row ? mapProject(row) : undefined;
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY created_at ASC, id ASC")
      .all() as ProjectRow[];
    return rows.map(mapProject);
  }

  updateProject(project: Project): void {
    this.db
      .prepare(`
        UPDATE projects
        SET name = ?, description = ?, root_path = ?, code_map_excluded_paths_json = ?, status = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        project.name,
        project.description,
        project.rootPath ?? null,
        JSON.stringify(project.codeMapExcludedPaths ?? []),
        project.status,
        project.updatedAt,
        project.id,
      );
  }

  createTask(task: Task, activity: Activity): void {
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO tasks (
            id, project_id, title, description, continuity_json, status, priority, tags_json,
            created_by, created_at, updated_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          task.id,
          task.projectId,
          task.title,
          task.description,
          serializeTaskContinuity(task),
          task.status,
          task.priority,
          JSON.stringify(task.tags),
          task.createdBy,
          task.createdAt,
          task.updatedAt,
          task.revision,
        );
      this.insertActivity(activity);
    });
  }

  getTask(taskId: string): Task | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  listTasks(filter: TaskListFilter = {}): Task[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId !== undefined) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM tasks${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as TaskRow[];
    return rows.map(mapTask);
  }

  listTaskSummaries(filter: TaskListFilter = {}): TaskListSummary[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId !== undefined) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    // Skip potentially large description/continuity/tags columns entirely.
    const rows = this.db.prepare(`
      SELECT id, project_id, title, status, priority, revision, updated_at
      FROM tasks${where} ORDER BY created_at ASC, id ASC
    `).all(...params) as Array<Pick<TaskRow,
      "id" | "project_id" | "title" | "status" | "priority" | "revision" | "updated_at">>;
    return rows.map(row => ({
      id: row.id, projectId: row.project_id, title: row.title,
      status: row.status, priority: row.priority, revision: row.revision, updatedAt: row.updated_at,
    }));
  }

  updateTask(task: Task, activity: Activity | undefined, expectedRevision: number): void {
    this.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE tasks
          SET title = ?, description = ?, continuity_json = ?, status = ?, priority = ?, tags_json = ?, updated_at = ?, revision = ?
          WHERE id = ? AND revision = ?
        `)
        .run(
          task.title,
          task.description,
          serializeTaskContinuity(task),
          task.status,
          task.priority,
          JSON.stringify(task.tags),
          task.updatedAt,
          task.revision,
          task.id,
          expectedRevision,
        );
      if (Number(result.changes) !== 1) {
        const current = this.getTask(task.id);
        if (!current) throw new EntityNotFoundError("Task", task.id);
        throw new RevisionConflictError(task.id, expectedRevision, current.revision);
      }
      if (activity) this.insertActivity(activity);
    });
  }

  deleteTask(taskId: string): void {
    this.transaction(() => {
      const artifactIds = (this.db
        .prepare("SELECT id FROM artifacts WHERE task_id = ?")
        .all(taskId) as Array<{ id: string }>).map((row) => row.id);

      this.db.prepare(`
        DELETE FROM relations
        WHERE (from_type = 'task' AND from_id = ?)
           OR (to_type = 'task' AND to_id = ?)
           OR (from_type = 'artifact' AND from_id IN (SELECT id FROM artifacts WHERE task_id = ?))
           OR (to_type = 'artifact' AND to_id IN (SELECT id FROM artifacts WHERE task_id = ?))
      `).run(taskId, taskId, taskId, taskId);
      this.db.prepare("DELETE FROM board_positions WHERE entity_type = 'task' AND entity_id = ?").run(taskId);
      this.db.prepare("DELETE FROM flow_work_group_memberships WHERE entity_type = 'task' AND entity_id = ?").run(taskId);
      for (const artifactId of artifactIds) {
        this.db.prepare("DELETE FROM board_positions WHERE entity_type = 'artifact' AND entity_id = ?").run(artifactId);
      }
      this.db.prepare("DELETE FROM claims WHERE task_id = ?").run(taskId);
      this.db.prepare("DELETE FROM artifacts WHERE task_id = ?").run(taskId);
      this.db.prepare("UPDATE activities SET task_id = NULL WHERE task_id = ?").run(taskId);
      const result = this.db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);
      if (Number(result.changes) !== 1) throw new EntityNotFoundError("Task", taskId);
    });
  }

  getClaim(taskId: string): Claim | undefined {
    const row = this.db.prepare("SELECT * FROM claims WHERE task_id = ?").get(taskId) as ClaimRow | undefined;
    return row ? mapClaim(row) : undefined;
  }

  listProjectClaims(projectId: string): Claim[] {
    const rows = this.db.prepare(`
      SELECT c.* FROM claims c
      JOIN tasks t ON t.id = c.task_id
      WHERE t.project_id = ? AND c.state = 'active'
      ORDER BY t.created_at ASC, t.id ASC
    `).all(projectId) as ClaimRow[];
    return rows.map(mapClaim);
  }

  claimTask(claim: Claim, activity: Activity): Claim {
    return this.transaction(() => {
      const existing = this.getClaim(claim.taskId);
      if (existing?.state === "active") {
        throw new ClaimConflictError(claim.taskId, existing.agentId);
      }

      this.db
        .prepare(`
          INSERT INTO claims (task_id, claim_id, agent_id, state, claimed_at, released_at)
          VALUES (?, ?, ?, 'active', ?, NULL)
          ON CONFLICT(task_id) DO UPDATE SET
            claim_id = excluded.claim_id,
            agent_id = excluded.agent_id,
            state = 'active',
            claimed_at = excluded.claimed_at,
            released_at = NULL
        `)
        .run(claim.taskId, claim.id, claim.agentId, claim.claimedAt);
      this.insertActivity(activity);
      return claim;
    });
  }

  releaseClaim(taskId: string, agentId: string, claimId: string, releasedAt: string, activity: Activity): Claim {
    return this.transaction(() => {
      const current = this.getClaim(taskId);
      if (!current || current.state !== "active") throw new ClaimNotFoundError(taskId);
      if (current.agentId !== agentId) {
        throw new ClaimOwnershipError(taskId, current.agentId, agentId);
      }
      if (current.id !== claimId) {
        throw new ClaimGenerationConflictError(taskId, claimId, current.id);
      }

      const result = this.db
        .prepare(`
          UPDATE claims SET state = 'released', released_at = ?
          WHERE task_id = ? AND agent_id = ? AND claim_id = ? AND state = 'active'
        `)
        .run(releasedAt, taskId, agentId, claimId);
      if (Number(result.changes) !== 1) {
        const fresh = this.getClaim(taskId);
        if (!fresh || fresh.state !== "active") throw new ClaimNotFoundError(taskId);
        if (fresh.agentId !== agentId) throw new ClaimOwnershipError(taskId, fresh.agentId, agentId);
        throw new ClaimGenerationConflictError(taskId, claimId, fresh.id);
      }
      this.insertActivity(activity);
      return { ...current, state: "released", releasedAt };
    });
  }

  appendActivity(activity: Activity): void {
    this.insertActivity(activity);
  }

  listTaskActivity(taskId: string): Activity[] {
    const rows = this.db
      .prepare("SELECT * FROM activities WHERE task_id = ? ORDER BY seq ASC")
      .all(taskId) as ActivityRow[];
    return rows.map(mapActivity);
  }

  createArtifact(artifact: Artifact, activity: Activity): void {
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO artifacts (
            id, project_id, task_id, artifact_type, title, locator, description, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          artifact.id,
          artifact.projectId,
          artifact.taskId,
          artifact.type,
          artifact.title,
          artifact.locator,
          artifact.description,
          artifact.createdBy,
          artifact.createdAt,
        );
      this.insertActivity(activity);
    });
  }

  getArtifact(artifactId: string): Artifact | undefined {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as ArtifactRow | undefined;
    return row ? mapArtifact(row) : undefined;
  }

  listTaskArtifacts(taskId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, id ASC")
      .all(taskId) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  listProjectArtifacts(projectId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE project_id = ? ORDER BY created_at ASC, id ASC")
      .all(projectId) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  deleteArtifact(artifactId: string): void {
    this.transaction(() => {
      this.db.prepare(`
        DELETE FROM relations
        WHERE (from_type = 'artifact' AND from_id = ?)
           OR (to_type = 'artifact' AND to_id = ?)
      `).run(artifactId, artifactId);
      this.db.prepare("DELETE FROM board_positions WHERE entity_type = 'artifact' AND entity_id = ?").run(artifactId);
      const result = this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(artifactId);
      if (Number(result.changes) !== 1) throw new EntityNotFoundError("Artifact", artifactId);
    });
  }

  createRelation(relation: Relation, activity: Activity): void {
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO relations (
            id, project_id, from_type, from_id, to_type, to_id, kind, label, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          relation.id,
          relation.projectId,
          relation.fromType,
          relation.fromId,
          relation.toType,
          relation.toId,
          relation.kind,
          relation.label,
          relation.createdBy,
          relation.createdAt,
        );
      this.insertActivity(activity);
    });
  }

  listTaskRelations(taskId: string, options: { taskToTaskOnly?: boolean } = {}): Relation[] {
    // Resume needs only Task hierarchy + explicit next-task pointers. Avoid
    // scanning related artifacts and decoding unrelated relation rows.
    const statement = options.taskToTaskOnly ? this.db.prepare(`
        SELECT * FROM relations
        WHERE ((from_type = 'task' AND from_id = ?)
           OR (to_type = 'task' AND to_id = ?))
          AND from_type = 'task' AND to_type = 'task'
          AND kind IN ('contains', 'part-of', 'part_of', 'next-task')
        ORDER BY created_at ASC, id ASC
      `) : this.db.prepare(`
        SELECT * FROM relations
        WHERE (from_type = 'task' AND from_id = ?)
           OR (to_type = 'task' AND to_id = ?)
           OR (from_type = 'artifact' AND from_id IN (SELECT id FROM artifacts WHERE task_id = ?))
           OR (to_type = 'artifact' AND to_id IN (SELECT id FROM artifacts WHERE task_id = ?))
        ORDER BY created_at ASC, id ASC
      `);
    const rows = (options.taskToTaskOnly
      ? statement.all(taskId, taskId)
      : statement.all(taskId, taskId, taskId, taskId)) as RelationRow[];
    return rows.map(mapRelation);
  }

  listProjectRelations(projectId: string): Relation[] {
    const rows = this.db
      .prepare("SELECT * FROM relations WHERE project_id = ? ORDER BY created_at ASC, id ASC")
      .all(projectId) as RelationRow[];
    return rows.map(mapRelation);
  }

  deleteRelation(relationId: string): void {
    const result = this.db.prepare("DELETE FROM relations WHERE id = ?").run(relationId);
    if (Number(result.changes) !== 1) throw new EntityNotFoundError("Relation", relationId);
  }

  createInvestigationNode(node: InvestigationNode): void {
    this.db.prepare(`
      INSERT INTO investigation_nodes (id, project_id, title, description, kind, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(node.id, node.projectId, node.title, node.description, node.kind ?? null, node.createdAt, node.updatedAt, node.revision);
  }

  getInvestigationNode(nodeId: string): InvestigationNode | undefined {
    const row = this.db.prepare("SELECT * FROM investigation_nodes WHERE id = ?").get(nodeId) as InvestigationNodeRow | undefined;
    return row ? mapInvestigationNode(row) : undefined;
  }

  listInvestigationNodes(projectId: string): InvestigationNode[] {
    return (this.db.prepare("SELECT * FROM investigation_nodes WHERE project_id = ? ORDER BY created_at ASC, id ASC").all(projectId) as InvestigationNodeRow[])
      .map(mapInvestigationNode);
  }

  updateInvestigationNode(node: InvestigationNode, expectedRevision: number): void {
    const result = this.db.prepare(`
      UPDATE investigation_nodes SET title = ?, description = ?, kind = ?, updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?
    `).run(node.title, node.description, node.kind ?? null, node.updatedAt, node.revision, node.id, expectedRevision);
    if (Number(result.changes) !== 1) {
      const current = this.getInvestigationNode(node.id);
      if (!current) throw new EntityNotFoundError("InvestigationNode", node.id);
      throw new EntityRevisionConflictError("InvestigationNode", node.id, expectedRevision, current.revision);
    }
  }

  deleteInvestigationNode(nodeId: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM board_positions WHERE entity_type = 'investigation_node' AND entity_id = ?").run(nodeId);
      this.db.prepare("DELETE FROM flow_work_group_memberships WHERE entity_type = 'investigation_node' AND entity_id = ?").run(nodeId);
      const result = this.db.prepare("DELETE FROM investigation_nodes WHERE id = ?").run(nodeId);
      if (Number(result.changes) !== 1) throw new EntityNotFoundError("InvestigationNode", nodeId);
    });
  }

  createInvestigationItem(item: InvestigationItem): void {
    this.db.prepare(`
      INSERT INTO investigation_items (id, node_id, title, description, sort_order, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(item.id, item.nodeId, item.title, item.description, item.sortOrder, item.createdAt, item.updatedAt, item.revision);
  }

  getInvestigationItem(itemId: string): InvestigationItem | undefined {
    const row = this.db.prepare("SELECT * FROM investigation_items WHERE id = ?").get(itemId) as InvestigationItemRow | undefined;
    return row ? mapInvestigationItem(row) : undefined;
  }

  listInvestigationItems(projectId: string): InvestigationItem[] {
    return (this.db.prepare(`
      SELECT i.* FROM investigation_items i
      JOIN investigation_nodes n ON n.id = i.node_id
      WHERE n.project_id = ?
      ORDER BY n.created_at ASC, i.sort_order ASC, i.created_at ASC, i.id ASC
    `).all(projectId) as InvestigationItemRow[]).map(mapInvestigationItem);
  }

  listInvestigationNodeItems(nodeId: string): InvestigationItem[] {
    return (this.db.prepare("SELECT * FROM investigation_items WHERE node_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC").all(nodeId) as InvestigationItemRow[])
      .map(mapInvestigationItem);
  }

  updateInvestigationItem(item: InvestigationItem, expectedRevision: number): void {
    const result = this.db.prepare(`
      UPDATE investigation_items SET title = ?, description = ?, sort_order = ?, updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?
    `).run(item.title, item.description, item.sortOrder, item.updatedAt, item.revision, item.id, expectedRevision);
    if (Number(result.changes) !== 1) {
      const current = this.getInvestigationItem(item.id);
      if (!current) throw new EntityNotFoundError("InvestigationItem", item.id);
      throw new EntityRevisionConflictError("InvestigationItem", item.id, expectedRevision, current.revision);
    }
  }

  deleteInvestigationItem(itemId: string): void {
    const result = this.db.prepare("DELETE FROM investigation_items WHERE id = ?").run(itemId);
    if (Number(result.changes) !== 1) throw new EntityNotFoundError("InvestigationItem", itemId);
  }

  createInvestigationItemLink(link: InvestigationItemLink): void {
    this.db.prepare(`
      INSERT INTO investigation_item_links (id, project_id, from_item_id, to_node_id, label, kind, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(link.id, link.projectId, link.fromItemId, link.toNodeId, link.label, link.kind, link.createdBy, link.createdAt);
  }

  listInvestigationItemLinks(projectId: string): InvestigationItemLink[] {
    return (this.db.prepare("SELECT * FROM investigation_item_links WHERE project_id = ? ORDER BY created_at ASC, id ASC").all(projectId) as InvestigationItemLinkRow[])
      .map(mapInvestigationItemLink);
  }
  listInvestigationNodeItemLinks(nodeId: string): InvestigationItemLink[] {
    return (this.db.prepare(`SELECT l.* FROM investigation_item_links l
      JOIN investigation_items i ON i.id = l.from_item_id
      WHERE i.node_id = ? ORDER BY l.created_at ASC, l.id ASC`)
      .all(nodeId) as InvestigationItemLinkRow[]).map(mapInvestigationItemLink);
  }

  deleteInvestigationItemLink(linkId: string): void {
    this.db.prepare("DELETE FROM investigation_item_links WHERE id = ?").run(linkId);
  }

  createInvestigationItemTaskLink(link: InvestigationItemTaskLink): InvestigationItemTaskLink {
    this.db.prepare(`
      INSERT INTO investigation_item_tasks (item_id, task_id, sort_order, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(item_id, task_id) DO NOTHING
    `).run(link.itemId, link.taskId, link.sortOrder, link.createdAt);
    const row = this.db.prepare("SELECT * FROM investigation_item_tasks WHERE item_id = ? AND task_id = ?")
      .get(link.itemId, link.taskId) as InvestigationItemTaskLinkRow | undefined;
    if (!row) throw new EntityNotFoundError("InvestigationItemTaskLink", `${link.itemId}:${link.taskId}`);
    return mapInvestigationItemTaskLink(row);
  }

  listInvestigationItemTaskLinks(projectId: string): InvestigationItemTaskLink[] {
    return (this.db.prepare(`
      SELECT it.* FROM investigation_item_tasks it
      JOIN investigation_items i ON i.id = it.item_id
      JOIN investigation_nodes n ON n.id = i.node_id
      WHERE n.project_id = ?
      ORDER BY i.sort_order ASC, it.sort_order ASC, it.created_at ASC
    `).all(projectId) as InvestigationItemTaskLinkRow[]).map(mapInvestigationItemTaskLink);
  }

  deleteInvestigationItemTaskLink(itemId: string, taskId: string): void {
    this.db.prepare("DELETE FROM investigation_item_tasks WHERE item_id = ? AND task_id = ?").run(itemId, taskId);
  }

  createFlowWorkGroup(group: FlowWorkGroup): FlowWorkGroup {
    this.db.prepare(`
      INSERT INTO flow_work_groups (
        id, project_id, parent_group_id, linked_task_id, title, goal,
        x, y, width, height, collapsed, created_by, created_at, updated_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      group.id, group.projectId, group.parentGroupId ?? null, group.linkedTaskId ?? null,
      group.title, group.goal, group.x, group.y, group.width, group.height,
      group.collapsed ? 1 : 0, group.createdBy, group.createdAt, group.updatedAt, group.revision,
    );
    return group;
  }

  getFlowWorkGroup(groupId: string): FlowWorkGroup | undefined {
    const row = this.db.prepare("SELECT * FROM flow_work_groups WHERE id = ?").get(groupId) as FlowWorkGroupRow | undefined;
    return row ? mapFlowWorkGroup(row) : undefined;
  }

  listFlowWorkGroups(projectId: string): FlowWorkGroup[] {
    return (this.db.prepare("SELECT * FROM flow_work_groups WHERE project_id = ? ORDER BY created_at ASC, id ASC").all(projectId) as FlowWorkGroupRow[])
      .map(mapFlowWorkGroup);
  }

  updateFlowWorkGroup(group: FlowWorkGroup, expectedRevision: number): void {
    const result = this.db.prepare(`
      UPDATE flow_work_groups
      SET parent_group_id = ?, linked_task_id = ?, title = ?, goal = ?, x = ?, y = ?, width = ?, height = ?, collapsed = ?, updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?
    `).run(
      group.parentGroupId ?? null, group.linkedTaskId ?? null, group.title, group.goal,
      group.x, group.y, group.width, group.height, group.collapsed ? 1 : 0,
      group.updatedAt, group.revision, group.id, expectedRevision,
    );
    if (Number(result.changes) !== 1) {
      const current = this.getFlowWorkGroup(group.id);
      if (!current) throw new EntityNotFoundError("FlowWorkGroup", group.id);
      throw new EntityRevisionConflictError("FlowWorkGroup", group.id, expectedRevision, current.revision);
    }
  }

  deleteFlowWorkGroup(groupId: string): void {
    const result = this.db.prepare("DELETE FROM flow_work_groups WHERE id = ?").run(groupId);
    if (Number(result.changes) !== 1) throw new EntityNotFoundError("FlowWorkGroup", groupId);
  }

  setFlowWorkGroupMembership(membership: FlowWorkGroupMembership): FlowWorkGroupMembership {
    this.transaction(() => {
      this.db.prepare(`
        DELETE FROM flow_work_group_memberships
        WHERE project_id = ? AND entity_type = ? AND entity_id = ?
      `).run(membership.projectId, membership.entityType, membership.entityId);
      this.db.prepare(`
        INSERT INTO flow_work_group_memberships (project_id, group_id, entity_type, entity_id, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        membership.projectId, membership.groupId, membership.entityType, membership.entityId,
        membership.createdBy, membership.createdAt,
      );
    });
    return membership;
  }

  listFlowWorkGroupMemberships(projectId: string): FlowWorkGroupMembership[] {
    return (this.db.prepare(`
      SELECT * FROM flow_work_group_memberships
      WHERE project_id = ? ORDER BY created_at ASC, group_id ASC, entity_type ASC, entity_id ASC
    `).all(projectId) as FlowWorkGroupMembershipRow[]).map(mapFlowWorkGroupMembership);
  }

  deleteFlowWorkGroupMembership(groupId: string, entityType: FlowWorkGroupMembership["entityType"], entityId: string): void {
    this.db.prepare(`
      DELETE FROM flow_work_group_memberships
      WHERE group_id = ? AND entity_type = ? AND entity_id = ?
    `).run(groupId, entityType, entityId);
  }

  getCodeMapInvestigationNodeBinding(projectId: string, codeNodeId: string): CodeMapInvestigationNodeBinding | undefined {
    const row = this.db
      .prepare("SELECT * FROM code_map_investigation_node_bindings WHERE project_id = ? AND code_node_id = ?")
      .get(projectId, codeNodeId) as CodeMapInvestigationNodeBindingRow | undefined;
    return row ? mapCodeMapInvestigationNodeBinding(row) : undefined;
  }

  listCodeMapInvestigationNodeBindings(projectId: string): CodeMapInvestigationNodeBinding[] {
    return (this.db
      .prepare("SELECT * FROM code_map_investigation_node_bindings WHERE project_id = ? ORDER BY code_node_id ASC")
      .all(projectId) as CodeMapInvestigationNodeBindingRow[]).map(mapCodeMapInvestigationNodeBinding);
  }

  upsertCodeMapInvestigationNodeBinding(binding: CodeMapInvestigationNodeBinding): CodeMapInvestigationNodeBinding {
    this.db.prepare(`
      INSERT INTO code_map_investigation_node_bindings (
        project_id, code_node_id, investigation_node_id, source_kind, source_title,
        source_fingerprint, source_indexed_at, sync_state, first_synced_at, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, code_node_id) DO UPDATE SET
        investigation_node_id = excluded.investigation_node_id,
        source_kind = excluded.source_kind,
        source_title = excluded.source_title,
        source_fingerprint = excluded.source_fingerprint,
        source_indexed_at = excluded.source_indexed_at,
        sync_state = excluded.sync_state,
        last_synced_at = excluded.last_synced_at
    `).run(
      binding.projectId,
      binding.codeNodeId,
      binding.investigationNodeId ?? null,
      binding.sourceKind,
      binding.sourceTitle,
      binding.sourceFingerprint,
      binding.sourceIndexedAt,
      binding.syncState,
      binding.firstSyncedAt,
      binding.lastSyncedAt,
    );
    return this.getCodeMapInvestigationNodeBinding(binding.projectId, binding.codeNodeId)!;
  }

  deleteCodeMapInvestigationNodeBinding(projectId: string, codeNodeId: string): void {
    this.db.prepare("DELETE FROM code_map_investigation_node_bindings WHERE project_id = ? AND code_node_id = ?")
      .run(projectId, codeNodeId);
  }

  getCodeMapInvestigationRelationBinding(projectId: string, codeRelationId: string): CodeMapInvestigationRelationBinding | undefined {
    const row = this.db
      .prepare("SELECT * FROM code_map_investigation_relation_bindings WHERE project_id = ? AND code_relation_id = ?")
      .get(projectId, codeRelationId) as CodeMapInvestigationRelationBindingRow | undefined;
    return row ? mapCodeMapInvestigationRelationBinding(row) : undefined;
  }

  listCodeMapInvestigationRelationBindings(projectId: string): CodeMapInvestigationRelationBinding[] {
    return (this.db
      .prepare("SELECT * FROM code_map_investigation_relation_bindings WHERE project_id = ? ORDER BY code_relation_id ASC")
      .all(projectId) as CodeMapInvestigationRelationBindingRow[]).map(mapCodeMapInvestigationRelationBinding);
  }

  upsertCodeMapInvestigationRelationBinding(binding: CodeMapInvestigationRelationBinding): CodeMapInvestigationRelationBinding {
    this.db.prepare(`
      INSERT INTO code_map_investigation_relation_bindings (
        project_id, code_relation_id, from_code_node_id, to_code_node_id,
        investigation_item_id, investigation_item_link_id, relation_kind,
        source_relation_ids_json, source_fingerprint, source_indexed_at,
        sync_state, first_synced_at, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, code_relation_id) DO UPDATE SET
        from_code_node_id = excluded.from_code_node_id,
        to_code_node_id = excluded.to_code_node_id,
        investigation_item_id = excluded.investigation_item_id,
        investigation_item_link_id = excluded.investigation_item_link_id,
        relation_kind = excluded.relation_kind,
        source_relation_ids_json = excluded.source_relation_ids_json,
        source_fingerprint = excluded.source_fingerprint,
        source_indexed_at = excluded.source_indexed_at,
        sync_state = excluded.sync_state,
        last_synced_at = excluded.last_synced_at
    `).run(
      binding.projectId,
      binding.codeRelationId,
      binding.fromCodeNodeId,
      binding.toCodeNodeId,
      binding.investigationItemId ?? null,
      binding.investigationItemLinkId ?? null,
      binding.relationKind,
      JSON.stringify([...binding.sourceRelationIds]),
      binding.sourceFingerprint,
      binding.sourceIndexedAt,
      binding.syncState,
      binding.firstSyncedAt,
      binding.lastSyncedAt,
    );
    return this.getCodeMapInvestigationRelationBinding(binding.projectId, binding.codeRelationId)!;
  }

  deleteCodeMapInvestigationRelationBinding(projectId: string, codeRelationId: string): void {
    this.db.prepare("DELETE FROM code_map_investigation_relation_bindings WHERE project_id = ? AND code_relation_id = ?")
      .run(projectId, codeRelationId);
  }

  createCodeMapManualRelation(relation: CodeMapManualRelation): CodeMapManualRelation {
    this.db.prepare(`
      INSERT INTO code_map_manual_relations (
        id, project_id, from_code_node_id, from_canonical_identity,
        to_code_node_id, to_canonical_identity, relation_kind, label, rationale, provenance,
        created_by, created_by_provider, created_at, updated_by, updated_by_provider, updated_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      relation.id, relation.projectId, relation.fromCodeNodeId, relation.fromCanonicalIdentity,
      relation.toCodeNodeId, relation.toCanonicalIdentity, relation.relationKind, relation.label, relation.rationale,
      relation.provenance, relation.createdBy, relation.createdByProvider, relation.createdAt,
      relation.updatedBy, relation.updatedByProvider, relation.updatedAt, relation.revision,
    );
    return this.getCodeMapManualRelation(relation.id)!;
  }

  getCodeMapManualRelation(relationId: string): CodeMapManualRelation | undefined {
    const row = this.db
      .prepare("SELECT * FROM code_map_manual_relations WHERE id = ?")
      .get(relationId) as CodeMapManualRelationRow | undefined;
    return row ? mapCodeMapManualRelation(row) : undefined;
  }

  listCodeMapManualRelations(projectId: string): CodeMapManualRelation[] {
    return (this.db
      .prepare("SELECT * FROM code_map_manual_relations WHERE project_id = ? ORDER BY created_at ASC, id ASC")
      .all(projectId) as CodeMapManualRelationRow[]).map(mapCodeMapManualRelation);
  }

  updateCodeMapManualRelation(relation: CodeMapManualRelation, expectedRevision: number): CodeMapManualRelation {
    const current = this.getCodeMapManualRelation(relation.id);
    if (!current) throw new EntityNotFoundError("Code Map manual relation", relation.id);
    assertCodeMapManualRelationRevision(current, expectedRevision);
    const result = this.db.prepare(`
      UPDATE code_map_manual_relations
      SET from_code_node_id = ?, from_canonical_identity = ?,
          to_code_node_id = ?, to_canonical_identity = ?, relation_kind = ?,
          label = ?, rationale = ?, updated_by = ?, updated_by_provider = ?, updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?
    `).run(
      relation.fromCodeNodeId, relation.fromCanonicalIdentity, relation.toCodeNodeId, relation.toCanonicalIdentity,
      relation.relationKind, relation.label, relation.rationale, relation.updatedBy, relation.updatedByProvider,
      relation.updatedAt, relation.revision, relation.id, expectedRevision,
    );
    if (result.changes !== 1) {
      const latest = this.getCodeMapManualRelation(relation.id);
      if (!latest) throw new EntityNotFoundError("Code Map manual relation", relation.id);
      assertCodeMapManualRelationRevision(latest, expectedRevision);
    }
    return this.getCodeMapManualRelation(relation.id)!;
  }

  deleteCodeMapManualRelation(relationId: string, expectedRevision: number): void {
    const current = this.getCodeMapManualRelation(relationId);
    if (!current) throw new EntityNotFoundError("Code Map manual relation", relationId);
    assertCodeMapManualRelationRevision(current, expectedRevision);
    const result = this.db.prepare("DELETE FROM code_map_manual_relations WHERE id = ? AND revision = ?")
      .run(relationId, expectedRevision);
    if (result.changes !== 1) {
      const latest = this.getCodeMapManualRelation(relationId);
      if (!latest) throw new EntityNotFoundError("Code Map manual relation", relationId);
      assertCodeMapManualRelationRevision(latest, expectedRevision);
    }
  }

  createTaskCodeScopeBinding(binding: TaskCodeScopeBinding): TaskCodeScopeBinding {
    this.db.prepare(`
      INSERT INTO task_code_scope_bindings (
        id, project_id, task_id, code_node_id, code_canonical_identity,
        code_kind, code_language, code_path, code_signature, code_name, kind,
        created_by, created_by_provider, created_at, updated_by, updated_by_provider, updated_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      binding.id, binding.projectId, binding.taskId, binding.codeNodeId, binding.codeCanonicalIdentity,
      binding.codeKind ?? null, binding.codeLanguage ?? null, binding.codePath ?? null, binding.codeSignature ?? null,
      binding.codeName ?? null, binding.kind,
      binding.createdBy, binding.createdByProvider, binding.createdAt, binding.updatedBy, binding.updatedByProvider,
      binding.updatedAt, binding.revision,
    );
    return this.getTaskCodeScopeBinding(binding.id)!;
  }

  getTaskCodeScopeBinding(bindingId: string): TaskCodeScopeBinding | undefined {
    const row = this.db.prepare("SELECT * FROM task_code_scope_bindings WHERE id = ?").get(bindingId) as TaskCodeScopeBindingRow | undefined;
    return row ? mapTaskCodeScopeBinding(row) : undefined;
  }

  listTaskCodeScopeBindings(projectId: string): TaskCodeScopeBinding[] {
    return (this.db
      .prepare("SELECT * FROM task_code_scope_bindings WHERE project_id = ? ORDER BY created_at ASC, id ASC")
      .all(projectId) as TaskCodeScopeBindingRow[]).map(mapTaskCodeScopeBinding);
  }

  updateTaskCodeScopeBinding(binding: TaskCodeScopeBinding, expectedRevision: number): TaskCodeScopeBinding {
    const current = this.getTaskCodeScopeBinding(binding.id);
    if (!current) throw new EntityNotFoundError("Task CodeScope binding", binding.id);
    if (current.revision !== expectedRevision) {
      throw new EntityRevisionConflictError("Task CodeScope binding", current.id, expectedRevision, current.revision);
    }
    const result = this.db.prepare(`
      UPDATE task_code_scope_bindings
      SET code_node_id = ?, code_canonical_identity = ?, code_kind = ?, code_language = ?, code_path = ?,
          code_signature = ?, code_name = ?, updated_by = ?, updated_by_provider = ?, updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?
    `).run(
      binding.codeNodeId, binding.codeCanonicalIdentity, binding.codeKind ?? null, binding.codeLanguage ?? null,
      binding.codePath ?? null, binding.codeSignature ?? null, binding.codeName ?? null, binding.updatedBy,
      binding.updatedByProvider, binding.updatedAt, binding.revision, binding.id, expectedRevision,
    );
    if (result.changes !== 1) {
      const latest = this.getTaskCodeScopeBinding(binding.id);
      if (!latest) throw new EntityNotFoundError("Task CodeScope binding", binding.id);
      if (latest.revision !== expectedRevision) {
        throw new EntityRevisionConflictError("Task CodeScope binding", latest.id, expectedRevision, latest.revision);
      }
    }
    return this.getTaskCodeScopeBinding(binding.id)!;
  }

  deleteTaskCodeScopeBinding(bindingId: string, expectedRevision: number): void {
    const current = this.getTaskCodeScopeBinding(bindingId);
    if (!current) throw new EntityNotFoundError("Task CodeScope binding", bindingId);
    assertTaskCodeScopeBindingRevision(current, expectedRevision);
    const result = this.db.prepare("DELETE FROM task_code_scope_bindings WHERE id = ? AND revision = ?")
      .run(bindingId, expectedRevision);
    if (result.changes !== 1) {
      const latest = this.getTaskCodeScopeBinding(bindingId);
      if (!latest) throw new EntityNotFoundError("Task CodeScope binding", bindingId);
      assertTaskCodeScopeBindingRevision(latest, expectedRevision);
    }
  }



  listBoardPositions(projectId: string): BoardNodePosition[] {
    const rows = this.db
      .prepare("SELECT * FROM board_positions WHERE project_id = ? ORDER BY entity_type ASC, entity_id ASC")
      .all(projectId) as BoardPositionRow[];
    return rows.map(mapBoardPosition);
  }

  upsertBoardPosition(position: BoardNodePosition): BoardNodePosition {
    this.db
      .prepare(`
        INSERT INTO board_positions (project_id, entity_type, entity_id, x, y, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET
          x = excluded.x,
          y = excluded.y,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `)
      .run(
        position.projectId,
        position.entityType,
        position.entityId,
        position.x,
        position.y,
        position.updatedBy,
        position.updatedAt,
      );
    return position;
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        root_path TEXT,
        code_map_excluded_paths_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        continuity_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL CHECK (status IN ('inbox', 'planned', 'ready', 'in_progress', 'blocked', 'review', 'done')),
        priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      );

      CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks(project_id, status);

      CREATE TABLE IF NOT EXISTS claims (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE RESTRICT,
        claim_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'released')),
        claimed_at TEXT NOT NULL,
        released_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activities (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
        actor_id TEXT NOT NULL,
        actor_provider TEXT NOT NULL,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        before_revision INTEGER,
        after_revision INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS activities_task_seq_idx ON activities(task_id, seq);

      CREATE TABLE IF NOT EXISTS mutation_receipts (
        request_id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS mutation_receipts_created_idx ON mutation_receipts(created_at);

      CREATE TABLE IF NOT EXISTS questboard_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
        artifact_type TEXT NOT NULL CHECK (artifact_type IN ('file', 'url', 'commit', 'screenshot', 'operation', 'log', 'other')),
        title TEXT NOT NULL,
        locator TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS artifacts_task_created_idx ON artifacts(task_id, created_at);

      CREATE TABLE IF NOT EXISTS relations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        from_type TEXT NOT NULL CHECK (from_type IN ('task', 'artifact')),
        from_id TEXT NOT NULL,
        to_type TEXT NOT NULL CHECK (to_type IN ('task', 'artifact')),
        to_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        CHECK (from_type <> to_type OR from_id <> to_id)
      );

      CREATE INDEX IF NOT EXISTS relations_project_created_idx ON relations(project_id, created_at);
      CREATE INDEX IF NOT EXISTS relations_from_idx ON relations(from_type, from_id);
      CREATE INDEX IF NOT EXISTS relations_to_idx ON relations(to_type, to_id);

      CREATE TABLE IF NOT EXISTS investigation_nodes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      );

      CREATE INDEX IF NOT EXISTS investigation_nodes_project_created_idx ON investigation_nodes(project_id, created_at);

      CREATE TABLE IF NOT EXISTS investigation_items (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES investigation_nodes(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      );

      CREATE INDEX IF NOT EXISTS investigation_items_node_order_idx ON investigation_items(node_id, sort_order, created_at);

      CREATE TABLE IF NOT EXISTS investigation_item_links (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_item_id TEXT NOT NULL REFERENCES investigation_items(id) ON DELETE CASCADE,
        to_node_id TEXT NOT NULL REFERENCES investigation_nodes(id) ON DELETE CASCADE,
        label TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'flow',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS investigation_item_links_project_idx ON investigation_item_links(project_id, created_at);
      CREATE INDEX IF NOT EXISTS investigation_item_links_from_idx ON investigation_item_links(from_item_id);
      CREATE INDEX IF NOT EXISTS investigation_item_links_to_idx ON investigation_item_links(to_node_id);

      CREATE TABLE IF NOT EXISTS investigation_item_tasks (
        item_id TEXT NOT NULL REFERENCES investigation_items(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (item_id, task_id)
      );

      CREATE INDEX IF NOT EXISTS investigation_item_tasks_task_idx ON investigation_item_tasks(task_id);

      CREATE TABLE IF NOT EXISTS flow_work_groups (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        parent_group_id TEXT REFERENCES flow_work_groups(id) ON DELETE SET NULL,
        linked_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        x REAL NOT NULL,
        y REAL NOT NULL,
        width REAL NOT NULL CHECK (width >= 220),
        height REAL NOT NULL CHECK (height >= 140),
        collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (parent_group_id IS NULL OR parent_group_id <> id)
      );

      CREATE INDEX IF NOT EXISTS flow_work_groups_project_parent_idx
        ON flow_work_groups(project_id, parent_group_id, created_at);
      CREATE INDEX IF NOT EXISTS flow_work_groups_linked_task_idx
        ON flow_work_groups(linked_task_id);

      CREATE TABLE IF NOT EXISTS flow_work_group_memberships (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES flow_work_groups(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('task', 'investigation_node')),
        entity_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (group_id, entity_type, entity_id),
        UNIQUE (project_id, entity_type, entity_id)
      );

      CREATE INDEX IF NOT EXISTS flow_work_group_memberships_project_group_idx
        ON flow_work_group_memberships(project_id, group_id, created_at);

      CREATE TABLE IF NOT EXISTS board_positions (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('task', 'artifact', 'investigation_node')),
        entity_id TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, entity_type, entity_id)
      );

      CREATE TABLE IF NOT EXISTS code_map_investigation_node_bindings (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        code_node_id TEXT NOT NULL,
        investigation_node_id TEXT UNIQUE REFERENCES investigation_nodes(id) ON DELETE SET NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('http_api', 'agent_mcp', 'application_service', 'repository_contract', 'sqlite_repository', 'sqlite')),
        source_title TEXT NOT NULL,
        source_fingerprint TEXT NOT NULL,
        source_indexed_at TEXT NOT NULL,
        sync_state TEXT NOT NULL CHECK (sync_state IN ('active', 'stale', 'detached')),
        first_synced_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        PRIMARY KEY (project_id, code_node_id)
      );

      CREATE INDEX IF NOT EXISTS code_map_investigation_node_bindings_project_state_idx
        ON code_map_investigation_node_bindings(project_id, sync_state);

      CREATE TABLE IF NOT EXISTS code_map_investigation_relation_bindings (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        code_relation_id TEXT NOT NULL,
        from_code_node_id TEXT NOT NULL,
        to_code_node_id TEXT NOT NULL,
        investigation_item_id TEXT UNIQUE REFERENCES investigation_items(id) ON DELETE SET NULL,
        investigation_item_link_id TEXT UNIQUE REFERENCES investigation_item_links(id) ON DELETE SET NULL,
        relation_kind TEXT NOT NULL CHECK (relation_kind IN ('invokes', 'depends_on_contract', 'implemented_by', 'persists_to')),
        source_relation_ids_json TEXT NOT NULL DEFAULT '[]',
        source_fingerprint TEXT NOT NULL,
        source_indexed_at TEXT NOT NULL,
        sync_state TEXT NOT NULL CHECK (sync_state IN ('active', 'stale', 'detached')),
        first_synced_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        PRIMARY KEY (project_id, code_relation_id)
      );

      CREATE INDEX IF NOT EXISTS code_map_investigation_relation_bindings_project_state_idx
        ON code_map_investigation_relation_bindings(project_id, sync_state);

      CREATE TABLE IF NOT EXISTS code_map_manual_relations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_code_node_id TEXT NOT NULL,
        from_canonical_identity TEXT NOT NULL,
        to_code_node_id TEXT NOT NULL,
        to_canonical_identity TEXT NOT NULL,
        relation_kind TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        rationale TEXT NOT NULL DEFAULT '',
        provenance TEXT NOT NULL CHECK (provenance = 'manual'),
        created_by TEXT NOT NULL,
        created_by_provider TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_by_provider TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (from_code_node_id <> to_code_node_id)
      );

      CREATE INDEX IF NOT EXISTS code_map_manual_relations_project_created_idx
        ON code_map_manual_relations(project_id, created_at, id);

      CREATE TABLE IF NOT EXISTS task_code_scope_bindings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        code_node_id TEXT NOT NULL,
        code_canonical_identity TEXT NOT NULL,
        code_kind TEXT,
        code_language TEXT,
        code_path TEXT,
        code_signature TEXT,
        code_name TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('targets', 'implemented_in', 'affects', 'investigates')),
        created_by TEXT NOT NULL,
        created_by_provider TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_by_provider TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE (task_id, code_node_id, kind)
      );

      CREATE INDEX IF NOT EXISTS task_code_scope_bindings_project_task_idx
        ON task_code_scope_bindings(project_id, task_id, created_at, id);

      CREATE INDEX IF NOT EXISTS task_code_scope_bindings_project_node_idx
        ON task_code_scope_bindings(project_id, code_node_id, created_at, id);

      CREATE TRIGGER IF NOT EXISTS code_map_investigation_node_binding_detach
      BEFORE DELETE ON investigation_nodes
      FOR EACH ROW BEGIN
        UPDATE code_map_investigation_node_bindings
        SET investigation_node_id = NULL, sync_state = 'detached'
        WHERE investigation_node_id = OLD.id;
      END;

      CREATE TRIGGER IF NOT EXISTS code_map_investigation_relation_item_binding_detach
      BEFORE DELETE ON investigation_items
      FOR EACH ROW BEGIN
        UPDATE code_map_investigation_relation_bindings
        SET investigation_item_id = NULL, sync_state = 'detached'
        WHERE investigation_item_id = OLD.id;
      END;

      CREATE TRIGGER IF NOT EXISTS code_map_investigation_relation_link_binding_detach
      BEFORE DELETE ON investigation_item_links
      FOR EACH ROW BEGIN
        UPDATE code_map_investigation_relation_bindings
        SET investigation_item_link_id = NULL, sync_state = 'detached'
        WHERE investigation_item_link_id = OLD.id;
      END;
    `);

    const projectColumns = this.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    if (!projectColumns.some((column) => column.name === "code_map_excluded_paths_json")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN code_map_excluded_paths_json TEXT NOT NULL DEFAULT '[]'");
    }

    const claimColumns = this.db.prepare("PRAGMA table_info(claims)").all() as Array<{ name: string }>;
    if (!claimColumns.some((column) => column.name === "claim_id")) {
      this.db.exec("ALTER TABLE claims ADD COLUMN claim_id TEXT");
      this.db.exec("UPDATE claims SET claim_id = 'legacy:' || task_id WHERE claim_id IS NULL");
    }

    const taskColumns = this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    if (!taskColumns.some((column) => column.name === "continuity_json")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN continuity_json TEXT NOT NULL DEFAULT '{}'");
    }

    const codeScopeColumns = this.db.prepare("PRAGMA table_info(task_code_scope_bindings)").all() as Array<{ name: string }>;
    for (const [name, definition] of [
      ["code_kind", "TEXT"],
      ["code_language", "TEXT"],
      ["code_path", "TEXT"],
      ["code_signature", "TEXT"],
      ["code_name", "TEXT"],
    ] as const) {
      if (!codeScopeColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE task_code_scope_bindings ADD COLUMN ${name} ${definition}`);
      }
    }

    const boardPositionDefinition = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'board_positions'").get() as { sql: string } | undefined;
    if (boardPositionDefinition && !boardPositionDefinition.sql.includes("investigation_node")) {
      this.transaction(() => {
        this.db.exec(`
          ALTER TABLE board_positions RENAME TO board_positions_legacy;
          CREATE TABLE board_positions (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            entity_type TEXT NOT NULL CHECK (entity_type IN ('task', 'artifact', 'investigation_node')),
            entity_id TEXT NOT NULL,
            x REAL NOT NULL,
            y REAL NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (project_id, entity_type, entity_id)
          );
          INSERT INTO board_positions (project_id, entity_type, entity_id, x, y, updated_by, updated_at)
          SELECT project_id, entity_type, entity_id, x, y, updated_by, updated_at FROM board_positions_legacy;
          DROP TABLE board_positions_legacy;
        `);
      });
    }
    migrateSourceStructureBindings(this.db);
  }

  private ensureDatabaseId(): string {
    const existing = this.db
      .prepare("SELECT value FROM questboard_metadata WHERE key = 'database_id'")
      .get() as { value: string } | undefined;
    if (existing?.value) return existing.value;

    const generated = randomUUID();
    this.db
      .prepare("INSERT OR IGNORE INTO questboard_metadata (key, value) VALUES ('database_id', ?)")
      .run(generated);
    const stored = this.db
      .prepare("SELECT value FROM questboard_metadata WHERE key = 'database_id'")
      .get() as { value: string } | undefined;
    if (!stored?.value) throw new Error("QuestBoard database identity could not be initialized");
    return stored.value;
  }

  private insertActivity(activity: Activity): void {
    this.db
      .prepare(`
        INSERT INTO activities (
          id, project_id, task_id, actor_id, actor_provider, event_type,
          summary, before_revision, after_revision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        activity.id,
        activity.projectId,
        activity.taskId ?? null,
        activity.actorId,
        activity.actorProvider,
        activity.type,
        activity.summary,
        activity.beforeRevision ?? null,
        activity.afterRevision ?? null,
        activity.createdAt,
      );
  }

  private transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    codeMapExcludedPaths: JSON.parse(row.code_map_excluded_paths_json) as string[],
    ...(row.root_path ? { rootPath: row.root_path } : {}),
  };
}

function mapTask(row: TaskRow): Task {
  const continuity = parseTaskContinuity(row.continuity_json);
  const goal = storedText(continuity.goal) ?? defaultTaskGoal(row.title, row.description);
  const now = storedText(continuity.now) ?? defaultTaskNow(row.status);
  const next = storedText(continuity.next) ?? defaultTaskNext(row.status);
  const blocked = row.status === "blocked" ? storedText(continuity.blocked) : undefined;
  const guardrail = storedText(continuity.guardrail);
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    goal,
    now,
    next,
    ...(blocked ? { blocked } : {}),
    ...(guardrail ? { guardrail } : {}),
    status: row.status,
    priority: row.priority,
    tags: JSON.parse(row.tags_json) as string[],
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function serializeTaskContinuity(task: Task): string {
  return JSON.stringify({
    goal: task.goal,
    now: task.now,
    next: task.next,
    ...(task.blocked ? { blocked: task.blocked } : {}),
    ...(task.guardrail ? { guardrail: task.guardrail } : {}),
  });
}

function parseTaskContinuity(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function storedText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function mapClaim(row: ClaimRow): Claim {
  return {
    id: row.claim_id ?? `legacy:${row.task_id}`,
    taskId: row.task_id,
    agentId: row.agent_id,
    state: row.state,
    claimedAt: row.claimed_at,
    ...(row.released_at ? { releasedAt: row.released_at } : {}),
  };
}

function mapActivity(row: ActivityRow): Activity {
  return {
    id: row.id,
    projectId: row.project_id,
    actorId: row.actor_id,
    actorProvider: row.actor_provider,
    type: row.event_type,
    summary: row.summary,
    createdAt: row.created_at,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.before_revision !== null ? { beforeRevision: row.before_revision } : {}),
    ...(row.after_revision !== null ? { afterRevision: row.after_revision } : {}),
  };
}

function mapArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    type: row.artifact_type,
    title: row.title,
    locator: row.locator,
    description: row.description,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function mapRelation(row: RelationRow): Relation {
  return {
    id: row.id,
    projectId: row.project_id,
    fromType: row.from_type,
    fromId: row.from_id,
    toType: row.to_type,
    toId: row.to_id,
    kind: row.kind,
    label: row.label,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function mapBoardPosition(row: BoardPositionRow): BoardNodePosition {
  return {
    projectId: row.project_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    x: row.x,
    y: row.y,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function mapInvestigationNode(row: InvestigationNodeRow): InvestigationNode {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    ...(row.kind ? { kind: row.kind } : {}),
  };
}

function mapInvestigationItem(row: InvestigationItemRow): InvestigationItem {
  return {
    id: row.id,
    nodeId: row.node_id,
    title: row.title,
    description: row.description,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function mapInvestigationItemLink(row: InvestigationItemLinkRow): InvestigationItemLink {
  return {
    id: row.id,
    projectId: row.project_id,
    fromItemId: row.from_item_id,
    toNodeId: row.to_node_id,
    label: row.label,
    kind: row.kind,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function mapInvestigationItemTaskLink(row: InvestigationItemTaskLinkRow): InvestigationItemTaskLink {
  return { itemId: row.item_id, taskId: row.task_id, sortOrder: row.sort_order, createdAt: row.created_at };
}

function mapFlowWorkGroup(row: FlowWorkGroupRow): FlowWorkGroup {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    goal: row.goal,
    x: row.x,
    y: row.y,
    width: row.width,
    height: row.height,
    collapsed: row.collapsed === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    ...(row.parent_group_id ? { parentGroupId: row.parent_group_id } : {}),
    ...(row.linked_task_id ? { linkedTaskId: row.linked_task_id } : {}),
  };
}

function mapFlowWorkGroupMembership(row: FlowWorkGroupMembershipRow): FlowWorkGroupMembership {
  return {
    projectId: row.project_id,
    groupId: row.group_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function mapCodeMapInvestigationNodeBinding(row: CodeMapInvestigationNodeBindingRow): CodeMapInvestigationNodeBinding {
  return {
    projectId: row.project_id,
    codeNodeId: row.code_node_id,
    sourceKind: row.source_kind,
    sourceTitle: row.source_title,
    sourceFingerprint: row.source_fingerprint,
    sourceIndexedAt: row.source_indexed_at,
    syncState: row.sync_state,
    firstSyncedAt: row.first_synced_at,
    lastSyncedAt: row.last_synced_at,
    ...(row.investigation_node_id ? { investigationNodeId: row.investigation_node_id } : {}),
  };
}

function mapCodeMapInvestigationRelationBinding(row: CodeMapInvestigationRelationBindingRow): CodeMapInvestigationRelationBinding {
  return {
    projectId: row.project_id,
    codeRelationId: row.code_relation_id,
    fromCodeNodeId: row.from_code_node_id,
    toCodeNodeId: row.to_code_node_id,
    relationKind: row.relation_kind,
    sourceRelationIds: JSON.parse(row.source_relation_ids_json) as string[],
    sourceFingerprint: row.source_fingerprint,
    sourceIndexedAt: row.source_indexed_at,
    syncState: row.sync_state,
    firstSyncedAt: row.first_synced_at,
    lastSyncedAt: row.last_synced_at,
    ...(row.investigation_item_id ? { investigationItemId: row.investigation_item_id } : {}),
    ...(row.investigation_item_link_id ? { investigationItemLinkId: row.investigation_item_link_id } : {}),
  };
}

function mapCodeMapManualRelation(row: CodeMapManualRelationRow): CodeMapManualRelation {
  return {
    id: row.id,
    projectId: row.project_id,
    fromCodeNodeId: row.from_code_node_id,
    fromCanonicalIdentity: row.from_canonical_identity,
    toCodeNodeId: row.to_code_node_id,
    toCanonicalIdentity: row.to_canonical_identity,
    relationKind: row.relation_kind,
    label: row.label,
    rationale: row.rationale,
    provenance: row.provenance,
    createdBy: row.created_by,
    createdByProvider: row.created_by_provider,
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedByProvider: row.updated_by_provider,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function mapTaskCodeScopeBinding(row: TaskCodeScopeBindingRow): TaskCodeScopeBinding {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    codeNodeId: row.code_node_id,
    codeCanonicalIdentity: row.code_canonical_identity,
    ...(row.code_kind ? { codeKind: row.code_kind } : {}),
    ...(row.code_language ? { codeLanguage: row.code_language } : {}),
    ...(row.code_path ? { codePath: row.code_path } : {}),
    ...(row.code_signature ? { codeSignature: row.code_signature } : {}),
    ...(row.code_name ? { codeName: row.code_name } : {}),
    kind: row.kind,
    createdBy: row.created_by,
    createdByProvider: row.created_by_provider,
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedByProvider: row.updated_by_provider,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}