import { useEffect, useState } from 'react';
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

const VERIFY_PRESETS = ['npm.cmd run build; if ($LASTEXITCODE -eq 0) { npm.cmd run test }', 'npm.cmd test', 'pytest', 'mvn test'];

export function ProjectsModal({ projects, onClose, onCreate, onUpdate, onDelete }: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [verifyCommand, setVerifyCommand] = useState('');
  const [defaultWorkflowMode, setDefaultWorkflowMode] = useState<WorkflowMode>('plan_code_review');
  const [defaultLeadAgent, setDefaultLeadAgent] = useState<AgentId>('antigravity');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="aw-popover flex w-full max-w-3xl max-h-[88vh] flex-col overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <FolderGit2 className="h-4.5 w-4.5 text-[var(--accent)]" />
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">多项目仓库管理</h2>
              <p className="text-[11px] text-[var(--text-muted)]">收藏常用仓库、实时查看分支状态并配置专属验收命令</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid flex-1 min-h-0 grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-y-auto md:grid-cols-5 md:divide-x md:divide-y-0 md:overflow-hidden">
          {/* Left: Registered Projects */}
          <div className="space-y-2.5 p-4 md:col-span-3 md:overflow-y-auto">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span className="font-semibold">已注册项目 ({projects.length})</span>
              {editingId && (
                <button type="button" onClick={resetForm} className="text-[var(--info)] hover:underline">
                  + 改为新增项目
                </button>
              )}
            </div>

            {projects.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                暂无收藏项目，在右侧添加一个本地仓库即可。
              </div>
            ) : (
              projects.map((p) => (
                <div
                  key={p.id}
                  className={`rounded-xl border p-3.5 transition ${
                    editingId === p.id
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{p.name}</span>
                        <span className="rounded bg-[var(--bg-app)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          {p.taskCount} 任务
                        </span>
                        {!p.exists && (
                          <span
                            className="rounded px-1.5 py-0.5 text-[10px]"
                            style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                          >
                            目录不存在
                          </span>
                        )}
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-muted)]" title={p.repoPath}>
                        {p.repoPath}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => startEdit(p)}
                        title="编辑项目配置"
                        className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      {confirmDeleteId === p.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              void onDelete(p.id);
                            }}
                            className="aw-btn aw-btn-danger px-2 py-0.5 text-[10.5px]"
                          >
                            确认移除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="aw-btn px-1.5 py-0.5 text-[10.5px]"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(p.id)}
                          title="移除项目收藏（不会删除本地代码）"
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[10px]">
                    {p.isGitRepo ? (
                      <>
                        <span
                          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono"
                          style={{
                            borderColor: 'var(--success-border)',
                            background: 'var(--success-soft)',
                            color: 'var(--success)'
                          }}
                        >
                          <GitBranch className="h-2.5 w-2.5" />
                          {p.currentBranch}
                        </span>
                        {p.dirtyCount > 0 ? (
                          <span
                            className="rounded-full border px-2 py-0.5"
                            style={{
                              borderColor: 'var(--warning-border)',
                              background: 'var(--warning-soft)',
                              color: 'var(--warning)'
                            }}
                          >
                            {p.dirtyCount} 处未提交
                          </span>
                        ) : (
                          <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[var(--text-muted)]">
                            工作区干净
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[var(--text-muted)]">
                        非 Git 目录
                      </span>
                    )}
                    {p.verifyCommand && (
                      <span className="inline-flex max-w-[230px] items-center gap-1 truncate rounded-full border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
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
          <form onSubmit={handleSubmit} className="space-y-3.5 bg-[var(--bg-sidebar)] p-4 md:col-span-2 md:overflow-y-auto">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              {editingId ? '编辑项目配置' : '添加本地项目仓库'}
            </div>

            {error && (
              <div
                className="rounded-lg border px-3 py-2 text-[11px]"
                style={{
                  borderColor: 'var(--danger-border)',
                  background: 'var(--danger-soft)',
                  color: 'var(--danger)'
                }}
              >
                {error}
              </div>
            )}

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">项目名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：我的后端服务"
                className="aw-input w-full px-3 py-1.5 text-xs"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">本地仓库绝对路径</label>
              <input
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                placeholder="例如：D:\projects\my-app"
                className="aw-input w-full px-3 py-1.5 font-mono text-xs"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                项目验证命令（自动注入 Agent Prompt）
              </label>
              <input
                value={verifyCommand}
                onChange={(e) => setVerifyCommand(e.target.value)}
                placeholder="例如：npm.cmd test / pytest / mvn test"
                className="aw-input w-full px-3 py-1.5 font-mono text-xs"
              />
              <div className="mt-1.5 flex flex-wrap gap-1">
                {VERIFY_PRESETS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    onClick={() => setVerifyCommand(cmd)}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {cmd.length > 26 ? `${cmd.slice(0, 26)}…` : cmd}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">默认协作模式</label>
                <select
                  value={defaultWorkflowMode}
                  onChange={(e) => setDefaultWorkflowMode(e.target.value as WorkflowMode)}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                >
                  <option value="plan_code_review">Plan → Code → Review</option>
                  <option value="direct">单兵直派</option>
                  <option value="parallel_split">并行分治</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">默认首棒</label>
                <select
                  value={defaultLeadAgent}
                  onChange={(e) => setDefaultLeadAgent(e.target.value as AgentId)}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                >
                  <option value="antigravity">Antigravity</option>
                  <option value="codex">Codex</option>
                  <option value="deepseek">DeepSeek</option>
                </select>
              </div>
            </div>

            <div className="flex gap-2 pt-2">
              {editingId && (
                <button type="button" onClick={resetForm} className="aw-btn px-3 py-1.5">
                  取消编辑
                </button>
              )}
              <button type="submit" disabled={saving} className="aw-btn aw-btn-primary flex-1 px-3 py-2">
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
