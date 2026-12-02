import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Clock,
  Coins,
  Cpu,
  Download,
  Layers,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Table2
} from 'lucide-react';
import type { AgentId, BillingRunQuery, BillingRunRow, BillingSummaryResponse } from '../types';

interface Props {
  summary: BillingSummaryResponse | null;
  loading: boolean;
  range: 'today' | '7d' | 'all';
  runQuery: BillingRunQuery;
  onRunQueryChange: (query: BillingRunQuery) => void;
  onRangeChange: (next: 'today' | '7d' | 'all') => void;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
  onCancelRun: (runId: string) => void;
}

const AGENT_META: Record<
  AgentId,
  { label: string; colorVar: string; softVar: string; borderVar: string; billingTag: string }
> = {
  codex: {
    label: 'Codex CLI',
    colorVar: 'var(--agent-codex)',
    softVar: 'var(--agent-codex-soft)',
    borderVar: 'var(--agent-codex-border)',
    billingTag: '订阅额度'
  },
  antigravity: {
    label: 'Antigravity',
    colorVar: 'var(--agent-agy)',
    softVar: 'var(--agent-agy-soft)',
    borderVar: 'var(--agent-agy-border)',
    billingTag: '订阅额度'
  },
  deepseek: {
    label: 'DeepSeek',
    colorVar: 'var(--agent-ds)',
    softVar: 'var(--agent-ds-soft)',
    borderVar: 'var(--agent-ds-border)',
    billingTag: 'API 实付'
  }
};

const RUN_STATUS_META: Record<
  BillingRunRow['status'],
  { label: string; fg: string; bg: string; border: string }
