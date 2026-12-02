import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { WorkbenchDB } from '../db/database.js';
import type { WorkbenchEventBus } from '../events/eventBus.js';
import type { AgentId, ParticipantId, TaskStatus } from '../types.js';

const agentIdEnum = z.enum(['codex', 'antigravity', 'deepseek']);
const participantEnum = z.enum(['codex', 'antigravity', 'deepseek', 'human', 'system', 'all']);
export type BusIdentity = 'operator' | { taskId: string; agentId: AgentId };

export interface BusActions {
  onAgentMessage: (taskId: string, messageId: string) => void;
  authorize: (authorization: string | undefined, origin: string | undefined) => BusIdentity | null;
}

export function createWorkbenchMcpServer(db: WorkbenchDB, bus: WorkbenchEventBus, actions: BusActions, identity: BusIdentity): McpServer {
  const mcp = new McpServer({
    name: 'aiwork-bus',
    version: '0.1.0'
  });
  const mayAct = (taskId: string, agentId?: AgentId) => identity === 'operator' ||
    (identity.taskId === taskId && (agentId === undefined || identity.agentId === agentId));
  const denied = () => ({ isError: true, content: [{ type: 'text' as const, text: '当前总线凭据不允许访问该任务、身份或状态。' }] });

  mcp.tool(
    'get_task_context',
    '获取当前任务上下文与共享黑板产物摘要；传入 artifact_id 可读取该任务中指定产物的完整内容。',
    {
      task_id: z.string().describe('任务 ID，例如 task-a1b2c3d4'),
      artifact_id: z.string().optional().describe('可选：需要读取完整内容的共享黑板产物 ID')
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ task_id, artifact_id }) => {
      if (!mayAct(task_id)) return denied();
      const task = db.getTask(task_id);
      if (!task) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      if (artifact_id) {
        const artifact = db.getArtifact(artifact_id);
        if (!artifact || artifact.taskId !== task_id) {
          return { isError: true, content: [{ type: 'text', text: '当前任务中不存在该共享黑板产物。' }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ artifact }, null, 2) }] };
      }
      const messages = db.listMessages(task_id, 20);
      const artifacts = db.listArtifacts(task_id).map((a) => ({
        id: a.id,
        title: a.title,
        kind: a.kind,
        author: a.author,
        filePaths: a.filePaths,
        preview: a.content.slice(0, 600),
        createdAt: a.createdAt
      }));
      const leases = db.listLeases(task_id);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ task, recentMessages: messages, artifacts, activeLeases: leases }, null, 2)
          }
        ]
      };
    }
  );

  mcp.tool(
    'send_message',
    '向另一位 Agent（codex / antigravity / deepseek）、all 或 human 发送协作消息；目标 Agent 会被中控台自动唤醒处理。',
    {
      task_id: z.string().describe('任务 ID'),
      from_agent: agentIdEnum.describe('发送者身份'),
      to_agent: participantEnum.describe('接收者（codex / antigravity / deepseek / all / human）'),
      content: z.string().describe('精简、明确的协作指令或反馈（大段内容请先用 post_artifact 再引用 artifact_id）'),
      kind: z.enum(['chat', 'handoff', 'artifact_ref']).default('handoff').optional(),
      artifact_id: z.string().optional().describe('可选：关联的共享黑板产物 ID'),
      reply_to: z.string().optional().describe('可选：回复的消息 ID')
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, from_agent, to_agent, content, kind, artifact_id, reply_to }) => {
      if (!mayAct(task_id, from_agent)) return denied();
      const task = db.getTask(task_id);
      if (!task) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      const msg = db.createMessage({
        taskId: task_id,
        fromAgent: from_agent as ParticipantId,
        toAgent: to_agent as ParticipantId,
        kind: kind ?? 'handoff',
        content,
        artifactId: artifact_id ?? null,
        replyTo: reply_to ?? null
      });
      bus.publish({ type: 'message:created', message: msg });
      actions.onAgentMessage(task_id, msg.id);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, messageId: msg.id, to: to_agent, hopCount: db.getTask(task_id)?.hopCount })
          }
        ]
      };
    }
  );

  mcp.tool(
    'read_inbox',
    '读取当前 Agent 在指定任务下的未读消息并标记已读。',
    {
      task_id: z.string().describe('任务 ID'),
      agent_id: agentIdEnum.describe('当前 Agent 身份')
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      const unread = db.readInbox(task_id, agent_id as AgentId, true);
      return {
        content: [{ type: 'text', text: JSON.stringify({ unreadCount: unread.length, messages: unread }, null, 2) }]
      };
    }
  );

  mcp.tool(
    'post_artifact',
    '向共享黑板提交结构化产物（设计文档、接口契约、Review 报告、测试结果、Diff 摘要），供其他 Agent 和人类查阅。',
    {
      task_id: z.string(),
      author: agentIdEnum,
      title: z.string(),
      kind: z.enum(['spec', 'contract', 'review', 'test_report', 'diff_summary', 'note']),
      content: z.string(),
      file_paths: z.array(z.string()).optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, author, title, kind, content, file_paths }) => {
      if (!mayAct(task_id, author)) return denied();
      const artifact = db.createArtifact({
        taskId: task_id,
        author: author as ParticipantId,
        title,
        kind,
        content,
        filePaths: file_paths ?? []
      });
      bus.publish({ type: 'artifact:created', artifact });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, artifactId: artifact.id }) }]
      };
    }
  );

  mcp.tool(
    'update_task_status',
    '更新任务状态（例如改为 ready_for_merge 通知人类审查合并，或标记 blocked）。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      status: z.enum(['in_progress', 'ready_for_merge', 'blocked', 'done']),
      note: z.string().optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, status, note }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      const current = db.getTask(task_id);
      if (current?.status === 'waiting_approval' || current?.status === 'halted' || current?.status === 'done') return denied();
      const updated = db.updateTask(task_id, { status: status as TaskStatus });
      if (!updated) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      bus.publish({ type: 'task:updated', task: updated });
      if (note) {
        const msg = db.createMessage({
          taskId: task_id,
          fromAgent: agent_id,
          toAgent: 'human',
          kind: 'system',
          content: `[状态更新 → ${status}] ${note}`
        });
        bus.publish({ type: 'message:created', message: msg });
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: updated.status }) }] };
    }
  );

  mcp.tool(
    'reserve_paths',
    '申请或释放文件路径软锁，防止多 Agent 同时修改同一文件造成冲突。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      action: z.enum(['reserve', 'release']).default('reserve'),
      paths: z.array(z.string()).describe('相对路径列表，例如 ["src/auth.ts", "src/routes/"]'),
      reason: z.string().default('editing').optional(),
      ttl_seconds: z.number().int().min(60).max(7200).optional()
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, action, paths, reason, ttl_seconds }) => {
      if (!mayAct(task_id, agent_id)) return denied();
      if (action === 'release') {
        const released = db.releasePaths(task_id, agent_id as AgentId, paths);
        const leases = db.listLeases(task_id);
        bus.publish({ type: 'lease:updated', taskId: task_id, leases });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, released }) }] };
      }
      const res = db.reservePaths({
        taskId: task_id,
        agentId: agent_id as AgentId,
        paths,
        reason: reason ?? 'editing',
        ttlSeconds: ttl_seconds
      });
      const leases = db.listLeases(task_id);
      bus.publish({ type: 'lease:updated', taskId: task_id, leases });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: res.conflicts.length === 0,
              grantedCount: res.granted.length,
              conflicts: res.conflicts
            })
          }
        ]
      };
    }
  );

  mcp.tool(
    'request_human_approval',
    '当遇到需求歧义、破坏性/高危权限操作、预算确认或需要人类拍板时，暂停任务并向中控台发出结构化审批卡片。',
    {
      task_id: z.string(),
      agent_id: agentIdEnum,
      reason: z.string().describe('需要人类审批的原因及上下文说明'),
      category: z.enum(['permission', 'decision', 'budget', 'other']).optional().describe('审批类别：permission(权限/高危操作) | decision(方案拍板) | budget(预算确认) | other'),
      title: z.string().optional().describe('简短审批标题，例如「申请安装新依赖」或「确认接口鉴权方案」'),
      command: z.string().optional().describe('若涉及待执行的敏感命令，填入命令内容'),
      target_paths: z.array(z.string()).max(12).optional().describe('涉及修改或删除的关键文件/目录路径'),
      options: z.array(z.string()).max(4).optional().describe('供人类一键选择的建议选项，最多 4 个')
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ task_id, agent_id, reason, category, title, command, target_paths, options }) => {
      if (!mayAct(task_id, agent_id) || db.getTask(task_id)?.status === 'done') return denied();
      const resolvedCategory = category ?? 'decision';
      const defaultTitles: Record<typeof resolvedCategory, string> = {
        permission: '权限 / 高危操作申请',
        decision: '方案拍板 / 需求确认',
        budget: '预算与消耗确认',
        other: '人工审批请求'
      };
      const pendingApproval = {
        category: resolvedCategory,
        title: title?.trim() || defaultTitles[resolvedCategory],
        reason,
        requestedBy: agent_id,
        command: command?.trim() || null,
        targetPaths: target_paths?.filter((p) => p.trim()) ?? [],
        options: options?.filter((o) => o.trim()) ?? [],
        createdAt: new Date().toISOString()
      };
      const updated = db.updateTask(task_id, {
        status: 'waiting_approval',
        pendingApprovalReason: `[${agent_id}] ${reason}`,
        pendingApproval
      });
      if (!updated) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Task not found: ${task_id}` }) }] };
      }
      bus.publish({ type: 'task:updated', task: updated });
      const msg = db.createMessage({
        taskId: task_id,
        fromAgent: agent_id,
        toAgent: 'human',
        kind: 'approval_request',
        content: `[${pendingApproval.title}] ${reason}`
      });
      bus.publish({ type: 'message:created', message: msg });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'waiting_approval', category: resolvedCategory }) }] };
    }
  );

  return mcp;
}

export function registerMcpRoutes(app: FastifyInstance, db: WorkbenchDB, bus: WorkbenchEventBus, actions: BusActions): void {
  // Stateless Streamable HTTP MCP endpoint: each POST creates a short-lived transport so any number
  // of concurrent Codex / Antigravity / DeepSeek Harness processes can connect without session conflicts.
  app.post('/mcp', async (request, reply) => {
    const identity = actions.authorize(request.headers.authorization, request.headers.origin);
    if (!identity) return reply.code(401).send({ error: '需要 AIWork 总线凭据。' });
    const server = createWorkbenchMcpServer(db, bus, actions, identity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    reply.hijack();
    await server.connect(transport);
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  app.get('/mcp', async (_request, reply) => {
    return reply.code(200).send({
      name: 'aiwork-bus',
      protocol: 'MCP Streamable HTTP',
      endpoint: '/mcp',
      tools: [
        'get_task_context',
        'send_message',
        'read_inbox',
        'post_artifact',
        'update_task_status',
        'reserve_paths',
        'request_human_approval'
      ]
    });
  });
}
