import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkbenchDB } from '../db/database.js';
import type { WorkbenchEventBus } from '../events/eventBus.js';
import type { GitWorktreeManager } from '../git/worktreeManager.js';
import { AgentRunnerManager, buildAgentPrompt } from '../adapters/agentAdapters.js';
import { AGY_DEFAULT_MODEL, splitModelArgs } from '../adapters/agentModels.js';
import { createEmptyUsage, estimateRunCost } from '../billing/pricing.js';
import type { AgentId, AgentWorkspaceRecord, MessageRecord, RunRecord, TaskRecord } from '../types.js';

export class WorkbenchOrchestrator {
  private pendingWakeups = new Map<string, string[]>(); // key = `${taskId}:${agentId}` -> messageIds
  private startingOrRunning = new Map<string, Set<AgentId>>();
  private workspaceOperations = new Set<string>();
  private preparingWorkspaces = new Map<string, Promise<TaskRecord>>();
  private busGrants = new Map<string, { taskId: string; agentId: AgentId }>();
  private acceptingRuns = true;

  constructor(
    private db: WorkbenchDB,
    private bus: WorkbenchEventBus,
    private git: GitWorktreeManager,
    public runners: AgentRunnerManager,
    private busCliPath: string
  ) {}

  private getMcpUrl(): string {
    const settings = this.db.getSettings();
    return `http://127.0.0.1:${settings.port}/mcp`;
  }

  getBusGrant(token: string) {
    return this.busGrants.get(token);
  }

  getActiveRunCount(): number {
    return [...this.startingOrRunning.values()].reduce((count, agents) => count + agents.size, 0);
  }

  stopDispatching(): void {
    this.acceptingRuns = false;
    this.pendingWakeups.clear();
  }