> = {
  running: { label: '运行中', fg: 'var(--info)', bg: 'var(--info-soft)', border: 'var(--info-border)' },
  completed: { label: '已完成', fg: 'var(--success)', bg: 'var(--success-soft)', border: 'var(--success-border)' },
  failed: { label: '失败', fg: 'var(--danger)', bg: 'var(--danger-soft)', border: 'var(--danger-border)' },
  cancelled: { label: '已取消', fg: 'var(--text-secondary)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' },
  timeout: { label: '超时', fg: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' }
};

export function formatTokens(n: number): string {
  if (!n) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '0.0s';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatMoney(amount: number, currency: 'CNY' | 'USD'): string {
  const sym = currency === 'CNY' ? '¥' : '$';
  if (amount === 0) return `${sym}0.00`;
  if (amount < 0.01) return `${sym}${amount.toFixed(4)}`;
  return `${sym}${amount.toFixed(3)}`;
}

function cacheHitPercent(inputTokens: number, cachedTokens: number): number {
  const totalIn = inputTokens + cachedTokens;
  if (totalIn <= 0) return 0;
  return Math.round((cachedTokens / totalIn) * 100);
}

export function BillingPage({
  summary,
  loading,
  range,
  runQuery,
  onRunQueryChange,
  onRangeChange,
  onRefresh,
  onOpenTask,
  onCancelRun
}: Props) {
  const [viewMode, setViewMode] = useState<'runs' | 'tasks'>('runs');
  const agentFilter = runQuery.agent ?? 'all';
  const statusFilter = runQuery.status ?? 'all';
  const search = runQuery.search ?? '';
  const setAgentFilter = (filter: AgentId | 'all') =>
    onRunQueryChange({ ...runQuery, page: 1, agent: filter === 'all' ? undefined : filter });
  const [nowTick, setNowTick] = useState(() => Date.now());

  const hasRunning = (summary?.totals.runningCount ?? 0) > 0;
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const filteredRuns = summary?.runs ?? [];
  const runsPage = summary?.runsPage;
  const pageCount = Math.max(1, Math.ceil((runsPage?.matchingCount ?? 0) / (runsPage?.pageSize ?? 100)));

  const filteredTasks = useMemo(() => {
    if (!summary) return [];
    const q = search.trim().toLowerCase();
    return summary.byTask.filter((t) => {
      if (agentFilter !== 'all' && !t.agentsUsed.includes(agentFilter)) return false;
      if (q) {
        const hay = `${t.taskTitle} ${t.taskId} ${t.repoPath}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [summary, agentFilter, search]);

  const exportCsv = () => {
    if (!summary) return;
    const header = [
      'RunID', 'TaskID', 'TaskTitle', 'Agent', 'Model', 'BillingMode', 'Status', 'Trigger',
      'UncachedInputTokens', 'CachedTokens', 'OutputTokens', 'ReasoningTokens', 'TotalTokens',
      'DurationMs', 'CostCNY', 'CostUSD', 'StartedAt', 'EndedAt'
    ];
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filteredRuns.map((r) => [
      r.id, r.taskId, r.taskTitle, r.agentId, r.modelUsed ?? '', r.billingMode, r.status, r.trigger,
      r.inputTokens, r.cachedTokens, r.outputTokens, r.reasoningTokens, r.totalTokens,
      r.durationMs, r.costCny.toFixed(6), r.costUsd.toFixed(6), r.startedAt, r.endedAt ?? ''
    ]);
    const csv = '\uFEFF' + [header, ...rows].map((row) => row.map(escape).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `aiwork-billing-${range}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const totals = summary?.totals;
  const totalCachePct = totals ? cacheHitPercent(totals.inputTokens, totals.cachedTokens) : 0;
  const avgDuration = totals && totals.runsCount > 0 ? Math.round(totals.durationMs / totals.runsCount) : 0;

  return (
    <div className="flex flex-1 flex-col min-h-0 overflow-y-auto bg-[var(--bg-app)] p-4 sm:p-6">
      <div className="mx-auto w-full max-w-6xl space-y-5">
        {/* Page Header & Range Filter */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-[var(--text-primary)]">实时消耗账单</h2>
              {hasRunning && (
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                  style={{
                    borderColor: 'var(--info-border)',
                    background: 'var(--info-soft)',
                    color: 'var(--info)'
                  }}
                >
                  <span className="h-1.5 w-1.5 rounded-full animate-ping" style={{ background: 'var(--info)' }} />
                  {totals?.runningCount} 个 Agent 实时计费中
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              实时追踪每次运行的 Token 明细、缓存命中率、耗时与费用（DeepSeek 按官方 API 单价估算；Codex / Antigravity 按订阅等效估值参考）。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-0.5 text-xs">
              {(
                [
                  ['today', '今日'],
                  ['7d', '近 7 天'],
                  ['all', '全部']
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => onRangeChange(k)}
                  className={`rounded-md px-3 py-1 font-medium transition ${
                    range === k
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              onClick={exportCsv}
              disabled={loading || !summary || filteredRuns.length === 0}
              className="aw-btn px-3 py-1.5"
            >
              <Download className="h-3.5 w-3.5" />
              导出 CSV
            </button>

            <button onClick={onRefresh} className="aw-btn px-3 py-1.5">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>
        </div>

        {/* 4 KPI Summary Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>总 Token 消耗</span>
              <Cpu className="h-4 w-4 text-[var(--accent)]" />
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--text-primary)]">
              {formatTokens(totals?.totalTokens ?? 0)}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)] tabular-nums">
              <span>输入 {formatTokens((totals?.inputTokens ?? 0) + (totals?.cachedTokens ?? 0))}</span>
              <span style={{ color: 'var(--success)' }}>缓存命中 {totalCachePct}%</span>
              <span>输出 {formatTokens(totals?.outputTokens ?? 0)}</span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>累计耗时与运行次数</span>
              <Clock className="h-4 w-4 text-[var(--info)]" />
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--text-primary)]">
              {formatDuration(totals?.durationMs ?? 0)}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)] tabular-nums">
              <span>共 {totals?.runsCount ?? 0} 次</span>
              <span style={{ color: 'var(--success)' }}>成功 {totals?.completedCount ?? 0}</span>
              {(totals?.failedCount ?? 0) > 0 && (
                <span style={{ color: 'var(--danger)' }}>失败 {totals?.failedCount}</span>
              )}
              <span>均耗 {formatDuration(avgDuration)}</span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-xs" style={{ color: 'var(--agent-ds)' }}>
              <span className="font-medium">DeepSeek API 预估实付</span>
              <Coins className="h-4 w-4" />
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--text-primary)]">
              {formatMoney(totals?.apiCostCny ?? 0, 'CNY')}
            </div>
            <div className="mt-2 text-[11px] text-[var(--text-muted)] tabular-nums">
              约合 {formatMoney(totals?.apiCostUsd ?? 0, 'USD')} · 按官方 API 单价计
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-xs" style={{ color: 'var(--agent-agy)' }}>
              <span className="font-medium">订阅等效 API 估值</span>
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--text-primary)]">
              {formatMoney(totals?.subscriptionEquivUsd ?? 0, 'USD')}
            </div>
            <div className="mt-2 text-[11px] text-[var(--text-muted)] tabular-nums">
              约合 {formatMoney(totals?.subscriptionEquivCny ?? 0, 'CNY')} · Codex &amp; Antigravity 走订阅配额
            </div>
          </div>
        </div>

        {/* Per-Agent Breakdown Strip */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {(summary?.byAgent ?? []).map((ag) => {
            const meta = AGENT_META[ag.agentId];
            const selected = agentFilter === ag.agentId;
            const hitPct = cacheHitPercent(ag.inputTokens, ag.cachedTokens);
            return (
              <button
                key={ag.agentId}
                type="button"
                onClick={() => setAgentFilter(selected ? 'all' : ag.agentId)}
                className={`rounded-xl border p-4 text-left transition ${
                  selected
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full" style={{ background: meta.colorVar }} />
                    <span className="text-xs font-semibold text-[var(--text-primary)]">{meta.label}</span>
                    <span className="rounded bg-[var(--bg-app)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      {meta.billingTag}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {ag.runsCount} 次{ag.runningCount > 0 ? ` · ${ag.runningCount} 运行中` : ''}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-3 gap-2 text-xs tabular-nums">
                  <div>
                    <div className="text-[10px] text-[var(--text-muted)]">总 Token</div>
                    <div className="font-semibold text-[var(--text-primary)]">{formatTokens(ag.totalTokens)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-muted)]">累计耗时</div>
                    <div className="font-semibold text-[var(--text-primary)]">{formatDuration(ag.durationMs)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {ag.billingMode === 'api' ? '预估实付' : '等效估值'}
                    </div>
                    <div className="font-semibold text-[var(--text-primary)]">
                      {ag.billingMode === 'api' ? formatMoney(ag.costCny, 'CNY') : formatMoney(ag.costUsd, 'USD')}
                    </div>
                  </div>
                </div>

                <div className="mt-3">
                  <div className="mb-1 flex justify-between text-[10px] text-[var(--text-muted)]">
                    <span>缓存命中率</span>
                    <span className="tabular-nums">{hitPct}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-app)]">
                    <div className="h-full rounded-full" style={{ width: `${hitPct}%`, background: 'var(--success)' }} />
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Table Filter Bar & View Switcher */}
        <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-xs">
                <button
                  onClick={() => setViewMode('runs')}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                    viewMode === 'runs'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Table2 className="h-3.5 w-3.5" />
                  按运行明细 ({runsPage?.matchingCount ?? filteredRuns.length})
                </button>
                <button
                  onClick={() => setViewMode('tasks')}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                    viewMode === 'tasks'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5" />
                  按任务汇总 ({filteredTasks.length})
                </button>
              </div>

              {viewMode === 'runs' && (
                <select
                  value={statusFilter}
                  onChange={(e) =>
                    onRunQueryChange({
                      ...runQuery,
                      page: 1,
                      status: e.target.value === 'all' ? undefined : (e.target.value as BillingRunQuery['status'])
                    })
                  }
                  className="aw-input px-2.5 py-1.5 text-xs"
                >
                  <option value="all">全部状态</option>
                  <option value="running">运行中</option>
                  <option value="completed">已完成</option>
                  <option value="failed">失败 / 超时</option>
                </select>
              )}

              {agentFilter !== 'all' && (
                <button onClick={() => setAgentFilter('all')} className="aw-btn aw-btn-active px-2.5 py-1 text-[11px]">
                  已筛选：{AGENT_META[agentFilter].label} ×
                </button>
              )}
            </div>

            <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                value={search}
                onChange={(e) => onRunQueryChange({ ...runQuery, page: 1, search: e.target.value })}
                maxLength={200}
                placeholder="搜索任务标题、模型或 Run ID..."
                className="aw-input w-full py-1.5 pl-8 pr-3 text-xs"
              />
            </div>
          </div>

          {/* Live Consumption Table */}
          <div className="overflow-x-auto">
            {viewMode === 'runs' ? (
              <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-app)] text-[11px] text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-medium">状态</th>
                    <th className="px-4 py-2.5 font-medium">任务 / Run ID</th>
                    <th className="px-4 py-2.5 font-medium">Agent &amp; 模型</th>
                    <th className="px-4 py-2.5 font-medium text-right">输入 / 缓存命中</th>
                    <th className="px-4 py-2.5 font-medium text-right">输出 / 推理</th>
                    <th className="px-4 py-2.5 font-medium text-right">总 Token</th>
                    <th className="px-4 py-2.5 font-medium text-right">实时耗时</th>
                    <th className="px-4 py-2.5 font-medium text-right">费用 / 估值</th>
                    <th className="px-4 py-2.5 font-medium text-right">开始时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {filteredRuns.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                        当前筛选条件下暂无消耗记录。派发一个任务即可在此看到实时滚动账单。
                      </td>
                    </tr>
                  ) : (
                    filteredRuns.map((r) => {
                      const st = RUN_STATUS_META[r.status];
                      const ag = AGENT_META[r.agentId];
                      const liveDuration =
                        r.status === 'running'
                          ? Math.max(r.durationMs, nowTick - Date.parse(r.startedAt))
                          : r.durationMs;
                      const hitPct = cacheHitPercent(r.inputTokens, r.cachedTokens);
                      return (
                        <tr key={r.id} className="transition hover:bg-[var(--bg-hover)]">
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                                style={{ color: st.fg, background: st.bg, borderColor: st.border }}
                              >
                                {r.status === 'running' && (
                                  <span
                                    className="h-1.5 w-1.5 rounded-full animate-pulse"
                                    style={{ background: st.fg }}
                                  />
                                )}
                                {st.label}
                              </span>
                              {r.status === 'running' && (
                                <button
                                  onClick={() => onCancelRun(r.id)}
                                  title="终止此运行"
                                  className="rounded p-1 text-[var(--danger)] hover:bg-[var(--danger-soft)]"
                                >
                                  <Square className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 max-w-[260px]">
                            <button
                              onClick={() => onOpenTask(r.taskId)}
                              className="group flex items-center gap-1 text-left font-medium text-[var(--text-primary)] hover:underline"
                            >
                              <span className="truncate">{r.taskTitle}</span>
                              <ArrowUpRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition" />
                            </button>
                            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                              {r.id} · {r.trigger}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            <span
                              className="inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold"
                              style={{
                                color: ag.colorVar,
                                background: ag.softVar,
                                borderColor: ag.borderVar
                              }}
                            >
                              {ag.label}
                            </span>
                            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                              {r.modelUsed ?? '默认模型'}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                            <div className="text-[var(--text-primary)]">
                              {formatTokens(r.inputTokens + r.cachedTokens)}
                            </div>
                            <div className="text-[10px]" style={{ color: 'var(--success)' }}>
                              缓存 {formatTokens(r.cachedTokens)} ({hitPct}%)
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                            <div className="text-[var(--text-primary)]">{formatTokens(r.outputTokens)}</div>
                            {r.reasoningTokens > 0 && (
                              <div className="text-[10px] text-[var(--text-muted)]">
                                推理 {formatTokens(r.reasoningTokens)}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-[var(--text-primary)] whitespace-nowrap">
                            {formatTokens(r.totalTokens)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                            <span
                              className={r.status === 'running' ? 'font-semibold' : ''}
                              style={{ color: r.status === 'running' ? 'var(--info)' : 'var(--text-secondary)' }}
                            >
                              {formatDuration(liveDuration)}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                            {r.billingMode === 'api' ? (
                              <>
                                <div className="font-semibold" style={{ color: 'var(--agent-ds)' }}>
                                  {formatMoney(r.costCny, 'CNY')}
                                </div>
                                <div className="text-[10px] text-[var(--text-muted)]">API 实付</div>
                              </>
                            ) : (
                              <>
                                <div className="font-semibold" style={{ color: 'var(--agent-agy)' }}>
                                  {formatMoney(r.costUsd, 'USD')}
                                </div>
                                <div className="text-[10px] text-[var(--text-muted)]">订阅等效</div>
                              </>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-[11px] text-[var(--text-muted)] whitespace-nowrap">
                            {new Date(r.startedAt).toLocaleString('zh-CN', {
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit'
                            })}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            ) : (
              <table className="w-full min-w-[760px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-app)] text-[11px] text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-medium">任务</th>
                    <th className="px-4 py-2.5 font-medium">参与 Agent</th>
                    <th className="px-4 py-2.5 font-medium text-right">运行次数</th>
                    <th className="px-4 py-2.5 font-medium text-right">输入 / 缓存</th>
                    <th className="px-4 py-2.5 font-medium text-right">输出</th>
                    <th className="px-4 py-2.5 font-medium text-right">总 Token</th>
                    <th className="px-4 py-2.5 font-medium text-right">累计耗时</th>
                    <th className="px-4 py-2.5 font-medium text-right">综合估值 (CNY / USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {filteredTasks.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                        暂无任务消耗数据。
                      </td>
                    </tr>
                  ) : (
                    filteredTasks.map((t) => {
                      const hitPct = cacheHitPercent(t.inputTokens, t.cachedTokens);
                      return (
                        <tr key={t.taskId} className="transition hover:bg-[var(--bg-hover)]">
                          <td className="px-4 py-2.5 max-w-[280px]">
                            <button
                              onClick={() => onOpenTask(t.taskId)}
                              className="group flex items-center gap-1 text-left font-medium text-[var(--text-primary)] hover:underline"
                            >
                              <span className="truncate">{t.taskTitle}</span>
                              <ArrowUpRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition" />
                            </button>
                            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)] truncate">
                              {t.taskId}
                            </div>
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex flex-wrap gap-1">
                              {t.agentsUsed.map((id) => {
                                const ag = AGENT_META[id];
                                return (
                                  <span
                                    key={id}
                                    className="rounded border px-1.5 py-0.5 text-[10px] font-medium"
                                    style={{
                                      color: ag.colorVar,
                                      background: ag.softVar,
                                      borderColor: ag.borderVar
                                    }}
                                  >
                                    {ag.label}
                                  </span>
                                );
                              })}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums text-[var(--text-secondary)]">
                            {t.runsCount}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                            <div className="text-[var(--text-primary)]">
                              {formatTokens(t.inputTokens + t.cachedTokens)}
                            </div>
                            <div className="text-[10px]" style={{ color: 'var(--success)' }}>
                              缓存 {hitPct}%
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums text-[var(--text-primary)]">
                            {formatTokens(t.outputTokens)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-[var(--text-primary)]">
                            {formatTokens(t.totalTokens)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {formatDuration(t.durationMs)}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                            <div className="font-semibold text-[var(--text-primary)]">
                              {formatMoney(t.costCny, 'CNY')}
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {formatMoney(t.costUsd, 'USD')}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
          {viewMode === 'runs' && runsPage && pageCount > 1 && (
            <nav
              aria-label="运行明细分页"
              className="flex items-center justify-end gap-3 border-t border-[var(--border-subtle)] px-4 py-2.5 text-xs text-[var(--text-secondary)]"
            >
              <button
                type="button"
                disabled={loading || runsPage.page <= 1}
                onClick={() => onRunQueryChange({ ...runQuery, page: runsPage.page - 1 })}
                className="aw-btn px-2.5 py-1"
              >
                上一页
              </button>
              <span>
                第 {runsPage.page} / {pageCount} 页
              </span>
              <button
                type="button"
                disabled={loading || runsPage.page >= pageCount}
                onClick={() => onRunQueryChange({ ...runQuery, page: runsPage.page + 1 })}
                className="aw-btn px-2.5 py-1"
              >
                下一页
              </button>
            </nav>
          )}
        </div>
      </div>
    </div>
  );
}
