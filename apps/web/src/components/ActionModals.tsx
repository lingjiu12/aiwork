import { useEffect, useState } from 'react';
import { AlertTriangle, Play, X } from 'lucide-react';
import type { AgentId } from '../types';

const AGENT_OPTIONS: { id: AgentId; label: string; dotVar: string }[] = [
  { id: 'codex', label: 'Codex CLI', dotVar: 'var(--agent-codex)' },
  { id: 'antigravity', label: 'Antigravity', dotVar: 'var(--agent-agy)' },
  { id: 'deepseek', label: 'DeepSeek', dotVar: 'var(--agent-ds)' }
];

const QUICK_PROMPTS = [
  '请查看当前任务上下文和最新消息，继续推进实现并验证。',
  '请复查当前改动并补充边界条件单元测试，最后运行项目验收命令。',
  '请阅读共享黑板中的评审意见，针对性修复问题后汇报结果。'
];

interface DirectDispatchModalProps {
  defaultAgent: AgentId;
  onClose: () => void;
  onDispatch: (agentId: AgentId, prompt: string) => Promise<void>;
}

export function DirectDispatchModal({ defaultAgent, onClose, onDispatch }: DirectDispatchModalProps) {
  const [agentId, setAgentId] = useState<AgentId>(defaultAgent);
  const [prompt, setPrompt] = useState(QUICK_PROMPTS[0]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const handleSubmit = async () => {
    if (!prompt.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onDispatch(agentId, prompt.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="aw-popover w-full max-w-lg overflow-hidden rounded-xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Play className="h-4 w-4 text-[var(--accent)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">直接派发指令</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 p-4">
          {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
          <div>
            <div className="mb-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">目标 Agent</div>
            <div className="grid grid-cols-3 gap-2">
              {AGENT_OPTIONS.map((opt) => {
                const active = agentId === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setAgentId(opt.id)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition ${
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <span className="h-2 w-2 rounded-full" style={{ background: opt.dotVar }} />
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="direct-dispatch-prompt" className="text-[11px] font-semibold text-[var(--text-secondary)]">
                派发指令（支持多行）
              </label>
              <span className="text-[10px] text-[var(--text-muted)]">Ctrl + Enter 立即派发</span>
            </div>
            <textarea
              id="direct-dispatch-prompt"
              autoFocus
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              className="aw-input w-full resize-y px-3 py-2 text-xs leading-relaxed"
              placeholder="输入需要目标 Agent 执行的具体指令..."
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((tpl, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setPrompt(tpl)}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  快捷模板 {idx + 1}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-3">
          <button type="button" onClick={onClose} disabled={submitting} className="aw-btn px-3 py-1.5">
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting || !prompt.trim()}
            className="aw-btn aw-btn-primary px-3.5 py-1.5"
          >
            <Play className="h-3.5 w-3.5" />
            {submitting ? '派发中…' : '立即派发'}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ConfirmDialogState {
  title: string;
  description: string;
  note?: { kind: 'ok' | 'warn'; text: string };
  confirmLabel: string;
  tone?: 'primary' | 'danger' | 'warning';
  onConfirm: () => void | Promise<void>;
}

export function ConfirmModal({
  dialog,
  onClose
}: {
  dialog: ConfirmDialogState;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await dialog.onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const confirmCls =
    dialog.tone === 'danger'
      ? 'aw-btn-danger border-[var(--danger-border)] bg-[var(--danger-soft)] font-semibold'
      : dialog.tone === 'warning'
        ? 'aw-btn-warning'
        : 'aw-btn-primary';

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ background: 'var(--bg-backdrop)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="aw-popover w-full max-w-md overflow-hidden rounded-xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            {dialog.tone === 'danger' || dialog.tone === 'warning' ? (
              <AlertTriangle
                className="h-4 w-4"
                style={{ color: dialog.tone === 'danger' ? 'var(--danger)' : 'var(--warning)' }}
              />
            ) : null}
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">{dialog.title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭"
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
            {dialog.description}
          </p>
          {dialog.note && (
            <div
              className="rounded-lg border px-3 py-2 text-xs leading-relaxed"
              style={
                dialog.note.kind === 'ok'
                  ? {
                      borderColor: 'var(--success-border)',
                      background: 'var(--success-soft)',
                      color: 'var(--success)'
                    }
                  : {
                      borderColor: 'var(--warning-border)',
                      background: 'var(--warning-soft)',
                      color: 'var(--warning)'
                    }
              }
            >
              {dialog.note.text}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-3">
          <button type="button" onClick={onClose} disabled={busy} className="aw-btn px-3 py-1.5">
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={busy}
            className={`aw-btn px-3.5 py-1.5 ${confirmCls}`}
          >
            {busy ? '执行中…' : dialog.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