  async withIdleTask<T>(taskId: string, action: (task: TaskRecord) => Promise<T>): Promise<T> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.workspaceOperations.has(taskId) || this.startingOrRunning.get(taskId)?.size) {
      throw new Error('当前任务正在运行或处理工作树，请等待操作结束。');
    }
    this.workspaceOperations.add(taskId);
    try {
      const result = await action(task);
      for (const agent of ['codex', 'antigravity', 'deepseek'] as const) this.pendingWakeups.delete(`${taskId}:${agent}`);
      return result;
    } finally {
      this.workspaceOperations.delete(taskId);
    }
  }

  private checkDispatch(task: TaskRecord, agentId: AgentId, trigger: RunRecord['trigger']): void {
    if (!this.acceptingRuns) throw new Error('AIWork 正在关闭。');
    if (this.workspaceOperations.has(task.id)) throw new Error('当前任务正在处理工作树。');
    if (!this.db.getSettings().agents[agentId]?.enabled) throw new Error(`${agentId} 已停用。`);
    if (task.status === 'waiting_approval' || task.status === 'halted' ||
        (task.status === 'done' && trigger !== 'manual') || (task.status === 'blocked' && trigger === 'wakeup')) {
      throw new Error(`任务状态为 ${task.status}，当前不能派发。`);
    }
  }

  private releaseAgent(taskId: string, agentId: AgentId): void {
    const agents = this.startingOrRunning.get(taskId);
    agents?.delete(agentId);
    if (!agents?.size) this.startingOrRunning.delete(taskId);
  }

  async ensureAgentWorkspace(task: TaskRecord, agentId: AgentId): Promise<TaskRecord> {
    if (task.isolationMode !== 'per_agent') {
      return this.ensureTaskWorkspace(task);
    }
    if (!fs.statSync(task.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
      return this.blockWorkspace(task, '项目目录不可用，请恢复原目录后重新派发。');
    }
    const latest = this.db.getTask(task.id)!;
    const existing = latest.agentWorkspaces[agentId];
    if (existing && existing.status === 'active') {
      if (!fs.statSync(existing.worktreePath, { throwIfNoEntry: false })?.isDirectory() ||
          (existing.branchName && !await this.git.isTaskWorktree(latest.repoPath, existing.worktreePath, existing.branchName)) ||
          (!existing.branchName && path.relative(existing.worktreePath, latest.repoPath))) {
        return this.blockWorkspace(latest, `${agentId} 的独立工作树不可用，请恢复原工作树和分支后重新派发。`);
      }
      if (existing.branchName) return latest;
      if (!await this.git.hasCommits(latest.repoPath)) {
        return this.blockWorkspace(latest, '独立工作树模式需要已有提交的 Git 仓库，无法在原目录提供分支隔离。');
      }
    }

    const wt = await this.git.ensureWorktree(latest.repoPath, latest.id, agentId);
    if (!wt.branchName) {
      return this.blockWorkspace(latest, '独立工作树模式需要已有提交的 Git 仓库，无法在原目录提供分支隔离。');
    }
    const refreshed = this.db.getTask(latest.id)!;
    const record: AgentWorkspaceRecord = {
      agentId,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseBranch: wt.baseBranch,
      status: 'active',
      lastVerification: refreshed.agentWorkspaces[agentId]?.lastVerification ?? null
    };
    const nextWorkspaces: Partial<Record<AgentId, AgentWorkspaceRecord>> = {
      ...refreshed.agentWorkspaces,
      [agentId]: record
    };
    const updated = this.db.updateTask(latest.id, {
      baseBranch: refreshed.baseBranch ?? wt.baseBranch,
      agentWorkspaces: nextWorkspaces
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });
    if (wt.warning) {
      const msg = this.db.createMessage({
        taskId: latest.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: `[${agentId}] ${wt.warning}`
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    return updated;
  }

  async ensureTaskWorkspace(task: TaskRecord): Promise<TaskRecord> {
    if (!fs.statSync(task.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
      return this.blockWorkspace(task, '项目目录不可用，请恢复原目录后重新派发。');
    }
    if (task.worktreePath) {
      if (!fs.statSync(task.worktreePath, { throwIfNoEntry: false })?.isDirectory() ||
          (task.branchName && !await this.git.isTaskWorktree(task.repoPath, task.worktreePath, task.branchName)) ||
          (!task.branchName && path.relative(task.worktreePath, task.repoPath))) {
        return this.blockWorkspace(task, '任务工作树不可用，请恢复原工作树和分支后重新派发。');
      }
      if (task.branchName || !await this.git.hasCommits(task.repoPath)) return this.db.getTask(task.id)!;
    }

    const wt = await this.git.ensureWorktree(task.repoPath, task.id);
    const updated = this.db.updateTask(task.id, {
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseBranch: wt.baseBranch
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });
    if (wt.warning) {
      const msg = this.db.createMessage({
        taskId: task.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: wt.warning
      });
      this.bus.publish({ type: 'message:created', message: msg });
    }
    return updated;
  }

  private blockWorkspace(task: TaskRecord, reason: string): never {
    const current = this.db.getTask(task.id)!;
    if (current.status !== 'waiting_approval' && current.status !== 'halted' && current.status !== 'done') {
      const updated = this.db.updateTask(task.id, { status: 'blocked', pendingApprovalReason: reason })!;
      this.bus.publish({ type: 'task:updated', task: updated });
    }
    throw new Error(reason);
  }

  async startWorkflow(taskId: string): Promise<RunRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    const teammates = task.assignedAgents.filter((a) => a !== task.leadAgent);

    // In per_agent isolation mode with multiple agents, fan out immediately so each agent
    // builds in its own isolated Git worktree branch concurrently (parallel split or racing).
    if (task.isolationMode === 'per_agent' && task.assignedAgents.length > 1) {
      const settings = this.db.getSettings();
      const targets = task.assignedAgents.filter((aid) => settings.agents[aid]?.enabled);
      if (targets.length === 0) {
        throw new Error('所选参与 Agent 均已停用，无法启动并行任务。');
      }
      const runs = await Promise.all(
        targets.map((aid) => {
          const perAgentInstruction = [
            `当前任务启用了【按 Agent 独立工作树】模式，你运行在专属分支 \`aiwork/${task.id}/${aid}\` 的独立目录中，与队友物理隔离、互不冲突。`,
            `请按原始任务需求独立完成你负责的实现与验证（不要等待队友完成），完成后调用 \`send_message(to_agent="human")\` 汇报你的实现要点与验证结果。`,
            `如果本任务属于多人分工，可把接口契约写入共享黑板（\`post_artifact\`）供队友参考。`
          ].join('\n');
          return this.dispatchAgent(task.id, aid, perAgentInstruction, 'pipeline');
        })
      );
      return runs[0];
    }

    let instruction = task.description;
    if (task.workflowMode === 'plan_code_review' && teammates.length > 0) {
      const coder = teammates[0];
      const reviewer = teammates[1] ?? task.leadAgent;
      instruction = [
        `你担任本任务的【架构与规划负责人】（Plan → Code → Review 流水线）。`,
        `1. 先分析代码库与需求，用 \`post_artifact(kind="spec")\` 写出清晰的技术方案与改动文件清单。`,
        `2. 然后用 \`send_message(to_agent="${coder}")\` 派发具体实现指令并附上 artifact_id；请提醒 ${coder} 实现并测试后通过 \`send_message(to_agent="${reviewer}")\` 发起 Code Review。`,
        `3. 最终审查通过后调用 \`update_task_status(status="ready_for_merge")\` 通知人类合并。`
      ].join('\n');
    } else if (task.workflowMode === 'parallel_split' && teammates.length > 0) {
      instruction = [
        `你担任本任务的【并行拆分协调人】（Parallel Split 模式）。`,
        `1. 先制定接口契约并用 \`post_artifact(kind="contract")\` 发布到共享黑板。`,
        `2. 将不重叠的文件/模块分别通过 \`send_message\` 派发给队友：${teammates.join('、')}，并说明各自负责的文件路径（提醒他们调用 \`reserve_paths\` 锁文件）。`,
        `3. 你自己也可以认领其中一部分开始实现。`
      ].join('\n');
    }

    return this.dispatchAgent(task.id, task.leadAgent, instruction, 'pipeline');
  }

  async compareBranches(
    taskId: string,
    judgeAgentId?: AgentId
  ): Promise<{ run: RunRecord; judgeAgent: AgentId; candidates: AgentId[] }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.isolationMode !== 'per_agent') {
      throw new Error('仅「按 Agent 独立工作树」任务支持多分支 AI 对比评审。');
    }
    const activeWorkspaces = (['codex', 'antigravity', 'deepseek'] as AgentId[])
      .map((aid) => task.agentWorkspaces[aid])
      .filter((ws): ws is AgentWorkspaceRecord => Boolean(ws && ws.status === 'active' && ws.branchName));

    if (activeWorkspaces.length < 2) {
      throw new Error('至少需要 2 个活跃的 Agent 独立分支才能发起对比评审。');
    }

    const settings = this.db.getSettings();
    const candidates = activeWorkspaces.map((ws) => ws.agentId);
    const chosenJudge: AgentId | undefined =
      judgeAgentId ??
      (['antigravity', 'codex', 'deepseek'] as AgentId[]).find((aid) => !candidates.includes(aid) && settings.agents[aid]?.enabled) ??
      (['antigravity', 'codex', 'deepseek'] as AgentId[]).find((aid) => settings.agents[aid]?.enabled);

    if (!chosenJudge || !settings.agents[chosenJudge]?.enabled) {
      throw new Error('没有可用的裁判 Agent，请检查 Agent 启用状态。');
    }

    const sections: string[] = [];
    for (const ws of activeWorkspaces) {
      let diffSummary = '';
      try {
        const diff = await this.git.getDiff(task.repoPath, ws.worktreePath, ws.branchName, ws.baseBranch);
        const files = diff.statusLines.length > 0 ? diff.statusLines.join('\n') : '(无未提交或分支变更)';
        const cappedDiff =
          diff.diffText.length > 12_000
            ? `${diff.diffText.slice(0, 12_000)}\n... [Diff 过长已截断，共 ${diff.diffText.length} 字符] ...`
            : diff.diffText || '(无文本 Diff，可能仅含新文件或无改动)';
        const verifyLine = ws.lastVerification
          ? `${ws.lastVerification.status} (exit=${ws.lastVerification.exitCode ?? 'null'}, ${(ws.lastVerification.durationMs / 1000).toFixed(1)}s)`
          : '尚未执行一键验收';
        diffSummary = [
          `### 候选分支：${ws.agentId} (\`${ws.branchName}\` ← \`${ws.baseBranch}\`)`,
          `- 合并预检：${diff.mergeCheck ? `${diff.mergeCheck.clean ? '✅ 可干净合并' : '❌ 存在冲突'} — ${diff.mergeCheck.message}` : '未知'}`,
          `- 验收门禁：${verifyLine}`,
          `- 变更文件：\n\`\`\`\n${files}\n\`\`\``,
          `- Diff 统计：\n\`\`\`\n${diff.diffStat || '(空)'}\n\`\`\``,
          `- 代码 Diff：\n\`\`\`diff\n${cappedDiff}\n\`\`\``
        ].join('\n');
      } catch (err) {
        diffSummary = `### 候选分支：${ws.agentId} (\`${ws.branchName}\`)\n- 读取 Diff 失败：${err instanceof Error ? err.message : String(err)}`;
      }
      sections.push(diffSummary);
    }

    const judgePrompt = [
      `你担任本次多分支对比评审的【独立裁判】（新开干净只读会话，保持客观中立）。`,
      ``,
      `## 严格约束`,
      `1. **只读评审，严禁修改任何文件、严禁执行会改写代码或 Git 状态的命令**。`,
      `2. 下方已提供完整的候选 Diff、合并预检与验收门禁结果，**无需再去重复跑额外测试脚本或逐行复测**，直接基于给定材料高效评审。`,
      `3. 从「需求完整度、代码质量与可维护性、潜在 Bug/边界风险、验收与合并冲突」4 个维度横向对比，给出**明确主推分支结论**（如有亮点可简述 1~2 条可吸收点）。`,
      `4. **严控篇幅**：黑板评审报告控制在 **800 字以内**（1 张简明对比表 + 核心差异/风险 3 条 + 推荐结论）；发给 \`human\` 的消息控制在 **200 字以内**（一句话结论 + 黑板产物 ID）。`,
      `5. 评审完成后，调用 \`post_artifact(task_id="${task.id}", author="${chosenJudge}", kind="review", title="AI 分支对比评审报告 (${candidates.join(' vs ')})", content=...)\` 写入共享黑板，再调用 \`send_message(task_id="${task.id}", from_agent="${chosenJudge}", to_agent="human", content=...)\` 汇报结论。`,
      ``,
      `## 候选分支对比材料（共 ${candidates.length} 个）`,
      sections.join('\n\n')
    ].join('\n');

    const run = await this.dispatchAgent(task.id, chosenJudge, judgePrompt, 'manual', undefined, {
      ephemeralSession: true
    });
    return { run, judgeAgent: chosenJudge, candidates };
  }

  async dispatchAgent(
    taskId: string,
    agentId: AgentId,
    instruction: string,
    trigger: RunRecord['trigger'] = 'manual',
    onAccepted?: () => void,
    options?: { ephemeralSession?: boolean }
  ): Promise<RunRecord> {
    const rawTask = this.db.getTask(taskId);
    if (!rawTask) throw new Error(`Task not found: ${taskId}`);
    this.checkDispatch(rawTask, agentId, trigger);
    const active = this.startingOrRunning.get(taskId) ?? new Set<AgentId>();
    if (active.has(agentId)) {
      throw new Error(`${agentId} 正在当前任务中执行，请等待本轮结束或先停止当前运行。`);
    }
    active.add(agentId);
    this.startingOrRunning.set(taskId, active);
    try {
      if (!options?.ephemeralSession) {
        const prepKey = rawTask.isolationMode === 'per_agent' ? `${taskId}:${agentId}` : taskId;
        let preparation = this.preparingWorkspaces.get(prepKey);
        if (!preparation) {
          preparation = this.ensureAgentWorkspace(rawTask, agentId).finally(() => this.preparingWorkspaces.delete(prepKey));
          this.preparingWorkspaces.set(prepKey, preparation);
        }
        await preparation;
      } else if (!fs.statSync(rawTask.repoPath, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('项目目录不可用，无法发起对比评审。');
      }
      const task = this.db.getTask(taskId)!;
      this.checkDispatch(task, agentId, trigger);
      onAccepted?.();
      return this.startRun(task, agentId, instruction, trigger, Boolean(options?.ephemeralSession));
    } catch (err) {
      this.releaseAgent(taskId, agentId);
      throw err;
    }
  }

  private startRun(
    task: TaskRecord,
    agentId: AgentId,
    instruction: string,
    trigger: RunRecord['trigger'],
    ephemeralSession = false
  ): RunRecord {
    const taskId = task.id;
    const updatedTask = this.db.updateTask(taskId, {
      status: 'in_progress',
      pendingApprovalReason: null
    })!;
    this.bus.publish({ type: 'task:updated', task: updatedTask });

    const settings = this.db.getSettings();
    const recentMessages = this.db.listMessages(taskId, 20);
    const artifacts = this.db.listArtifacts(taskId);
    const mcpUrl = this.getMcpUrl();
    const project =
      (updatedTask.projectId ? this.db.getProject(updatedTask.projectId) : null) ??
      this.db.findProjectByRepoPath(updatedTask.repoPath);

    const agentWs = updatedTask.isolationMode === 'per_agent' ? updatedTask.agentWorkspaces[agentId] : undefined;
    const workingDir = ephemeralSession
      ? updatedTask.repoPath
      : (agentWs?.worktreePath ?? updatedTask.worktreePath ?? updatedTask.repoPath);
    const effectiveBranch = ephemeralSession ? null : (agentWs?.branchName ?? updatedTask.branchName);
    const repoGitDir = effectiveBranch ? path.join(path.resolve(updatedTask.repoPath), '.git') : null;
    const previousSessionId = ephemeralSession ? null : this.db.getLatestSessionId(taskId, agentId, workingDir);

    const fullPrompt = buildAgentPrompt({
      task: { ...updatedTask, branchName: effectiveBranch },
      agentId,
      instruction,
      recentMessages,
      artifacts,
      mcpUrl,
      busCliPath: this.busCliPath,
      verifyCommand: ephemeralSession ? null : (project?.verifyCommand ?? null),
      resumedSession: Boolean(previousSessionId)
    });

    const baseAgentCfg = settings.agents[agentId];
    const taskModelOverride = updatedTask.modelOverrides?.[agentId] ?? null;
    const effectiveAgentCfg = taskModelOverride ? { ...baseAgentCfg, model: taskModelOverride } : baseAgentCfg;
    const resolvedModel =
      effectiveAgentCfg.model ??
      splitModelArgs(effectiveAgentCfg).model ??
      (agentId === 'antigravity' ? AGY_DEFAULT_MODEL : agentId === 'deepseek' ? 'deepseek-flash' : null);

    const run = this.db.createRun({
      taskId,
      agentId,
      modelUsed: resolvedModel,
      billingMode: agentId === 'deepseek' ? 'api' : 'subscription',
      workingDir,
      trigger,
      prompt: instruction
    });
    this.bus.publish({ type: 'run:updated', run });

    // Run asynchronously so HTTP request returns immediately with runId
    const busToken = randomUUID();
    this.busGrants.set(busToken, { taskId, agentId });
    void this.executeRunAsync(
      run,
      updatedTask,
      agentId,
      effectiveAgentCfg,
      fullPrompt,
      workingDir,
      repoGitDir,
      previousSessionId,
      mcpUrl,
      settings,
      busToken,
      ephemeralSession
    ).catch((err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err);
      const failed = this.db.updateRun(run.id, { status: 'failed', errorText: reason, endedAt: new Date().toISOString() });
      if (failed) this.bus.publish({ type: 'run:updated', run: failed });
      console.error(`AIWork could not finalize run ${run.id}:`, reason);
    }).finally(() => {
      this.busGrants.delete(busToken);
      this.releaseAgent(taskId, agentId);
      this.drainWakeup(taskId, agentId);
    }).catch((err: unknown) => console.error('AIWork run cleanup failed:', err));
    return run;
  }

  private async executeRunAsync(
    run: RunRecord,
    task: TaskRecord,
    agentId: AgentId,
    agentConfig: ReturnType<WorkbenchDB['getSettings']>['agents'][AgentId],
    fullPrompt: string,
    workingDir: string,
    repoGitDir: string | null,
    previousSessionId: string | null,
    mcpUrl: string,
    settings: ReturnType<WorkbenchDB['getSettings']>,
    busToken: string,
    ephemeralSession = false
  ): Promise<void> {
    const beforeMsgCount = this.db.countMessages(task.id, agentId);

    const result = await this.runners.execute({
      runId: run.id,
      task,
      agentConfig,
      settings,
      prompt: fullPrompt,
      workingDir,
      repoGitDir,
      previousSessionId,
      mcpUrl,
      busToken,
      busCliPath: this.busCliPath,
      onLog: (stream, text) => {
        const entry = this.db.appendRunLog({
          runId: run.id,
          taskId: task.id,
          agentId,
          stream,
          text
        });
        this.bus.publish({ type: 'run:log', entry });
      },
      onSessionId: (sessionId) => {
        if (ephemeralSession) return;
        const updatedRun = this.db.updateRun(run.id, { sessionId });
        if (updatedRun) this.bus.publish({ type: 'run:updated', run: updatedRun });
      },
      onUsage: (usage, durationMs) => {
        const cost = estimateRunCost(agentId, run.modelUsed, usage);
        const updatedRun = this.db.updateRun(run.id, {
          ...usage,
          durationMs,
          costUsd: cost.costUsd,
          costCny: cost.costCny,
          billingMode: cost.billingMode
        });
        if (updatedRun) this.bus.publish({ type: 'run:updated', run: updatedRun });
      }
    }).catch((err: unknown) => ({
      exitCode: 1, summary: err instanceof Error ? err.message : String(err), sessionId: null, modelUsed: run.modelUsed,
      usage: createEmptyUsage(), durationMs: Math.max(0, Date.now() - Date.parse(run.startedAt)), timedOut: false, cancelled: false
    }));

    const finalStatus: RunRecord['status'] = result.cancelled
      ? 'cancelled'
      : result.timedOut
        ? 'timeout'
        : result.exitCode === 0
          ? 'completed'
          : 'failed';

    const finalModel = result.modelUsed ?? run.modelUsed;
    const finalCost = estimateRunCost(agentId, finalModel, result.usage);

    const finishedRun = this.db.updateRun(run.id, {
      status: finalStatus,
      modelUsed: finalModel,
      billingMode: finalCost.billingMode,
      sessionId: ephemeralSession ? null : result.sessionId,
      exitCode: result.exitCode,
      summary: result.summary.slice(0, 2000),
      errorText: finalStatus === 'failed' || finalStatus === 'timeout' ? result.summary.slice(0, 1000) : null,
      ...result.usage,
      durationMs: result.durationMs,
      costUsd: finalCost.costUsd,
      costCny: finalCost.costCny,
      endedAt: new Date().toISOString()
    })!;
    this.bus.publish({ type: 'run:updated', run: finishedRun });

    // Release advisory file leases held by this agent on exit
    const released = this.db.releasePaths(task.id, agentId);
    if (released > 0) {
      this.bus.publish({ type: 'lease:updated', taskId: task.id, leases: this.db.listLeases(task.id) });
    }

    const latestTask = this.db.getTask(task.id);
    if (!latestTask) return;

    if (finalStatus === 'failed' || finalStatus === 'timeout') {
      const nextFailures = latestTask.failureCount + 1;
      const tripped = nextFailures >= settings.maxConsecutiveFailures;
      const shouldHalt = tripped && latestTask.status === 'in_progress';
      const haltReason = `触发连续失败熔断（${nextFailures}/${settings.maxConsecutiveFailures}）：${agentId} 执行${finalStatus === 'timeout' ? '超时' : '失败'}，请检查日志后决定是否重试。`;
      const updated = this.db.updateTask(task.id, {
        failureCount: nextFailures,
        status: shouldHalt ? 'halted' : latestTask.status,
        pendingApprovalReason: shouldHalt ? haltReason : latestTask.pendingApprovalReason,
        pendingApproval: shouldHalt
          ? {
              category: 'circuit_fail',
              title: '触发连续失败熔断',
              reason: haltReason,
              requestedBy: 'system',
              options: ['重置失败计数并继续执行', '暂停任务，人工排查日志'],
              createdAt: new Date().toISOString()
            }
          : latestTask.pendingApproval
      })!;
      this.bus.publish({ type: 'task:updated', task: updated });
      const msg = this.db.createMessage({
        taskId: task.id,
        fromAgent: 'system',
        toAgent: 'human',
        kind: tripped ? 'approval_request' : 'system',
        content: `[${agentId}] 运行${finalStatus === 'timeout' ? '超时' : '失败'} (exit=${result.exitCode})：${result.summary.slice(0, 400)}`
      });
      this.bus.publish({ type: 'message:created', message: msg });
      return;
    }

    if (finalStatus === 'completed') {
      if (latestTask.failureCount > 0) {
        const resetTask = this.db.updateTask(task.id, { failureCount: 0 })!;
        this.bus.publish({ type: 'task:updated', task: resetTask });
      }
      // If the agent finished without explicitly posting a bus message, echo a brief summary to human
      const afterMsgCount = this.db.countMessages(task.id, agentId);
      if (afterMsgCount === beforeMsgCount && result.summary) {
        const msg = this.db.createMessage({
          taskId: task.id,
          fromAgent: agentId,
          toAgent: 'human',
          kind: 'chat',
          content: result.summary.slice(0, 1200)
        });
        this.bus.publish({ type: 'message:created', message: msg });
      }
    }

  }

  private drainWakeup(taskId: string, agentId: AgentId): boolean {
    const queueKey = `${taskId}:${agentId}`;
    const queued = this.pendingWakeups.get(queueKey);
    const task = this.db.getTask(taskId);
    if (!task || !queued?.length || !this.canWake(task)) return false;
    this.pendingWakeups.delete(queueKey);
    const latestMsg = this.db.getMessage(queued[queued.length - 1]);
    if (latestMsg) this.triggerWakeupForAgent(taskId, agentId, latestMsg);
    return Boolean(latestMsg);
  }

  private canWake(task: TaskRecord): boolean {
    return this.acceptingRuns && (task.status === 'queued' || task.status === 'in_progress' || task.status === 'ready_for_merge');
  }

  handleBusMessage(taskId: string, messageId: string): { wokenAgents: AgentId[]; skippedReason?: string } {
    const task = this.db.getTask(taskId);
    const msg = this.db.getMessage(messageId);
    if (!task || !msg) return { wokenAgents: [], skippedReason: '任务或消息不存在' };
    const settings = this.db.getSettings();
    const isFromHuman = msg.fromAgent === 'human';

    // Agent -> Agent automatic wakeups respect autoWakeup, isolationMode & terminal/halted states;
    // explicit Human -> Agent dispatches from the console always wake the targeted agent(s).
    if (!isFromHuman) {
      if (task.isolationMode === 'per_agent') {
        return { wokenAgents: [], skippedReason: '独立工作树模式下已关闭 Agent 间自动互相唤醒，防止并行/赛马循环互聊' };
      }
      if (!settings.autoWakeup) return { wokenAgents: [], skippedReason: '已关闭自动唤醒' };
      if (!this.canWake(task)) {
        return { wokenAgents: [], skippedReason: `任务状态为 ${task.status}，已拦截 Agent 自动唤醒` };
      }
    }
    if (task.status === 'waiting_approval' || task.status === 'halted') {
      return { wokenAgents: [], skippedReason: `任务状态为 ${task.status}，请先处理任务状态` };
    }

    const validAgents: AgentId[] = ['codex', 'antigravity', 'deepseek'];
    let targets: AgentId[] = [];

    if (msg.toAgent === 'all') {
      const pool = task.assignedAgents.length > 0 ? task.assignedAgents : validAgents;
      targets = pool.filter((a) => a !== msg.fromAgent);
    } else if (validAgents.includes(msg.toAgent as AgentId) && msg.toAgent !== msg.fromAgent) {
      targets = [msg.toAgent as AgentId];
    }

    if (targets.length === 0) return { wokenAgents: [] };

    // Only count Agent -> Agent hops toward the infinite-loop circuit breaker
    const isAgentToAgent = validAgents.includes(msg.fromAgent as AgentId);
    if (isAgentToAgent) {
      const nextHops = task.hopCount + 1;
      if (nextHops > task.maxHops) {
        const hopReason = `触发防死循环熔断：Agent 间已连续接力 ${task.hopCount}/${task.maxHops} 轮（最新：${msg.fromAgent} → ${msg.toAgent}）。请在审批栏选择「放行(+4轮)」或人工接管。`;
        const halted = this.db.updateTask(taskId, {
          status: 'waiting_approval',
          pendingApprovalReason: hopReason,
          pendingApproval: {
            category: 'circuit_hop',
            title: '触发防死循环熔断',
            reason: hopReason,
            requestedBy: 'system',
            options: ['批准继续 (+4 轮)', '停止接力并人工接管'],
            createdAt: new Date().toISOString()
          }
        })!;
        this.bus.publish({ type: 'task:updated', task: halted });
        const alertMsg = this.db.createMessage({
          taskId,
          fromAgent: 'system',
          toAgent: 'human',
          kind: 'approval_request',
          content: halted.pendingApprovalReason!
        });
        this.bus.publish({ type: 'message:created', message: alertMsg });
        return { wokenAgents: [], skippedReason: '触发防死循环熔断' };
      }
      const updated = this.db.updateTask(taskId, { hopCount: nextHops })!;
      this.bus.publish({ type: 'task:updated', task: updated });
    } else if (isFromHuman && (task.status === 'done' ||
      (task.status === 'blocked' && targets.some((target) => settings.agents[target]?.enabled)))) {
      const reactivated = this.db.updateTask(taskId, {
        status: 'in_progress',
        failureCount: 0,
        pendingApprovalReason: null
      })!;
      this.bus.publish({ type: 'task:updated', task: reactivated });
    }

    const wokenAgents: AgentId[] = [];
    for (const target of targets) {
      if (settings.agents[target]?.enabled) {
        wokenAgents.push(target);
        this.triggerWakeupForAgent(taskId, target, msg);
      }
    }
    return {
      wokenAgents,
      skippedReason: wokenAgents.length === 0 ? '目标 Agent 均已停用' : undefined
    };
  }

  private triggerWakeupForAgent(taskId: string, target: AgentId, msg: MessageRecord): void {
    const settings = this.db.getSettings();
    if (!settings.agents[target]?.enabled) return;

    const task = this.db.getTask(taskId);
    if (!task || !this.canWake(task) || (msg.fromAgent !== 'human' && !settings.autoWakeup)) return;

    if (this.startingOrRunning.get(taskId)?.has(target) || this.runners.isAgentBusyOnTask(taskId, target)) {
      const key = `${taskId}:${target}`;
      const list = this.pendingWakeups.get(key) ?? [];
      list.push(msg.id);
      this.pendingWakeups.set(key, list);
      return;
    }
    this.pendingWakeups.delete(`${taskId}:${target}`);

    const wakeInstruction = [
      `你收到了来自 **${msg.fromAgent}** 的协作消息（消息 ID: ${msg.id}${msg.artifactId ? `，关联黑板产物: ${msg.artifactId}` : ''}）：`,
      `> ${msg.content}`,
      ``,
      `请先调用 \`read_inbox(task_id="${taskId}", agent_id="${target}")\`（如需查看关联产物请调用 \`get_task_context\`），然后完成对应工作并向队友或人类汇报结果。`
    ].join('\n');

    void this.dispatchAgent(taskId, target, wakeInstruction, 'wakeup').catch((err) => {
      if (!this.db.getTask(taskId)) return;
      const errMsg = this.db.createMessage({
        taskId,
        fromAgent: 'system',
        toAgent: 'human',
        kind: 'system',
        content: `自动唤醒 ${target} 失败：${err instanceof Error ? err.message : String(err)}`
      });
      this.bus.publish({ type: 'message:created', message: errMsg });
    });
  }

  async resolveApproval(
    taskId: string,
    decision: 'approve' | 'reject',
    note: string,
    resumeAgent?: AgentId
  ): Promise<TaskRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== 'waiting_approval' && task.status !== 'halted') throw new Error('当前任务没有待处理的审批。');
    const requestedAgent = task.pendingApproval?.requestedBy;
    const defaultResume: AgentId =
      requestedAgent === 'codex' || requestedAgent === 'antigravity' || requestedAgent === 'deepseek'
        ? requestedAgent
        : task.leadAgent;
    const target = resumeAgent ?? defaultResume;
    if (decision === 'approve' && !this.db.getSettings().agents[target]?.enabled) throw new Error(`${target} 已停用。`);

    const nextMaxHops = decision === 'approve' && task.hopCount >= task.maxHops ? task.maxHops + 4 : task.maxHops;
    const updated = this.db.updateTask(taskId, {
      status: decision === 'approve' ? 'in_progress' : 'blocked',
      failureCount: 0,
      maxHops: nextMaxHops,
      pendingApprovalReason: null,
      pendingApproval: null
    })!;
    this.bus.publish({ type: 'task:updated', task: updated });

    const msg = this.db.createMessage({
      taskId,
      fromAgent: 'human',
      toAgent: decision === 'approve' ? target : 'all',
      kind: 'approval_decision',
      content: `[人类审批：${decision === 'approve' ? '同意放行' : '拒绝暂停'}] ${note || (decision === 'approve' ? '请继续执行' : '请停止并等待新指示')}`
    });
    this.bus.publish({ type: 'message:created', message: msg });

    if (decision === 'approve') {
      this.handleBusMessage(taskId, msg.id);
      for (const agent of task.assignedAgents) {
        if (agent !== target) this.drainWakeup(taskId, agent);
      }
    } else {
      for (const agent of ['codex', 'antigravity', 'deepseek'] as const) this.pendingWakeups.delete(`${taskId}:${agent}`);
    }
    return updated;
  }
}
