import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitMerge,
  LayoutDashboard,
  Layers,
  Lock,
  MessageSquare,
  Play,
  Plus,
  Power,
  ReceiptText,
  RefreshCw,
  Send,
  Settings,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  Wifi,
  WifiOff
} from 'lucide-react';
import { api, connectEventStream } from './api';
import { AgentOverview } from './components/AgentOverview';
import { BillingPage, formatDuration, formatMoney, formatTokens } from './components/BillingPage';
import { NewTaskModal } from './components/NewTaskModal';
import { ProjectsModal } from './components/ProjectsModal';
import { SettingsDrawer } from './components/SettingsDrawer';
import type {
  AgentId,
  AgentRuntimeInfo,
  BillingRunQuery,
  ArtifactRecord,
  BillingSummaryResponse,
  DiffReport,
  HealthResponse,
  ParticipantId,
  ProjectWithStatus,
  TaskDetailResponse,
  TaskRecord,
  TaskStatus,
  WorkbenchSettings
} from './types';

const STATUS_META: Record<TaskStatus, { label: string; cls: string }> = {
  queued: { label: '排队中', cls: 'bg-zinc-700/60 text-zinc-300 border-zinc-600/50' },
  in_progress: { label: '执行中', cls: 'bg-blue-500/15 text-blue-300 border-blue-500/40' },
  waiting_approval: { label: '待审批', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
  ready_for_merge: { label: '待合并', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  done: { label: '已完成', cls: 'bg-teal-500/15 text-teal-300 border-teal-500/40' },
  blocked: { label: '已阻塞', cls: 'bg-orange-500/15 text-orange-300 border-orange-500/40' },
  halted: { label: '已熔断', cls: 'bg-red-500/15 text-red-300 border-red-500/40' }
};

const AGENT_BADGE: Record<ParticipantId, { label: string; cls: string }> = {
  codex: { label: 'Codex', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  antigravity: { label: 'Antigravity', cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40' },
  deepseek: { label: 'DeepSeek', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/40' },
  human: { label: '我 (中控)', cls: 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/40' },
  system: { label: '系统', cls: 'bg-zinc-700/60 text-zinc-300 border-zinc-600/50' },
  all: { label: '全体 Agent', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' }
};

const AGENT_IDS: AgentId[] = ['codex', 'antigravity', 'deepseek'];

type TabKey = 'bus' | 'runs' | 'artifacts' | 'diff';

export default function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [settings, setSettings] = useState<WorkbenchSettings | null>(null);
  const [agentRuntime, setAgentRuntime] = useState<Record<AgentId, AgentRuntimeInfo> | null>(null);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [projects, setProjects] = useState<ProjectWithStatus[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setDetail] = useState<TaskDetailResponse | null>(null);
  const detail = taskDetail?.task.id === selectedTaskId ? taskDetail : null;
  const [detailError, setDetailError] = useState<{ taskId: string; message: string } | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('bus');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [taskDiff, setTaskDiff] = useState<{ taskId: string; report: DiffReport | null; error?: string; loading: boolean } | null>(null);
  const currentDiff = taskDiff?.taskId === selectedTaskId ? taskDiff : null;
  const diff = currentDiff?.report ?? null;
  const diffLoading = currentDiff?.loading ?? false;

  const [showNewTask, setShowNewTask] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const [showTaskModels, setShowTaskModels] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [serverStopped, setServerStopped] = useState(false);
  const [activePage, setActivePage] = useState<'workbench' | 'billing'>(() =>
    window.location.hash === '#billing' ? 'billing' : 'workbench'
  );
  const [billingRange, setBillingRange] = useState<'today' | '7d' | 'all'>('all');
  const [billingRunQuery, setBillingRunQuery] = useState<BillingRunQuery>({});
  const [billingSummary, setBillingSummary] = useState<BillingSummaryResponse | null>(null);
  const [billingLoading, setBillingLoading] = useState(false);

  // Composer state
  const [targetAgent, setTargetAgent] = useState<ParticipantId>('codex');
  const [messageText, setMessageText] = useState('');
  const [approvalNote, setApprovalNote] = useState('');
  const [newArtTitle, setNewArtTitle] = useState('');
  const [newArtKind, setNewArtKind] = useState<ArtifactRecord['kind']>('spec');
  const [newArtContent, setNewArtContent] = useState('');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const runtimePending = useRef(false);
  const diffRequest = useRef<AbortController | null>(null);
  const displayedDiffTask = useRef<string | null>(null);
  const billingRequest = useRef<AbortController | null>(null);
  const [loadingOlder, setLoadingOlder] = useState<string | null>(null);

  const notify = (kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast(null), 3500);
  };

  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await api.listProjects());
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshTopState = async () => {
    try {
      const [h, s, t, p] = await Promise.all([
        api.getHealth(),
        api.getSettings(),
        api.listTasks(),
        api.listProjects()
      ]);
      setHealth(h);
      setSettings(s);
      setTasks(t);
      setProjects(p);
      setSelectedTaskId((current) => current ?? t[0]?.id ?? null);
    } catch (err) {
      notify('err', `无法连接中控后端：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const refreshRuntime = useCallback(async (force = false) => {
    if (runtimePending.current) return;
    runtimePending.current = true;
    try {
      setAgentRuntime(await api.getAgentRuntime(force));
      setQuotaFailed(false);
    } catch {
      setQuotaFailed(true);
    } finally {
      runtimePending.current = false;
    }
  }, []);

  useEffect(() => {
    void refreshTopState();
  }, []);

  useEffect(() => {
    void refreshRuntime();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshRuntime();
    }, 30_000);
    const onVisibilityChange = () => {
      if (!document.hidden) void refreshRuntime();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshRuntime]);

  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    setSelectedRunId(null);
    setMessageText('');
    setApprovalNote('');
    setNewArtTitle('');
    setNewArtContent('');
    if (!selectedTaskId) return;
    const controller = new AbortController();
    void api.getTaskDetail(selectedTaskId, controller.signal).then((d) => {
      if (controller.signal.aborted || d.task.id !== selectedTaskId) return;
      setDetail(d);
      setSelectedRunId(d.runs[0]?.id ?? null);
      setTargetAgent(d.task.leadAgent);
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setDetailError({ taskId: selectedTaskId, message: err instanceof Error ? err.message : String(err) });
    });
    return () => controller.abort();
  }, [selectedTaskId]);

  const refreshBilling = useCallback(async () => {
    billingRequest.current?.abort();
    const controller = new AbortController();
    billingRequest.current = controller;
    setBillingLoading(true);
    try {
      const summary = await api.getBillingSummary(billingRange, billingRunQuery, controller.signal);
      if (!controller.signal.aborted) setBillingSummary(summary);
    } catch {
      // Non-fatal
    } finally {
      if (!controller.signal.aborted) setBillingLoading(false);
    }
  }, [billingRange, billingRunQuery]);

  useEffect(() => {
    void refreshBilling();
    return () => billingRequest.current?.abort();
  }, [refreshBilling]);

  const switchPage = (page: 'workbench' | 'billing') => {
    setActivePage(page);
    window.history.replaceState(null, '', page === 'billing' ? '#billing' : '#workbench');
    if (page === 'billing') {
      void refreshBilling();
    }
  };

  const loadDiff = useCallback(async (taskId: string) => {
    diffRequest.current?.abort();
    const controller = new AbortController();
    diffRequest.current = controller;
    setTaskDiff({ taskId, report: null, loading: true });
    try {
      const report = await api.getDiff(taskId, controller.signal);
      if (!controller.signal.aborted) setTaskDiff({ taskId, report, loading: false });
    } catch (err) {
      if (!controller.signal.aborted) setTaskDiff({ taskId, report: null, loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    displayedDiffTask.current = activeTab === 'diff' ? selectedTaskId : null;
    setTaskDiff(null);
    if (activeTab === 'diff' && selectedTaskId) void loadDiff(selectedTaskId);
    return () => diffRequest.current?.abort();
  }, [activeTab, selectedTaskId, loadDiff]);

  useEffect(() => {
    return connectEventStream(
      (event) => {
        if (event.type === 'project:updated' || event.type === 'project:deleted') {
          void refreshProjects();
          if (event.type === 'project:deleted') {
            setSelectedProjectId((prev) => (prev === event.projectId ? null : prev));
          }
        } else if (event.type === 'task:updated') {
          setTasks((prev) => {
            const exists = prev.some((x) => x.id === event.task.id);
            const next = exists ? prev.map((x) => (x.id === event.task.id ? event.task : x)) : [event.task, ...prev];
            return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          });
          setDetail((prev) => (prev && prev.task.id === event.task.id ? { ...prev, task: event.task } : prev));
          void refreshProjects();
        } else if (event.type === 'task:deleted') {
          setTasks((prev) => prev.filter((x) => x.id !== event.taskId));
          setSelectedTaskId((prev) => (prev === event.taskId ? null : prev));
          void refreshProjects();
        } else if (event.type === 'message:created') {
          setDetail((prev) =>
            prev && prev.task.id === event.message.taskId
              ? { ...prev, messages: [...prev.messages, event.message] }
              : prev
          );
        } else if (event.type === 'artifact:created') {
          setDetail((prev) =>
            prev && prev.task.id === event.artifact.taskId
              ? { ...prev, artifacts: [event.artifact, ...prev.artifacts] }
              : prev
          );
        } else if (event.type === 'lease:updated') {
          setDetail((prev) => (prev && prev.task.id === event.taskId ? { ...prev, leases: event.leases } : prev));
        } else if (event.type === 'run:updated') {
          setDetail((prev) => {
            if (!prev || prev.task.id !== event.run.taskId) return prev;
            const exists = prev.runs.some((r) => r.id === event.run.id);
            const runs = exists
              ? prev.runs.map((r) => (r.id === event.run.id ? event.run : r))
              : [event.run, ...prev.runs];
            return { ...prev, runs };
          });
          if (!selectedRunId && event.run.taskId === selectedTaskId) {
            setSelectedRunId(event.run.id);
          }
          void api.getHealth().then(setHealth).catch(() => undefined);
          void refreshBilling();
          if (event.run.status !== 'running') void refreshRuntime(true);
        } else if (event.type === 'run:log') {
          setDetail((prev) =>
            prev && prev.task.id === event.entry.taskId ? { ...prev, logs: [...prev.logs, event.entry] } : prev
          );
        } else if (event.type === 'settings:updated') {
          setSettings(event.settings);
        }
      },
      setWsConnected
    );
  }, [selectedTaskId, selectedRunId, refreshRuntime, refreshBilling, refreshProjects]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.at(-1)?.id]);

  useEffect(() => {
    if (activeTab === 'runs') {
      logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [detail?.logs.length, activeTab, selectedRunId]);

  const visibleTasks = useMemo(() => {
    if (!selectedProjectId) return tasks;
    return tasks.filter((t) => t.projectId === selectedProjectId);
  }, [tasks, selectedProjectId]);

  const filteredLogs = useMemo(() => {
    if (!detail) return [];
    if (!selectedRunId) return detail.logs;
    return detail.logs.filter((l) => l.runId === selectedRunId);
  }, [detail, selectedRunId]);

  const handleModelChange = async (id: AgentId, model: string | null) => {
    try {
      const saved = await api.setAgentModel(id, model);
      setSettings((current) => {
        if (!current) return saved;
        return { ...current, agents: { ...current.agents, [id]: { ...current.agents[id], model: saved.agents[id].model } } };
      });
      notify('ok', `${AGENT_BADGE[id].label} 模型已更新，下次派发生效`);
      return true;
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !messageText.trim()) return;
    const text = messageText.trim();
    setMessageText('');
    try {
      const res = await api.sendMessage(detail.task.id, { toAgent: targetAgent, content: text, triggerAgent: true });
      if (res.wokenAgents && res.wokenAgents.length > 0) {
        notify('ok', `已发送并唤醒：${res.wokenAgents.map((a) => AGENT_BADGE[a].label).join('、')}`);
      } else if (res.skippedReason) {
        notify('err', `消息已发出，但未唤醒 Agent：${res.skippedReason}`);
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const loadOlderMessages = async () => {
    if (!detail || !detail.messages[0]) return;
    const taskId = detail.task.id;
    setLoadingOlder(taskId);
    try {
      const page = await api.getOlderMessages(taskId, detail.messages[0].id);
      setDetail((current) => {
        if (current?.task.id !== taskId) return current;
        const seen = new Set(current.messages.map(({ id }) => id));
        return { ...current, olderMessages: page.olderMessages, messages: [...page.messages.filter(({ id }) => !seen.has(id)), ...current.messages] };
      });
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder((current) => current === taskId ? null : current);
    }
  };

  const handleQuickDispatch = async (agentId: AgentId) => {
    if (!detail) return;
    const prompt = window.prompt(`直接派发给 ${AGENT_BADGE[agentId].label} 的指令：`, `请查看当前任务上下文和最新消息，继续推进实现并验证。`);
    if (!prompt?.trim()) return;
    try {
      await api.dispatchAgent(detail.task.id, agentId, prompt.trim());
      setActiveTab('runs');
      notify('ok', `已派发给 ${AGENT_BADGE[agentId].label}`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproval = async (decision: 'approve' | 'reject') => {
    if (!detail) return;
    try {
      await api.resolveApproval(detail.task.id, decision, approvalNote.trim(), detail.task.leadAgent);
      setApprovalNote('');
      notify('ok', decision === 'approve' ? '已批准放行并继续执行' : '已拒绝并暂停任务');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const handleMerge = async () => {
    if (!detail) return;
    if (!window.confirm(`确认将分支 ${detail.task.branchName} 合并回 ${detail.task.baseBranch} 并清理工作树吗？`)) {
      return;
    }
    try {
      const res = await api.mergeTask(detail.task.id);
      notify('ok', res.message);
      if (displayedDiffTask.current === detail.task.id) await loadDiff(detail.task.id);
    } catch (err) {
      notify('err', `合并失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePostArtifact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !newArtTitle.trim() || !newArtContent.trim()) return;
    try {
      await api.postArtifact({
        taskId: detail.task.id,
        author: 'human',
        title: newArtTitle.trim(),
        kind: newArtKind,
        content: newArtContent.trim()
      });
      setNewArtTitle('');
      setNewArtContent('');
      notify('ok', '已写入共享黑板');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  };

  const handleShutdown = async () => {
    const activeRuns = health?.agents.reduce((sum, a) => sum + a.activeRuns, 0) ?? 0;
    const promptText =
      activeRuns > 0
        ? `当前有 ${activeRuns} 个 Agent 正在运行！退出服务将强行终止这些子进程，确认继续退出吗？`
        : '确认安全退出 AIWork 后台服务吗？退出后可在更新代码或重新构建后再次启动。';
    if (!window.confirm(promptText)) return;

    setShuttingDown(true);
    try {
      await api.shutdownServer(activeRuns > 0);
      setServerStopped(true);
      setWsConnected(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('仍在运行') || msg.includes('正在运行')) {
        if (window.confirm(`${msg}\n\n点击「确定」强制终止并退出服务。`)) {
          try {
            await api.shutdownServer(true);
            setServerStopped(true);
            setWsConnected(false);
            return;
          } catch (forceErr) {
            notify('err', forceErr instanceof Error ? forceErr.message : String(forceErr));
            return;
          }
        }
      } else {
        notify('err', `退出失败：${msg}`);
      }
    } finally {
      setShuttingDown(false);
    }
  };

  return (
    <div className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/90 bg-zinc-900/70 px-5 py-3 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-cyan-500 shadow-lg shadow-indigo-500/20">
            <Bot className="h-4.5 w-4.5 text-white" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold tracking-tight text-zinc-100">AIWork 多 Agent 编程中控台</h1>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                  wsConnected
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border-red-500/30 bg-red-500/10 text-red-300'
                }`}
              >
                {wsConnected ? <Wifi className="h-2.5 w-2.5" /> : <WifiOff className="h-2.5 w-2.5" />}
                {wsConnected ? '实时在线' : '重连中'}
              </span>
            </div>
            <div className="text-[11px] text-zinc-400">
              MCP 总线: <code className="text-zinc-300">{health?.mcpUrl ?? 'http://127.0.0.1:4388/mcp'}</code>
            </div>
          </div>

          {/* Top-level Page Switcher */}
          <nav aria-label="主导航" className="ml-2 flex items-center rounded-xl border border-zinc-800 bg-zinc-950/80 p-1 text-xs">
            <button
              onClick={() => switchPage('workbench')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                activePage === 'workbench'
                  ? 'bg-zinc-800 text-zinc-100 shadow-xs'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5" />
              中控工作台
            </button>
            <button
              onClick={() => switchPage('billing')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                activePage === 'billing'
                  ? 'bg-indigo-600/90 text-white shadow-xs'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <ReceiptText className="h-3.5 w-3.5" />
              实时消耗账单
              {(billingSummary?.totals.runningCount ?? 0) > 0 && (
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
              )}
            </button>
          </nav>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => { void refreshTopState(); void refreshRuntime(true); }}
            title="刷新 Agent 状态和额度"
            aria-label="刷新 Agent 状态和额度"
            className="rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <Settings className="h-3.5 w-3.5" />
            设置
          </button>
          <button
            onClick={() => setShowNewTask(true)}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-md shadow-indigo-500/20 hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" />
            派发新任务
          </button>
          <button
            onClick={() => void handleShutdown()}
            disabled={shuttingDown}
            title="安全退出 AIWork 后台服务（便于更新后重启）"
            className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-400 hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300 disabled:opacity-50"
          >
            <Power className="h-3.5 w-3.5" />
            {shuttingDown ? '退出中...' : '退出服务'}
          </button>
        </div>
      </header>

      {activePage === 'billing' ? (
        <BillingPage
          summary={billingSummary}
          loading={billingLoading}
          range={billingRange}
          runQuery={billingRunQuery}
          onRunQueryChange={setBillingRunQuery}
          onRangeChange={(next) => {
            setBillingRange(next);
            setBillingRunQuery((current) => ({ ...current, page: 1 }));
          }}
          onRefresh={() => void refreshBilling()}
          onOpenTask={(taskId) => {
            setSelectedTaskId(taskId);
            switchPage('workbench');
          }}
          onCancelRun={(runId) => {
            void api
              .cancelRun(runId)
              .then(() => {
                notify('ok', '已发送停止信号');
                void refreshBilling();
              })
              .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
          }}
        />
      ) : (
        <>
          {settings && (
            <div aria-label="Agent 模型与额度" className="grid shrink-0 snap-x auto-cols-[minmax(250px,76%)] grid-flow-col gap-2.5 overflow-x-auto border-b border-zinc-800 bg-zinc-900/45 px-5 py-2.5 md:grid-flow-row md:grid-cols-3">
              {AGENT_IDS.map((id) => (
                <AgentOverview
                  key={id}
                  config={settings.agents[id]}
                  health={health?.agents.find((agent) => agent.id === id)}
                  runtime={agentRuntime?.[id]}
                  disconnected={quotaFailed}
                  onModelChange={(model) => handleModelChange(id, model)}
                />
              ))}
            </div>
          )}

          {/* Main Layout */}
          <div className="flex flex-1 min-h-0">
        {/* Left Task Sidebar */}
        <aside className="flex w-80 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-900/40">
          {/* Projects Switcher */}
          <div className="border-b border-zinc-800/80 px-3 py-2.5 space-y-2 bg-zinc-950/35">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <FolderGit2 className="h-3.5 w-3.5 text-indigo-400" />
                项目仓库 ({projects.length})
              </span>
              <button
                onClick={() => setShowProjects(true)}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-300 hover:border-indigo-500/40 hover:text-indigo-300"
              >
                管理项目
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                onClick={() => setSelectedProjectId(null)}
                className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                  selectedProjectId === null
                    ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-200'
                    : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                全部 ({tasks.length})
              </button>
              {projects.map((p) => {
                const active = selectedProjectId === p.id;
                return (
                  <button
                    key={p.id}
                    onClick={() => setSelectedProjectId(active ? null : p.id)}
                    title={`${p.repoPath}${p.currentBranch ? `\n分支: ${p.currentBranch}` : ''}${p.verifyCommand ? `\n验证: ${p.verifyCommand}` : ''}`}
                    className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition max-w-[160px] ${
                      active
                        ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-200'
                        : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span className="truncate">{p.name}</span>
                    {p.isGitRepo && p.dirtyCount > 0 && (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title={`${p.dirtyCount} 处未提交`} />
                    )}
                    <span className="text-[10px] text-zinc-500">({p.taskCount})</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              任务看板 ({visibleTasks.length})
            </span>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
            {visibleTasks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center">
                <p className="text-xs text-zinc-400">
                  {selectedProjectId ? '该项目下暂无任务' : '还没有任务'}
                </p>
                <button
                  onClick={() => setShowNewTask(true)}
                  className="mt-3 rounded-lg bg-indigo-600/20 border border-indigo-500/40 px-3 py-1.5 text-xs text-indigo-300 hover:bg-indigo-600/30"
                >
                  + 创建新任务
                </button>
              </div>
            ) : (
              visibleTasks.map((t) => {
                const st = STATUS_META[t.status];
                const selected = t.id === selectedTaskId;
                return (
                  <button
                    key={t.id}
                    onClick={() => setSelectedTaskId(t.id)}
                    className={`w-full rounded-xl border p-3 text-left transition ${
                      selected
                        ? 'border-indigo-500/60 bg-indigo-500/10 shadow-sm'
                        : 'border-zinc-800/80 bg-zinc-900/60 hover:border-zinc-700'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 text-xs font-semibold text-zinc-100">{t.title}</span>
                      <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${st.cls}`}>
                        {st.label}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {t.assignedAgents.map((a) => (
                        <span
                          key={a}
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${AGENT_BADGE[a].cls}`}
                        >
                          {AGENT_BADGE[a].label}
                        </span>
                      ))}
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[10px] text-zinc-500">
                      <span className="truncate font-mono">{t.branchName ?? '直接目录'}</span>
                      <span>
                        接力 {t.hopCount}/{t.maxHops}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Main Detail Pane */}
        <main className="flex flex-1 flex-col min-w-0">
          {!detail && selectedTaskId ? (
            <div role="status" className="m-auto p-6 text-sm text-zinc-400">
              {detailError?.taskId === selectedTaskId ? detailError.message : '正在读取任务详情…'}
            </div>
          ) : !detail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-10 text-center">
              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-8 max-w-lg">
                <Bot className="mx-auto h-10 w-10 text-indigo-400" />
                <h2 className="mt-4 text-base font-semibold text-zinc-100">欢迎来到 AIWork 多 Agent 编程中控台</h2>
                <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                  点击右上角「派发新任务」，即可让 <b>Codex</b>、<b>Antigravity (agy)</b> 与 <b>DeepSeek Harness</b> 在隔离的 Git Worktree 中通过共享 MCP 总线自动互发消息、交接契约、编码并交叉审查。
                </p>
                {health && health.agents.some((a) => !a.available) && (
                  <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-left text-[11px] text-amber-200 space-y-1">
                    <div className="font-semibold">检测到待配置的 CLI：</div>
                    {health.agents
                      .filter((a) => !a.available)
                      .map((a) => (
                        <div key={a.id}>
                          • <b>{a.name}</b>：{a.hint}
                        </div>
                      ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Task Header */}
              <div className="border-b border-zinc-800/80 bg-zinc-900/30 px-6 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <h2 className="text-base font-bold text-zinc-100">{detail.task.title}</h2>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${STATUS_META[detail.task.status].cls}`}
                      >
                        {STATUS_META[detail.task.status].label}
                      </span>
                      <span className="rounded-md bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                        {detail.task.id}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-zinc-400">
                      {detail.task.projectId && projects.find((p) => p.id === detail.task.projectId) && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] text-indigo-300">
                          <FolderGit2 className="h-3 w-3" />
                          {projects.find((p) => p.id === detail.task.projectId)?.name}
                        </span>
                      )}
                      <span className="flex items-center gap-1 font-mono">
                        <GitBranch className="h-3.5 w-3.5 text-zinc-500" />
                        {detail.task.branchName
                          ? `${detail.task.branchName} ← ${detail.task.baseBranch}`
                          : detail.task.repoPath}
                      </span>
                      <span>
                        互聊熔断：{detail.task.hopCount} / {detail.task.maxHops} 轮
                      </span>
                      <span>模式：{detail.task.workflowMode}</span>
                      <button
                        onClick={() => setShowTaskModels((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-indigo-500/50 hover:text-indigo-200"
                      >
                        <SlidersHorizontal className="h-3 w-3 text-indigo-400" />
                        角色模型覆盖
                        {Object.keys(detail.task.modelOverrides ?? {}).length > 0 && (
                          <span className="rounded-full bg-indigo-500/25 px-1.5 text-[10px] text-indigo-200">
                            {Object.keys(detail.task.modelOverrides).length}
                          </span>
                        )}
                      </button>
                    </div>
                  </div>

                  {/* Direct Trigger Buttons */}
                  <div className="flex items-center gap-1.5">
                    {(['codex', 'antigravity', 'deepseek'] as AgentId[]).map((aid) => (
                      <button
                        key={aid}
                        onClick={() => void handleQuickDispatch(aid)}
                        className="flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-indigo-500/60 hover:bg-zinc-800"
                      >
                        <Play className="h-3 w-3 text-indigo-400" />
                        派给 {AGENT_BADGE[aid].label}
                      </button>
                    ))}
                    <button
                      onClick={() => {
                        if (window.confirm('确认删除该任务并清理其 Worktree 吗？')) {
                          void api
                            .deleteTask(detail.task.id)
                            .then(() => notify('ok', '任务已删除'))
                            .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
                        }
                      }}
                      title="删除任务"
                      className="rounded-lg border border-zinc-800 p-1.5 text-zinc-500 hover:border-red-500/40 hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Task-Level Per-Role Model Overrides Panel */}
                {showTaskModels && settings && (
                  <div className="mt-3 rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-3">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-indigo-200">
                      <span className="font-medium">本任务角色模型覆盖（仅影响当前任务下次派发，不改全局默认）</span>
                      <button onClick={() => setShowTaskModels(false)} className="text-zinc-400 hover:text-zinc-200">
                        收起
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {AGENT_IDS.map((aid) => {
                        const globalModel = settings.agents[aid].model ?? agentRuntime?.[aid]?.defaultModel ?? '配置默认';
                        const options = agentRuntime?.[aid]?.models ?? [];
                        const currentOverride = detail.task.modelOverrides?.[aid] ?? '';
                        return (
                          <div key={aid}>
                            <label className="mb-1 block text-[10px] font-semibold text-zinc-300">
                              {AGENT_BADGE[aid].label}
                            </label>
                            <select
                              value={currentOverride}
                              onChange={async (e) => {
                                const val = e.target.value || null;
                                try {
                                  const res = await api.updateTaskModels(detail.task.id, { [aid]: val });
                                  setDetail((prev) => (prev?.task.id === res.task.id ? { ...prev, task: res.task } : prev));
                                  notify('ok', val ? `${AGENT_BADGE[aid].label} 本任务已切换为 ${val}` : `${AGENT_BADGE[aid].label} 已恢复跟随全局模型`);
                                } catch (err) {
                                  notify('err', err instanceof Error ? err.message : String(err));
                                }
                              }}
                              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[11px] text-zinc-100 focus:border-indigo-500 focus:outline-none"
                            >
                              <option value="">跟随全局 ({globalModel})</option>
                              {currentOverride && !options.some((m) => m.id === currentOverride) && (
                                <option value={currentOverride}>{currentOverride}</option>
                              )}
                              {options.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label === m.id ? m.id : `${m.label} · ${m.id}`}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Human Approval / Circuit-Breaker Banner */}
                {(detail.task.status === 'waiting_approval' || detail.task.status === 'halted') && (
                  <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-amber-400 mt-0.5" />
                      <div className="flex-1">
                        <div className="text-xs font-semibold text-amber-200">需要你介入审批</div>
                        <p className="mt-1 text-xs text-amber-100/90">
                          {detail.task.pendingApprovalReason ?? '任务已暂停，请确认是否继续执行。'}
                        </p>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          <input
                            value={approvalNote}
                            onChange={(e) => setApprovalNote(e.target.value)}
                            placeholder="可选：补充指示给 Agent..."
                            className="flex-1 min-w-[200px] rounded-lg border border-amber-500/30 bg-zinc-950/80 px-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
                          />
                          <button
                            onClick={() => void handleApproval('approve')}
                            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            批准继续 (+4轮)
                          </button>
                          <button
                            onClick={() => void handleApproval('reject')}
                            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25"
                          >
                            拒绝暂停
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Tabs */}
                <div className="mt-4 flex items-center gap-1 border-b border-zinc-800 -mb-4">
                  {[
                    { key: 'bus' as TabKey, label: `互聊总线 (${detail.messages.length})`, icon: MessageSquare },
                    { key: 'runs' as TabKey, label: `实时运行流 (${detail.runs.length})`, icon: Terminal },
                    {
                      key: 'artifacts' as TabKey,
                      label: `共享黑板 (${detail.artifacts.length} · 锁 ${detail.leases.length})`,
                      icon: Layers
                    },
                    { key: 'diff' as TabKey, label: '代码 Diff & 合并', icon: FileCode2 }
                  ].map((tab) => {
                    const Icon = tab.icon;
                    const active = activeTab === tab.key;
                    return (
                      <button
                        key={tab.key}
                        onClick={() => setActiveTab(tab.key)}
                        className={`flex items-center gap-1.5 border-b-2 px-3.5 py-2.5 text-xs font-medium transition ${
                          active
                            ? 'border-indigo-500 text-indigo-300'
                            : 'border-transparent text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Tab Content */}
              <div className="flex-1 min-h-0 overflow-hidden">
                {/* 1. Message Bus Tab */}
                {activeTab === 'bus' && (
                  <div className="flex h-full flex-col">
                    <div className="flex-1 overflow-y-auto p-5 space-y-3">
                      {detail.olderMessages && (
                        <button type="button" disabled={loadingOlder === detail.task.id} onClick={() => void loadOlderMessages()}
                          className="mx-auto block rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50">
                          {loadingOlder === detail.task.id ? '正在加载…' : '加载更多早期消息'}
                        </button>
                      )}
                      {detail.messages.map((m) => {
                        const fromMeta = AGENT_BADGE[m.fromAgent] ?? AGENT_BADGE.system;
                        const toMeta = AGENT_BADGE[m.toAgent] ?? AGENT_BADGE.all;
                        return (
                          <div
                            key={m.id}
                            className={`rounded-xl border p-3.5 ${
                              m.kind === 'approval_request'
                                ? 'border-amber-500/40 bg-amber-500/5'
                                : m.fromAgent === 'human'
                                  ? 'border-fuchsia-500/30 bg-fuchsia-500/5'
                                  : 'border-zinc-800/90 bg-zinc-900/60'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <div className="flex items-center gap-1.5">
                                <span className={`rounded border px-1.5 py-0.5 font-semibold ${fromMeta.cls}`}>
                                  {fromMeta.label}
                                </span>
                                <span className="text-zinc-500">→</span>
                                <span className={`rounded border px-1.5 py-0.5 ${toMeta.cls}`}>{toMeta.label}</span>
                                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                  {m.kind}
                                </span>
                                {m.artifactId && (
                                  <button
                                    onClick={() => setActiveTab('artifacts')}
                                    className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300 hover:underline"
                                  >
                                    📎 {m.artifactId}
                                  </button>
                                )}
                              </div>
                              <span className="font-mono text-[10px] text-zinc-500">
                                {new Date(m.createdAt).toLocaleTimeString()}
                              </span>
                            </div>
                            <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-zinc-200">
                              {m.content}
                            </pre>
                          </div>
                        );
                      })}
                      <div ref={messagesEndRef} />
                    </div>

                    {/* Composer */}
                    <form onSubmit={handleSendMessage} className="border-t border-zinc-800 bg-zinc-900/60 p-4">
                      <div className="flex items-center gap-2">
                        <select
                          value={targetAgent}
                          onChange={(e) => setTargetAgent(e.target.value as ParticipantId)}
                          className="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
                        >
                          <option value="codex">@Codex</option>
                          <option value="antigravity">@Antigravity</option>
                          <option value="deepseek">@DeepSeek</option>
                          <option value="all">@全体 Agent</option>
                        </select>
                        <input
                          value={messageText}
                          onChange={(e) => setMessageText(e.target.value)}
                          placeholder="输入指令或插话内容，发送后会自动唤醒目标 Agent 执行..."
                          className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
                        />
                        <button
                          type="submit"
                          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                        >
                          <Send className="h-3.5 w-3.5" />
                          发送并唤醒
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {/* 2. Live Runs & Logs Tab */}
                {activeTab === 'runs' && (
                  <div className="flex h-full">
                    <div className="w-72 shrink-0 border-r border-zinc-800 overflow-y-auto p-3 space-y-2">
                      {detail.runs.length === 0 ? (
                        <div className="p-4 text-center text-xs text-zinc-500">暂无运行记录</div>
                      ) : (
                        detail.runs.map((r) => (
                          <div
                            key={r.id}
                            onClick={() => setSelectedRunId(r.id)}
                            className={`cursor-pointer rounded-xl border p-3 transition ${
                              selectedRunId === r.id
                                ? 'border-indigo-500/60 bg-indigo-500/10'
                                : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${AGENT_BADGE[r.agentId].cls}`}>
                                {AGENT_BADGE[r.agentId].label}
                              </span>
                              <span className="text-[10px] font-mono text-zinc-400">{r.status}</span>
                            </div>
                            <div className="mt-1.5 flex items-center justify-between text-[10px] text-zinc-500">
                              <span>触发: {r.trigger}</span>
                              <span>{new Date(r.startedAt).toLocaleTimeString()}</span>
                            </div>
                            {(r.totalTokens > 0 || r.durationMs > 0) && (
                              <div className="mt-1.5 flex items-center justify-between border-t border-zinc-800/80 pt-1.5 font-mono text-[10px] text-zinc-400">
                                <span>{formatTokens(r.totalTokens)} tok · {formatDuration(r.durationMs)}</span>
                                <span className={r.billingMode === 'api' ? 'text-sky-300' : 'text-indigo-300'}>
                                  {r.billingMode === 'api'
                                    ? formatMoney(r.costCny, 'CNY')
                                    : formatMoney(r.costUsd, 'USD')}
                                </span>
                              </div>
                            )}
                            {r.status === 'running' && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void api
                                    .cancelRun(r.id)
                                    .then(() => notify('ok', '已发送停止信号'))
                                    .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
                                }}
                                className="mt-2 flex w-full items-center justify-center gap-1 rounded-lg border border-red-500/40 bg-red-500/15 py-1 text-[11px] text-red-300 hover:bg-red-500/25"
                              >
                                <Square className="h-3 w-3" />
                                强行终止进程
                              </button>
                            )}
                          </div>
                        ))
                      )}
                    </div>

                    <div className="flex-1 overflow-y-auto bg-zinc-950 p-4 font-mono text-xs space-y-1.5">
                      {filteredLogs.length === 0 ? (
                        <div className="text-zinc-600">等待实时输出流...</div>
                      ) : (
                        filteredLogs.map((l) => (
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
                            <pre className="whitespace-pre-wrap break-all text-zinc-200">{l.text}</pre>
                          </div>
                        ))
                      )}
                      <div ref={logsEndRef} />
                    </div>
                  </div>
                )}

                {/* 3. Shared Blackboard (Artifacts & File Leases) */}
                {activeTab === 'artifacts' && (
                  <div className="grid h-full grid-cols-1 lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-zinc-800 overflow-hidden">
                    <div className="lg:col-span-2 overflow-y-auto p-5 space-y-3">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        共享黑板产物（契约 / 方案 / Review 报告）
                      </h3>
                      {detail.artifacts.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-500">
                          暂无产物。Agent 调用 MCP 的 <code>post_artifact</code> 或你在右侧手动发布后会显示在这里。
                        </div>
                      ) : (
                        detail.artifacts.map((art) => (
                          <div key={art.id} className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-indigo-300">
                                  {art.kind}
                                </span>
                                <span className="text-xs font-semibold text-zinc-100">{art.title}</span>
                              </div>
                              <span className="font-mono text-[10px] text-zinc-500">
                                {art.id} · {art.author}
                              </span>
                            </div>
                            <pre className="mt-2.5 max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg bg-zinc-950 p-3 text-xs text-zinc-300">
                              {art.content}
                            </pre>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="overflow-y-auto p-5 space-y-5 bg-zinc-900/20">
                      <div>
                        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                          <Lock className="h-3.5 w-3.5" />
                          活跃文件租约锁 ({detail.leases.length})
                        </h3>
                        <div className="mt-2.5 space-y-2">
                          {detail.leases.length === 0 ? (
                            <div className="text-xs text-zinc-500">当前无活跃文件锁</div>
                          ) : (
                            detail.leases.map((lease) => (
                              <div key={lease.id} className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-xs">
                                <div className="flex items-center justify-between">
                                  <span className={`rounded border px-1.5 py-0.5 text-[10px] ${AGENT_BADGE[lease.agentId].cls}`}>
                                    {AGENT_BADGE[lease.agentId].label}
                                  </span>
                                  <span className="text-[10px] text-zinc-500">{lease.reason}</span>
                                </div>
                                <div className="mt-1.5 font-mono text-[11px] text-zinc-300">{lease.pathPattern}</div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      <form onSubmit={handlePostArtifact} className="space-y-2.5 border-t border-zinc-800 pt-4">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                          手动发布黑板文档
                        </h3>
                        <input
                          value={newArtTitle}
                          onChange={(e) => setNewArtTitle(e.target.value)}
                          placeholder="标题，例如：接口契约 v1"
                          className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100"
                        />
                        <select
                          value={newArtKind}
                          onChange={(e) => setNewArtKind(e.target.value as ArtifactRecord['kind'])}
                          className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200"
                        >
                          <option value="spec">设计方案 (spec)</option>
                          <option value="contract">接口契约 (contract)</option>
                          <option value="review">审查意见 (review)</option>
                          <option value="note">补充说明 (note)</option>
                        </select>
                        <textarea
                          rows={5}
                          value={newArtContent}
                          onChange={(e) => setNewArtContent(e.target.value)}
                          placeholder="输入共享给所有 Agent 的规范、接口定义或背景信息..."
                          className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                        />
                        <button
                          type="submit"
                          className="w-full rounded-lg bg-zinc-800 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
                        >
                          发布到共享黑板
                        </button>
                      </form>
                    </div>
                  </div>
                )}

                {/* 4. Git Diff & Merge Tab */}
                {activeTab === 'diff' && (
                  <div className="flex h-full flex-col">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/40 px-5 py-3">
                      <div className="flex items-center gap-3 text-xs">
                        <button
                          onClick={() => void loadDiff(detail.task.id)}
                          className="flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-800"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${diffLoading ? 'animate-spin' : ''}`} />
                          刷新 Diff
                        </button>
                        {diff?.mergeCheck && (
                          <span
                            className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] ${
                              diff.mergeCheck.clean
                                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                                : 'border-red-500/40 bg-red-500/10 text-red-300'
                            }`}
                          >
                            {diff.mergeCheck.clean ? (
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            ) : (
                              <AlertTriangle className="h-3.5 w-3.5" />
                            )}
                            {diff.mergeCheck.message}
                          </span>
                        )}
                      </div>

                      {detail.task.branchName && (
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => {
                              if (window.confirm('确认丢弃当前 Worktree 的所有未合并改动吗？')) {
                                void api
                                  .discardWorktree(detail.task.id)
                                  .then(() => notify('ok', '已丢弃工作树'))
                                  .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
                              }
                            }}
                            className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300 hover:bg-red-500/20"
                          >
                            丢弃工作树
                          </button>
                          <button
                            onClick={() => void handleMerge()}
                            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            <GitMerge className="h-3.5 w-3.5" />
                            提交并合并回 {detail.task.baseBranch}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex-1 overflow-y-auto p-5 space-y-4">
                      {!diff ? (
                        <div className="text-xs text-zinc-400">{currentDiff?.error ?? '正在加载 Git 变更…'}</div>
                      ) : !diff.isGitRepo ? (
                        <div className="text-xs text-zinc-400">当前目标目录不是 Git 仓库。</div>
                      ) : !diff.hasChanges ? (
                        <div className="rounded-xl border border-dashed border-zinc-800 p-8 text-center text-xs text-zinc-500">
                          当前工作树尚无代码变更。
                        </div>
                      ) : (
                        <>
                          {diff.statusLines.length > 0 && (
                            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5">
                              <div className="text-xs font-semibold text-zinc-300 mb-2">
                                变更文件 ({diff.statusLines.length})
                              </div>
                              <pre className="font-mono text-xs text-zinc-300">{diff.statusLines.join('\n')}</pre>
                            </div>
                          )}

                          <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs overflow-x-auto">
                            {(diff.diffText || '(仅含未跟踪的新文件，合并时将自动纳入提交)').split('\n').map((line, i) => (
                              <div
                                key={i}
                                className={
                                  line.startsWith('+') && !line.startsWith('+++')
                                    ? 'bg-emerald-500/10 text-emerald-300'
                                    : line.startsWith('-') && !line.startsWith('---')
                                      ? 'bg-red-500/10 text-red-300'
                                      : line.startsWith('@@')
                                        ? 'text-indigo-400 mt-1'
                                        : 'text-zinc-400'
                                }
                              >
                                {line || ' '}
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </main>
      </div>
        </>
      )}

      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 rounded-xl border px-4 py-2.5 text-xs font-medium shadow-2xl ${
            toast.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/90 text-emerald-200'
              : 'border-red-500/40 bg-red-950/90 text-red-200'
          }`}
        >
          {toast.text}
        </div>
      )}

      {showNewTask && settings && (
        <NewTaskModal
          projects={projects}
          activeProjectId={selectedProjectId}
          settings={settings}
          agentRuntime={agentRuntime}
          onClose={() => setShowNewTask(false)}
          onCreate={async (payload) => {
            const res = await api.createTask(payload);
            setSelectedTaskId(res.task.id);
            void refreshProjects();
            if (res.startError) notify('err', `任务已创建，自动派发失败：${res.startError}`);
            else notify('ok', `已创建任务 ${res.task.id}`);
          }}
        />
      )}

      {showProjects && (
        <ProjectsModal
          projects={projects}
          onClose={() => setShowProjects(false)}
          onCreate={async (payload) => {
            const created = await api.createProject(payload);
            await refreshProjects();
            setSelectedProjectId(created.id);
            notify('ok', `已添加项目「${created.name}」`);
          }}
          onUpdate={async (id, payload) => {
            const updated = await api.updateProject(id, payload);
            await refreshProjects();
            notify('ok', `已更新项目「${updated.name}」`);
          }}
          onDelete={async (id) => {
            await api.deleteProject(id);
            await refreshProjects();
            notify('ok', '已移除项目收藏');
          }}
        />
      )}

      {serverStopped && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/90 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center shadow-2xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-700 bg-zinc-800/80 text-zinc-200">
              <Power className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-zinc-100">AIWork 服务已安全退出</h2>
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">
              所有后台 Agent 子进程已清理，数据库状态已安全落盘。现在可以更新代码或重新构建。
            </p>
            <div className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-left text-[11px] text-zinc-400 space-y-1">
              <div>• 双击项目根目录下的 <code className="text-zinc-200">启动AIWork.cmd</code> 立即启动</div>
              <div>• 双击项目根目录下的 <code className="text-zinc-200">更新并重启AIWork.cmd</code> 构建并重启</div>
              <div>• 或终端运行 <code className="text-zinc-200">npm.cmd run restart</code></div>
            </div>
            <button
              onClick={async () => {
                try {
                  await api.getHealth();
                  setServerStopped(false);
                  void refreshTopState();
                  void refreshRuntime(true);
                } catch {
                  notify('err', '服务尚未重新启动，请先运行启动脚本。');
                }
              }}
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新连接
            </button>
          </div>
        </div>
      )}

      {showSettings && settings && (
        <SettingsDrawer
          settings={settings}
          mcpUrl={health?.mcpUrl ?? `http://127.0.0.1:${settings.port}/mcp`}
          onClose={() => setShowSettings(false)}
          onSave={async (next) => {
            setSettings(await api.saveSettings(next));
            void refreshRuntime(true);
            const h = await api.getHealth();
            setHealth(h);
            notify('ok', '配置已保存');
          }}
        />
      )}
    </div>
  );
}
