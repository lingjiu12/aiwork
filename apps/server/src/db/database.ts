import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentId,
  AgentWorkspaceRecord,
  ApprovalRequestInfo,
  ArtifactRecord,
  BillingAgentSummary,
  BillingMode,
  BillingRunQuery,
  BillingRunRow,
  BillingSummaryResponse,
  BillingTaskSummary,
  FileLeaseRecord,
  IsolationMode,
  MessageRecord,
  ParticipantId,
  ProjectRecord,
  RunLogEntry,
  RunLogQuery,
  RunLogsPageResponse,
  RunRecord,
  TaskModelOverrides,
  TaskRecord,
  TaskStatus,
  VerificationResult,
  WorkbenchSettings,
  WorkflowMode
} from '../types.js';
import { addUsage, createEmptyUsage, estimateRunCost, extractUsageFromEvent } from '../billing/pricing.js';

function normalizeLeasePath(rawPath: string): string {
  const input = rawPath.replace(/\\/g, '/').trim();
  const normalized = path.posix.normalize(input).replace(/\/$/, '') || '.';
  if (!input || path.posix.isAbsolute(input) || path.win32.isAbsolute(input) ||
      normalized === '..' || normalized.startsWith('../')) {
    throw new Error('文件租约必须使用项目内的相对路径。');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function createDefaultSettings(): WorkbenchSettings {
  return {
    port: Number(process.env.PORT ?? 4388),
    defaultRepoPath: process.env.AIWORK_DEFAULT_REPO ?? process.cwd(),
    maxAgentHops: 6,
    maxConsecutiveFailures: 3,
    runTimeoutSec: 600,
    autoWakeup: true,
    agents: {
      codex: {
        id: 'codex',
        name: 'Codex CLI',
        role: '核心编码与单测实现',
        binaryPath: process.env.AIWORK_CODEX_BIN ?? 'codex',
        model: null,
        extraArgs: [],
        enabled: true,
        color: '#10b981'
      },
      antigravity: {
        id: 'antigravity',
        name: 'Antigravity (agy)',
        role: '架构设计、任务拆解与 Code Review',
        binaryPath: process.env.AIWORK_AGY_BIN ?? 'agy',
        model: null,
        extraArgs: [],
        enabled: true,
        color: '#6366f1'
      },
      deepseek: {
        id: 'deepseek',
        name: 'DeepSeek Harness',
        role: '并行开发、重构与问题排查',
        binaryPath: process.env.AIWORK_DSH_BIN ?? 'dsh',
        model: null,
        extraArgs: [],
        enabled: true,
        color: '#0ea5e9'
      }
    }
  };
}

export class WorkbenchDB {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        verify_command TEXT,
        default_workflow_mode TEXT NOT NULL DEFAULT 'plan_code_review',
        default_lead_agent TEXT NOT NULL DEFAULT 'antigravity',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        workflow_mode TEXT NOT NULL,
        isolation_mode TEXT NOT NULL DEFAULT 'shared',
        assigned_agents TEXT NOT NULL,
        lead_agent TEXT NOT NULL,
        model_overrides TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        branch_name TEXT,
        worktree_path TEXT,
        base_branch TEXT,
        agent_workspaces_json TEXT NOT NULL DEFAULT '{}',
        hop_count INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 6,
        failure_count INTEGER NOT NULL DEFAULT 0,
        pending_approval_reason TEXT,
        pending_approval_json TEXT,
        last_verify_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        artifact_id TEXT,
        reply_to TEXT,
        read_by TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, created_at);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        author TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        file_paths TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, created_at);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        model_used TEXT,
        billing_mode TEXT NOT NULL DEFAULT 'subscription',
        working_dir TEXT,
        trigger_source TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        exit_code INTEGER,
        summary TEXT,
        error_text TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_cny REAL NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at);

      CREATE TABLE IF NOT EXISTS run_logs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        text TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_run_logs_run ON run_logs(run_id, timestamp);

      CREATE TABLE IF NOT EXISTS file_leases (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        path_pattern TEXT NOT NULL,
        reason TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_leases_task ON file_leases(task_id);
    `);
    this.migrateTasksTable();
    this.migrateRunsTable();
    this.recoverStaleRunningRuns();
    this.backfillRunUsageFromLogs();
    this.ensureDefaultProject();
    if (process.platform === 'win32') {
      // Older defaults used PS7-only syntax, while the verification runner uses Windows PowerShell.
      this.db.prepare('UPDATE projects SET verify_command = ? WHERE verify_command = ?').run(
        'npm.cmd run build; if ($LASTEXITCODE -eq 0) { npm.cmd run test }',
        'npm.cmd run build && npm.cmd run test'
      );
    }
  }

  private migrateTasksTable(): void {
    const cols = this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has('project_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN project_id TEXT;');
    }
    if (!existing.has('model_overrides')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN model_overrides TEXT NOT NULL DEFAULT '{}';");
    }
    if (!existing.has('pending_approval_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN pending_approval_json TEXT;');
    }
    if (!existing.has('last_verify_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN last_verify_json TEXT;');
    }
    if (!existing.has('isolation_mode')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'shared';");
    }
    if (!existing.has('agent_workspaces_json')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN agent_workspaces_json TEXT NOT NULL DEFAULT '{}';");
    }
  }

  private ensureDefaultProject(): void {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as { cnt: number };
    if (row.cnt > 0) return;
    const settings = this.getSettings();
    const defaultPath = settings.defaultRepoPath || process.cwd();
    const baseName = path.basename(defaultPath) || '默认项目';
    this.createProject({
      name: baseName,
      repoPath: defaultPath,
      verifyCommand: defaultPath.toLowerCase().endsWith('aiwork')
        ? process.platform === 'win32'
          ? 'npm.cmd run build; if ($LASTEXITCODE -eq 0) { npm.cmd run test }'
          : 'npm run build && npm run test'
        : null,
      defaultWorkflowMode: 'plan_code_review',
      defaultLeadAgent: 'antigravity'
    });
  }

  /** Marks runs left in 'running' state by a previous crashed/restarted server process as cancelled with accurate duration. */
  private recoverStaleRunningRuns(): void {
    const stale = this.db.prepare("SELECT id, started_at FROM runs WHERE status = 'running'").all() as {
      id: string;
      started_at: string;
    }[];
    for (const row of stale) {
      const lastLog = this.db
        .prepare('SELECT timestamp FROM run_logs WHERE run_id = ? ORDER BY timestamp DESC LIMIT 1')
        .get(row.id) as { timestamp: string } | undefined;
      const endedAt = lastLog?.timestamp ?? row.started_at;
      const durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(row.started_at));
      this.db
        .prepare(
          `UPDATE runs SET status = 'cancelled', ended_at = ?, duration_ms = ?, error_text = COALESCE(error_text, '服务重启前未正常结束')
           WHERE id = ?`
        )
        .run(endedAt, durationMs, row.id);
    }
  }

  private migrateRunsTable(): void {
    const cols = this.db.prepare('PRAGMA table_info(runs)').all() as { name: string }[];
    const existing = new Set(cols.map((c) => c.name));
    const additions: [string, string][] = [
      ['model_used', 'TEXT'],
      ['billing_mode', "TEXT NOT NULL DEFAULT 'subscription'"],
      ['working_dir', 'TEXT'],
      ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['cached_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['reasoning_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['total_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['duration_ms', 'INTEGER NOT NULL DEFAULT 0'],
      ['cost_usd', 'REAL NOT NULL DEFAULT 0'],
      ['cost_cny', 'REAL NOT NULL DEFAULT 0']
    ];
    for (const [name, ddl] of additions) {
      if (!existing.has(name)) {
        this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${ddl};`);
      }
    }
  }

  /** One-time safe backfill so historical runs recorded before billing columns were added display real usage & duration. */
  private backfillRunUsageFromLogs(): void {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE total_tokens = 0 OR (duration_ms = 0 AND ended_at IS NOT NULL)")
      .all() as Record<string, unknown>[];
    if (rows.length === 0) return;

    for (const row of rows) {
      const run = this.mapRun(row);
      const logs = this.db
        .prepare("SELECT text FROM run_logs WHERE run_id = ? AND stream = 'stdout' ORDER BY timestamp ASC")
        .all(run.id) as { text: string }[];

      const hasRecordedUsage = run.totalTokens > 0;
      let usage = hasRecordedUsage ? {
        inputTokens: run.inputTokens, cachedTokens: run.cachedTokens, outputTokens: run.outputTokens,
        reasoningTokens: run.reasoningTokens, totalTokens: run.totalTokens
      } : createEmptyUsage();
      for (const l of hasRecordedUsage ? [] : logs) {
        const trimmed = l.text.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          const delta = extractUsageFromEvent(parsed);
          if (delta) usage = addUsage(usage, delta);
        } catch {
          // ignore non-json
        }
      }

      const durationMs =
        run.durationMs > 0
          ? run.durationMs
          : run.endedAt
            ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
            : 0;

      const cost = estimateRunCost(run.agentId, run.modelUsed, usage);
      if (usage.totalTokens > 0 || durationMs > 0 || run.billingMode !== cost.billingMode) {
        this.db
          .prepare(
            `UPDATE runs SET
              billing_mode = ?,
              input_tokens = ?,
              cached_tokens = ?,
              output_tokens = ?,
              reasoning_tokens = ?,
              total_tokens = ?,
              duration_ms = ?,
              cost_usd = ?,
              cost_cny = ?
            WHERE id = ?`
          )
          .run(
            cost.billingMode,
            usage.inputTokens,
            usage.cachedTokens,
            usage.outputTokens,
            usage.reasoningTokens,
            usage.totalTokens,
            durationMs,
            hasRecordedUsage ? run.costUsd : cost.costUsd,
            hasRecordedUsage ? run.costCny : cost.costCny,
            run.id
          );
      }
    }
  }

  getSettings(): WorkbenchSettings {
    const defaults = createDefaultSettings();
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('settings') as
      | { value: string }
      | undefined;
    if (!row) {
      this.saveSettings(defaults);
      return defaults;
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<WorkbenchSettings>;
      return {
        ...defaults,
        ...parsed,
        agents: {
          codex: { ...defaults.agents.codex, ...parsed.agents?.codex },
          antigravity: { ...defaults.agents.antigravity, ...parsed.agents?.antigravity },
          deepseek: { ...defaults.agents.deepseek, ...parsed.agents?.deepseek }
        }
      };
    } catch {
      return defaults;
    }
  }

  saveSettings(settings: WorkbenchSettings): WorkbenchSettings {
    this.db
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('settings', JSON.stringify(settings));
    return settings;
  }

  private normalizeRepoKey(repoPath: string): string {
    return path.resolve(repoPath).replace(/[\\/]+$/, '').toLowerCase();
  }

  private mapProject(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      repoPath: String(row.repo_path),
      verifyCommand: row.verify_command ? String(row.verify_command) : null,
      defaultWorkflowMode: (row.default_workflow_mode as WorkflowMode) || 'plan_code_review',
      defaultLeadAgent: (row.default_lead_agent as AgentId) || 'antigravity',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  findProjectByRepoPath(repoPath: string): ProjectRecord | null {
    const target = this.normalizeRepoKey(repoPath);
    return this.listProjects().find((p) => this.normalizeRepoKey(p.repoPath) === target) ?? null;
  }

  createProject(input: {
    name: string;
    repoPath: string;
    verifyCommand?: string | null;
    defaultWorkflowMode?: WorkflowMode;
    defaultLeadAgent?: AgentId;
  }): ProjectRecord {
    const resolvedPath = path.resolve(input.repoPath.trim());
    const existing = this.findProjectByRepoPath(resolvedPath);
    if (existing) {
      throw new Error(`该仓库路径已注册为项目「${existing.name}」`);
    }
    const id = `proj-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO projects (id, name, repo_path, verify_command, default_workflow_mode, default_lead_agent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        resolvedPath,
        input.verifyCommand?.trim() || null,
        input.defaultWorkflowMode ?? 'plan_code_review',
        input.defaultLeadAgent ?? 'antigravity',
        now,
        now
      );
    // Link any previously unlinked tasks matching this repo path
    for (const task of this.listTasks()) {
      if (!task.projectId && this.normalizeRepoKey(task.repoPath) === this.normalizeRepoKey(resolvedPath)) {
        this.db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(id, task.id);
      }
    }
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: Partial<Pick<ProjectRecord, 'name' | 'repoPath' | 'verifyCommand' | 'defaultWorkflowMode' | 'defaultLeadAgent'>>
  ): ProjectRecord | null {
    const current = this.getProject(id);
    if (!current) return null;
    const nextRepo = patch.repoPath ? path.resolve(patch.repoPath.trim()) : current.repoPath;
    if (this.normalizeRepoKey(nextRepo) !== this.normalizeRepoKey(current.repoPath)) {
      const clash = this.findProjectByRepoPath(nextRepo);
      if (clash && clash.id !== id) {
        throw new Error(`该仓库路径已被项目「${clash.name}」使用`);
      }
    }
    const next = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() : current.name,
      repoPath: nextRepo,
      verifyCommand: patch.verifyCommand !== undefined ? patch.verifyCommand?.trim() || null : current.verifyCommand,
      defaultWorkflowMode: patch.defaultWorkflowMode ?? current.defaultWorkflowMode,
      defaultLeadAgent: patch.defaultLeadAgent ?? current.defaultLeadAgent,
      updatedAt: new Date().toISOString()
    };
    this.db
      .prepare(
        `UPDATE projects SET name = ?, repo_path = ?, verify_command = ?, default_workflow_mode = ?, default_lead_agent = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(next.name, next.repoPath, next.verifyCommand, next.defaultWorkflowMode, next.defaultLeadAgent, next.updatedAt, id);
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    this.db.prepare('UPDATE tasks SET project_id = NULL WHERE project_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  countTasksByProject(): Map<string, number> {
    const rows = this.db
      .prepare('SELECT project_id, COUNT(*) AS cnt FROM tasks WHERE project_id IS NOT NULL GROUP BY project_id')
      .all() as { project_id: string; cnt: number }[];
    const map = new Map<string, number>();
    for (const r of rows) map.set(r.project_id, Number(r.cnt));
    return map;
  }

  createTask(input: {
    projectId?: string | null;
    title: string;
    description: string;
    repoPath: string;
    workflowMode: WorkflowMode;
    isolationMode?: IsolationMode;
    assignedAgents: AgentId[];
    leadAgent: AgentId;
    modelOverrides?: TaskModelOverrides;
    maxHops?: number;
  }): TaskRecord {
    const now = new Date().toISOString();
    const id = `task-${crypto.randomBytes(4).toString('hex')}`;
    const maxHops = input.maxHops ?? this.getSettings().maxAgentHops;
    const isolationMode: IsolationMode = input.isolationMode === 'per_agent' ? 'per_agent' : 'shared';
    const matchedProjectId = input.projectId ?? this.findProjectByRepoPath(input.repoPath)?.id ?? null;
    const cleanOverrides: TaskModelOverrides = {};
    for (const [k, v] of Object.entries(input.modelOverrides ?? {})) {
      if (v && v.trim()) cleanOverrides[k as AgentId] = v.trim();
    }
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, project_id, title, description, repo_path, workflow_mode, isolation_mode, assigned_agents, lead_agent,
          model_overrides, status, agent_workspaces_json, hop_count, max_hops, failure_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '{}', 0, ?, 0, ?, ?)`
      )
      .run(
        id,
        matchedProjectId,
        input.title,
        input.description,
        input.repoPath,
        input.workflowMode,
        isolationMode,
        JSON.stringify(input.assignedAgents),
        input.leadAgent,
        JSON.stringify(cleanOverrides),
        maxHops,
        now,
        now
      );
    return this.getTask(id)!;
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    let modelOverrides: TaskModelOverrides = {};
    try {
      if (row.model_overrides) {
        modelOverrides = JSON.parse(String(row.model_overrides)) as TaskModelOverrides;
      }
    } catch {
      modelOverrides = {};
    }
    let pendingApproval: ApprovalRequestInfo | null = null;
    try {
      if (row.pending_approval_json) {
        pendingApproval = JSON.parse(String(row.pending_approval_json)) as ApprovalRequestInfo;
      }
    } catch {
      pendingApproval = null;
    }
    let lastVerification: VerificationResult | null = null;
    try {
      if (row.last_verify_json) {
        lastVerification = JSON.parse(String(row.last_verify_json)) as VerificationResult;
      }
    } catch {
      lastVerification = null;
    }
    let agentWorkspaces: Partial<Record<AgentId, AgentWorkspaceRecord>> = {};
    try {
      if (row.agent_workspaces_json) {
        agentWorkspaces = JSON.parse(String(row.agent_workspaces_json)) as Partial<Record<AgentId, AgentWorkspaceRecord>>;
      }
    } catch {
      agentWorkspaces = {};
    }
    return {
      id: String(row.id),
      projectId: row.project_id ? String(row.project_id) : null,
      title: String(row.title),
      description: String(row.description),
      repoPath: String(row.repo_path),
      workflowMode: row.workflow_mode as WorkflowMode,
      isolationMode: (row.isolation_mode === 'per_agent' ? 'per_agent' : 'shared') as IsolationMode,
      assignedAgents: JSON.parse(String(row.assigned_agents)) as AgentId[],
      leadAgent: row.lead_agent as AgentId,
      modelOverrides,
      status: row.status as TaskStatus,
      branchName: row.branch_name ? String(row.branch_name) : null,
      worktreePath: row.worktree_path ? String(row.worktree_path) : null,
      baseBranch: row.base_branch ? String(row.base_branch) : null,
      agentWorkspaces,
      hopCount: Number(row.hop_count),
      maxHops: Number(row.max_hops),
      failureCount: Number(row.failure_count),
      pendingApprovalReason: row.pending_approval_reason ? String(row.pending_approval_reason) : null,
      pendingApproval,
      lastVerification,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(projectId?: string): TaskRecord[] {
    const rows = projectId
      ? (this.db
          .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC').all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapTask(r));
  }

  updateTask(
    id: string,
    patch: Partial<
      Pick<
        TaskRecord,
        | 'projectId'
        | 'status'
        | 'branchName'
        | 'worktreePath'
        | 'baseBranch'
        | 'agentWorkspaces'
        | 'hopCount'
        | 'maxHops'
        | 'failureCount'
        | 'pendingApprovalReason'
        | 'pendingApproval'
        | 'lastVerification'
        | 'assignedAgents'
        | 'leadAgent'
        | 'modelOverrides'
      >
    >
  ): TaskRecord | null {
    const current = this.getTask(id);
    if (!current) return null;
    const clearApproval = patch.pendingApprovalReason === null && patch.pendingApproval === undefined;
    const next = {
      ...current,
      ...patch,
      ...(clearApproval ? { pendingApproval: null } : {}),
      updatedAt: new Date().toISOString()
    };
    this.db
      .prepare(
        `UPDATE tasks SET
          project_id = ?,
          status = ?,
          branch_name = ?,
          worktree_path = ?,
          base_branch = ?,
          agent_workspaces_json = ?,
          hop_count = ?,
          max_hops = ?,
          failure_count = ?,
          pending_approval_reason = ?,
          pending_approval_json = ?,
          last_verify_json = ?,
          assigned_agents = ?,
          lead_agent = ?,
          model_overrides = ?,
          updated_at = ?
        WHERE id = ?`
      )
      .run(
        next.projectId,
        next.status,
        next.branchName,
        next.worktreePath,
        next.baseBranch,
        JSON.stringify(next.agentWorkspaces ?? {}),
        next.hopCount,
        next.maxHops,
        next.failureCount,
        next.pendingApprovalReason,
        next.pendingApproval ? JSON.stringify(next.pendingApproval) : null,
        next.lastVerification ? JSON.stringify(next.lastVerification) : null,
        JSON.stringify(next.assignedAgents),
        next.leadAgent,
        JSON.stringify(next.modelOverrides ?? {}),
        next.updatedAt,
        id
      );
    return this.getTask(id);
  }

  deleteTask(id: string): boolean {
    const result = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  createMessage(input: {
    taskId: string;
    fromAgent: ParticipantId;
    toAgent: ParticipantId;
    kind?: MessageRecord['kind'];
    content: string;
    artifactId?: string | null;
    replyTo?: string | null;
  }): MessageRecord {
    const id = `msg-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const kind = input.kind ?? 'chat';
    this.db
      .prepare(
        `INSERT INTO messages (id, task_id, from_agent, to_agent, kind, content, artifact_id, reply_to, read_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`
      )
      .run(id, input.taskId, input.fromAgent, input.toAgent, kind, input.content, input.artifactId ?? null, input.replyTo ?? null, now);
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, input.taskId);
    return this.getMessage(id)!;
  }

  private mapMessage(row: Record<string, unknown>): MessageRecord {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      fromAgent: row.from_agent as ParticipantId,
      toAgent: row.to_agent as ParticipantId,
      kind: row.kind as MessageRecord['kind'],
      content: String(row.content),
      artifactId: row.artifact_id ? String(row.artifact_id) : null,
      replyTo: row.reply_to ? String(row.reply_to) : null,
      readBy: JSON.parse(String(row.read_by)) as string[],
      createdAt: String(row.created_at)
    };
  }

  getMessage(id: string): MessageRecord | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  listMessages(taskId: string, limit = 100, before?: string): MessageRecord[] {
    const beforeSql = before ? 'AND (created_at, rowid) < (SELECT created_at, rowid FROM messages WHERE task_id = ? AND id = ?)' : '';
    const params = before ? [taskId, taskId, before, limit] : [taskId, limit];
    const rows = this.db.prepare(`SELECT * FROM messages WHERE task_id = ? ${beforeSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  countMessages(taskId: string, fromAgent?: AgentId): number {
    const result = fromAgent
      ? this.db.prepare('SELECT count(*) AS count FROM messages WHERE task_id = ? AND from_agent = ?').get(taskId, fromAgent)
      : this.db.prepare('SELECT count(*) AS count FROM messages WHERE task_id = ?').get(taskId);
    return Number(result?.count ?? 0);
  }

  readInbox(taskId: string, reader: AgentId, markAsRead = true): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE task_id = ? AND (to_agent = ? OR to_agent = ?) ORDER BY created_at ASC')
      .all(taskId, reader, 'all') as Record<string, unknown>[];
    const unread: MessageRecord[] = [];
    for (const row of rows) {
      const msg = this.mapMessage(row);
      if (msg.fromAgent === reader) continue;
      if (!msg.readBy.includes(reader)) {
        unread.push(msg);
        if (markAsRead) {
          const updatedReadBy = [...msg.readBy, reader];
          this.db.prepare('UPDATE messages SET read_by = ? WHERE id = ?').run(JSON.stringify(updatedReadBy), msg.id);
          msg.readBy = updatedReadBy;
        }
      }
    }
    return unread;
  }

  createArtifact(input: {
    taskId: string;
    author: ParticipantId;
    title: string;
    kind: ArtifactRecord['kind'];
    content: string;
    filePaths?: string[];
  }): ArtifactRecord {
    const id = `art-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO artifacts (id, task_id, author, title, kind, content, file_paths, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.taskId, input.author, input.title, input.kind, input.content, JSON.stringify(input.filePaths ?? []), now);
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, input.taskId);
    return this.getArtifact(id)!;
  }

  private mapArtifact(row: Record<string, unknown>): ArtifactRecord {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      author: row.author as ParticipantId,
      title: String(row.title),
      kind: row.kind as ArtifactRecord['kind'],
      content: String(row.content),
      filePaths: JSON.parse(String(row.file_paths)) as string[],
      createdAt: String(row.created_at)
    };
  }

  getArtifact(id: string): ArtifactRecord | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapArtifact(row) : null;
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => this.mapArtifact(r));
  }

  createRun(input: {
    taskId: string;
    agentId: AgentId;
    modelUsed?: string | null;
    billingMode?: BillingMode;
    workingDir?: string | null;
    trigger: RunRecord['trigger'];
    prompt: string;
  }): RunRecord {
    const id = `run-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const billingMode: BillingMode = input.billingMode ?? (input.agentId === 'deepseek' ? 'api' : 'subscription');
    const normalizedDir = input.workingDir ? this.normalizeRepoKey(input.workingDir) : null;
    this.db
      .prepare(
        `INSERT INTO runs (id, task_id, agent_id, model_used, billing_mode, working_dir, trigger_source, prompt, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`
      )
      .run(id, input.taskId, input.agentId, input.modelUsed ?? null, billingMode, normalizedDir, input.trigger, input.prompt, now);
    return this.getRun(id)!;
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      agentId: row.agent_id as AgentId,
      modelUsed: row.model_used ? String(row.model_used) : null,
      billingMode: (row.billing_mode === 'api' ? 'api' : 'subscription') as BillingMode,
      trigger: row.trigger_source as RunRecord['trigger'],
      prompt: String(row.prompt),
      status: row.status as RunRecord['status'],
      sessionId: row.session_id ? String(row.session_id) : null,
      exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
      summary: row.summary ? String(row.summary) : null,
      errorText: row.error_text ? String(row.error_text) : null,
      inputTokens: Number(row.input_tokens ?? 0),
      cachedTokens: Number(row.cached_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      reasoningTokens: Number(row.reasoning_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      costUsd: Number(row.cost_usd ?? 0),
      costCny: Number(row.cost_cny ?? 0),
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null
    };
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRuns(taskId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  getBillingSummary(range: 'today' | '7d' | 'all' = 'all', agentFilter?: AgentId, detail: BillingRunQuery = {}): BillingSummaryResponse {
    const now = Date.now();
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (range !== 'all') {
      const cutoff = new Date(range === '7d' ? now - 7 * 24 * 60 * 60 * 1000 : now);
      if (range === 'today') cutoff.setHours(0, 0, 0, 0);
      conditions.push('r.started_at >= ?');
      params.push(cutoff.toISOString());
    }
    if (agentFilter) {
      conditions.push('r.agent_id = ?');
      params.push(agentFilter);
    }

    const filtered = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const from = 'FROM runs r LEFT JOIN tasks t ON t.id = r.task_id';
    const duration = "CASE WHEN r.status = 'running' THEN max(r.duration_ms, :now - CAST(round((julianday(r.started_at) - 2440587.5) * 86400000) AS INTEGER)) ELSE r.duration_ms END";
    const usage = [
      'COALESCE(SUM(r.input_tokens), 0) AS inputTokens',
      'COALESCE(SUM(r.cached_tokens), 0) AS cachedTokens',
      'COALESCE(SUM(r.output_tokens), 0) AS outputTokens',
      'COALESCE(SUM(r.reasoning_tokens), 0) AS reasoningTokens',
      'COALESCE(SUM(r.total_tokens), 0) AS totalTokens',
      'COALESCE(SUM(' + duration + '), 0) AS durationMs'
    ].join(', ');
    const counts = [
      'COUNT(*) AS runsCount',
      "COALESCE(SUM(r.status = 'running'), 0) AS runningCount",
      "COALESCE(SUM(r.status = 'completed'), 0) AS completedCount",
      "COALESCE(SUM(r.status IN ('failed', 'timeout')), 0) AS failedCount"
    ].join(', ');
    const costs = 'COALESCE(SUM(r.cost_usd), 0) AS costUsd, COALESCE(SUM(r.cost_cny), 0) AS costCny';
    const totals = this.db.prepare([
      'SELECT', counts, ',', usage, ',',
      "COALESCE(SUM(CASE WHEN r.billing_mode = 'api' THEN r.cost_cny END), 0) AS apiCostCny,",
      "COALESCE(SUM(CASE WHEN r.billing_mode = 'api' THEN r.cost_usd END), 0) AS apiCostUsd,",
      "COALESCE(SUM(CASE WHEN r.billing_mode = 'subscription' THEN r.cost_usd END), 0) AS subscriptionEquivUsd,",
      "COALESCE(SUM(CASE WHEN r.billing_mode = 'subscription' THEN r.cost_cny END), 0) AS subscriptionEquivCny",
      from, filtered
    ].join(' ')).get({ now }, ...params) as BillingSummaryResponse['totals'];

    const agentRows = this.db.prepare([
      'SELECT r.agent_id AS agentId,', counts, ',', usage, ',', costs, from, filtered, 'GROUP BY r.agent_id'
    ].join(' ')).all({ now }, ...params) as unknown as Omit<BillingAgentSummary, 'billingMode'>[];
    const byAgent: BillingAgentSummary[] = (['codex', 'antigravity', 'deepseek'] as const).map((agentId) => {
      const empty = { agentId, runsCount: 0, runningCount: 0, completedCount: 0, failedCount: 0,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0, costCny: 0 };
      return { ...(agentRows.find((row) => row.agentId === agentId) ?? empty), billingMode: agentId === 'deepseek' ? 'api' : 'subscription' };
    });

    const taskRows = this.db.prepare([
      'SELECT r.task_id AS taskId, COALESCE(t.title, r.task_id) AS taskTitle,',
      "COALESCE(t.status, 'done') AS taskStatus, COALESCE(t.repo_path, '') AS repoPath,",
      'COUNT(*) AS runsCount, GROUP_CONCAT(DISTINCT r.agent_id) AS agentIds,', usage, ',', costs, ',',
      'MAX(r.started_at) AS lastRunAt', from, filtered, 'GROUP BY r.task_id ORDER BY lastRunAt DESC, r.task_id'
    ].join(' ')).all({ now }, ...params) as unknown as (Omit<BillingTaskSummary, 'agentsUsed'> & { agentIds: string; reasoningTokens: number })[];
    const byTask = taskRows.map(({ agentIds, reasoningTokens: _reasoningTokens, ...task }) => ({
      ...task, agentsUsed: agentIds.split(',') as AgentId[]
    }));

    const detailConditions = [...conditions];
    const detailParams = [...params];
    if (detail.agent) {
      detailConditions.push('r.agent_id = ?');
      detailParams.push(detail.agent);
    }
    if (detail.status) {
      detailConditions.push(detail.status === 'failed' ? "r.status IN ('failed', 'timeout')" : 'r.status = ?');
      if (detail.status !== 'failed') detailParams.push(detail.status);
    }
    const search = detail.search?.trim().toLowerCase();
    if (search) {
      detailConditions.push("instr(lower(COALESCE(t.title, '') || ' ' || r.task_id || ' ' || r.id || ' ' || r.agent_id || ' ' || COALESCE(r.model_used, '')), ?) > 0");
      detailParams.push(search);
    }
    const detailWhere = detailConditions.length ? 'WHERE ' + detailConditions.join(' AND ') : '';
    const matchingCount = Number(this.db.prepare(['SELECT COUNT(*) AS count', from, detailWhere].join(' ')).get(...detailParams)?.count ?? 0);
    const pageSize = 100;
    const page = Math.min(detail.page ?? 1, Math.max(1, Math.ceil(matchingCount / pageSize)));
    const rawRows = this.db.prepare([
      'SELECT r.*, t.title AS task_title, t.status AS task_status, t.repo_path AS repo_path',
      from, detailWhere, 'ORDER BY r.started_at DESC, r.rowid DESC LIMIT ? OFFSET ?'
    ].join(' ')).all(...detailParams, pageSize, (page - 1) * pageSize) as Record<string, unknown>[];

    const runs: BillingRunRow[] = rawRows.map((row) => {
      const base = this.mapRun(row);
      return {
        ...base,
        durationMs: base.status === 'running' ? Math.max(base.durationMs, now - Date.parse(base.startedAt)) : base.durationMs,
        taskTitle: row.task_title ? String(row.task_title) : base.taskId,
        taskStatus: (row.task_status as TaskStatus) ?? 'done',
        repoPath: row.repo_path ? String(row.repo_path) : ''
      };
    });
    return { range, totals, byAgent, byTask, runs, runsPage: { page, pageSize, matchingCount } };
  }

  getLatestSessionId(taskId: string, agentId: AgentId, workingDir?: string | null): string | null {
    if (workingDir) {
      const normalized = this.normalizeRepoKey(workingDir);
      const row = this.db
        .prepare(
          `SELECT session_id FROM runs
           WHERE task_id = ? AND agent_id = ? AND session_id IS NOT NULL AND working_dir = ?
           ORDER BY started_at DESC LIMIT 1`
        )
        .get(taskId, agentId, normalized) as { session_id: string } | undefined;
      return row?.session_id ?? null;
    }
    const row = this.db
      .prepare(
        `SELECT session_id FROM runs
         WHERE task_id = ? AND agent_id = ? AND session_id IS NOT NULL
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(taskId, agentId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }

  updateRun(
    id: string,
    patch: Partial<
      Pick<
        RunRecord,
        | 'status'
        | 'modelUsed'
        | 'billingMode'
        | 'sessionId'
        | 'exitCode'
        | 'summary'
        | 'errorText'
        | 'inputTokens'
        | 'cachedTokens'
        | 'outputTokens'
        | 'reasoningTokens'
        | 'totalTokens'
        | 'durationMs'
        | 'costUsd'
        | 'costCny'
        | 'endedAt'
      >
    >
  ): RunRecord | null {
    const current = this.getRun(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE runs SET
          status = ?, model_used = ?, billing_mode = ?, session_id = ?, exit_code = ?,
          summary = ?, error_text = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?,
          reasoning_tokens = ?, total_tokens = ?, duration_ms = ?, cost_usd = ?, cost_cny = ?, ended_at = ?
         WHERE id = ?`
      )
      .run(
        next.status,
        next.modelUsed,
        next.billingMode,
        next.sessionId,
        next.exitCode,
        next.summary,
        next.errorText,
        next.inputTokens,
        next.cachedTokens,
        next.outputTokens,
        next.reasoningTokens,
        next.totalTokens,
        next.durationMs,
        next.costUsd,
        next.costCny,
        next.endedAt,
        id
      );
    return this.getRun(id);
  }

  appendRunLog(input: Omit<RunLogEntry, 'id' | 'timestamp'>): RunLogEntry {
    const id = `log-${crypto.randomBytes(5).toString('hex')}`;
    const timestamp = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO run_logs (id, run_id, task_id, agent_id, stream, text, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.runId, input.taskId, input.agentId, input.stream, input.text, timestamp);
    return { id, ...input, timestamp, sequence: Number(result.lastInsertRowid) };
  }

  private mapRunLog(row: Record<string, unknown>): RunLogEntry {
    return {
      id: String(row.id),
      sequence: Number(row.sequence),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      agentId: row.agent_id as AgentId,
      stream: row.stream as RunLogEntry['stream'],
      text: String(row.text),
      timestamp: String(row.timestamp)
    };
  }

  listRunLogs(taskId: string, runId?: string, limit = 400): RunLogEntry[] {
    const rows = runId
      ? (this.db
          .prepare('SELECT rowid AS sequence, * FROM run_logs WHERE run_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?')
          .all(runId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT rowid AS sequence, * FROM run_logs WHERE task_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?')
          .all(taskId, limit) as Record<string, unknown>[]);
    return rows.reverse().map((row) => this.mapRunLog(row));
  }

  queryRunLogs(runId: string, query: RunLogQuery = {}): RunLogsPageResponse {
    const limit = Math.min(500, Math.max(1, Math.trunc(query.limit ?? 200)));
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS sequence FROM run_logs WHERE run_id = ?')
      .get(runId) as { cnt: number; sequence: number };
    const totalCount = Number(totalRow?.cnt ?? 0);
    const snapshotSequence = Number(totalRow?.sequence ?? 0);

    const conditions = ['run_id = ?'];
    const baseParams: (string | number)[] = [runId];
    if (query.stream) {
      conditions.push('stream = ?');
      baseParams.push(query.stream);
    }
    const search = query.search?.trim();
    if (search) {
      const escaped = search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
      conditions.push("LOWER(text) LIKE ? ESCAPE '\\'");
      baseParams.push(`%${escaped}%`);
    }

    const filterWhere = conditions.join(' AND ');
    const matchingRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM run_logs WHERE ${filterWhere}`)
      .get(...baseParams) as { cnt: number };
    const matchingCount = Number(matchingRow?.cnt ?? 0);

    let cursorClause = '';
    const pageParams = [...baseParams];
    if (query.before) {
      const cursor = this.db
        .prepare('SELECT timestamp, rowid FROM run_logs WHERE run_id = ? AND id = ?')
        .get(runId, query.before) as { timestamp: string; rowid: number } | undefined;
      if (!cursor) {
        return { runId, snapshotSequence, logs: [], olderLogs: false, totalCount, matchingCount };
      }
      cursorClause = ' AND (timestamp < ? OR (timestamp = ? AND rowid < ?))';
      pageParams.push(cursor.timestamp, cursor.timestamp, cursor.rowid);
    }

    const rows = this.db
      .prepare(
        `SELECT rowid AS sequence, * FROM run_logs WHERE ${filterWhere}${cursorClause}
         ORDER BY timestamp DESC, rowid DESC LIMIT ?`
      )
      .all(...pageParams, limit + 1) as Record<string, unknown>[];

    const olderLogs = rows.length > limit;
    const pageRows = olderLogs ? rows.slice(0, limit) : rows;
    return {
      runId,
      snapshotSequence,
      logs: pageRows.reverse().map((row) => this.mapRunLog(row)),
      olderLogs,
      totalCount,
      matchingCount
    };
  }

  reservePaths(input: {
    taskId: string;
    agentId: AgentId;
    paths: string[];
    reason: string;
    ttlSeconds?: number;
  }): { granted: FileLeaseRecord[]; conflicts: FileLeaseRecord[] } {
    const paths = [...new Set(input.paths.map(normalizeLeasePath))];
    const now = new Date();
    const nowIso = now.toISOString();
    // Purge expired leases first
    this.db.prepare('DELETE FROM file_leases WHERE expires_at <= ?').run(nowIso);

    const existing = this.listLeases(input.taskId);
    const conflicts: FileLeaseRecord[] = [];
    const granted: FileLeaseRecord[] = [];
    const expiresAt = new Date(now.getTime() + (input.ttlSeconds ?? 1800) * 1000).toISOString();

    for (const normalized of paths) {
      const conflict = existing.find(
        (lease) => {
          const held = normalizeLeasePath(lease.pathPattern);
          return lease.agentId !== input.agentId &&
            (held === '.' || normalized === '.' || held === normalized ||
              held.startsWith(normalized + '/') || normalized.startsWith(held + '/'));
        }
      );
      if (conflict) {
        conflicts.push(conflict);
        continue;
      }
      // Refresh if already held by same agent
      this.db
        .prepare('DELETE FROM file_leases WHERE task_id = ? AND agent_id = ? AND path_pattern = ?')
        .run(input.taskId, input.agentId, normalized);
      const id = `lease-${crypto.randomBytes(4).toString('hex')}`;
      this.db
        .prepare(
          `INSERT INTO file_leases (id, task_id, agent_id, path_pattern, reason, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, input.taskId, input.agentId, normalized, input.reason, nowIso, expiresAt);
      granted.push({
        id,
        taskId: input.taskId,
        agentId: input.agentId,
        pathPattern: normalized,
        reason: input.reason,
        acquiredAt: nowIso,
        expiresAt
      });
    }
    return { granted, conflicts };
  }

  releasePaths(taskId: string, agentId: AgentId, paths?: string[]): number {
    if (!paths || paths.length === 0) {
      const res = this.db
        .prepare('DELETE FROM file_leases WHERE task_id = ? AND agent_id = ?')
        .run(taskId, agentId);
      return Number(res.changes);
    }
    let released = 0;
    const normalizedPaths = new Set(paths.map(normalizeLeasePath));
    for (const lease of this.listLeases(taskId)) {
      if (lease.agentId !== agentId || !normalizedPaths.has(normalizeLeasePath(lease.pathPattern))) continue;
      const res = this.db
        .prepare('DELETE FROM file_leases WHERE id = ?')
        .run(lease.id);
      released += Number(res.changes);
    }
    return released;
  }

  listLeases(taskId: string): FileLeaseRecord[] {
    const nowIso = new Date().toISOString();
    this.db.prepare('DELETE FROM file_leases WHERE expires_at <= ?').run(nowIso);
    const rows = this.db
      .prepare('SELECT * FROM file_leases WHERE task_id = ? ORDER BY acquired_at DESC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      agentId: row.agent_id as AgentId,
      pathPattern: String(row.path_pattern),
      reason: String(row.reason),
      acquiredAt: String(row.acquired_at),
      expiresAt: String(row.expires_at)
    }));
  }
}
