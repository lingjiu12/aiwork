import { useState } from 'react';
import { X, Rocket, GitBranch, FolderGit2, SlidersHorizontal, Terminal } from 'lucide-react';
import type {
  AgentId,
  AgentRuntimeInfo,
  IsolationMode,
  ProjectWithStatus,
  TaskModelOverrides,
  WorkbenchSettings,
  WorkflowMode
} from '../types';

interface Props {
  projects: ProjectWithStatus[];
  activeProjectId: string | null;
  settings: WorkbenchSettings;
  agentRuntime: Record<AgentId, AgentRuntimeInfo> | null;
  onClose: () => void;
  onCreate: (payload: {
    projectId: string | null;
    title: string;
    description: string;
    repoPath: string;
    workflowMode: WorkflowMode;
    isolationMode: IsolationMode;
    assignedAgents: AgentId[];
    leadAgent: AgentId;
    modelOverrides: TaskModelOverrides;
    maxHops: number;
    autoStart: boolean;
  }) => Promise<void>;
}

const AGENTS: { id: AgentId; label: string; desc: string }[] = [
  { id: 'codex', label: 'Codex CLI', desc: '编码 / 单测主力' },
  { id: 'antigravity', label: 'Antigravity (agy)', desc: '架构 / 拆解 / 审查' },
  { id: 'deepseek', label: 'DeepSeek Harness', desc: '并行开发 / 重构' }
];

const MODES: { id: WorkflowMode; label: string; desc: string }[] = [
  { id: 'direct', label: '单兵直派', desc: '指定 1 个主力 Agent 在独立分支完成' },
  { id: 'plan_code_review', label: 'Plan → Code → Review', desc: '先写方案契约，再自动交接编码与审查' },
  { id: 'parallel_split', label: '并行分治', desc: '拆分子模块并通过共享黑板对齐接口' }
];

