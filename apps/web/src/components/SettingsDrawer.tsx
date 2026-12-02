import { useEffect, useState } from 'react';
import { X, Save, Copy, Check, ShieldAlert, Moon, Sun } from 'lucide-react';
import type { AgentId, WorkbenchSettings } from '../types';

interface Props {
  settings: WorkbenchSettings;
  mcpUrl: string;
  theme: 'dark' | 'light';
  onThemeChange: (next: 'dark' | 'light') => void;
  onClose: () => void;
  onSave: (next: WorkbenchSettings) => Promise<void>;
}

export function SettingsDrawer({ settings, mcpUrl, theme, onThemeChange, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<WorkbenchSettings>(() => structuredClone(settings));
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const updateAgent = (id: AgentId, field: 'binaryPath' | 'role' | 'enabled', value: string | boolean) => {
    setDraft((prev) => ({
      ...prev,
      agents: {
        ...prev.agents,
        [id]: { ...prev.agents[id], [field]: value }
      }
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const copyMcp = () => {
    void navigator.clipboard?.writeText(mcpUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-lg flex-col border-l border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">工作台与 Agent 配置</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
          {/* Theme Appearance Switcher */}
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">界面外观主题</h3>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => onThemeChange('dark')}
                className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                  theme === 'dark'
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-white/15 bg-[#0B0C0F] text-[#7C83FF]">
                  <Moon className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">Obsidian 炭黑</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">深邃低眩光暗色</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => onThemeChange('light')}
                className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                  theme === 'light'
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-slate-300 bg-[#F8F9FB] text-[#111827]">
                  <Sun className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">Swiss 冷白</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">极简清爽亮色</div>
                </div>
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5">
            <div className="text-xs font-semibold text-[var(--text-primary)]">共享 Streamable HTTP MCP 总线地址</div>
            <div className="mt-1.5 flex items-center gap-2">
              <code className="flex-1 truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]">
                {mcpUrl}
              </code>
              <button type="button" onClick={copyMcp} className="aw-btn px-2.5 py-1.5">
                {copied ? <Check className="h-3.5 w-3.5 text-[var(--success)]" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? '已复制' : '复制'}
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
              Codex、Antigravity 与 DeepSeek Harness 均自动挂载此 MCP 总线；未启用时同时提供零依赖 CLI 总线兜底。
            </p>
          </div>

          <div className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              全局默认与防死循环熔断
            </h3>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">默认代码仓库路径</label>
              <input
                value={draft.defaultRepoPath}
                onChange={(e) => setDraft({ ...draft, defaultRepoPath: e.target.value })}
                className="aw-input w-full px-3 py-1.5 font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">最大互聊轮数</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={draft.maxAgentHops}
                  onChange={(e) => setDraft({ ...draft, maxAgentHops: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">连续失败熔断</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.maxConsecutiveFailures}
                  onChange={(e) => setDraft({ ...draft, maxConsecutiveFailures: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">单次超时 (秒)</label>
                <input
                  type="number"
                  min={30}
                  max={3600}
                  value={draft.runTimeoutSec}
                  onChange={(e) => setDraft({ ...draft, runTimeoutSec: Number(e.target.value) })}
                  className="aw-input w-full px-2.5 py-1.5 text-xs"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={draft.autoWakeup}
                onChange={(e) => setDraft({ ...draft, autoWakeup: e.target.checked })}
                className="accent-[var(--accent)]"
              />
              启用「推拉自动唤醒」：共享工作树模式下 Agent A 给 Agent B 发消息后自动唤醒 B
            </label>
          </div>

          <div className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Agent 可执行路径配置
            </h3>
            {(['codex', 'antigravity', 'deepseek'] as AgentId[]).map((id) => {
              const a = draft.agents[id];
              return (
                <div
                  key={id}
                  className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3.5"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: a.color }} />
                      <span className="text-xs font-semibold text-[var(--text-primary)]">{a.name}</span>
                    </div>
                    <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={a.enabled}
                        onChange={(e) => updateAgent(id, 'enabled', e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      启用
                    </label>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">CLI 路径</label>
                    <input
                      value={a.binaryPath}
                      onChange={(e) => updateAgent(id, 'binaryPath', e.target.value)}
                      className="aw-input w-full px-2.5 py-1.5 font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">角色分工说明</label>
                    <input
                      value={a.role}
                      onChange={(e) => updateAgent(id, 'role', e.target.value)}
                      className="aw-input w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div
            className="flex gap-2 rounded-xl border p-3 text-[11px]"
            style={{
              borderColor: 'var(--warning-border)',
              background: 'var(--warning-soft)',
              color: 'var(--warning)'
            }}
          >
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="text-[var(--text-primary)]">
              如果尚未安装 Antigravity CLI (<code className="font-mono">agy</code>)，请在 PowerShell 运行：
              <div className="mt-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-1 font-mono text-[var(--text-primary)] select-all">
                irm https://antigravity.google/cli/install.ps1 | iex
              </div>
              安装后运行一次 <code className="font-mono">agy</code> 登录，刷新健康状态即可立即可用。
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-5 py-3">
          <button type="button" onClick={onClose} className="aw-btn px-3.5 py-1.5">
            关闭
          </button>
          <button type="button" onClick={handleSave} disabled={saving} className="aw-btn aw-btn-primary px-4 py-1.5">
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
