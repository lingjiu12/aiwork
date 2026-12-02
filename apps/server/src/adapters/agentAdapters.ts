import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnCli } from './cliProcess.js';
import { AGY_DEFAULT_MODEL, DSH_PROVIDER, splitModelArgs } from './agentModels.js';
import type {
  AgentConfig,
  AgentHealth,
  AgentId,
  ArtifactRecord,
  MessageRecord,
  TaskRecord,
  UsageMetrics,
  WorkbenchSettings
} from '../types.js';
import { addUsage, createEmptyUsage, extractUsageFromEvent } from '../billing/pricing.js';


export interface AdapterExecutionInput {
  runId: string;
  task: TaskRecord;
  agentConfig: AgentConfig;
  settings: WorkbenchSettings;
  prompt: string;
  workingDir: string;
  repoGitDir: string | null;
  previousSessionId: string | null;
  mcpUrl: string;
  busToken: string;
  busCliPath: string;
  onLog: (stream: 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system', text: string) => void;
  onSessionId: (sessionId: string) => void;
  onUsage?: (usage: UsageMetrics, durationMs: number) => void;
}

export interface AdapterExecutionResult {
  exitCode: number;
  summary: string;
  sessionId: string | null;
  modelUsed: string | null;
  usage: UsageMetrics;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export function resolveBinary(configuredPath: string, agentId: AgentId): string | null {
  if (configuredPath && fs.statSync(configuredPath, { throwIfNoEntry: false })?.isFile()) {
    return path.resolve(configuredPath);
  }
  // An explicit location must not silently launch another installation.
  if (path.isAbsolute(configuredPath) || /[\\/]/.test(configuredPath)) return null;

  const pathEnv = (process.env.PATH ?? '').split(path.delimiter);
  const names = process.platform === 'win32'
    ? [configuredPath, `${configuredPath}.exe`, `${configuredPath}.cmd`, `${configuredPath}.bat`]
    : [configuredPath];
  for (const dir of pathEnv) {
    if (!dir) continue;
    for (const name of names) {
      if (!name) continue;
      const full = path.join(dir, name);
      if (fs.statSync(full, { throwIfNoEntry: false })?.isFile()) return full;
    }
  }
  const defaultCommand = { codex: 'codex', antigravity: 'agy', deepseek: 'dsh' }[agentId];
  if (configuredPath.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '') !== defaultCommand) return null;

  // Common Windows fallback locations
  const candidates: string[] = [];
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');

