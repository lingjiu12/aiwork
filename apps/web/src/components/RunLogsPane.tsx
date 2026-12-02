import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ChevronUp, RefreshCw, Search, X } from 'lucide-react';
import { api } from '../api';
import type { RunLogEntry, RunLogQuery, RunLogStream, RunLogsPageResponse } from '../types';

export function mergeLogSnapshot(page: RunLogsPageResponse, live: RunLogEntry[], query: RunLogQuery): RunLogsPageResponse {
  const seen = new Set(page.logs.map((entry) => entry.id));
  const newer = live.filter((entry) => {
    if (seen.has(entry.id) || entry.runId !== page.runId) return false;
    seen.add(entry.id);
    return page.snapshotSequence === undefined || entry.sequence === undefined || entry.sequence > page.snapshotSequence;
  });
  const search = query.search?.trim().toLowerCase();
  const matching = newer.filter((entry) => (!query.stream || entry.stream === query.stream) &&
    (!search || entry.text.toLowerCase().includes(search)));
  return { ...page, logs: [...page.logs, ...matching],
    totalCount: page.totalCount + newer.length, matchingCount: page.matchingCount + matching.length };
}

const STREAM_FILTERS: { key: 'all' | RunLogStream; label: string; colorVar: string }[] = [
  { key: 'all', label: '全部', colorVar: 'var(--accent)' },
  { key: 'assistant', label: 'assistant', colorVar: 'var(--success)' },
  { key: 'tool', label: 'tool', colorVar: 'var(--warning)' },
  { key: 'stderr', label: 'stderr', colorVar: 'var(--danger)' },
  { key: 'stdout', label: 'stdout', colorVar: 'var(--text-primary)' },
  { key: 'system', label: 'system', colorVar: 'var(--info)' }
];

