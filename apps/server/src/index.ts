import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { WorkbenchDB } from './db/database.js';
import { WorkbenchEventBus } from './events/eventBus.js';
import { GitWorktreeManager } from './git/worktreeManager.js';
import { AgentRunnerManager } from './adapters/agentAdapters.js';
import { MODEL_ID } from './adapters/agentModels.js';
import { AgentRuntimeMonitor } from './adapters/agentRuntime.js';
import { WorkbenchOrchestrator } from './orchestrator/orchestrator.js';
import { registerMcpRoutes, type BusIdentity } from './mcp/mcpServer.js';
import { runVerificationCommand } from './verify/verifyRunner.js';
import type { AgentId, ParticipantId, TaskStatus } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

export interface CreateAppOptions {
  dbPath?: string;
  port?: number;
  onShutdown?: () => void;
  busToken?: string;
}

export async function createServer(options: CreateAppOptions = {}) {
  const dbPath = options.dbPath ?? path.join(repoRoot, 'data', 'aiwork.sqlite');
  const busCliPath = path.join(repoRoot, 'scripts', 'aiwork-bus.mjs');

  const db = new WorkbenchDB(dbPath);
  if (options.port) {
    const s = db.getSettings();
    if (s.port !== options.port) {
      db.saveSettings({ ...s, port: options.port });
    }
  }

  const bus = new WorkbenchEventBus();
  const git = new GitWorktreeManager();
  const runners = new AgentRunnerManager();
  const agentRuntime = new AgentRuntimeMonitor(
    path.join(path.dirname(dbPath), 'agy-quota.json'),
    path.join(repoRoot, 'scripts', 'dsh-headless-patch.yml')
  );
  const orchestrator = new WorkbenchOrchestrator(db, bus, git, runners, busCliPath);
  const configuredBusToken = options.busToken ?? process.env.AIWORK_BUS_TOKEN;
  const authorizeBus = (authorization: string | undefined, origin: string | undefined): BusIdentity | null => {
    if (origin || !authorization?.startsWith('Bearer ')) return null;
    const token = authorization.slice(7);
    const grant = orchestrator.getBusGrant(token);
    if (grant) return grant;
    if (configuredBusToken && Buffer.byteLength(token) === Buffer.byteLength(configuredBusToken) &&
        timingSafeEqual(Buffer.from(token), Buffer.from(configuredBusToken))) return 'operator';
    return null;
  };
  const busMayAct = (req: { headers: { authorization?: string; origin?: string } }, taskId: string, actor: ParticipantId) => {
    const identity = authorizeBus(req.headers.authorization, req.headers.origin);
    return identity === 'operator' || (identity?.taskId === taskId && identity.agentId === actor);
  };

  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
    const origin = req.headers.origin;
    if (!loopback.test(host) || req.headers['sec-fetch-site'] === 'cross-site' ||
        (origin && origin !== `http://${host}` && origin !== `https://${host}`)) {
      return reply.code(403).send({ error: 'AIWork 仅接受本机同源请求。' });
    }
  });
  await app.register(websocket);

  // WebSocket live event stream for the browser console
  app.get('/ws', { websocket: true }, (socket) => {
    bus.addClient(socket);
  });

  // Streamable HTTP MCP Bus endpoint (/mcp)
  registerMcpRoutes(app, db, bus, {
    onAgentMessage: (taskId, messageId) => orchestrator.handleBusMessage(taskId, messageId),
    authorize: authorizeBus
  });

  // Health & Agent discovery
  app.get('/api/health', async () => {
    const settings = db.getSettings();
    const agents = await runners.checkHealth(settings);
    return {
      ok: true,
      port: settings.port,
      mcpUrl: `http://127.0.0.1:${settings.port}/mcp`,
      agents
    };
  });

  app.get('/api/agents/runtime', { config: { cors: false } }, async (req, reply) => {
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    reply.header('Cache-Control', 'no-store');
    return agentRuntime.read(db.getSettings(), refresh);
  });

  // Billing & Live Token/Duration/Cost summary
  app.get('/api/billing/summary', { config: { cors: false } }, async (req, reply) => {
    const q = req.query as { range?: string; agent?: string; runPage?: string; runAgent?: string; runStatus?: string; runSearch?: string };
    const range = q.range === 'today' || q.range === '7d' ? q.range : 'all';
    const agent =
      q.agent === 'codex' || q.agent === 'antigravity' || q.agent === 'deepseek' ? (q.agent as AgentId) : undefined;
    const detail = z.object({
      runPage: z.coerce.number().int().min(1).optional(),
      runAgent: z.enum(['codex', 'antigravity', 'deepseek']).optional(),
      runStatus: z.enum(['running', 'completed', 'failed']).optional(),
      runSearch: z.string().max(200).optional()
    }).safeParse(q);
    if (!detail.success) return reply.code(400).send({ error: '账单分页或筛选条件无效。' });
    reply.header('Cache-Control', 'no-store');
    return db.getBillingSummary(range, agent, {
      page: detail.data.runPage, agent: detail.data.runAgent, status: detail.data.runStatus, search: detail.data.runSearch
    });
  });

  const agentModelParams = z.object({ id: z.enum(['codex', 'antigravity', 'deepseek']) });
  const agentModelInput = z.object({ model: z.string().trim().regex(MODEL_ID).nullable() });
  app.patch('/api/agents/:id/model', { config: { cors: false } }, async (req, reply) => {
    const params = agentModelParams.safeParse(req.params);
    const input = agentModelInput.safeParse(req.body);
    if (!params.success || !input.success) {
      return reply.code(400).send({ error: '模型 ID 只能包含字母、数字以及 . _ : / -，且须以字母或数字开头。' });
    }
    const settings = db.getSettings();
    settings.agents[params.data.id].model = input.data.model;
    const saved = db.saveSettings(settings);
    bus.publish({ type: 'settings:updated', settings: saved });
    return saved;
  });

  // Settings
  const agentSettingsSchema = (id: AgentId) => z.object({
    id: z.literal(id).optional(),
    name: z.string().trim().min(1).optional(),
    role: z.string().optional(),
    binaryPath: z.string().trim().min(1).optional(),
    model: z.string().trim().regex(MODEL_ID).nullable().optional(),
    extraArgs: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    color: z.string().optional()
  });
  const settingsSchema = z.object({
    port: z.number().int().min(1).max(65535).optional(),
    defaultRepoPath: z.string().trim().min(1).optional(),
    maxAgentHops: z.number().int().min(1).max(30).optional(),
    maxConsecutiveFailures: z.number().int().min(1).optional(),
    runTimeoutSec: z.number().int().min(1).max(86400).optional(),
    autoWakeup: z.boolean().optional(),
    agents: z.object({
      codex: agentSettingsSchema('codex').optional(),
      antigravity: agentSettingsSchema('antigravity').optional(),
      deepseek: agentSettingsSchema('deepseek').optional()
    }).optional()
  });
  app.get('/api/settings', async () => db.getSettings());
  app.put('/api/settings', async (req, reply) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: '配置参数无效，请检查数值范围和 Agent 配置。' });
    const current = db.getSettings();
    const body = parsed.data;
    const merged = {
      ...current,
      ...body,
      agents: {
        codex: { ...current.agents.codex, ...body.agents?.codex, model: current.agents.codex.model },
        antigravity: { ...current.agents.antigravity, ...body.agents?.antigravity, model: current.agents.antigravity.model },
        deepseek: { ...current.agents.deepseek, ...body.agents?.deepseek, model: current.agents.deepseek.model }
      }
    };
    const saved = db.saveSettings(merged);
    bus.publish({ type: 'settings:updated', settings: saved });
    return saved;
  });

  // Projects CRUD + live Git status
  const projectBodySchema = z.object({
    name: z.string().trim().min(1).max(80),
    repoPath: z.string().trim().min(1),
    verifyCommand: z.string().trim().max(300).nullable().optional(),
    defaultWorkflowMode: z.enum(['direct', 'plan_code_review', 'parallel_split']).default('plan_code_review'),
    defaultLeadAgent: z.enum(['codex', 'antigravity', 'deepseek']).default('antigravity')
  });

  app.get('/api/projects', { config: { cors: false } }, async (_req, reply) => {
    const projects = db.listProjects();
    const counts = db.countTasksByProject();
    const withStatus = await Promise.all(
      projects.map(async (p) => {
        const status = await git.inspectRepo(p.repoPath);
        return { ...p, ...status, taskCount: counts.get(p.id) ?? 0 };
      })
    );
    reply.header('Cache-Control', 'no-store');
    return withStatus;
  });

  app.post('/api/projects', { config: { cors: false } }, async (req, reply) => {
    const parsed = projectBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const project = db.createProject(parsed.data);
      bus.publish({ type: 'project:updated', project });
      const status = await git.inspectRepo(project.repoPath);
      const counts = db.countTasksByProject();
      return { ...project, ...status, taskCount: counts.get(project.id) ?? 0 };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/projects/:id', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = projectBodySchema.partial().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const updated = db.updateProject(id, parsed.data);
      if (!updated) return reply.code(404).send({ error: 'Project not found' });
      bus.publish({ type: 'project:updated', project: updated });
      const status = await git.inspectRepo(updated.repoPath);
      const counts = db.countTasksByProject();
      return { ...updated, ...status, taskCount: counts.get(updated.id) ?? 0 };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/projects/:id', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = db.deleteProject(id);
    if (!ok) return reply.code(404).send({ error: 'Project not found' });
    bus.publish({ type: 'project:deleted', projectId: id });
    return { ok: true };
  });

  // Tasks CRUD & Dispatch
  app.get('/api/tasks', async (req) => {
    const projectId = (req.query as { projectId?: string }).projectId;
    return db.listTasks(projectId || undefined);
  });

  const modelOverridesSchema = z
    .object({
      codex: z.string().trim().regex(MODEL_ID).nullable().optional(),
      antigravity: z.string().trim().regex(MODEL_ID).nullable().optional(),
      deepseek: z.string().trim().regex(MODEL_ID).nullable().optional()
    })
    .optional();

  const agentIdSchema = z.enum(['codex', 'antigravity', 'deepseek']);

  const createTaskSchema = z.object({
    projectId: z.string().nullable().optional(),
    title: z.string().min(1),
    description: z.string().min(1),
    repoPath: z.string().min(1).optional(),
    workflowMode: z.enum(['direct', 'plan_code_review', 'parallel_split']).default('direct'),
    isolationMode: z.enum(['shared', 'per_agent']).default('shared'),
    assignedAgents: z.array(agentIdSchema).min(1),
    leadAgent: agentIdSchema,
    modelOverrides: modelOverridesSchema,
    maxHops: z.number().int().min(1).max(30).optional(),
    autoStart: z.boolean().default(true)
  });

  app.post('/api/tasks', async (req, reply) => {
    const parsed = createTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const settings = db.getSettings();
    const data = parsed.data;
    const linkedProject = data.projectId ? db.getProject(data.projectId) : null;
    const assigned = Array.from(new Set([data.leadAgent, ...data.assignedAgents]));
    const task = db.createTask({
      projectId: linkedProject?.id ?? data.projectId ?? null,
      title: data.title,
      description: data.description,
      repoPath: data.repoPath ?? linkedProject?.repoPath ?? settings.defaultRepoPath,
      workflowMode: data.workflowMode,
      isolationMode: data.isolationMode,
      assignedAgents: assigned,
      leadAgent: data.leadAgent,
      modelOverrides: data.modelOverrides,
      maxHops: data.maxHops
    });
    bus.publish({ type: 'task:updated', task });

    const intro = db.createMessage({
      taskId: task.id,
      fromAgent: 'human',
      toAgent: data.isolationMode === 'per_agent' && assigned.length > 1 ? 'all' : data.leadAgent,
      kind: 'handoff',
      content: `[新建任务 · ${data.workflowMode}${data.isolationMode === 'per_agent' ? ' · 独立分支' : ''}] ${data.title}\n${data.description}`
    });
    bus.publish({ type: 'message:created', message: intro });

    let run = null;
    if (data.autoStart) {
      try {
        run = await orchestrator.startWorkflow(task.id);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const current = db.getTask(task.id)!;
        if (current.status === 'queued') {
          const blocked = db.updateTask(task.id, { status: 'blocked', pendingApprovalReason: error })!;
          bus.publish({ type: 'task:updated', task: blocked });
        }
        return { task: db.getTask(task.id), run: null, startError: error };
      }
    }
    return { task: db.getTask(task.id), run };
  });

  app.patch('/api/tasks/:id/models', { config: { cors: false } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z.object({ modelOverrides: modelOverridesSchema.unwrap() }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '模型 ID 格式无效，只能包含字母、数字以及 . _ : / -。' });
    }
    const merged: Partial<Record<AgentId, string | null>> = { ...task.modelOverrides };
    for (const key of ['codex', 'antigravity', 'deepseek'] as AgentId[]) {
      if (Object.prototype.hasOwnProperty.call(parsed.data.modelOverrides, key)) {
        const val = parsed.data.modelOverrides[key];
        if (val) merged[key] = val;
        else delete merged[key];
      }
    }
    const updated = db.updateTask(id, { modelOverrides: merged })!;
    bus.publish({ type: 'task:updated', task: updated });
    return { task: updated };
  });

  app.get('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const messages = db.listMessages(id, 201);
    return {
      task,
      messages: messages.slice(-200),
      olderMessages: messages.length > 200,
      artifacts: db.listArtifacts(id),
      runs: db.listRuns(id),
      logs: [],
      leases: db.listLeases(id)
    };
  });

  app.get('/api/tasks/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    const query = z.object({ before: z.string().min(1).optional() }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: '消息分页参数无效。' });
    const messages = db.listMessages(id, 201, query.data.before);
    return { messages: messages.slice(-200), olderMessages: messages.length > 200 };
  });

  app.delete('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    try {
      return await orchestrator.withIdleTask(id, async (task) => {
        if (task.isolationMode === 'per_agent') {
          for (const ws of Object.values(task.agentWorkspaces)) {
            if (ws && ws.status !== 'discarded' && ws.branchName) {
              await git.discardWorktree(task.repoPath, ws.worktreePath, ws.branchName);
            }
          }
        } else {
          await git.discardWorktree(task.repoPath, task.worktreePath, task.branchName);
        }
        db.deleteTask(id);
        bus.publish({ type: 'task:deleted', taskId: id });
        return { ok: true };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Manual dispatch / @mention message from human console
  app.post('/api/tasks/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });

    const schema = z.object({
      fromAgent: z.enum(['human', 'codex', 'antigravity', 'deepseek', 'system']).default('human'),
      toAgent: z.enum(['codex', 'antigravity', 'deepseek', 'human', 'all']),
      content: z.string().min(1),
      kind: z.enum(['chat', 'handoff', 'artifact_ref', 'approval_request', 'approval_decision', 'system']).optional(),
      artifactId: z.string().optional(),
      triggerAgent: z.boolean().default(true)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if ((parsed.data.fromAgent !== 'human' || req.headers.authorization) && !busMayAct(req, id, parsed.data.fromAgent)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }

    const msg = db.createMessage({
      taskId: id,
      fromAgent: parsed.data.fromAgent as ParticipantId,
      toAgent: parsed.data.toAgent as ParticipantId,
      kind: parsed.data.kind ?? 'handoff',
      content: parsed.data.content,
      artifactId: parsed.data.artifactId ?? null
    });
    bus.publish({ type: 'message:created', message: msg });

    let wakeup: { wokenAgents: AgentId[]; skippedReason?: string } = { wokenAgents: [] };
    if (parsed.data.triggerAgent) {
      wakeup = orchestrator.handleBusMessage(id, msg.id);
    }
    return { message: msg, ...wakeup };
  });

  app.post('/api/tasks/:id/dispatch', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    const schema = z.object({
      agentId: z.enum(['codex', 'antigravity', 'deepseek']),
      instruction: z.string().min(1)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    try {
      let msg: ReturnType<WorkbenchDB['createMessage']> | undefined;
      const run = await orchestrator.dispatchAgent(id, parsed.data.agentId, parsed.data.instruction, 'manual', () => {
        msg = db.createMessage({
          taskId: id, fromAgent: 'human', toAgent: parsed.data.agentId, kind: 'handoff', content: parsed.data.instruction
        });
        bus.publish({ type: 'message:created', message: msg });
      });
      return { run, message: msg };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/runs/:id/logs', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.getRun(id)) return reply.code(404).send({ error: 'Run not found' });
    const parsed = z
      .object({
        before: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        stream: z.enum(['stdout', 'stderr', 'tool', 'assistant', 'system']).optional(),
        search: z.string().max(200).optional()
      })
      .safeParse(req.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '日志查询参数无效。' });
    return db.queryRunLogs(id, parsed.data);
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    const ok = runners.cancelRun(id);
    return { ok };
  });

  // Human-in-the-loop approval endpoint
  app.post('/api/tasks/:id/approval', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      decision: z.enum(['approve', 'reject']),
      note: z.string().default(''),
      resumeAgent: z.enum(['codex', 'antigravity', 'deepseek']).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    if (!db.getTask(id)) return reply.code(404).send({ error: 'Task not found' });
    try {
      const task = await orchestrator.resolveApproval(id, parsed.data.decision, parsed.data.note, parsed.data.resumeAgent);
      return { task };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Artifacts & REST Bus fallback (used by scripts/aiwork-bus.mjs if an agent lacks MCP)
  app.post('/api/bus/artifact', async (req, reply) => {
    const schema = z.object({
      taskId: z.string(),
      author: z.enum(['codex', 'antigravity', 'deepseek', 'human']),
      title: z.string().min(1),
      kind: z.enum(['spec', 'contract', 'review', 'test_report', 'diff_summary', 'note']),
      content: z.string().min(1),
      filePaths: z.array(z.string()).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if ((parsed.data.author !== 'human' || req.headers.authorization) && !busMayAct(req, parsed.data.taskId, parsed.data.author)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }
    if (!db.getTask(parsed.data.taskId)) return reply.code(404).send({ error: 'Task not found' });

    const artifact = db.createArtifact(parsed.data);
    bus.publish({ type: 'artifact:created', artifact });
    return { artifact };
  });

  app.post('/api/bus/status', async (req, reply) => {
    const schema = z.object({
      taskId: z.string(),
      agentId: z.enum(['codex', 'antigravity', 'deepseek', 'human']),
      status: z.enum(['in_progress', 'ready_for_merge', 'blocked', 'done']),
      note: z.string().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (!busMayAct(req, parsed.data.taskId, parsed.data.agentId)) {
      return reply.code(401).send({ error: '需要当前任务和 Agent 的总线凭据。' });
    }
    const task = db.getTask(parsed.data.taskId);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    if (task.status === 'waiting_approval' || task.status === 'halted' || task.status === 'done') {
      return reply.code(409).send({ error: '当前任务状态不能通过 Agent 总线修改。' });
    }

    const updated = db.updateTask(parsed.data.taskId, { status: parsed.data.status as TaskStatus });
    if (!updated) return reply.code(404).send({ error: 'Task not found' });
    bus.publish({ type: 'task:updated', task: updated });
    if (parsed.data.note) {
      const msg = db.createMessage({
        taskId: parsed.data.taskId,
        fromAgent: parsed.data.agentId as ParticipantId,
        toAgent: 'human',
        kind: 'system',
        content: `[状态更新 → ${parsed.data.status}] ${parsed.data.note}`
      });
      bus.publish({ type: 'message:created', message: msg });
    }
    return { task: updated };
  });

  // Git Worktree Diff, Verify Gate, Compare Judge, Merge & Discard
  const resolveWorkspaceTarget = (task: NonNullable<ReturnType<typeof db.getTask>>, requestedAgent?: AgentId) => {
    if (task.isolationMode === 'per_agent') {
      const targetAgent =
        requestedAgent ??
        (['codex', 'antigravity', 'deepseek'] as AgentId[]).find((aid) => task.agentWorkspaces[aid]?.status === 'active') ??
        (['codex', 'antigravity', 'deepseek'] as AgentId[]).find((aid) => Boolean(task.agentWorkspaces[aid]));
      const ws = targetAgent ? task.agentWorkspaces[targetAgent] : undefined;
      return {
        agentId: targetAgent ?? null,
        ws: ws ?? null,
        worktreePath: ws?.worktreePath ?? null,
        branchName: ws?.branchName ?? null,
        baseBranch: ws?.baseBranch ?? task.baseBranch
      };
    }
    return {
      agentId: null,
      ws: null,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      baseBranch: task.baseBranch
    };
  };

  app.get('/api/tasks/:id/diff', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsedQuery = z.object({ agentId: agentIdSchema.optional() }).safeParse(req.query ?? {});
    if (!parsedQuery.success) return reply.code(400).send({ error: 'agentId 参数无效。' });
    const target = resolveWorkspaceTarget(task, parsedQuery.data.agentId);
    if (task.isolationMode === 'per_agent' && !target.ws) {
      return {
        isGitRepo: await git.isGitRepo(task.repoPath),
        branchName: null,
        baseBranch: task.baseBranch,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false
      };
    }
    if (task.isolationMode === 'per_agent' && target.ws && target.ws.status !== 'active') {
      return {
        isGitRepo: true,
        branchName: target.branchName,
        baseBranch: target.baseBranch,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false,
        mergeCheck: {
          clean: target.ws.status === 'merged',
          message: target.ws.status === 'merged' ? '该 Agent 分支已合并' : '该 Agent 分支已丢弃'
        }
      };
    }
    try {
      return await git.getDiff(task.repoPath, target.worktreePath, target.branchName, target.baseBranch);
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/verify', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        command: z.string().max(1000).optional(),
        timeoutSec: z.number().int().min(5).max(600).optional(),
        agentId: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '验收参数无效。' });

    const project =
      (task.projectId ? db.getProject(task.projectId) : null) ??
      db.findProjectByRepoPath(task.repoPath);
    const command = parsed.data.command?.trim() || project?.verifyCommand?.trim() || '';
    if (!command) {
      return reply.code(400).send({ error: '请先输入验收命令，或在「管理项目」中配置默认验收命令。' });
    }

    try {
      return await orchestrator.withIdleTask(id, async (current) => {
        const target = resolveWorkspaceTarget(current, parsed.data.agentId);
        let workingDir = current.repoPath;
        if (current.isolationMode === 'per_agent') {
          if (!target.ws || target.ws.status !== 'active') {
            throw new Error('所选 Agent 当前没有活跃的独立工作树，无法执行验收。');
          }
          if (target.branchName && !(await git.isTaskWorktree(current.repoPath, target.ws.worktreePath, target.branchName))) {
            throw new Error(`${target.agentId} 工作树不可用，无法执行验收命令。`);
          }
          workingDir = target.ws.worktreePath;
        } else if (current.worktreePath && current.branchName) {
          if (!(await git.isTaskWorktree(current.repoPath, current.worktreePath, current.branchName))) {
            throw new Error('任务工作树不可用，无法执行验收命令。');
          }
          workingDir = current.worktreePath;
        } else if (!fs.existsSync(current.repoPath)) {
          throw new Error('项目目录不可用，无法执行验收命令。');
        }

        const result = await runVerificationCommand({
          command,
          workingDir,
          timeoutSec: parsed.data.timeoutSec
        });
        const label =
          result.status === 'passed' ? '通过' : result.status === 'timeout' ? '超时' : '失败';
        const sec = (result.durationMs / 1000).toFixed(1);
        const scopeTag = target.agentId ? `[${target.agentId}] ` : '';
        const reportBody = [
          target.agentId ? `分支归属: **${target.agentId}** (\`${target.branchName ?? '直接目录'}\`)` : '',
          `命令: \`${result.command}\``,
          `目录: \`${result.workingDir}\``,
          `结果: **${label}** (exit=${result.exitCode ?? 'null'}, 耗时 ${sec}s)`,
          `时间: ${result.ranAt}`,
          ``,
          `--- 输出日志 ---`,
          result.output || '(无输出)'
        ]
          .filter(Boolean)
          .join('\n');

        const artifact = db.createArtifact({
          taskId: id,
          author: 'system',
          title: `验收门禁 · ${scopeTag}${label} · ${command.slice(0, 55)}`,
          kind: 'test_report',
          content: reportBody,
          filePaths: []
        });
        bus.publish({ type: 'artifact:created', artifact });

        const verification = { ...result, artifactId: artifact.id };
        const patch: Parameters<typeof db.updateTask>[1] = { lastVerification: verification };
        if (current.isolationMode === 'per_agent' && target.agentId && target.ws) {
          patch.agentWorkspaces = {
            ...current.agentWorkspaces,
            [target.agentId]: { ...target.ws, lastVerification: verification }
          };
        }
        const updated = db.updateTask(id, patch)!;
        bus.publish({ type: 'task:updated', task: updated });

        const msg = db.createMessage({
          taskId: id,
          fromAgent: 'system',
          toAgent: 'human',
          kind: 'system',
          artifactId: artifact.id,
          content: `[验收门禁 · ${scopeTag}${label}] \`${command}\` (exit=${verification.exitCode ?? 'null'}，耗时 ${sec}s)`
        });
        bus.publish({ type: 'message:created', message: msg });

        return {
          ok: verification.status === 'passed',
          verification,
          artifact,
          task: updated
        };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/compare', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z.object({ judgeAgent: agentIdSchema.optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '裁判参数无效。' });
    try {
      const res = await orchestrator.compareBranches(id, parsed.data.judgeAgent);
      return { ok: true, ...res };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/merge', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        commitMessage: z.string().optional(),
        cleanup: z.boolean().default(true),
        agentId: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '合并参数无效。' });

    if (task.isolationMode === 'shared' && (!task.worktreePath || !task.branchName || !task.baseBranch)) {
      return reply.code(400).send({ error: '当前任务未使用 Git Worktree 分支，无需合并。' });
    }
    try {
      return await orchestrator.withIdleTask(id, async (current) => {
        if (current.status === 'waiting_approval' || current.status === 'halted') {
          throw new Error('任务仍待审批，暂不可合并。');
        }
        if (current.isolationMode === 'per_agent') {
          const target = resolveWorkspaceTarget(current, parsed.data.agentId);
          if (!target.agentId || !target.ws || target.ws.status !== 'active' || !target.branchName || !target.baseBranch) {
            throw new Error('所选 Agent 没有可合并的活跃分支。');
          }
          const res = await git.commitAndMerge(
            current.repoPath,
            target.ws.worktreePath,
            target.branchName,
            target.baseBranch,
            parsed.data.commitMessage?.trim() || `aiwork(${current.id}/${target.agentId}): ${current.title}`,
            parsed.data.cleanup
          );
          const nextWorkspaces = {
            ...current.agentWorkspaces,
            [target.agentId]: {
              ...target.ws,
              status: 'merged' as const
            }
          };
          const remainingActive = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'active');
          const updated = db.updateTask(id, {
            agentWorkspaces: nextWorkspaces,
            status: remainingActive ? current.status : 'done',
            pendingApprovalReason: null
          })!;
          bus.publish({ type: 'task:updated', task: updated });
          const msg = db.createMessage({
            taskId: id,
            fromAgent: 'system',
            toAgent: 'human',
            kind: 'system',
            content: `[${target.agentId}] ${res.message}${remainingActive ? '（其余 Agent 分支保留，可继续合并或一键丢弃）' : ''}`
          });
          bus.publish({ type: 'message:created', message: msg });
          return { ok: true, ...res, task: updated };
        }

        const { worktreePath, branchName, baseBranch } = current;
        if (!worktreePath || !branchName || !baseBranch) {
          throw new Error('任务工作树不可合并。');
        }
        const res = await git.commitAndMerge(
          current.repoPath, worktreePath, branchName, baseBranch,
          parsed.data.commitMessage?.trim() || `aiwork(${current.id}): ${current.title}`, parsed.data.cleanup
        );
        const updated = db.updateTask(id, {
          status: 'done', pendingApprovalReason: null,
          ...(res.cleanupComplete ? { worktreePath: null, branchName: null } : {})
        })!;
        bus.publish({ type: 'task:updated', task: updated });
        const msg = db.createMessage({ taskId: id, fromAgent: 'system', toAgent: 'human', kind: 'system', content: res.message });
        bus.publish({ type: 'message:created', message: msg });
        return { ok: true, ...res, task: updated };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/discard', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = db.getTask(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const parsed = z
      .object({
        agentId: agentIdSchema.optional(),
        discardOthersExcept: agentIdSchema.optional()
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '丢弃参数无效。' });
    try {
      return await orchestrator.withIdleTask(id, async (current) => {
        if (current.isolationMode === 'per_agent') {
          const nextWorkspaces = { ...current.agentWorkspaces };
          const targets: AgentId[] = parsed.data.discardOthersExcept
            ? (['codex', 'antigravity', 'deepseek'] as AgentId[]).filter(
                (aid) => aid !== parsed.data.discardOthersExcept && nextWorkspaces[aid]?.status === 'active'
              )
            : parsed.data.agentId
              ? [parsed.data.agentId]
              : (['codex', 'antigravity', 'deepseek'] as AgentId[]).filter((aid) => nextWorkspaces[aid]?.status === 'active');

          if (targets.length === 0) {
            throw new Error('没有可丢弃的活跃 Agent 分支。');
          }
          for (const aid of targets) {
            const ws = nextWorkspaces[aid];
            if (!ws || ws.status !== 'active') continue;
            await git.discardWorktree(current.repoPath, ws.worktreePath, ws.branchName);
            nextWorkspaces[aid] = { ...ws, status: 'discarded' };
          }
          const remainingActive = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'active');
          const anyMerged = Object.values(nextWorkspaces).some((ws) => ws && ws.status === 'merged');
          const nextStatus: TaskStatus = remainingActive
            ? current.status
            : anyMerged
              ? 'done'
              : 'blocked';
          const updated = db.updateTask(id, {
            agentWorkspaces: nextWorkspaces,
            status: nextStatus,
            pendingApprovalReason: null
          })!;
          bus.publish({ type: 'task:updated', task: updated });
          const msg = db.createMessage({
            taskId: id,
            fromAgent: 'system',
            toAgent: 'human',
            kind: 'system',
            content: `已丢弃独立分支：${targets.join('、')}`
          });
          bus.publish({ type: 'message:created', message: msg });
          return { ok: true, discarded: targets, task: updated };
        }

        await git.discardWorktree(current.repoPath, current.worktreePath, current.branchName);
        const updated = db.updateTask(id, { worktreePath: null, branchName: null, baseBranch: null,
          status: current.status === 'done' ? 'done' : 'blocked', pendingApprovalReason: null })!;
        bus.publish({ type: 'task:updated', task: updated });
        return { ok: true, task: updated };
      });
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Graceful server shutdown (same-origin only, no CORS)
  app.post('/api/system/shutdown', { config: { cors: false } }, async (req, reply) => {
    const body = z.object({ force: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: '关闭参数无效。' });
    const activeRuns = Math.max(orchestrator.getActiveRunCount(), runners.getTotalActiveRunCount());
    if (activeRuns > 0 && !body.data.force) {
      return reply.code(409).send({
        error: `当前仍有 ${activeRuns} 个 Agent 正在运行，确认强制终止并退出服务吗？`,
        activeRuns
      });
    }
    orchestrator.stopDispatching();
    const cancelledRuns = runners.cancelAllRuns();
    reply.header('Cache-Control', 'no-store');
    if (options.onShutdown) {
      setTimeout(() => options.onShutdown?.(), 150);
    }
    return {
      ok: true,
      cancelledRuns: cancelledRuns.length,
      message: 'AIWork 服务正在安全退出...'
    };
  });

  // Serve built web UI when available (single-port production mode)
  const webDist = path.join(repoRoot, 'apps', 'web', 'dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/mcp') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return { app, db, bus, git, runners, orchestrator };
}

// Direct startup when executed as main module
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const pidPath = path.join(repoRoot, 'data', 'aiwork.pid');
  let shuttingDown = false;
  let serverHandle: Awaited<ReturnType<typeof createServer>> | null = null;

  const shutdownGracefully = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`AIWork shutting down (${signal})...`);
    try {
      serverHandle?.orchestrator.stopDispatching();
      serverHandle?.runners.cancelAllRuns();
      await serverHandle?.app.close();
      const deadline = Date.now() + 4000;
      while (serverHandle?.orchestrator.getActiveRunCount() && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      serverHandle?.db.close();
    } catch {
      // Ignore cleanup errors during exit
    } finally {
      fs.rmSync(pidPath, { force: true });
      process.exit(0);
    }
  };

  serverHandle = await createServer({
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
    onShutdown: () => {
      void shutdownGracefully('web-ui');
    }
  });
  const port = Number(process.env.PORT ?? serverHandle.db.getSettings().port ?? 4388);
  await serverHandle.app.listen({ port, host: '127.0.0.1' });
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid), 'utf8');

  process.once('SIGINT', () => void shutdownGracefully('SIGINT'));
  process.once('SIGTERM', () => void shutdownGracefully('SIGTERM'));

  console.log(`AIWork server listening on http://127.0.0.1:${port} (PID ${process.pid})`);
  console.log(`Streamable HTTP MCP endpoint: http://127.0.0.1:${port}/mcp`);
}
