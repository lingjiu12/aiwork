import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  FileText,
  GitBranch,
  Repeat,
  ShieldAlert,
  Terminal,
  XCircle
} from 'lucide-react';
import type { AgentId, ApprovalCategory, ParticipantId, TaskRecord } from '../types';

const CATEGORY_META: Record<
  ApprovalCategory,
  {
    label: string;
    tone: 'danger' | 'info' | 'warning';
    icon: typeof ShieldAlert;
  }
> = {
  permission: { label: '权限 / 高危操作', tone: 'danger', icon: ShieldAlert },
  decision: { label: '方案拍板', tone: 'info', icon: GitBranch },
  circuit_hop: { label: '防死循环熔断', tone: 'warning', icon: Repeat },
  circuit_fail: { label: '连续失败熔断', tone: 'danger', icon: AlertTriangle },
  budget: { label: '预算与消耗确认', tone: 'info', icon: Coins },
  other: { label: '人工审批', tone: 'warning', icon: AlertTriangle }
};

const TONE_VARS = {
  danger: { fg: 'var(--danger)', soft: 'var(--danger-soft)', border: 'var(--danger-border)' },
  warning: { fg: 'var(--warning)', soft: 'var(--warning-soft)', border: 'var(--warning-border)' },
  info: { fg: 'var(--info)', soft: 'var(--info-soft)', border: 'var(--info-border)' }
} as const;

const AGENT_LABELS: Record<ParticipantId, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  deepseek: 'DeepSeek',
  human: '我 (中控)',
  system: '系统护栏',
  all: '全体 Agent'
};

interface Props {
  task: TaskRecord;
  busy?: boolean;
  onResolve: (decision: 'approve' | 'reject', note: string, resumeAgent: AgentId) => Promise<void>;
}

export function ApprovalCard({ task, busy = false, onResolve }: Props) {
  const info = task.pendingApproval;
  const category: ApprovalCategory =
    info?.category ?? (task.status === 'halted' ? 'circuit_fail' : 'other');
  const meta = CATEGORY_META[category];
  const tone = TONE_VARS[meta.tone];
  const Icon = meta.icon;

  const requestedAgent = info?.requestedBy;
  const defaultResume: AgentId =
    requestedAgent === 'codex' || requestedAgent === 'antigravity' || requestedAgent === 'deepseek'
      ? requestedAgent
      : task.leadAgent;

  const [note, setNote] = useState('');
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [resumeAgent, setResumeAgent] = useState<AgentId>(defaultResume);

  useEffect(() => {
    setNote('');
    setSelectedOption(null);
    setResumeAgent(defaultResume);
  }, [task.id, task.pendingApprovalReason, defaultResume]);

  const title = info?.title || (task.status === 'halted' ? '任务已触发熔断暂停' : '需要你介入审批');
  const reason = info?.reason || task.pendingApprovalReason || '任务已暂停，请确认是否继续执行。';
  const requesterLabel = AGENT_LABELS[info?.requestedBy ?? 'system'] ?? '系统';
  const willExtendHops = task.hopCount >= task.maxHops;

  const handleOptionClick = (opt: string) => {
    setSelectedOption((prev) => {
      const next = prev === opt ? null : opt;
      setNote(next ? `采用选项：${next}` : '');
      return next;
    });
  };

  return (
    <div
      className="overflow-hidden rounded-xl border bg-[var(--bg-surface)] shadow-xs"
      style={{ borderColor: tone.border }}
    >
      {/* Card Header */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
        style={{ background: tone.soft, borderColor: tone.border }}
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
            style={{ borderColor: tone.border, background: 'var(--bg-surface)', color: tone.fg }}
          >
            <Icon className="h-3 w-3" />
            {meta.label}
          </span>
          <span className="text-xs font-semibold text-[var(--text-primary)]">{title}</span>
          <span className="rounded bg-[var(--bg-surface)]/80 px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
            发起方：{requesterLabel}
          </span>
        </div>
        {info?.createdAt && (
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
            {new Date(info.createdAt).toLocaleTimeString()}
          </span>
        )}
      </div>

      {/* Card Body */}
      <div className="space-y-3 p-3.5">
        <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">{reason}</p>

        {info?.command && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5">
            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              <Terminal className="h-3 w-3" style={{ color: tone.fg }} />
              待执行命令
            </div>
            <code className="block overflow-x-auto font-mono text-[11.5px] text-[var(--text-primary)]">{info.command}</code>
          </div>
        )}

        {info?.targetPaths && info.targetPaths.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
              <FileText className="h-3 w-3" />
              涉及路径：
            </span>
            {info.targetPaths.map((p) => (
              <span
                key={p}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
              >
                {p}
              </span>
            ))}
          </div>
        )}

        {info?.options && info.options.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">快捷选项（点击填入批注）：</div>
            <div className="flex flex-wrap gap-1.5">
              {info.options.map((opt) => {
                const active = selectedOption === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => handleOptionClick(opt)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      active
                        ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Decision Controls */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <select
            aria-label="放行后唤醒的 Agent"
            value={resumeAgent}
            onChange={(e) => setResumeAgent(e.target.value as AgentId)}
            className="aw-input px-2.5 py-1.5 text-xs"
          >
            {(['codex', 'antigravity', 'deepseek'] as AgentId[]).map((aid) => (
              <option key={aid} value={aid}>
                放行给：{AGENT_LABELS[aid]}
              </option>
            ))}
          </select>
          <input
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              setSelectedOption(null);
            }}
            placeholder="可选：补充指示或审批意见给 Agent..."
            className="aw-input min-w-[180px] flex-1 px-3 py-1.5 text-xs"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void onResolve('reject', note.trim(), resumeAgent)}
              className="aw-btn aw-btn-danger px-3 py-1.5"
            >
              <XCircle className="h-3.5 w-3.5" />
              拒绝暂停
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onResolve('approve', note.trim(), resumeAgent)}
              className="aw-btn aw-btn-success px-3 py-1.5"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {willExtendHops ? '批准继续 (+4轮)' : '批准放行'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