function streamColor(stream: RunLogStream): string {
  switch (stream) {
    case 'stderr':
      return 'var(--danger)';
    case 'assistant':
      return 'var(--success)';
    case 'tool':
      return 'var(--warning)';
    case 'system':
      return 'var(--info)';
    default:
      return 'var(--text-muted)';
  }
}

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
      <mark
        key={p.key}
        className="rounded px-0.5 font-semibold"
        style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
      >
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
  const queryGeneration = useRef(0);
  const liveDuringLoad = useRef<RunLogEntry[] | null>(null);
  const snapshotSequence = useRef(0);
  const seenLiveIds = useRef(new Set<string>());
  activeRunRef.current = runId;
  streamRef.current = streamFilter;
  searchRef.current = debouncedSearch;

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    setLogs([]);
    setOlderLogs(false);
    setTotalCount(0);
    setMatchingCount(0);
    setError(null);
    setAutoScroll(true);
  }, [runId]);

  useEffect(() => {
    const generation = ++queryGeneration.current;
    liveDuringLoad.current = [];
    snapshotSequence.current = 0;
    seenLiveIds.current.clear();
    setLogs([]);
    setOlderLogs(false);
    setTotalCount(0);
    setMatchingCount(0);
    setLoadingOlder(false);
    if (!runId) {
      setLoading(false);
      liveDuringLoad.current = null;
      return;
    }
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
        const merged = mergeLogSnapshot(res, liveDuringLoad.current ?? [], {
          stream: streamFilter === 'all' ? undefined : streamFilter, search: debouncedSearch
        });
        liveDuringLoad.current = null;
        snapshotSequence.current = res.snapshotSequence ?? 0;
        for (const entry of res.logs) seenLiveIds.current.add(entry.id);
        setLogs(merged.logs);
        setOlderLogs(res.olderLogs);
        setTotalCount(merged.totalCount);
        setMatchingCount(merged.matchingCount);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      if (queryGeneration.current === generation) liveDuringLoad.current = null;
    };
  }, [runId, runStatus, streamFilter, debouncedSearch, refreshTick]);

  useEffect(() => {
    return registerLogListener((entry) => {
      if (!activeRunRef.current || entry.runId !== activeRunRef.current) return;
      if (seenLiveIds.current.has(entry.id) || (entry.sequence !== undefined && entry.sequence <= snapshotSequence.current)) return;
      seenLiveIds.current.add(entry.id);
      liveDuringLoad.current?.push(entry);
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
    const generation = queryGeneration.current;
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
      if (activeRunRef.current !== targetRunId || queryGeneration.current !== generation) return;
      setOlderLogs(page.olderLogs);
      setTotalCount((count) => Math.max(count, page.totalCount));
      setMatchingCount((count) => Math.max(count, page.matchingCount));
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
      if (queryGeneration.current === generation) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (queryGeneration.current === generation) setLoadingOlder(false);
    }
  };

  if (!runId) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[var(--bg-app)] p-6 text-xs text-[var(--text-muted)]">
        请选择一条运行记录以懒加载其日志流。
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-w-0 flex-col bg-[var(--bg-app)]">
      {/* Log Filter & Search Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {STREAM_FILTERS.map((f) => {
            const active = streamFilter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setStreamFilter(f.key)}
                className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-medium transition ${
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold'
                    : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="搜索当前运行日志..."
              className="aw-input w-44 py-1 pl-8 pr-7 text-xs sm:w-56"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchInput('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
            {streamFilter !== 'all' || debouncedSearch
              ? `${logs.length} / 匹配 ${matchingCount}（共 ${totalCount}）`
              : `${logs.length} / 共 ${totalCount} 条`}
          </span>

          <button
            type="button"
            onClick={() => {
              setAutoScroll((v) => !v);
              if (!autoScroll) logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
            }}
            title={autoScroll ? '自动滚底已开启（点击暂停）' : '点击滚到底部并恢复自动滚底'}
            className={`aw-btn px-2 py-1 text-[10.5px] ${autoScroll ? 'aw-btn-success' : ''}`}
          >
            <ArrowDownToLine className="h-3 w-3" />
            滚底
          </button>

          <button
            type="button"
            onClick={() => setRefreshTick((n) => n + 1)}
            title="重新拉取该运行日志"
            className="aw-btn p-1.5 text-[var(--text-secondary)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Scrollable Log Body */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 font-mono text-xs space-y-1">
        {olderLogs && (
          <button
            type="button"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
            className="aw-btn mx-auto mb-3 flex px-3 py-1.5 font-sans text-xs"
          >
            <ChevronUp className="h-3.5 w-3.5" />
            {loadingOlder ? '正在加载更早日志…' : `加载更早日志（还有 ${Math.max(0, matchingCount - logs.length)} 条）`}
          </button>
        )}

        {error ? (
          <div
            className="rounded-lg border p-3 font-sans text-xs"
            style={{
              borderColor: 'var(--danger-border)',
              background: 'var(--danger-soft)',
              color: 'var(--danger)'
            }}
          >
            读取日志失败：{error}
          </div>
        ) : loading && logs.length === 0 ? (
          <div className="text-[var(--text-muted)]">正在按需加载该次运行日志…</div>
        ) : logs.length === 0 ? (
          <div className="text-[var(--text-muted)]">
            {debouncedSearch || streamFilter !== 'all'
              ? '当前筛选条件下没有匹配的日志记录。'
              : runStatus === 'running'
                ? '等待实时输出流...'
                : '该次运行暂无日志记录。'}
          </div>
        ) : (
          logs.map((l) => (
            <div key={l.id} className="flex gap-2 rounded px-1.5 py-0.5 leading-relaxed hover:bg-[var(--bg-hover)]">
              <span className="shrink-0 text-[10.5px] text-[var(--text-muted)] tabular-nums">
                {new Date(l.timestamp).toLocaleTimeString()}
              </span>
              <span
                className="shrink-0 uppercase text-[10.5px] font-semibold"
                style={{ color: streamColor(l.stream) }}
              >
                [{l.stream}]
              </span>
              <pre className="m-0 whitespace-pre-wrap break-all text-[var(--text-primary)]">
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
