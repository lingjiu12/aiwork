import { useState } from 'react';
import { FolderGit2, GitBranch, Pencil, Plus, Terminal, Trash2, X } from 'lucide-react';
import type { AgentId, ProjectWithStatus, WorkflowMode } from '../types';

interface Props {
  projects: ProjectWithStatus[];
  onClose: () => void;
  onCreate: (payload: {
    name: string;
    repoPath: string;
    verifyCommand: string | null;
    defaultWorkflowMode: WorkflowMode;
    defaultLeadAgent: AgentId;
  }) => Promise<void>;
  onUpdate: (
    id: string,
    payload: {
      name: string;
      repoPath: string;
      verifyCommand: string | null;
      defaultWorkflowMode: WorkflowMode;
      defaultLeadAgent: AgentId;
    }
  ) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

const VERIFY_PRESETS = ['npm.cmd run build && npm.cmd run test', 'npm.cmd test', 'pytest', 'mvn test'];

export function ProjectsModal({ projects, onClose, onCreate, onUpdate, onDelete }: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [verifyCommand, setVerifyCommand] = useState('');
  const [defaultWorkflowMode, setDefaultWorkflowMode] = useState<WorkflowMode>('plan_code_review');
  const [defaultLeadAgent, setDefaultLeadAgent] = useState<AgentId>('antigravity');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setRepoPath('');
    setVerifyCommand('');
    setDefaultWorkflowMode('plan_code_review');
    setDefaultLeadAgent('antigravity');
    setError(null);
  };

  const startEdit = (p: ProjectWithStatus) => {
    setEditingId(p.id);
    setName(p.name);
    setRepoPath(p.repoPath);
    setVerifyCommand(p.verifyCommand ?? '');
    setDefaultWorkflowMode(p.defaultWorkflowMode);
    setDefaultLeadAgent(p.defaultLeadAgent);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !repoPath.trim()) {
      setError('请填写项目名称和本地代码仓库路径');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: name.trim(),
        repoPath: repoPath.trim(),
        verifyCommand: verifyCommand.trim() || null,
        defaultWorkflowMode,
        defaultLeadAgent
      };
      if (editingId) {
        await onUpdate(editingId, payload);
      } else {
        await onCreate(payload);
      }
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="flex w-full max-w-3xl max-h-[86vh] flex-col rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <FolderGit2 className="h-5 w-5 text-indigo-400" />
            <div>
              <h2 className="text-base font-semibold text-zinc-100">多项目仓库管理</h2>
              <p className="text-[11px] text-zinc-400">收藏常用仓库、实时查看分支状态并配置专属测试/构建命令</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid flex-1 min-h-0 grid-cols-1 md:grid-cols-5 divide-y md:divide-y-0 md:divide-x divide-zinc-800 overflow-hidden">
          {/* Left: Registered Projects */}
          <div className="md:col-span-3 overflow-y-auto p-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs text-zinc-400">
              <span className="font-semibold">已注册项目 ({projects.length})</span>
              {editingId && (
                <button onClick={resetForm} className="text-indigo-400 hover:underline">
                  + 改为新增项目
                </button>
              )}
            </div>

            {projects.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-500">
                暂无收藏项目，在右侧添加一个本地仓库即可。
              </div>
            ) : (
              projects.map((p) => (
                <div
                  key={p.id}
                  className={`rounded-xl border p-3.5 transition ${
                    editingId === p.id
                      ? 'border-indigo-500/60 bg-indigo-500/10'
                      : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-zinc-100">{p.name}</span>
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                          {p.taskCount} 任务
                        </span>
                        {!p.exists && (
                          <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-300">目录不存在</span>
                        )}
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-zinc-400" title={p.repoPath}>
                        {p.repoPath}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        onClick={() => startEdit(p)}
                        title="编辑项目配置"
                        className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => {
                          if (window.confirm(`确认移除项目「${p.name}」吗？（不会删除本地代码文件和历史任务）`)) {
                            void onDelete(p.id);
                          }
                        }}
                        title="移除项目收藏"
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-red-500/10 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[10px]">
                    {p.isGitRepo ? (
                      <>
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-300">
                          <GitBranch className="h-2.5 w-2.5" />
                          {p.currentBranch}
                        </span>
                        {p.dirtyCount > 0 ? (
                          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-300">
                            {p.dirtyCount} 处未提交
                          </span>
                        ) : (
                          <span className="rounded-full border border-zinc-700 bg-zinc-800/70 px-2 py-0.5 text-zinc-400">
                            工作区干净
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="rounded-full border border-zinc-700 bg-zinc-800/60 px-2 py-0.5 text-zinc-400">
                        非 Git 目录
                      </span>
                    )}
                    {p.verifyCommand && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-indigo-300 truncate max-w-[230px]">
                        <Terminal className="h-2.5 w-2.5 shrink-0" />
                        {p.verifyCommand}
                      </span>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Right: Add / Edit Form */}
          <form onSubmit={handleSubmit} className="md:col-span-2 overflow-y-auto p-4 space-y-3.5 bg-zinc-900/40">
            <div className="text-xs font-semibold text-zinc-200">
              {editingId ? '编辑项目配置' : '添加本地项目仓库'}
            </div>

            {error && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
                {error}
              </div>
            )}

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">项目名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：我的后端服务"
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">本地仓库绝对路径</label>
              <input
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                placeholder="例如：D:\projects\my-app"
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">项目验证命令（自动注入 Agent Prompt）</label>
              <input
                value={verifyCommand}
                onChange={(e) => setVerifyCommand(e.target.value)}
                placeholder="例如：npm.cmd test / pytest / mvn test"
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
              <div className="mt-1.5 flex flex-wrap gap-1">
                {VERIFY_PRESETS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    onClick={() => setVerifyCommand(cmd)}
                    className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 hover:border-indigo-500/40 hover:text-zinc-200"
                  >
                    {cmd}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">默认协作模式</label>
                <select
                  value={defaultWorkflowMode}
                  onChange={(e) => setDefaultWorkflowMode(e.target.value as WorkflowMode)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                >
                  <option value="plan_code_review">Plan → Code → Review</option>
                  <option value="direct">单兵直派</option>
                  <option value="parallel_split">并行分治</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">默认首棒</label>
                <select
                  value={defaultLeadAgent}
                  onChange={(e) => setDefaultLeadAgent(e.target.value as AgentId)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                >
                  <option value="antigravity">Antigravity</option>
                  <option value="codex">Codex</option>
                  <option value="deepseek">DeepSeek</option>
                </select>
              </div>
            </div>

            <div className="flex gap-2 pt-2">
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                >
                  取消编辑
                </button>
              )}
              <button
                type="submit"
                disabled={saving}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {saving ? '保存中...' : editingId ? '保存修改' : '添加项目'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
