import { useState } from 'react';
import { X, Save, Copy, Check, ShieldAlert } from 'lucide-react';
import type { AgentId, WorkbenchSettings } from '../types';

interface Props {
  settings: WorkbenchSettings;
  mcpUrl: string;
  onClose: () => void;
  onSave: (next: WorkbenchSettings) => Promise<void>;
}

export function SettingsDrawer({ settings, mcpUrl, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<WorkbenchSettings>(() => structuredClone(settings));
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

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
    try {
      await onSave(draft);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const copyMcp = () => {
    navigator.clipboard.writeText(mcpUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-lg flex-col border-l border-zinc-800 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-zinc-100">工作台与 Agent 配置</h2>
          <button onClick={onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-3.5">
            <div className="text-xs font-semibold text-indigo-300">共享 Streamable HTTP MCP 总线地址</div>
            <div className="mt-1.5 flex items-center gap-2">
              <code className="flex-1 rounded bg-zinc-950/80 px-2.5 py-1.5 font-mono text-xs text-zinc-200">{mcpUrl}</code>
              <button
                onClick={copyMcp}
                className="flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/20 px-2.5 py-1.5 text-xs text-indigo-200 hover:bg-indigo-500/30"
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? '已复制' : '复制'}
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-zinc-400">
              Codex 与 Antigravity 会自动注入此 MCP 地址；若某个 Agent 未启用 MCP，系统同时内置了零依赖命令行总线兜底。
            </p>
          </div>

          <div className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">全局默认与防死循环熔断</h3>
            <div>
              <label className="mb-1 block text-xs text-zinc-300">默认代码仓库路径</label>
              <input
                value={draft.defaultRepoPath}
                onChange={(e) => setDraft({ ...draft, defaultRepoPath: e.target.value })}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">最大互聊轮数</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={draft.maxAgentHops}
                  onChange={(e) => setDraft({ ...draft, maxAgentHops: Number(e.target.value) })}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">连续失败熔断</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.maxConsecutiveFailures}
                  onChange={(e) => setDraft({ ...draft, maxConsecutiveFailures: Number(e.target.value) })}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">单次超时 (秒)</label>
                <input
                  type="number"
                  min={30}
                  max={3600}
                  value={draft.runTimeoutSec}
                  onChange={(e) => setDraft({ ...draft, runTimeoutSec: Number(e.target.value) })}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.autoWakeup}
                onChange={(e) => setDraft({ ...draft, autoWakeup: e.target.checked })}
                className="accent-indigo-500"
              />
              启用「推拉自动唤醒」：Agent A 给 Agent B 发消息后自动唤醒 B 处理
            </label>
          </div>

          <div className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Agent 可执行路径配置</h3>
            {(['codex', 'antigravity', 'deepseek'] as AgentId[]).map((id) => {
              const a = draft.agents[id];
              return (
                <div key={id} className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: a.color }} />
                      <span className="text-xs font-semibold text-zinc-100">{a.name}</span>
                    </div>
                    <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                      <input
                        type="checkbox"
                        checked={a.enabled}
                        onChange={(e) => updateAgent(id, 'enabled', e.target.checked)}
                        className="accent-indigo-500"
                      />
                      启用
                    </label>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">CLI 路径</label>
                    <input
                      value={a.binaryPath}
                      onChange={(e) => updateAgent(id, 'binaryPath', e.target.value)}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-[11px] text-zinc-200"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">角色分工说明</label>
                    <input
                      value={a.role}
                      onChange={(e) => updateAgent(id, 'role', e.target.value)}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200"
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] text-amber-200 flex gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-400" />
            <div>
              如果尚未安装 Antigravity CLI (<code>agy</code>)，请在 PowerShell 运行：
              <div className="mt-1 font-mono bg-black/40 rounded px-2 py-1 select-all">
                irm https://antigravity.google/cli/install.ps1 | iex
              </div>
              安装后运行一次 <code>agy</code> 登录，刷新健康状态即可立即可用。
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
          <button
            onClick={onClose}
            className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            关闭
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