  if (agentId === 'antigravity') {
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'agy', 'agy.exe')
    );
  } else if (agentId === 'codex') {
    candidates.push(path.join(appData, 'npm', 'codex.cmd'));
  } else if (agentId === 'deepseek') {
    if (process.env.AIWORK_DSH_BIN) {
      candidates.push(process.env.AIWORK_DSH_BIN);
    }
    candidates.push(
      path.join(localAppData, 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(localAppData, 'deepseekharness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return null;
}

function ensureAntigravityMcpConfig(workingDir: string, mcpUrl: string, repoGitDir: string | null, busCliPath: string): void {
  const agentsDir = path.join(workingDir, '.agents');
  const configPath = path.join(agentsDir, 'mcp_config.json');
  fs.mkdirSync(agentsDir, { recursive: true });

  let config: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch {
      config = {};
    }
  }
  const existingServers = (config.mcpServers ?? {}) as Record<string, unknown>;
  config.mcpServers = {
    ...existingServers,
    'aiwork-bus': {
      command: process.execPath,
      args: [path.join(path.dirname(busCliPath), 'aiwork-mcp-stdio.mjs'), mcpUrl]
    }
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  // Keep auto-injected MCP config out of git diff via .git/info/exclude
  if (repoGitDir) {
    const excludeFile = path.join(repoGitDir, 'info', 'exclude');
    try {
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      if (!current.includes('.agents/mcp_config.json')) {
        fs.appendFileSync(excludeFile, `\n# AIWork auto-injected MCP bus config\n.agents/mcp_config.json\n`, 'utf8');
      }
    } catch {
      // Non-fatal
    }
  }
}

export function buildCodexExecArgs(params: {
  workingDir: string;
  repoGitDir: string | null;
  mcpUrl: string;
  model: string | null;
  extraArgs: string[];
  previousSessionId: string | null;
}): string[] {
  const args = [
    'exec',
    '--cd',
    params.workingDir,
    '--sandbox',
    'workspace-write'
  ];
  if (params.repoGitDir) {
    args.push('--add-dir', params.repoGitDir);
  }
  if (params.previousSessionId) {
    args.push('resume');
  }
  args.push(
    '--json',
    '--skip-git-repo-check',
    '-c',
    `mcp_servers.aiwork.url=${params.mcpUrl}`,
    '-c',
    'mcp_servers.aiwork.bearer_token_env_var=AIWORK_BUS_TOKEN',
    '-c',
    'mcp_servers.aiwork.default_tools_approval_mode=approve'
  );
  if (params.model) {
    args.push('--model', params.model);
  }
  args.push(...params.extraArgs);
  if (params.previousSessionId) {
    args.push(params.previousSessionId);
  }
  args.push('-'); // read prompt cleanly from stdin
  return args;
}

export function buildDeepSeekRunPatch(params: {
  mcpStdioPath: string;
  mcpUrl: string;
  busToken: string;
  workingDir: string;
  model: string | null;
}): unknown[] {
  const patch: unknown[] = [
    {
      insert: [
        {
          id: 'aiwork-mcp-bus',
          name: '@deepseek-ai/dsh-mcp-client',
          config: {
            transport: 'stdio',
            serverName: 'aiwork-bus',
            command: process.execPath,
            args: [params.mcpStdioPath, params.mcpUrl],
            env: {
              AIWORK_BUS_TOKEN: params.busToken,
              AIWORK_MCP_URL: params.mcpUrl
            },
            cwd: params.workingDir,
            toolCallTimeoutMs: 30_000,
            failOnStartupError: false
          }
        }
      ]
    }
  ];
  if (params.model) {
    patch.push({ id: 'agent-default-model', config: { provider: DSH_PROVIDER, model: params.model } });
  }
  return patch;
}

export interface ClassifiedStreamEvent {
  stream: 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system';
  text: string;
  assistantText?: string;
  resultStatus?: 'ok' | 'error';
  scheduleExit?: boolean;
  skipLog?: boolean;
}

export function classifyAgentJsonEvent(
  obj: Record<string, unknown>,
  rawLine: string,
  previousAssistantText: string
): ClassifiedStreamEvent {
  const eventType = String(obj.type ?? obj.event ?? '');

  if (eventType === 'result' && obj.result && typeof obj.result === 'object') {
    const r = obj.result as Record<string, unknown>;
    const failed = (typeof r.error === 'string' && r.error) || (typeof r.status === 'string' && r.status !== 'SUCCESS');
    if (failed) {
      const errText = typeof r.error === 'string' && r.error ? r.error : `Antigravity 结束状态：${r.status}`;
      return { stream: 'stderr', text: `[agy result error] ${errText}`, assistantText: errText, resultStatus: 'error', scheduleExit: true };
    }
    const resp = typeof r.response === 'string' && r.response ? r.response : '';
    return {
      stream: 'assistant',
      text: resp,
      assistantText: resp || undefined,
      resultStatus: 'ok',
      scheduleExit: true,
      skipLog: !resp
    };
  }

  if (eventType === 'final') {
    if (obj.reason && typeof obj.reason === 'object') {
      const reason = obj.reason as Record<string, unknown>;
      if (reason.kind === 'error' && reason.error && typeof reason.error === 'object') {
        const errMsg = String((reason.error as Record<string, unknown>).message ?? rawLine);
        return { stream: 'stderr', text: `[dsh error] ${errMsg}`, assistantText: errMsg, resultStatus: 'error' };
      }
    }
    if (typeof obj.text === 'string' && obj.text) {
      return {
        stream: 'assistant',
        text: obj.text,
        assistantText: obj.text,
        skipLog: obj.text === previousAssistantText
      };
    }
  }

  if (eventType === 'session') {
    const sid = String(obj.sessionId ?? obj.session_id ?? '');
    return { stream: 'system', text: sid ? `[session] ${sid}` : rawLine.slice(0, 300) };
  }

  if (eventType === 'status' && typeof obj.phase === 'string') {
    const phase = obj.phase;
    if (phase === 'turn_start') return { stream: 'stdout', text: `[turn ${String(obj.turn ?? 1)} start]` };
    if (phase === 'step_start') return { stream: 'stdout', text: `[step ${String(obj.step ?? '')}]` };
    if (phase === 'step_end') {
      const usage = obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
      const total = usage && typeof usage.totalTokens === 'number' ? ` | ${usage.totalTokens} tok` : '';
      return { stream: 'stdout', text: `[step ${String(obj.step ?? '')} done${total}]` };
    }
    if (phase === 'turn_end') return { stream: 'stdout', text: `[turn ${String(obj.turn ?? 1)} end]` };
  }

  if (eventType === 'thinking' && typeof obj.text === 'string') {
    const trimmed = obj.text.trim();
    return { stream: 'stdout', text: trimmed ? `[thinking] ${trimmed.slice(0, 1200)}` : '', skipLog: !trimmed };
  }

  if (eventType === 'tool_call') {
    const toolName = String(obj.tool ?? obj.name ?? 'tool');
    const inputText = obj.input !== undefined ? JSON.stringify(obj.input).slice(0, 500) : '';
    return { stream: 'tool', text: inputText ? `[tool_call] ${toolName} ${inputText}` : `[tool_call] ${toolName}` };
  }

  if (eventType === 'tool_result') {
    const status = String(obj.status ?? 'completed');
    const resultBody = typeof obj.result === 'string' ? obj.result : JSON.stringify(obj.result ?? '');
    return { stream: 'tool', text: `[tool_result:${status}] ${resultBody.slice(0, 600)}` };
  }

  if (eventType === 'text' && typeof obj.text === 'string') {
    return { stream: 'assistant', text: obj.text, assistantText: obj.text };
  }

  if (eventType === 'error' && typeof obj.message === 'string') {
    return { stream: 'stderr', text: obj.message, assistantText: obj.message };
  }

  if (eventType === 'turn.completed') {
    return { stream: 'stdout', text: rawLine.slice(0, 600), resultStatus: 'ok', scheduleExit: true };
  }

  if (eventType === 'turn.failed' && obj.error && typeof obj.error === 'object') {
    const errMsg = String((obj.error as Record<string, unknown>).message ?? rawLine);
    return { stream: 'stderr', text: `[turn.failed] ${errMsg}`, assistantText: errMsg, resultStatus: 'error' };
  }

  if (eventType === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update as Record<string, unknown>;
    if (su.step_type === 'agent_response' && su.state === 'ACTIVE' && typeof su.text_delta === 'string') {
      return { stream: 'stdout', text: '', skipLog: true };
    }
    if (su.step_type === 'tool') {
      const toolName = String(su.tool_name ?? 'tool');
      const state = String(su.state ?? '');
      if (state === 'ACTIVE') return { stream: 'tool', text: `[agy tool] ${toolName} ...` };
      const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(1)}s)` : '';
      return { stream: 'tool', text: `[agy tool done] ${toolName}${dur}` };
    }
  }

  if (eventType === 'item.completed' && obj.item && typeof obj.item === 'object') {
    const item = obj.item as Record<string, unknown>;
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return { stream: 'assistant', text: item.text, assistantText: item.text };
    }
    if (item.type === 'error' && typeof item.message === 'string') {
      return { stream: 'stderr', text: item.message };
    }
    if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
      return { stream: 'tool', text: `[${String(item.type)}] ${JSON.stringify(item).slice(0, 500)}` };
    }
  }

  if (typeof obj.text === 'string') {
    return { stream: 'assistant', text: obj.text, assistantText: obj.text };
  }
  if (typeof obj.content === 'string') {
    return { stream: 'assistant', text: obj.content, assistantText: obj.content };
  }
  if (typeof obj.result === 'string') {
    return { stream: 'assistant', text: obj.result, assistantText: obj.result };
  }
  if (eventType.includes('tool')) {
    return { stream: 'tool', text: rawLine.slice(0, 600) };
  }
  return { stream: 'stdout', text: rawLine.slice(0, 600) };
}

export function buildAgentPrompt(params: {
  task: TaskRecord;
  agentId: AgentId;
  instruction: string;
  recentMessages: MessageRecord[];
  artifacts: ArtifactRecord[];
  mcpUrl: string;
  busCliPath: string;
  verifyCommand?: string | null;
  resumedSession?: boolean;
}): string {
  const { task, agentId, instruction, recentMessages, artifacts, mcpUrl, busCliPath, verifyCommand, resumedSession } = params;
  const teammates = task.assignedAgents.filter((a) => a !== agentId).join(', ') || '无';
  const msgSummary = recentMessages
    .slice(resumedSession ? -4 : -8)
    .map((m) => `- [${m.fromAgent} -> ${m.toAgent}] (${m.kind}${m.artifactId ? `, art:${m.artifactId}` : ''}): ${m.content.slice(0, 300)}`)
    .join('\n');
  const artSummary = artifacts
    .slice(0, 6)
    .map((a) => `- ${a.id} | ${a.kind} | ${a.title} (by ${a.author})`)
    .join('\n');

  const perAgentRule =
    task.isolationMode === 'per_agent'
      ? `重要：本任务为【按 Agent 独立工作树】模式，你在专属分支中独立工作。完成实现与验证后只需向 \`human\` 汇报结果，**不要给其他队友发送 \`send_message\`**（避免并行/赛马任务互相干扰）。`
      : '';

  if (resumedSession) {
    return [
      `[续接会话 · 任务 ${task.id} · 角色 ${agentId}]`,
      ``,
      `## 本次新指令（优先以本轮指令为准，勿重复执行已完成的历史步骤）`,
      instruction,
      perAgentRule ? `\n${perAgentRule}` : '',
      msgSummary ? `\n## 最近协作消息\n${msgSummary}` : '',
      artSummary ? `\n## 共享黑板产物索引\n${artSummary}` : '',
      ``,
      `提示：通过已挂载的 MCP 工具（\`read_inbox\` / \`send_message\` / \`post_artifact\` 等）与队友或 \`human\` 通信。若本轮仅为简短确认或问答，直接按要求回复即可，无需额外改代码或重跑旧测试。`
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `你是 AIWork 多 Agent 编程工作台中的成员 **${agentId}**。`,
    `任务 ID: ${task.id}`,
    `任务标题: ${task.title}`,
    `协作模式: ${task.workflowMode} | 队友: ${teammates} | 分支: ${task.branchName ?? '当前目录'}`,
    ``,
    `## 本次指令`,
    instruction,
    perAgentRule ? `\n## 独立分支铁律\n${perAgentRule}` : '',
    ``,
    `## 原始任务需求`,
    task.description,
    verifyCommand ? `\n## 本项目验证命令（改完代码后请执行）\n\`${verifyCommand}\`` : '',
    msgSummary ? `\n## 最近协作消息\n${msgSummary}` : '',
    artSummary ? `\n## 共享黑板产物索引\n${artSummary}` : '',
    ``,
    `## 跨 Agent 通信规范（重要）`,
    `1. 优先直接调用已挂载的 MCP 服务 \`aiwork-bus\`（${mcpUrl}；在部分客户端中工具名带 \`mcp__aiwork-bus__\` 前缀）：`,
    `   - \`read_inbox(task_id="${task.id}", agent_id="${agentId}")\``,
    `   - \`post_artifact(task_id="${task.id}", author="${agentId}", title=..., kind=..., content=...)\``,
    `   - \`send_message(task_id="${task.id}", from_agent="${agentId}", to_agent="codex|antigravity|deepseek|human", content=...)\``,
    `   - \`reserve_paths(task_id="${task.id}", agent_id="${agentId}", paths=[...])\``,
    `   - \`update_task_status(task_id="${task.id}", agent_id="${agentId}", status="ready_for_merge|blocked", note=...)\``,
    `   - \`request_human_approval(task_id="${task.id}", agent_id="${agentId}", reason=..., category="permission|decision|budget|other", title=..., command=..., target_paths=[...], options=[...])\``,
    `2. 如果当前运行环境未启用 MCP，可直接执行命令行总线兜底：`,
    `   \`node "${busCliPath}" send --task ${task.id} --from ${agentId} --to <target> --msg "<精简消息>"\``,
    `   \`node "${busCliPath}" artifact --task ${task.id} --author ${agentId} --kind spec --title "<标题>" --content "<内容>"\``,
    `   \`node "${busCliPath}" status --task ${task.id} --agent ${agentId} --status ready_for_merge --note "<说明>"\``,
    `3. 保持发给队友的消息简短清晰，长文档或代码契约先用 post_artifact 存入黑板再引用 artifact_id。仅当本轮涉及代码修改时运行相关测试并总结改动。`
  ]
    .filter(Boolean)
    .join('\n');
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function probeTcpPort(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function detectLocalProxyUrl(): Promise<string | null> {
  if (process.env.HTTPS_PROXY) return process.env.HTTPS_PROXY;
  if (process.env.HTTP_PROXY) return process.env.HTTP_PROXY;

  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', windowsHide: true, timeout: 2000 }
      );
      const enabledMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
      if (enabledMatch && parseInt(enabledMatch[1], 16) === 1 && serverMatch) {
        const raw = serverMatch[1].trim();
        const httpEntry = raw.match(/https?=([^;]+)/i)?.[1] ?? raw.split(';')[0];
        if (httpEntry) {
          return /^[a-zA-Z]+:\/\//.test(httpEntry) ? httpEntry : `http://${httpEntry}`;
        }
      }
    } catch {
      // Ignore registry read error and fall back to port probe
    }
  }

  for (const port of [1088, 1089, 7897, 7890, 10808, 10809, 2080, 1080]) {
    if (await probeTcpPort(port)) {
      return `http://127.0.0.1:${port}`;
    }
  }
  return null;
}

export function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => child.kill());
  } else {
    child.kill('SIGTERM');
  }
}

