import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ChevronUp, RefreshCw, Search, X } from 'lucide-react';
import { api } from '../api';
import type { RunLogEntry, RunLogStream } from '../types';

const STREAM_FILTERS: { key: 'all' | RunLogStream; label: string; activeCls: string }[] = [
  { key: 'all', label: '全部', activeCls: 'border-indigo-500/60 bg-indigo-500/20 text-indigo-200' },
  { key: 'assistant', label: 'assistant', activeCls: 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300' },
  { key: 'tool', label: 'tool', activeCls: 'border-amber-500/60 bg-amber-500/15 text-amber-300' },
  { key: 'stderr', label: 'stderr', activeCls: 'border-red-500/60 bg-red-500/15 text-red-300' },
  { key: 'stdout', label: 'stdout', activeCls: 'border-zinc-500/60 bg-zinc-700/40 text-zinc-200' },
  { key: 'system', label: 'system', activeCls: 'border-indigo-400/60 bg-indigo-500/15 text-indigo-300' }
];

function renderHighlighted(text: string, keyword: string) {
  const q = keyword.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: (string | { key: number; match: string })[] = [];
  let cursor = 0;
  let idx = lower.indexOf(needle, cursor);
  let k = 0;
  while (idx !== -1 && k < 40) {
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push({ key: k++, match: text.slice(idx, idx + q.length) });
    cursor = idx + q.length;
    idx = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.map((p) =>
    typeof p === 'string' ? (
      p
    ) : (
      <mark key={p.key} className="rounded bg-amber-400/30 px-0.5 text-amber-100">
        {p.match}
      </mark>
    )
  );
}

interface Props {
  runId: string | null;
  runStatus?: string;
  registerLogListener: (listener: (entry: RunLogEntry) => void) => () => void;
}

export function RunLogsPane({ runId, runStatus, registerLogListener }: Props) {
  const [streamFilter, setStreamFilter] = useState<'all' | RunLogStream>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [logs, setLogs] = useState<RunLogEntry[]>([]);
  const [olderLogs, setOlderLogs] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const [matchingCount, setMatchingCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  const logsEndRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRunRef = useRef<string | null>(runId);
  const streamRef = useRef<'all' | RunLogStream>(streamFilter);
  const searchRef = useRef<string>(debouncedSearch);
  activeRunRef.current = runId;
  streamRef.current = streamFilter;
  searchRef.current = debouncedSearch;

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  // Reset scroll mode & clear stale logs immediately when switching runs
  useEffect(() => {
    setLogs([]);
    setOlderLogs(false);
    setTotalCount(0);
    setMatchingCount(0);
    setError(null);
    setAutoScroll(true);
  }, [runId]);

  // Lazy-load latest page whenever runId / streamFilter / debouncedSearch / manual refresh changes
  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void api
      .getRunLogs(
        runId,
        {
          limit: 200,
          stream: streamFilter === 'all' ? undefined : streamFilter,
          search: debouncedSearch || undefined
        },
        controller.signal
      )
      .then((res) => {
        if (controller.signal.aborted || res.runId !== runId) return;
        setLogs(res.logs);
        setOlderLogs(res.olderLogs);
        setTotalCount(res.totalCount);
        setMatchingCount(res.matchingCount);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [runId, streamFilter, debouncedSearch, refreshTick]);

  // Subscribe to live WS run:log events for the currently selected run
  useEffect(() => {
    return registerLogListener((entry) => {
      if (!activeRunRef.current || entry.runId !== activeRunRef.current) return;
      setTotalCount((n) => n + 1);
      const curStream = streamRef.current;
      const curSearch = searchRef.current.toLowerCase();
      if (curStream !== 'all' && entry.stream !== curStream) return;
      if (curSearch && !entry.text.toLowerCase().includes(curSearch)) return;
      setMatchingCount((n) => n + 1);
      setLogs((prev) => (prev.some((x) => x.id === entry.id) ? prev : [...prev, entry]));
    });
  }, [registerLogListener]);

  useEffect(() => {
    if (autoScroll && logs.length > 0) {
      logsEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [logs.at(-1)?.id, autoScroll]);

  const loadOlder = async () => {
    if (!runId || !logs[0] || loadingOlder) return;
    const targetRunId = runId;
    const beforeId = logs[0].id;
    const container = scrollRef.current;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    setLoadingOlder(true);
    setAutoScroll(false);
    try {
      const page = await api.getRunLogs(targetRunId, {
        before: beforeId,
        limit: 200,
        stream: streamFilter === 'all' ? undefined : streamFilter,
        search: debouncedSearch || undefined
      });
      if (activeRunRef.current !== targetRunId) return;
      setOlderLogs(page.olderLogs);
      setTotalCount(page.totalCount);
      setMatchingCount(page.matchingCount);
      setLogs((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...page.logs.filter((x) => !seen.has(x.id)), ...prev];
      });
      requestAnimationFrame(() => {
        if (container) {
          container.scrollTop += container.scrollHeight - prevScrollHeight;
        }
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  if (!runId) {
    return (
      <div className="flex flex-1 items-center justify-center bg-zinc-950 p-6 text-xs text-zinc-500">
        请在左侧选择一条运行记录以懒加载其日志流。
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-w-0 flex-col bg-zinc-950">
      {/* Log Filter & Search Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-900/50 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1">
          {STREAM_FILTERS.map((f) => {
            const active = streamFilter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setStreamFilter(f.key)}
                className={`rounded-md border px-2 py-1 font-mono text-[10px] font-medium transition ${
                  active
                    ? f.activeCls
                    : 'border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="搜索当前运行日志..."
              className="w-48 rounded-lg border border-zinc-700 bg-zinc-950 py-1 pl-8 pr-7 text-xs text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none sm:w-56"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchInput('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
            {streamFilter !== 'all' || debouncedSearch
              ? `展示 ${logs.length} / 匹配 ${matchingCount}（共 ${totalCount}）`
              : `展示 ${logs.length} / 共 ${totalCount} 条`}
          </span>

          <button
            type="button"
            onClick={() => {
              setAutoScroll((v) => !v);
              if (!autoScroll) logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
            }}
            title={autoScroll ? '自动滚底已开启（点击暂停）' : '点击滚到底部并恢复自动滚底'}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] transition ${
              autoScroll
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <ArrowDownToLine className="h-3 w-3" />
            滚底
          </button>

          <button
            type="button"
            onClick={() => setRefreshTick((n) => n + 1)}
            title="重新拉取该运行日志"
            className="rounded-md border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Scrollable Log Body */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 font-mono text-xs space-y-1.5">
        {olderLogs && (
          <button
            type="button"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
            className="mx-auto mb-3 flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900/80 px-3 py-1.5 font-sans text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
          >
            <ChevronUp className="h-3.5 w-3.5" />
            {loadingOlder ? '正在加载更早日志…' : `加载更早日志（还有 ${Math.max(0, matchingCount - logs.length)} 条）`}
          </button>
        )}

        {error ? (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 font-sans text-xs text-red-300">
            读取日志失败：{error}
          </div>
        ) : loading && logs.length === 0 ? (
          <div className="text-zinc-500">正在按需加载该次运行日志…</div>
        ) : logs.length === 0 ? (
          <div className="text-zinc-600">
            {debouncedSearch || streamFilter !== 'all'
              ? '当前筛选条件下没有匹配的日志记录。'
              : runStatus === 'running'
                ? '等待实时输出流...'
                : '该次运行暂无日志记录。'}
          </div>
        ) : (
          logs.map((l) => (
            <div key={l.id} className="flex gap-2 leading-relaxed">
              <span className="shrink-0 text-[10px] text-zinc-600">
                {new Date(l.timestamp).toLocaleTimeString()}
              </span>
              <span
                className={`shrink-0 uppercase text-[10px] font-semibold ${
                  l.stream === 'stderr'
                    ? 'text-red-400'
                    : l.stream === 'assistant'
                      ? 'text-emerald-400'
                      : l.stream === 'tool'
                        ? 'text-amber-400'
                        : l.stream === 'system'
                          ? 'text-indigo-400'
                          : 'text-zinc-500'
                }`}
              >
                [{l.stream}]
              </span>
              <pre className="whitespace-pre-wrap break-all text-zinc-200">
                {renderHighlighted(l.text, debouncedSearch)}
              </pre>
            </div>
          ))
        )}
        <div ref={logsEndRef} />
      </div>
    </div>
  );
}
