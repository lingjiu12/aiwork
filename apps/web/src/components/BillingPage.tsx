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

const AGENT_META: Record<AgentId, { label: string; badge: string; dot: string; billingTag: string }> = {
  codex: {
    label: 'Codex CLI',
    badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
    dot: '#10b981',
    billingTag: '订阅额度'
  },
  antigravity: {
    label: 'Antigravity',
    badge: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40',
    dot: '#6366f1',
    billingTag: '订阅额度'
  },
  deepseek: {
    label: 'DeepSeek',
    badge: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
    dot: '#0ea5e9',
    billingTag: 'API 实付'
  }
};

const RUN_STATUS_META: Record<BillingRunRow['status'], { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'border-blue-500/40 bg-blue-500/15 text-blue-300' },
  completed: { label: '已完成', cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' },
  failed: { label: '失败', cls: 'border-red-500/40 bg-red-500/15 text-red-300' },
  cancelled: { label: '已取消', cls: 'border-zinc-600/50 bg-zinc-700/40 text-zinc-300' },
  timeout: { label: '超时', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300' }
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
  const setAgentFilter = (filter: AgentId | 'all') => onRunQueryChange({ ...runQuery, page: 1, agent: filter === 'all' ? undefined : filter });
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
      'RunID',
      'TaskID',
      'TaskTitle',
      'Agent',
      'Model',
      'BillingMode',
      'Status',
      'Trigger',
      'UncachedInputTokens',
      'CachedTokens',
      'OutputTokens',
      'ReasoningTokens',
      'TotalTokens',
      'DurationMs',
      'CostCNY',
      'CostUSD',
      'StartedAt',
      'EndedAt'
    ];
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filteredRuns.map((r) => [
      r.id,
      r.taskId,
      r.taskTitle,
      r.agentId,
      r.modelUsed ?? '',
      r.billingMode,
      r.status,
      r.trigger,
      r.inputTokens,
      r.cachedTokens,
      r.outputTokens,
      r.reasoningTokens,
      r.totalTokens,
      r.durationMs,
      r.costCny.toFixed(6),
      r.costUsd.toFixed(6),
      r.startedAt,
      r.endedAt ?? ''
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
    <div className="flex flex-1 flex-col min-h-0 overflow-y-auto bg-zinc-950 p-5 space-y-5">
      {/* Page Header & Range Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-zinc-100">实时消耗账单</h2>
            {hasRunning && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/40 bg-blue-500/15 px-2.5 py-0.5 text-[11px] font-medium text-blue-300">
                <span className="h-1.5 w-1.5 rounded-full bg-blue-400 animate-ping" />
                {totals?.runningCount} 个 Agent 实时计费中
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            实时追踪每次运行的 Token 明细、缓存命中率、耗时与费用（DeepSeek 按官方 API 单价估算人民币；Codex / Antigravity 按订阅等效 API 估值参考）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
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
                  range === k ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            onClick={exportCsv}
            disabled={loading || !summary || filteredRuns.length === 0}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" />
            导出当前页 CSV
          </button>

          <button
            onClick={onRefresh}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>总 Token 消耗</span>
            <Cpu className="h-4 w-4 text-indigo-400" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums text-zinc-100">
            {formatTokens(totals?.totalTokens ?? 0)}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-400 tabular-nums">
            <span>输入 {formatTokens((totals?.inputTokens ?? 0) + (totals?.cachedTokens ?? 0))}</span>
            <span className="text-emerald-400">缓存命中 {totalCachePct}%</span>
            <span>输出 {formatTokens(totals?.outputTokens ?? 0)}</span>
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>累计耗时与运行次数</span>
            <Clock className="h-4 w-4 text-cyan-400" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums text-zinc-100">
            {formatDuration(totals?.durationMs ?? 0)}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-400 tabular-nums">
            <span>共 {totals?.runsCount ?? 0} 次</span>
            <span className="text-emerald-400">成功 {totals?.completedCount ?? 0}</span>
            {(totals?.failedCount ?? 0) > 0 && <span className="text-red-400">失败 {totals?.failedCount}</span>}
            <span>均耗 {formatDuration(avgDuration)}</span>
          </div>
        </div>

        <div className="rounded-2xl border border-sky-500/25 bg-sky-500/5 p-4">
          <div className="flex items-center justify-between text-xs text-sky-300">
            <span>DeepSeek API 预估实付</span>
            <Coins className="h-4 w-4 text-sky-400" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums text-zinc-100">
            {formatMoney(totals?.apiCostCny ?? 0, 'CNY')}
          </div>
          <div className="mt-2 text-[11px] text-zinc-400 tabular-nums">
            约合 {formatMoney(totals?.apiCostUsd ?? 0, 'USD')} · 按官方 V4.1 / V4 Pro 单价计
          </div>
        </div>

        <div className="rounded-2xl border border-indigo-500/25 bg-indigo-500/5 p-4">
          <div className="flex items-center justify-between text-xs text-indigo-300">
            <span>订阅等效 API 估值</span>
            <Sparkles className="h-4 w-4 text-indigo-400" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums text-zinc-100">
            {formatMoney(totals?.subscriptionEquivUsd ?? 0, 'USD')}
          </div>
          <div className="mt-2 text-[11px] text-zinc-400 tabular-nums">
            约合 {formatMoney(totals?.subscriptionEquivCny ?? 0, 'CNY')} · Codex & Antigravity 走订阅配额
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
              className={`rounded-2xl border p-4 text-left transition ${
                selected
                  ? 'border-indigo-500 bg-indigo-500/10'
                  : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: meta.dot }} />
                  <span className="text-xs font-semibold text-zinc-100">{meta.label}</span>
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                    {meta.billingTag}
                  </span>
                </div>
                <span className="text-[11px] font-mono text-zinc-400">
                  {ag.runsCount} 次{ag.runningCount > 0 ? ` · ${ag.runningCount} 运行中` : ''}
                </span>
              </div>

              <div className="mt-3 grid grid-cols-3 gap-2 text-xs tabular-nums">
                <div>
                  <div className="text-[10px] text-zinc-500">总 Token</div>
                  <div className="font-semibold text-zinc-100">{formatTokens(ag.totalTokens)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-zinc-500">累计耗时</div>
                  <div className="font-semibold text-zinc-100">{formatDuration(ag.durationMs)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-zinc-500">{ag.billingMode === 'api' ? '预估实付' : '等效估值'}</div>
                  <div className="font-semibold text-zinc-100">
                    {ag.billingMode === 'api' ? formatMoney(ag.costCny, 'CNY') : formatMoney(ag.costUsd, 'USD')}
                  </div>
                </div>
              </div>

              <div className="mt-3">
                <div className="flex justify-between text-[10px] text-zinc-400 mb-1">
                  <span>缓存命中率</span>
                  <span className="tabular-nums">{hitPct}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                  <div className="h-full rounded-full bg-emerald-400/80" style={{ width: `${hitPct}%` }} />
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Table Filter Bar & View Switcher */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
              <button
                onClick={() => setViewMode('runs')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium ${
                  viewMode === 'runs' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Table2 className="h-3.5 w-3.5" />
                按运行明细 ({runsPage?.matchingCount ?? filteredRuns.length})
              </button>
              <button
                onClick={() => setViewMode('tasks')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium ${
                  viewMode === 'tasks' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                按任务汇总 ({filteredTasks.length})
              </button>
            </div>

            {viewMode === 'runs' && (
              <select
                value={statusFilter}
                onChange={(e) => onRunQueryChange({ ...runQuery, page: 1, status: e.target.value === 'all' ? undefined : e.target.value as BillingRunQuery['status'] })}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
              >
                <option value="all">全部状态</option>
                <option value="running">运行中</option>
                <option value="completed">已完成</option>
                <option value="failed">失败 / 超时</option>
              </select>
            )}

            {agentFilter !== 'all' && (
              <button
                onClick={() => setAgentFilter('all')}
                className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
              >
                已筛选：{AGENT_META[agentFilter].label} ×
              </button>
            )}
          </div>

          <div className="relative min-w-[220px]">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => onRunQueryChange({ ...runQuery, page: 1, search: e.target.value })}
              maxLength={200}
              placeholder="搜索任务标题、模型或 Run ID..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Live Consumption Table */}
        <div className="overflow-x-auto">
          {viewMode === 'runs' ? (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] text-zinc-400">
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 font-medium">任务 / Run ID</th>
                  <th className="px-4 py-2.5 font-medium">Agent & 模型</th>
                  <th className="px-4 py-2.5 font-medium text-right">输入 / 缓存命中</th>
                  <th className="px-4 py-2.5 font-medium text-right">输出 / 推理</th>
                  <th className="px-4 py-2.5 font-medium text-right">总 Token</th>
                  <th className="px-4 py-2.5 font-medium text-right">实时耗时</th>
                  <th className="px-4 py-2.5 font-medium text-right">费用 / 估值</th>
                  <th className="px-4 py-2.5 font-medium text-right">开始时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {filteredRuns.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-xs text-zinc-500">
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
                      <tr key={r.id} className="hover:bg-zinc-800/30 transition">
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${st.cls}`}>
                              {r.status === 'running' && (
                                <span className="h-1.5 w-1.5 rounded-full bg-blue-400 animate-pulse" />
                              )}
                              {st.label}
                            </span>
                            {r.status === 'running' && (
                              <button
                                onClick={() => onCancelRun(r.id)}
                                title="终止此运行"
                                className="rounded p-1 text-red-400 hover:bg-red-500/15"
                              >
                                <Square className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 max-w-[260px]">
                          <button
                            onClick={() => onOpenTask(r.taskId)}
                            className="group flex items-center gap-1 text-left font-medium text-zinc-100 hover:text-indigo-300"
                          >
                            <span className="truncate">{r.taskTitle}</span>
                            <ArrowUpRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition" />
                          </button>
                          <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                            {r.id} · {r.trigger}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${ag.badge}`}>
                            {ag.label}
                          </span>
                          <div className="mt-0.5 font-mono text-[10px] text-zinc-400">
                            {r.modelUsed ?? '默认模型'}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                          <div className="text-zinc-200">{formatTokens(r.inputTokens + r.cachedTokens)}</div>
                          <div className="text-[10px] text-emerald-400/90">
                            缓存 {formatTokens(r.cachedTokens)} ({hitPct}%)
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                          <div className="text-zinc-200">{formatTokens(r.outputTokens)}</div>
                          {r.reasoningTokens > 0 && (
                            <div className="text-[10px] text-zinc-400">推理 {formatTokens(r.reasoningTokens)}</div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-zinc-100 whitespace-nowrap">
                          {formatTokens(r.totalTokens)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                          <span className={r.status === 'running' ? 'text-blue-300 font-semibold' : 'text-zinc-300'}>
                            {formatDuration(liveDuration)}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                          {r.billingMode === 'api' ? (
                            <>
                              <div className="font-semibold text-sky-300">{formatMoney(r.costCny, 'CNY')}</div>
                              <div className="text-[10px] text-zinc-500">API 实付</div>
                            </>
                          ) : (
                            <>
                              <div className="font-semibold text-indigo-300">{formatMoney(r.costUsd, 'USD')}</div>
                              <div className="text-[10px] text-zinc-500">订阅等效</div>
                            </>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-[11px] text-zinc-400 whitespace-nowrap">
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
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] text-zinc-400">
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
              <tbody className="divide-y divide-zinc-800/70">
                {filteredTasks.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-xs text-zinc-500">
                      暂无任务消耗数据。
                    </td>
                  </tr>
                ) : (
                  filteredTasks.map((t) => {
                    const hitPct = cacheHitPercent(t.inputTokens, t.cachedTokens);
                    return (
                      <tr key={t.taskId} className="hover:bg-zinc-800/30 transition">
                        <td className="px-4 py-2.5 max-w-[280px]">
                          <button
                            onClick={() => onOpenTask(t.taskId)}
                            className="group flex items-center gap-1 text-left font-medium text-zinc-100 hover:text-indigo-300"
                          >
                            <span className="truncate">{t.taskTitle}</span>
                            <ArrowUpRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition" />
                          </button>
                          <div className="mt-0.5 font-mono text-[10px] text-zinc-500 truncate">{t.taskId}</div>
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex flex-wrap gap-1">
                            {t.agentsUsed.map((id) => (
                              <span key={id} className={`rounded border px-1.5 py-0.5 text-[10px] ${AGENT_META[id].badge}`}>
                                {AGENT_META[id].label}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-zinc-300">{t.runsCount}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                          <div className="text-zinc-200">{formatTokens(t.inputTokens + t.cachedTokens)}</div>
                          <div className="text-[10px] text-emerald-400/90">缓存 {hitPct}%</div>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-zinc-200">{formatTokens(t.outputTokens)}</td>
                        <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-zinc-100">
                          {formatTokens(t.totalTokens)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-300">
                          {formatDuration(t.durationMs)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">
                          <div className="font-semibold text-zinc-100">{formatMoney(t.costCny, 'CNY')}</div>
                          <div className="text-[10px] text-zinc-500">{formatMoney(t.costUsd, 'USD')}</div>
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
          <nav aria-label="运行明细分页" className="flex items-center justify-end gap-3 border-t border-zinc-800 px-4 py-2.5 text-xs text-zinc-300">
            <button type="button" disabled={loading || runsPage.page <= 1}
              onClick={() => onRunQueryChange({ ...runQuery, page: runsPage.page - 1 })}
              className="rounded border border-zinc-700 px-2 py-1 disabled:opacity-50">上一页</button>
            <span>第 {runsPage.page} / {pageCount} 页</span>
            <button type="button" disabled={loading || runsPage.page >= pageCount}
              onClick={() => onRunQueryChange({ ...runQuery, page: runsPage.page + 1 })}
              className="rounded border border-zinc-700 px-2 py-1 disabled:opacity-50">下一页</button>
          </nav>
        )}
      </div>
    </div>
  );
}