function readCliVersion(binary: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawnCli(binary, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { killProcessTree(child); resolve('detected'); }, 6000);
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out = (out + text).slice(-2048); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { err = (err + text).slice(-2048); });
    child.once('error', () => { clearTimeout(timer); resolve('detected'); });
    child.once('close', () => {
      clearTimeout(timer);
      resolve((out || err).trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 80) || 'detected');
    });
  });
}

export class AgentRunnerManager {
  private running = new Map<string, { child: ChildProcess; agentId: AgentId; taskId: string; cancelled: boolean }>();

  getActiveRunCount(agentId: AgentId): number {
    let count = 0;
    for (const item of this.running.values()) {
      if (item.agentId === agentId) count++;
    }
    return count;
  }

  getTotalActiveRunCount(): number {
    return this.running.size;
  }

  isAgentBusyOnTask(taskId: string, agentId: AgentId): boolean {
    for (const item of this.running.values()) {
      if (item.taskId === taskId && item.agentId === agentId) return true;
    }
    return false;
  }

  cancelRun(runId: string): boolean {
    const entry = this.running.get(runId);
    if (!entry) return false;
    entry.cancelled = true;
    killProcessTree(entry.child);
    return true;
  }

  cancelAllRuns(): string[] {
    const cancelled: string[] = [];
    for (const [runId, entry] of this.running.entries()) {
      entry.cancelled = true;
      killProcessTree(entry.child);
      cancelled.push(runId);
    }
    return cancelled;
  }