export function NewTaskModal({ projects, activeProjectId, settings, agentRuntime, onClose, onCreate }: Props) {
  const initialProject =
    projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;

  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProject?.id ?? ':custom');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [repoPath, setRepoPath] = useState(initialProject?.repoPath ?? settings.defaultRepoPath);
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>(
    initialProject?.defaultWorkflowMode ?? 'plan_code_review'
  );
  const [isolationMode, setIsolationMode] = useState<IsolationMode>(
    initialProject?.defaultWorkflowMode === 'parallel_split' ? 'per_agent' : 'shared'
  );
  const [assignedAgents, setAssignedAgents] = useState<AgentId[]>(['antigravity', 'codex', 'deepseek']);
  const [leadAgent, setLeadAgent] = useState<AgentId>(initialProject?.defaultLeadAgent ?? 'antigravity');
  const [modelOverrides, setModelOverrides] = useState<TaskModelOverrides>({});
  const [showModelOverrides, setShowModelOverrides] = useState(false);
  const [maxHops, setMaxHops] = useState(settings.maxAgentHops);
  const [autoStart, setAutoStart] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeProject = projects.find((p) => p.id === selectedProjectId) ?? null;

  const handleSelectProject = (value: string) => {
    setSelectedProjectId(value);
    const proj = projects.find((p) => p.id === value);
    if (proj) {
      setRepoPath(proj.repoPath);
      setWorkflowMode(proj.defaultWorkflowMode);
      setLeadAgent(proj.defaultLeadAgent);
      if (!assignedAgents.includes(proj.defaultLeadAgent)) {
        setAssignedAgents((prev) => [proj.defaultLeadAgent, ...prev]);
      }
    }
  };

  const toggleAgent = (id: AgentId) => {
    setAssignedAgents((prev) => {
      if (prev.includes(id)) {
        if (prev.length === 1) return prev;
        const next = prev.filter((x) => x !== id);
        if (leadAgent === id) setLeadAgent(next[0]);
        return next;
      }
      return [...prev, id];
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) {
      setError('请填写任务标题和具体需求说明');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const cleanedOverrides: TaskModelOverrides = {};
      for (const id of assignedAgents) {
        const v = modelOverrides[id]?.trim();
        if (v) cleanedOverrides[id] = v;
      }
      await onCreate({
        projectId: activeProject?.id ?? null,
        title: title.trim(),
        description: description.trim(),
        repoPath: repoPath.trim() || settings.defaultRepoPath,
        workflowMode,
        isolationMode,
        assignedAgents,
        leadAgent,
        modelOverrides: cleanedOverrides,
        maxHops,
        autoStart
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Rocket className="h-5 w-5 text-indigo-400" />
            <h2 className="text-base font-semibold text-zinc-100">派发新编程任务</h2>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-6 max-h-[82vh] overflow-y-auto">
          {error && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          {/* Project Selector */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                <FolderGit2 className="h-3.5 w-3.5 text-indigo-400" />
                选择项目仓库
              </label>
              {activeProject?.isGitRepo && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                  <GitBranch className="h-2.5 w-2.5" />
                  {activeProject.currentBranch}
                  {activeProject.dirtyCount > 0 ? ` · ${activeProject.dirtyCount} 未提交` : ''}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <select
                value={selectedProjectId}
                onChange={(e) => handleSelectProject(e.target.value)}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.repoPath})
                  </option>
                ))}
                <option value=":custom">自定义目录路径…</option>
              </select>

              <input
                value={repoPath}
                onChange={(e) => {
                  setRepoPath(e.target.value);
                  setSelectedProjectId(':custom');
                }}
                placeholder="输入本地 Git 仓库路径"
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            {activeProject?.verifyCommand && (
              <div className="flex items-center gap-1.5 text-[11px] text-indigo-300">
                <Terminal className="h-3 w-3 shrink-0" />
                <span>自动注入项目验证命令：</span>
                <code className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono">{activeProject.verifyCommand}</code>
              </div>
            )}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">任务标题</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：为登录模块新增 JWT 刷新接口并补齐单元测试"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">需求描述 / 验收标准</label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="描述目标文件、预期行为、需要通过的测试命令等..."
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">协作模式</label>
            <div className="grid grid-cols-3 gap-2">
              {MODES.map((m) => (
                <button
                  type="button"
                  key={m.id}
                  onClick={() => {
                    setWorkflowMode(m.id);
                    if (m.id === 'parallel_split') setIsolationMode('per_agent');
                  }}
                  className={`rounded-xl border p-3 text-left transition ${
                    workflowMode === m.id
                      ? 'border-indigo-500 bg-indigo-500/15 text-zinc-100'
                      : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="text-xs font-semibold">{m.label}</div>
                  <div className="mt-1 text-[11px] leading-relaxed text-zinc-400">{m.desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Worktree Isolation Mode */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300">工作树隔离方式</label>
              <span className="text-[10px] text-zinc-500">任务创建后不可切换</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setIsolationMode('shared')}
                className={`rounded-xl border p-3 text-left transition ${
                  isolationMode === 'shared'
                    ? 'border-indigo-500 bg-indigo-500/15 text-zinc-100'
                    : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="text-xs font-semibold">共享工作树（接力协作）</div>
                <div className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                  所有 Agent 共享同一任务分支，适合 Plan → Code → Review 接力。
                </div>
              </button>
              <button
                type="button"
                onClick={() => setIsolationMode('per_agent')}
                className={`rounded-xl border p-3 text-left transition ${
                  isolationMode === 'per_agent'
                    ? 'border-emerald-500 bg-emerald-500/15 text-zinc-100'
                    : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="text-xs font-semibold">按 Agent 独立工作树（并行 / 赛马）</div>
                <div className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                  每位 Agent 独占一条独立分支，物理防冲突，支持 AI 对比评审与分步合并。
                </div>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-zinc-300">参与 Agent（可多选）</label>
              <div className="space-y-1.5">
                {AGENTS.map((a) => {
                  const active = assignedAgents.includes(a.id);
                  return (
                    <button
                      type="button"
                      key={a.id}
                      onClick={() => toggleAgent(a.id)}
                      className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition ${
                        active
                          ? 'border-emerald-500/50 bg-emerald-500/10 text-zinc-100'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-500 hover:border-zinc-700'
                      }`}
                    >
                      <span className="font-medium">{a.label}</span>
                      <span className="text-[11px] text-zinc-400">{a.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  {isolationMode === 'per_agent' && assignedAgents.length > 1
                    ? '默认主责 Agent（并行模式会同时启动全部已选）'
                    : '首棒负责 Agent（Lead）'}
                </label>
                <select
                  value={leadAgent}
                  onChange={(e) => setLeadAgent(e.target.value as AgentId)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
                >
                  {assignedAgents.map((id) => (
                    <option key={id} value={id}>
                      {AGENTS.find((a) => a.id === id)?.label ?? id}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1.5 flex items-center justify-between text-xs font-medium text-zinc-300">
                  <span>防死循环熔断上限（互聊接力轮数）</span>
                  <span className="font-mono text-indigo-400">{maxHops} 轮</span>
                </label>
                <input
                  type="range"
                  min={2}
                  max={16}
                  value={maxHops}
                  onChange={(e) => setMaxHops(Number(e.target.value))}
                  className="w-full accent-indigo-500"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoStart}
                  onChange={(e) => setAutoStart(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-950 accent-indigo-500"
                />
                {isolationMode === 'per_agent' && assignedAgents.length > 1
                  ? '创建后立即并行启动全部已选 Agent'
                  : '创建后立即启动首棒 Agent'}
              </label>
            </div>
          </div>

          {/* Task-level Per-Agent Model Overrides */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3">
            <button
              type="button"
              onClick={() => setShowModelOverrides((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-medium text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5 text-indigo-400" />
                任务级角色模型覆盖（可选，不影响全局默认）
              </span>
              <span className="text-[11px] text-zinc-500">
                {Object.values(modelOverrides).filter(Boolean).length > 0
                  ? `已覆盖 ${Object.values(modelOverrides).filter(Boolean).length} 个角色`
                  : showModelOverrides
                    ? '收起'
                    : '展开配置'}
              </span>
            </button>

            {showModelOverrides && (
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2.5 border-t border-zinc-800 pt-3">
                {assignedAgents.map((id) => {
                  const globalModel = settings.agents[id].model ?? agentRuntime?.[id]?.defaultModel ?? '配置默认';
                  const options = agentRuntime?.[id]?.models ?? [];
                  return (
                    <div key={id}>
                      <label className="mb-1 block text-[11px] font-medium text-zinc-300">
                        {AGENTS.find((a) => a.id === id)?.label ?? id}
                      </label>
                      <select
                        value={modelOverrides[id] ?? ''}
                        onChange={(e) =>
                          setModelOverrides((prev) => ({
                            ...prev,
                            [id]: e.target.value || null
                          }))
                        }
                        className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-100 focus:border-indigo-500 focus:outline-none"
                      >
                        <option value="">跟随全局 ({globalModel})</option>
                        {options.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label === m.id ? m.id : `${m.label} · ${m.id}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-zinc-800">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {submitting ? '正在创建...' : '创建并派发'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
