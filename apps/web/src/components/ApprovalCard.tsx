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
    borderCls: string;
    bgCls: string;
    badgeCls: string;
    icon: typeof ShieldAlert;
  }
> = {
  permission: {
    label: '权限 / 高危操作',
    borderCls: 'border-rose-500/45',
    bgCls: 'bg-rose-500/10',
    badgeCls: 'border-rose-500/40 bg-rose-500/20 text-rose-200',
    icon: ShieldAlert
  },
  decision: {
    label: '方案拍板',
    borderCls: 'border-indigo-500/45',
    bgCls: 'bg-indigo-500/10',
    badgeCls: 'border-indigo-500/40 bg-indigo-500/20 text-indigo-200',
    icon: GitBranch
  },
  circuit_hop: {
    label: '防死循环熔断',
    borderCls: 'border-amber-500/45',
    bgCls: 'bg-amber-500/10',
    badgeCls: 'border-amber-500/40 bg-amber-500/20 text-amber-200',
    icon: Repeat
  },
  circuit_fail: {
    label: '连续失败熔断',
    borderCls: 'border-red-500/45',
    bgCls: 'bg-red-500/10',
    badgeCls: 'border-red-500/40 bg-red-500/20 text-red-200',
    icon: AlertTriangle
  },
  budget: {
    label: '预算与消耗确认',
    borderCls: 'border-sky-500/45',
    bgCls: 'bg-sky-500/10',
    badgeCls: 'border-sky-500/40 bg-sky-500/20 text-sky-200',
    icon: Coins
  },
  other: {
    label: '人工审批',
    borderCls: 'border-amber-500/45',
    bgCls: 'bg-amber-500/10',
    badgeCls: 'border-amber-500/40 bg-amber-500/20 text-amber-200',
    icon: AlertTriangle
  }
};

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
    <div className={`mt-3 rounded-xl border p-4 shadow-lg ${meta.borderCls} ${meta.bgCls}`}>
      <div className="flex items-start gap-3">
        <div className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${meta.badgeCls}`}>
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1 space-y-2.5">
          {/* Header Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${meta.badgeCls}`}>
                {meta.label}
              </span>
              <span className="text-xs font-bold text-zinc-100">{title}</span>
              <span className="rounded bg-zinc-950/60 px-1.5 py-0.5 text-[10px] text-zinc-400">
                发起方：{requesterLabel}
              </span>
            </div>
            {info?.createdAt && (
              <span className="font-mono text-[10px] text-zinc-400">
                {new Date(info.createdAt).toLocaleTimeString()}
              </span>
            )}
          </div>

          {/* Reason */}
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-zinc-100/95">{reason}</p>

          {/* Optional sensitive command */}
          {info?.command && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/85 p-2.5">
              <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                <Terminal className="h-3 w-3 text-amber-400" />
                待执行命令
              </div>
              <code className="block overflow-x-auto font-mono text-[11px] text-amber-200">{info.command}</code>
            </div>
          )}

          {/* Optional target paths */}
          {info?.targetPaths && info.targetPaths.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="flex items-center gap-1 text-[10px] font-medium text-zinc-400">
                <FileText className="h-3 w-3" />
                涉及路径：
              </span>
              {info.targetPaths.map((p) => (
                <span
                  key={p}
                  className="rounded border border-zinc-700/80 bg-zinc-950/80 px-2 py-0.5 font-mono text-[10px] text-zinc-200"
                >
                  {p}
                </span>
              ))}
            </div>
          )}

          {/* Optional quick options */}
          {info?.options && info.options.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] font-medium text-zinc-400">快捷选项（点击填入批注）：</div>
              <div className="flex flex-wrap gap-1.5">
                {info.options.map((opt) => {
                  const active = selectedOption === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => handleOptionClick(opt)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] transition ${
                        active
                          ? 'border-emerald-400/70 bg-emerald-500/20 text-emerald-100'
                          : 'border-zinc-700/80 bg-zinc-950/70 text-zinc-300 hover:border-zinc-500 hover:text-zinc-100'
                      }`}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Decision controls */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <select
              aria-label="放行后唤醒的 Agent"
              value={resumeAgent}
              onChange={(e) => setResumeAgent(e.target.value as AgentId)}
              className="rounded-lg border border-zinc-700 bg-zinc-950/90 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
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
              className="min-w-[200px] flex-1 rounded-lg border border-zinc-700/80 bg-zinc-950/85 px-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void onResolve('approve', note.trim(), resumeAgent)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {willExtendHops ? '批准继续 (+4轮)' : '批准放行'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onResolve('reject', note.trim(), resumeAgent)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              拒绝暂停
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