  async checkHealth(settings: WorkbenchSettings): Promise<AgentHealth[]> {
    const ids: AgentId[] = ['codex', 'antigravity', 'deepseek'];
    return Promise.all(
      ids.map(async (id) => {
        const cfg = settings.agents[id];
        const resolved = resolveBinary(cfg.binaryPath, id);
        if (!resolved) {
          let hint: string | null = `未找到可执行文件：${cfg.binaryPath}`;
          if (id === 'antigravity') {
            hint = '尚未安装 agy CLI：在 PowerShell 运行 irm https://antigravity.google/cli/install.ps1 | iex 安装并登录即可自动识别。';
          }
          return {
            id,
            name: cfg.name,
            role: cfg.role,
            binaryPath: cfg.binaryPath,
            resolvedPath: null,
            available: false,
            version: null,
            hint,
            activeRuns: this.getActiveRunCount(id)
          };
        }

        const version = await readCliVersion(resolved);

        return {
          id,
          name: cfg.name,
          role: cfg.role,
          binaryPath: cfg.binaryPath,
          resolvedPath: resolved,
          available: true,
          version,
          hint: null,
          activeRuns: this.getActiveRunCount(id)
        };
      })
    );
  }

  async execute(input: AdapterExecutionInput): Promise<AdapterExecutionResult> {
    const { agentConfig, workingDir, repoGitDir, mcpUrl, prompt, previousSessionId, onLog, onSessionId, onUsage } = input;
    const startedMs = Date.now();
    const emptyUsage = createEmptyUsage();
    const resolved = resolveBinary(agentConfig.binaryPath, agentConfig.id);
    if (!resolved) {
      const msg =
        agentConfig.id === 'antigravity'
          ? '未检测到 agy CLI。请先在 PowerShell 运行 `irm https://antigravity.google/cli/install.ps1 | iex` 安装并运行一次 `agy` 登录。'
          : `未找到 ${agentConfig.name} 可执行文件 (${agentConfig.binaryPath})，请在右上角设置中检查路径。`;
      onLog('stderr', msg);
      return {
        exitCode: 127,
        summary: msg,
        sessionId: null,
        modelUsed: agentConfig.model,
        usage: emptyUsage,
        durationMs: Date.now() - startedMs,
        timedOut: false,
        cancelled: false
      };
    }

    const command = resolved;
    let args: string[] = [];
    let feedStdin = false;
    let runPatchPath: string | undefined;
    const legacy = splitModelArgs(agentConfig);
    const extraArgs = agentConfig.model ? legacy.args : agentConfig.extraArgs;
    const effectiveModel =
      agentConfig.model ??
      legacy.model ??
      (agentConfig.id === 'antigravity' ? AGY_DEFAULT_MODEL : agentConfig.id === 'deepseek' ? 'deepseek-flash' : null);

    if (agentConfig.id === 'codex') {
      args = buildCodexExecArgs({
        workingDir,
        repoGitDir,
        mcpUrl,
        model: agentConfig.model,
        extraArgs,
        previousSessionId
      });
      feedStdin = true;
    } else if (agentConfig.id === 'deepseek') {
      const scriptsDir = path.dirname(input.busCliPath);
      const dshPatchPath = path.join(scriptsDir, 'dsh-headless-patch.yml');
      const mcpStdioPath = path.join(scriptsDir, 'aiwork-mcp-stdio.mjs');
      args = ['--profile', 'headless'];
      if (fs.existsSync(dshPatchPath)) {
        args.push('--patch', dshPatchPath);
      }
      // Harness applies patches in order, including when resuming a session.
      // Mount the per-run authenticated stdio MCP bridge (and optional model override).
      const patchPath = path.join(os.tmpdir(), `aiwork-dsh-run-${randomUUID()}.yml`);
      const patch = buildDeepSeekRunPatch({
        mcpStdioPath,
        mcpUrl,
        busToken: input.busToken,
        workingDir,
        model: agentConfig.model
      });
      try {
        fs.writeFileSync(patchPath, JSON.stringify(patch), { flag: 'wx', mode: 0o600 });
      } catch {
        const msg = '无法写入 DeepSeek 本轮运行的 MCP/模型配置。';
        onLog('stderr', msg);
        return {
          exitCode: 1,
          summary: msg,
          sessionId: null,
          modelUsed: effectiveModel,
          usage: emptyUsage,
          durationMs: Date.now() - startedMs,
          timedOut: false,
          cancelled: false
        };
      }
      runPatchPath = patchPath;
      args.push('--patch', patchPath);
      args.push('--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never');
      if (previousSessionId) {
        args.push('--session-id', previousSessionId);
      }
      args.push(...extraArgs);
      args.push('-'); // read prompt cleanly from stdin
      feedStdin = true;
    } else if (agentConfig.id === 'antigravity') {
      ensureAntigravityMcpConfig(workingDir, mcpUrl, repoGitDir, input.busCliPath);
      args = [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions'
      ];
      if (agentConfig.model || !legacy.model) args.push('--model', agentConfig.model ?? AGY_DEFAULT_MODEL);
      if (repoGitDir) {
        args.push('--add-dir', repoGitDir);
      }
      if (previousSessionId) {
        args.push('--conversation', previousSessionId);
      }
      args.push(...extraArgs);
      feedStdin = false;
    }

    const detectedProxy = agentConfig.id === 'antigravity' ? await detectLocalProxyUrl() : null;
    onLog(
      'system',
      `启动 ${agentConfig.name}${agentConfig.model ? ` | 模型: ${agentConfig.model}` : ''}${previousSessionId ? ' | 续接会话' : ''} | 工作目录: ${workingDir}${detectedProxy ? ` | 自动代理: ${detectedProxy}` : ''}`
    );

    return new Promise<AdapterExecutionResult>((resolve) => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        AIWORK_TASK_ID: input.task.id,
        AIWORK_AGENT_ID: agentConfig.id,
        AIWORK_MCP_URL: mcpUrl,
        AIWORK_BUS_TOKEN: input.busToken
      };
      if (detectedProxy) {
        childEnv.HTTP_PROXY = detectedProxy;
        childEnv.HTTPS_PROXY = detectedProxy;
        childEnv.ALL_PROXY = detectedProxy;
        childEnv.http_proxy = detectedProxy;
        childEnv.https_proxy = detectedProxy;
        childEnv.all_proxy = detectedProxy;
        childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
        childEnv.no_proxy = '127.0.0.1,localhost,::1';
      }

      const child = spawnCli(command, args, {
        cwd: workingDir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      const entry = { child, agentId: agentConfig.id, taskId: input.task.id, cancelled: false };
      this.running.set(input.runId, entry);

      let capturedSessionId: string | null = previousSessionId;
      let lastAssistantText = '';
      let stdoutBuf = '';
      let stderrBuf = '';
      let timedOut = false;
      let agyResultStatus: 'none' | 'ok' | 'error' = 'none';
      let accumulatedUsage: UsageMetrics = createEmptyUsage();

      const timer = setTimeout(() => {
        timedOut = true;
        onLog('stderr', `运行超时（>${input.settings.runTimeoutSec}s），已触发熔断终止子进程。`);
        killProcessTree(child);
      }, input.settings.runTimeoutSec * 1000);

      const processLine = (line: string, isErr: boolean) => {
        if (!line.trim()) return;
        if (isErr) {
          onLog('stderr', line);
          return;
        }
        const obj = parseJsonLine(line);
        if (!obj) {
          lastAssistantText = line;
          onLog('stdout', line);
          return;
        }

        // Capture session / thread / conversation IDs across Codex / dsh / agy NDJSON formats
        const sid =
          (typeof obj.thread_id === 'string' && obj.thread_id) ||
          (typeof obj.session_id === 'string' && obj.session_id) ||
          (typeof obj.sessionId === 'string' && obj.sessionId) ||
          (typeof obj.conversation_id === 'string' && obj.conversation_id) ||
          null;
        if (sid && sid !== capturedSessionId) {
          capturedSessionId = sid;
          onSessionId(sid);
        }

        // Capture live token usage across Codex (turn.completed), DeepSeek (step_end), and Antigravity (result)
        const usageDelta = extractUsageFromEvent(obj);
        if (usageDelta) {
          accumulatedUsage = addUsage(accumulatedUsage, usageDelta);
          onUsage?.(accumulatedUsage, Date.now() - startedMs);
        }

        const classified = classifyAgentJsonEvent(obj, line, lastAssistantText);
        if (classified.resultStatus) {
          agyResultStatus = classified.resultStatus;
        }
        if (classified.assistantText !== undefined) {
          lastAssistantText = classified.assistantText;
        }
        if (!classified.skipLog) {
          onLog(classified.stream, classified.text);
        }
        if (classified.scheduleExit) {
          // agy / codex can keep a background handle open after emitting the final result; give 1.5s then clean exit
          setTimeout(() => {
            if (this.running.has(input.runId)) {
              killProcessTree(child);
            }
          }, 1500);
        }
      };

      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const l of lines) processLine(l, false);
      });

      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const l of lines) processLine(l, true);
      });

      child.stdin.on('error', (err) => onLog('stderr', `无法写入 Agent 标准输入：${err.message}`));
      child.stdin.end(feedStdin ? prompt : undefined, 'utf8');

      child.on('error', (err) => {
        clearTimeout(timer);
        this.running.delete(input.runId);
        onLog('stderr', `进程启动失败: ${err.message}`);
        resolve({
          exitCode: 1,
          summary: `启动失败: ${err.message}`,
          sessionId: capturedSessionId,
          modelUsed: effectiveModel,
          usage: accumulatedUsage,
          durationMs: Date.now() - startedMs,
          timedOut,
          cancelled: entry.cancelled
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (stdoutBuf.trim()) processLine(stdoutBuf, false);
        if (stderrBuf.trim()) processLine(stderrBuf, true);
        this.running.delete(input.runId);
        const normalizedCode =
          agyResultStatus === 'ok'
            ? 0
            : agyResultStatus === 'error'
              ? (code && code !== 0 ? code : 1)
              : (code ?? (timedOut ? 124 : 1));
        resolve({
          exitCode: normalizedCode,
          summary: lastAssistantText || (normalizedCode === 0 ? '执行完成' : `退出码 ${normalizedCode}`),
          sessionId: capturedSessionId,
          modelUsed: effectiveModel,
          usage: accumulatedUsage,
          durationMs: Date.now() - startedMs,
          timedOut,
          cancelled: entry.cancelled
        });
      });
    }).finally(() => {
      if (runPatchPath) {
        try {
          fs.unlinkSync(runPatchPath);
        } catch {
          // The per-run patch no longer affects any invocation.
        }
      }
    });
  }
}
