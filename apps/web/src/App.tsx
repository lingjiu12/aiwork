import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitMerge,
  LayoutDashboard,
  Layers,
  Lock,
  Menu,
  MessageSquare,
  Moon,
  PanelRight,
  Play,
  Plus,
  Power,
  ReceiptText,
  RefreshCw,
  Scale,
  Search,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Sun,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
  XCircle
} from 'lucide-react';
import { api, connectEventStream } from './api';
import { ConfirmModal, DirectDispatchModal, type ConfirmDialogState } from './components/ActionModals';
import { AgentOverview } from './components/AgentOverview';
import { ApprovalCard } from './components/ApprovalCard';
import { BillingPage, formatDuration, formatMoney, formatTokens } from './components/BillingPage';
import { DiffViewer, parseUnifiedDiff } from './components/DiffViewer';
import { MarkdownView } from './components/MarkdownView';
import { NewTaskModal } from './components/NewTaskModal';
import { ProjectsModal } from './components/ProjectsModal';
import { RunLogsPane } from './components/RunLogsPane';
import { SettingsDrawer } from './components/SettingsDrawer';
import type {
  AgentId,
  AgentRuntimeInfo,
  ArtifactRecord,
  BillingRunQuery,
  BillingSummaryResponse,
  DiffReport,
  HealthResponse,
  ParticipantId,
  ProjectWithStatus,
  RunLogEntry,
  ServerEvent,
  TaskDetailResponse,
  TaskRecord,
  TaskStatus,
  WorkbenchSettings
} from './types';

type ThemeMode = 'dark' | 'light';
type TabKey = 'bus' | 'runs' | 'artifacts' | 'diff';

const AGENT_IDS: AgentId[] = ['codex', 'antigravity', 'deepseek'];

const STATUS_META: Record<TaskStatus, { label: string; fg: string; bg: string; border: string }> = {
  queued: { label: '排队中', fg: 'var(--text-secondary)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' },
  in_progress: { label: '执行中', fg: 'var(--info)', bg: 'var(--info-soft)', border: 'var(--info-border)' },
  waiting_approval: { label: '待审批', fg: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' },
  ready_for_merge: { label: '待合并', fg: 'var(--success)', bg: 'var(--success-soft)', border: 'var(--success-border)' },
  done: { label: '已完成', fg: 'var(--text-muted)', bg: 'var(--bg-hover)', border: 'var(--border-subtle)' },
  blocked: { label: '已阻塞', fg: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' },
  halted: { label: '已熔断', fg: 'var(--danger)', bg: 'var(--danger-soft)', border: 'var(--danger-border)' }
};

const AGENT_META: Record<
  ParticipantId,
  { label: string; short: string; color: string; soft: string; border: string }
> = {
  codex: {
    label: 'Codex',
    short: 'CX',
    color: 'var(--agent-codex)',
    soft: 'var(--agent-codex-soft)',
    border: 'var(--agent-codex-border)'
  },
  antigravity: {
    label: 'Antigravity',
    short: 'AG',
    color: 'var(--agent-agy)',
    soft: 'var(--agent-agy-soft)',
    border: 'var(--agent-agy-border)'
  },
  deepseek: {
    label: 'DeepSeek',
    short: 'DS',
    color: 'var(--agent-ds)',
    soft: 'var(--agent-ds-soft)',
    border: 'var(--agent-ds-border)'
  },
  human: {
    label: '我 (中控)',
    short: '我',
    color: 'var(--agent-human)',
    soft: 'var(--agent-human-soft)',
    border: 'var(--agent-human-border)'
  },
  system: {
    label: '系统',
    short: 'SYS',
    color: 'var(--text-secondary)',
    soft: 'var(--bg-hover)',
    border: 'var(--border-subtle)'
  },
  all: {
    label: '全体 Agent',
    short: 'ALL',
    color: 'var(--warning)',
    soft: 'var(--warning-soft)',
    border: 'var(--warning-border)'
  }
};

function readInitialTheme(): ThemeMode {
  try {
    return window.localStorage.getItem('aiwork:theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function summarizeAgentQuota(runtime?: AgentRuntimeInfo): { label: string; percent: number | null } {
  const first = runtime?.quota?.metrics[0];
  if (!first) return { label: '--', percent: null };
  if (first.remainingPercent != null) {
    return { label: `${Math.round(first.remainingPercent)}%`, percent: first.remainingPercent };
  }
  return { label: first.value, percent: null };
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [settings, setSettings] = useState<WorkbenchSettings | null>(null);
  const [agentRuntime, setAgentRuntime] = useState<Record<AgentId, AgentRuntimeInfo> | null>(null);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const [projects, setProjects] = useState<ProjectWithStatus[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [taskSearch, setTaskSearch] = useState('');
  const [hideDone, setHideDone] = useState(false);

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
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split'>('unified');
  const [focusDiffFile, setFocusDiffFile] = useState<string | null>(null);

  // Overlays, popovers & responsive drawers
  const [showQuotaPopover, setShowQuotaPopover] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [showNewTask, setShowNewTask] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const [showTaskModels, setShowTaskModels] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showDirectDispatch, setShowDirectDispatch] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);

  const [shuttingDown, setShuttingDown] = useState(false);
  const [serverStopped, setServerStopped] = useState(false);
  const [activePage, setActivePage] = useState<'workbench' | 'billing'>(() =>
    window.location.hash === '#billing' ? 'billing' : 'workbench'
  );
  const [billingRange, setBillingRange] = useState<'today' | '7d' | 'all'>('all');
  const [billingRunQuery, setBillingRunQuery] = useState<BillingRunQuery>({});
  const [billingSummary, setBillingSummary] = useState<BillingSummaryResponse | null>(null);
  const [billingLoading, setBillingLoading] = useState(false);

  // Composer & Actions state
  const [targetAgent, setTargetAgent] = useState<ParticipantId>('codex');
  const [messageText, setMessageText] = useState('');
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [verifyCommandInput, setVerifyCommandInput] = useState('');
  const [verifyingTaskId, setVerifyingTaskId] = useState<string | null>(null);
  const [showVerifyOutput, setShowVerifyOutput] = useState(false);
  const [selectedDiffAgent, setSelectedDiffAgent] = useState<AgentId | null>(null);
  const [judgeAgent, setJudgeAgent] = useState<AgentId>('antigravity');
  const [comparingTaskId, setComparingTaskId] = useState<string | null>(null);
  const [desktopNotify, setDesktopNotify] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('aiwork:desktop-notify');
      if (saved === '1') return typeof Notification !== 'undefined' && Notification.permission === 'granted';
      if (saved === '0') return false;
      return typeof Notification !== 'undefined' && Notification.permission === 'granted';
    } catch {
      return false;
    }
  });
  const [newArtTitle, setNewArtTitle] = useState('');
  const [newArtKind, setNewArtKind] = useState<ArtifactRecord['kind']>('spec');
  const [newArtContent, setNewArtContent] = useState('');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const quotaPopoverRef = useRef<HTMLDivElement>(null);
  const liveLogListeners = useRef(new Set<(entry: RunLogEntry) => void>());
  const registerLogListener = useCallback((listener: (entry: RunLogEntry) => void) => {
    liveLogListeners.current.add(listener);
    return () => {
      liveLogListeners.current.delete(listener);
    };
  }, []);
  const runtimePending = useRef(false);
  const diffRequest = useRef<AbortController | null>(null);
  const displayedDiffTask = useRef<string | null>(null);
  const billingRequest = useRef<AbortController | null>(null);
  const taskStatusRef = useRef<Map<string, TaskStatus>>(new Map());
  const desktopNotifyRef = useRef(desktopNotify);
  desktopNotifyRef.current = desktopNotify;
  const [loadingOlder, setLoadingOlder] = useState<string | null>(null);
  const serverEventHandler = useRef<(event: ServerEvent) => void>(() => {});

  // Sync theme attribute to <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem('aiwork:theme', theme);
    } catch {}
  }, [theme]);

  // Close quota popover on outside click or Escape
  useEffect(() => {
    if (!showQuotaPopover) return;
    const onClick = (e: MouseEvent) => {
      if (quotaPopoverRef.current && !quotaPopoverRef.current.contains(e.target as Node)) {
        setShowQuotaPopover(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowQuotaPopover(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [showQuotaPopover]);

  // Global keyboard shortcut: 'N' opens New Task modal when not typing
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'n' && e.key !== 'N') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (showNewTask || showProjects || showSettings || showDirectDispatch || confirmDialog) return;
      e.preventDefault();
      setShowNewTask(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showNewTask, showProjects, showSettings, showDirectDispatch, confirmDialog]);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((cur) => (cur?.text === text ? null : cur));
    }, 3500);
  }, []);

  const toggleTheme = () => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    notify('ok', next === 'dark' ? '已切换至 Obsidian 炭黑主题' : '已切换至 Swiss 冷白主题');
  };

  const toggleDesktopNotify = async () => {
    if (typeof Notification === 'undefined') {
      notify('err', '当前浏览器不支持桌面通知。');
      return;
    }
    if (desktopNotify) {
      setDesktopNotify(false);
      try {
        window.localStorage.setItem('aiwork:desktop-notify', '0');
      } catch {}
      notify('ok', '已关闭桌面通知提醒');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm === 'granted') {
      setDesktopNotify(true);
      try {
        window.localStorage.setItem('aiwork:desktop-notify', '1');
      } catch {}
      notify('ok', '已开启桌面通知（审批、熔断与待合并时自动提醒）');
    } else {
      notify('err', '浏览器拒绝了桌面通知权限，请在地址栏权限设置中允许通知。');
    }
  };

  const fireDesktopAlert = useCallback((task: TaskRecord, heading: string, body: string) => {
    if (!desktopNotifyRef.current || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(heading, {
        body: body.slice(0, 180),
        tag: `aiwork-${task.id}-${task.status}`
      });
      n.onclick = () => {
        window.focus();
        setSelectedTaskId(task.id);
        setActivePage('workbench');
        window.history.replaceState(null, '', '#workbench');
        n.close();
      };
    } catch {
      // Non-fatal
    }
  }, []);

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
      const nextMap = new Map<string, TaskStatus>();
      for (const item of t) nextMap.set(item.id, item.status);
      taskStatusRef.current = nextMap;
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
    setVerifyCommandInput('');
    setShowVerifyOutput(false);
    setSelectedDiffAgent(null);
    setFocusDiffFile(null);
    setNewArtTitle('');
    setNewArtContent('');
    if (!selectedTaskId) return;
    const controller = new AbortController();
    void api
      .getTaskDetail(selectedTaskId, controller.signal)
      .then((d) => {
        if (controller.signal.aborted || d.task.id !== selectedTaskId) return;
        setDetail(d);
        setSelectedRunId(d.runs[0]?.id ?? null);
        setTargetAgent(d.task.leadAgent);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setDetailError({ taskId: selectedTaskId, message: err instanceof Error ? err.message : String(err) });
        }
      });
    return () => controller.abort();
  }, [selectedTaskId]);

  const activeTaskProject = useMemo(() => {
    if (!detail) return null;
    return (
      (detail.task.projectId ? projects.find((p) => p.id === detail.task.projectId) : null) ??
      projects.find((p) => p.repoPath.toLowerCase() === detail.task.repoPath.toLowerCase()) ??
      null
    );
  }, [detail, projects]);

  useEffect(() => {
    if (!detail) return;
    const defaultCmd = detail.task.lastVerification?.command ?? activeTaskProject?.verifyCommand ?? '';
    setVerifyCommandInput((prev) => (prev ? prev : defaultCmd));
  }, [detail?.task.id, activeTaskProject?.verifyCommand, detail?.task.lastVerification?.command]);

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

  const perAgentWorkspaces = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return [];
    const order = Array.from(new Set([...detail.task.assignedAgents, ...AGENT_IDS]));
    return order
      .map((aid) => detail.task.agentWorkspaces?.[aid])
      .filter((ws): ws is NonNullable<typeof ws> => Boolean(ws));
  }, [detail]);

  const activePerAgentWorkspaces = useMemo(
    () => perAgentWorkspaces.filter((ws) => ws.status === 'active'),
    [perAgentWorkspaces]
  );

  const effectiveDiffAgent: AgentId | undefined = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return undefined;
    if (selectedDiffAgent && detail.task.agentWorkspaces?.[selectedDiffAgent]) return selectedDiffAgent;
    return activePerAgentWorkspaces[0]?.agentId ?? perAgentWorkspaces[0]?.agentId ?? detail.task.assignedAgents[0];
  }, [detail, selectedDiffAgent, activePerAgentWorkspaces, perAgentWorkspaces]);

  const currentWorkspace = useMemo(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent' || !effectiveDiffAgent) return null;
    return detail.task.agentWorkspaces?.[effectiveDiffAgent] ?? null;
  }, [detail, effectiveDiffAgent]);

  const currentVerification =
    detail?.task.isolationMode === 'per_agent'
      ? (currentWorkspace?.lastVerification ?? null)
      : (detail?.task.lastVerification ?? null);

  useEffect(() => {
    if (!detail || detail.task.isolationMode !== 'per_agent') return;
    const candidates = activePerAgentWorkspaces.map((ws) => ws.agentId);
    const nonCompetitor = (['antigravity', 'codex', 'deepseek'] as AgentId[]).find(
      (aid) => !candidates.includes(aid) && settings?.agents[aid]?.enabled !== false
    );
    if (nonCompetitor) setJudgeAgent(nonCompetitor);
  }, [detail?.task.id, activePerAgentWorkspaces.map((w) => w.agentId).join(','), settings]);

  const loadDiff = useCallback(async (taskId: string, agentId?: AgentId) => {
    diffRequest.current?.abort();
    const controller = new AbortController();
    diffRequest.current = controller;
    setTaskDiff({ taskId, report: null, loading: true });
    try {
      const report = await api.getDiff(taskId, controller.signal, agentId);
      if (!controller.signal.aborted) setTaskDiff({ taskId, report, loading: false });
    } catch (err) {
      if (!controller.signal.aborted) {
        setTaskDiff({ taskId, report: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }, []);

  useEffect(() => {
    displayedDiffTask.current = activeTab === 'diff' ? selectedTaskId : null;
    if (activeTab === 'diff' && selectedTaskId && detail?.task.id === selectedTaskId) {
      void loadDiff(selectedTaskId, effectiveDiffAgent);
    }
    return () => diffRequest.current?.abort();
  }, [activeTab, selectedTaskId, detail?.task.id, effectiveDiffAgent, loadDiff]);

  serverEventHandler.current = (event) => {
        if (event.type === 'project:updated' || event.type === 'project:deleted') {
          void refreshProjects();
          if (event.type === 'project:deleted') {
            setSelectedProjectId((prev) => (prev === event.projectId ? null : prev));
          }
        } else if (event.type === 'task:updated') {
          const prevStatus = taskStatusRef.current.get(event.task.id);
          taskStatusRef.current.set(event.task.id, event.task.status);
          if (prevStatus !== event.task.status) {
            if (event.task.status === 'waiting_approval' || event.task.status === 'halted') {
              const title =
                event.task.pendingApproval?.title ?? (event.task.status === 'halted' ? '任务触发熔断' : '需要人工审批');
              const body = event.task.pendingApproval?.reason ?? event.task.pendingApprovalReason ?? event.task.title;
              fireDesktopAlert(event.task, `AIWork ${title}：${event.task.title}`, body);
            } else if (event.task.status === 'ready_for_merge') {
              fireDesktopAlert(
                event.task,
                `AIWork 任务待验收合并：${event.task.title}`,
                'Agent 已标记完成，可前往 Diff 页签执行验收并合并。'
              );
            }
          }
          setTasks((prev) => {
            const exists = prev.some((x) => x.id === event.task.id);
            const next = exists ? prev.map((x) => (x.id === event.task.id ? event.task : x)) : [event.task, ...prev];
            return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          });
          setDetail((prev) => (prev && prev.task.id === event.task.id ? { ...prev, task: event.task } : prev));
          void refreshProjects();
        } else if (event.type === 'task:deleted') {
          taskStatusRef.current.delete(event.taskId);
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
          for (const listener of liveLogListeners.current) {
            listener(event.entry);
          }
        } else if (event.type === 'settings:updated') {
          setSettings(event.settings);
        }
  };

  useEffect(() => connectEventStream((event) => serverEventHandler.current(event), setWsConnected), []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.at(-1)?.id]);

  const pendingApprovalTasks = useMemo(
    () => tasks.filter((t) => t.status === 'waiting_approval' || t.status === 'halted'),
    [tasks]
  );

  const visibleTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return tasks.filter((t) => {
      if (selectedProjectId && t.projectId !== selectedProjectId) return false;
      if (hideDone && t.status === 'done') return false;
      if (q) {
        const hay = `${t.title} ${t.id} ${t.branchName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, selectedProjectId, hideDone, taskSearch]);

  const taskTotals = useMemo(() => {
    if (!detail) return { tokens: 0, costUsd: 0, costCny: 0 };
    return detail.runs.reduce(
      (acc, r) => ({
        tokens: acc.tokens + (r.totalTokens || 0),
        costUsd: acc.costUsd + (r.billingMode === 'api' ? 0 : r.costUsd || 0),
        costCny: acc.costCny + (r.billingMode === 'api' ? r.costCny || 0 : 0)
      }),
      { tokens: 0, costUsd: 0, costCny: 0 }
    );
  }, [detail]);

  const parsedDiffFiles = useMemo(() => (diff?.diffText ? parseUnifiedDiff(diff.diffText) : []), [diff?.diffText]);

  const handleModelChange = async (id: AgentId, model: string | null) => {
    try {
      const saved = await api.setAgentModel(id, model);
      setSettings((current) => {
        if (!current) return saved;
        return {
          ...current,
          agents: { ...current.agents, [id]: { ...current.agents[id], model: saved.agents[id].model } }
        };
      });
      notify('ok', `${AGENT_META[id].label} 模型已更新，下次派发生效`);
      return true;
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!detail || !messageText.trim()) return;
    const text = messageText.trim();
    setMessageText('');
    try {
      const res = await api.sendMessage(detail.task.id, { toAgent: targetAgent, content: text, triggerAgent: true });
      if (res.wokenAgents && res.wokenAgents.length > 0) {
        notify('ok', `已发送并唤醒：${res.wokenAgents.map((a) => AGENT_META[a].label).join('、')}`);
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
        return {
          ...current,
          olderMessages: page.olderMessages,
          messages: [...page.messages.filter(({ id }) => !seen.has(id)), ...current.messages]
        };
      });
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder((current) => (current === taskId ? null : current));
    }
  };

  const handleDirectDispatch = async (agentId: AgentId, prompt: string) => {
    if (!detail) return;
    try {
      await api.dispatchAgent(detail.task.id, agentId, prompt);
      setActiveTab('runs');
      notify('ok', `已派发给 ${AGENT_META[agentId].label}`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const handleApproval = async (decision: 'approve' | 'reject', note: string, resumeAgent: AgentId) => {
    if (!detail) return;
    setApprovalBusy(true);
    try {
      await api.resolveApproval(detail.task.id, decision, note, resumeAgent);
      notify('ok', decision === 'approve' ? `已批准放行给 ${AGENT_META[resumeAgent].label}` : '已拒绝并暂停任务');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setApprovalBusy(false);
    }
  };

  const handleVerify = async () => {
    if (!detail) return;
    const taskId = detail.task.id;
    const cmd = verifyCommandInput.trim();
    if (!cmd) {
      notify('err', '请先输入验收命令，或在「管理项目」中配置默认验收命令。');
      return;
    }
    setVerifyingTaskId(taskId);
    try {
      const res = await api.verifyTask(taskId, cmd, effectiveDiffAgent);
      setDetail((prev) => (prev && prev.task.id === taskId ? { ...prev, task: res.task } : prev));
      const scope = effectiveDiffAgent ? `${AGENT_META[effectiveDiffAgent].label} 分支` : '';
      if (res.ok) {
        notify('ok', `${scope}验收通过 (${(res.verification.durationMs / 1000).toFixed(1)}s)，报告已写入共享黑板`);
      } else {
        setShowVerifyOutput(true);
        notify('err', `${scope}验收未通过 (exit=${res.verification.exitCode ?? 'null'})，请展开输出排查`);
      }
    } catch (err) {
      notify('err', `验收执行失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setVerifyingTaskId((current) => (current === taskId ? null : current));
    }
  };

  const handleCompareBranches = async () => {
    if (!detail) return;
    const taskId = detail.task.id;
    setComparingTaskId(taskId);
    try {
      const res = await api.compareTaskBranches(taskId, judgeAgent);
      notify(
        'ok',
        `已新开干净评审会话，派发 ${AGENT_META[res.judgeAgent].label} 对比 ${res.candidates.map((a) => AGENT_META[a].label).join(' vs ')}`
      );
      setActiveTab('runs');
    } catch (err) {
      notify('err', `发起对比评审失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setComparingTaskId((current) => (current === taskId ? null : current));
    }
  };

  const requestMerge = () => {
    if (!detail) return;
    const isPerAgent = detail.task.isolationMode === 'per_agent';
    const targetBranch = isPerAgent ? currentWorkspace?.branchName : detail.task.branchName;
    const targetBase = (isPerAgent ? currentWorkspace?.baseBranch : detail.task.baseBranch) ?? detail.task.baseBranch;
    const lastV = currentVerification;

    const note: ConfirmDialogState['note'] = lastV
      ? lastV.status === 'passed'
        ? { kind: 'ok', text: `✓ 最近一次验收已通过（${(lastV.durationMs / 1000).toFixed(1)}s · ${lastV.command}）。` }
        : {
            kind: 'warn',
            text: `⚠ 最近一次验收未通过（状态：${lastV.status}，exit=${lastV.exitCode ?? 'null'}），仍确认继续合并吗？`
          }
      : activeTaskProject?.verifyCommand
        ? { kind: 'warn', text: `提示：本项目配置了验收命令（${activeTaskProject.verifyCommand}），但尚未执行「执行验收」。` }
        : undefined;

    setConfirmDialog({
      title: `确认合并分支回 ${targetBase}`,
      description: `即将把分支 ${targetBranch ?? '(当前工作树)'} 合并回 ${targetBase} 并自动清理该工作树。`,
      note,
      confirmLabel: '确认合并',
      tone: lastV && lastV.status !== 'passed' ? 'warning' : 'primary',
      onConfirm: async () => {
        try {
          const res = await api.mergeTask(detail.task.id, undefined, effectiveDiffAgent);
          notify('ok', res.message);
          if (displayedDiffTask.current === detail.task.id) await loadDiff(detail.task.id, effectiveDiffAgent);
        } catch (err) {
          notify('err', `合并失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  };

  const requestDeleteTask = () => {
    if (!detail) return;
    setConfirmDialog({
      title: '确认删除任务',
      description: `确认删除任务「${detail.task.title}」并清理其关联的 Git Worktree 与消息记录吗？此操作不可撤销。`,
      confirmLabel: '确认删除',
      tone: 'danger',
      onConfirm: async () => {
        try {
          await api.deleteTask(detail.task.id);
          notify('ok', '任务已删除');
        } catch (err) {
          notify('err', err instanceof Error ? err.message : String(err));
        }
      }
    });
  };

  const requestShutdown = () => {
    const activeRuns = health?.agents.reduce((sum, a) => sum + a.activeRuns, 0) ?? 0;
    setConfirmDialog({
      title: '安全退出 AIWork 服务',
      description:
        activeRuns > 0
          ? `当前有 ${activeRuns} 个 Agent 正在运行！退出服务将强行终止这些子进程，确认继续退出吗？`
          : '确认安全退出 AIWork 本地后台服务吗？退出后可在更新代码或重新构建后再次启动。',
      note:
        activeRuns > 0
          ? { kind: 'warn', text: `警告：将立即向 ${activeRuns} 个运行中的子进程发送终止信号。` }
          : undefined,
      confirmLabel: activeRuns > 0 ? '强行终止并退出' : '确认退出',
      tone: 'danger',
      onConfirm: async () => {
        setShuttingDown(true);
        try {
          await api.shutdownServer(activeRuns > 0);
          setServerStopped(true);
          setWsConnected(false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('仍在运行') || msg.includes('正在运行')) {
            setConfirmDialog({
              title: '检测到运行中进程',
              description: `${msg}\n\n确认强制终止所有子进程并退出服务吗？`,
              confirmLabel: '强制退出',
              tone: 'danger',
              onConfirm: async () => {
                try {
                  await api.shutdownServer(true);
                  setServerStopped(true);
                  setWsConnected(false);
                } catch (forceErr) {
                  notify('err', forceErr instanceof Error ? forceErr.message : String(forceErr));
                }
              }
            });
          } else {
            notify('err', `退出失败：${msg}`);
          }
        } finally {
          setShuttingDown(false);
        }
      }
    });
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

  const mcpUrl = health?.mcpUrl ?? `http://127.0.0.1:${settings?.port ?? 4388}/mcp`;
  const mcpPort = settings?.port ?? 4388;

  // Sidebar content reused for desktop permanent pane & <lg slide-over drawer
  const sidebarContent = (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)]">
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMobileSidebarOpen(false);
              setShowNewTask(true);
            }}
            className="aw-btn aw-btn-primary h-8.5 flex-1 justify-between px-3"
          >
            <span className="flex items-center gap-1.5">
              <Plus className="h-3.5 w-3.5" />
              派发新任务
            </span>
            <kbd className="hidden rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] sm:inline">N</kbd>
          </button>
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(false)}
            aria-label="关闭任务列表"
            className="aw-btn h-8.5 w-8.5 p-0 lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Compact Project Dropdown + Manage Button */}
        <div className="flex items-center gap-1.5">
          <select
            aria-label="筛选项目仓库"
            value={selectedProjectId ?? ''}
            onChange={(e) => setSelectedProjectId(e.target.value || null)}
            className="aw-input h-7.5 min-w-0 flex-1 px-2 text-xs"
          >
            <option value="">全部项目 ({tasks.length})</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.taskCount}){p.isGitRepo && p.dirtyCount > 0 ? ` · ${p.dirtyCount}改动` : ''}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              setMobileSidebarOpen(false);
              setShowProjects(true);
            }}
            title="管理项目仓库与验收命令"
            className="aw-btn h-7.5 w-7.5 shrink-0 p-0 text-[var(--text-secondary)]"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Search & Filter */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={taskSearch}
            onChange={(e) => setTaskSearch(e.target.value)}
            placeholder="搜索任务标题或分支..."
            className="aw-input h-7.5 w-full pl-8 pr-7 text-xs"
          />
          {taskSearch && (
            <button
              type="button"
              onClick={() => setTaskSearch('')}
              aria-label="清空搜索"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <label className="flex items-center justify-between pt-0.5 text-[11px] text-[var(--text-muted)] cursor-pointer select-none">
          <span className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={hideDone}
              onChange={(e) => setHideDone(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            隐藏已完成
          </span>
          <span className="font-mono text-[10.5px]">{visibleTasks.length} 个任务</span>
        </label>
      </div>

      {/* Task List */}
      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {visibleTasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center">
            <p className="text-xs text-[var(--text-muted)]">
              {taskSearch ? '无匹配任务' : selectedProjectId ? '该项目下暂无任务' : '还没有任务'}
            </p>
            <button
              type="button"
              onClick={() => {
                setMobileSidebarOpen(false);
                setShowNewTask(true);
              }}
              className="aw-btn aw-btn-active mt-3 px-3 py-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              创建新任务
            </button>
          </div>
        ) : (
          visibleTasks.map((t) => {
            const st = STATUS_META[t.status];
            const selected = t.id === selectedTaskId;
            const activeWsCount =
              t.isolationMode === 'per_agent'
                ? Object.values(t.agentWorkspaces ?? {}).filter((w) => w?.status === 'active').length
                : 0;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setSelectedTaskId(t.id);
                  setMobileSidebarOpen(false);
                }}
                className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                  selected
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xs'
                    : 'border-transparent bg-transparent hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="line-clamp-2 text-xs font-semibold text-[var(--text-primary)]">{t.title}</span>
                  <span
                    className="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold"
                    style={{ color: st.fg, background: st.bg, borderColor: st.border }}
                  >
                    {st.label}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                  <span className="truncate font-mono">
                    {t.isolationMode === 'per_agent'
                      ? `并行分支 (${activeWsCount})`
                      : (t.branchName ?? '直接目录')}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="inline-flex items-center gap-1">
                      {t.assignedAgents.map((a) => (
                        <span
                          key={a}
                          title={AGENT_META[a].label}
                          className="h-2 w-2 rounded-full"
                          style={{ background: AGENT_META[a].color }}
                        />
                      ))}
                    </span>
                    <span className="font-mono text-[10px]">
                      {t.hopCount}/{t.maxHops}
                    </span>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  // Conductor-style Right Inspector content (reused for xl+ dock and <xl drawer)
  const latestReviewOrArtifact = detail
    ? (detail.artifacts.find((a) => a.kind === 'review') ?? detail.artifacts[0] ?? null)
    : null;

  const inspectorContent = detail ? (
    <div className="flex h-full flex-col gap-3.5 overflow-y-auto bg-[var(--bg-sidebar)] p-3">
      <div className="flex items-center justify-between xl:hidden">
        <span className="text-xs font-semibold text-[var(--text-primary)]">任务分栏概览</span>
        <button
          type="button"
          onClick={() => setMobileInspectorOpen(false)}
          className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Section 1: Worktree / Parallel Branches */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          <span>{detail.task.isolationMode === 'per_agent' ? '并行分支状态' : '工作树状态'}</span>
          <span className="font-mono">{detail.task.isolationMode}</span>
        </div>
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs">
          {detail.task.isolationMode === 'per_agent' ? (
            perAgentWorkspaces.length === 0 ? (
              <div className="text-[11px] text-[var(--text-muted)]">派发后将自动为各 Agent 创建独立分支。</div>
            ) : (
              perAgentWorkspaces.map((ws) => {
                const v = ws.lastVerification;
                const statusText = ws.status === 'merged' ? '已合并' : ws.status === 'discarded' ? '已丢弃' : '活跃';
                return (
                  <button
                    key={ws.agentId}
                    type="button"
                    onClick={() => {
                      setSelectedDiffAgent(ws.agentId);
                      setActiveTab('diff');
                      setMobileInspectorOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                      <span className="h-2 w-2 rounded-full" style={{ background: AGENT_META[ws.agentId].color }} />
                      {AGENT_META[ws.agentId].label}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {v && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                          style={
                            v.status === 'passed'
                              ? { background: 'var(--success-soft)', color: 'var(--success)' }
                              : { background: 'var(--danger-soft)', color: 'var(--danger)' }
                          }
                        >
                          {v.status === 'passed' ? '验收通过' : '验收失败'}
                        </span>
                      )}
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{statusText}</span>
                    </div>
                  </button>
                );
              })
            )
          ) : (
            <div className="space-y-1.5">
              <div className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                {detail.task.branchName ?? detail.task.repoPath}
              </div>
              {detail.task.lastVerification && (
                <div
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                  style={
                    detail.task.lastVerification.status === 'passed'
                      ? { background: 'var(--success-soft)', color: 'var(--success)' }
                      : { background: 'var(--danger-soft)', color: 'var(--danger)' }
                  }
                >
                  {detail.task.lastVerification.status === 'passed' ? '✓ 验收通过' : '✕ 验收未通过'} (
                  {(detail.task.lastVerification.durationMs / 1000).toFixed(1)}s)
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              setActiveTab('diff');
              setMobileInspectorOpen(false);
            }}
            className="aw-btn mt-1 w-full py-1.5 text-[11.5px]"
          >
            <FileCode2 className="h-3.5 w-3.5" />
            打开 Diff &amp; 合并工作区
          </button>
        </div>
      </div>

      {/* Section 2: Changed Files (when loaded) */}
      {parsedDiffFiles.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            <span>最近变更文件 ({parsedDiffFiles.length})</span>
            <span className="font-mono text-[var(--success)]">
              +{parsedDiffFiles.reduce((s, f) => s + f.additions, 0)}
            </span>
          </div>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
            {parsedDiffFiles.slice(0, 8).map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => {
                  setFocusDiffFile(f.path);
                  setActiveTab('diff');
                  setMobileInspectorOpen(false);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span className="truncate font-mono">
                  <strong
                    className="mr-1.5"
                    style={{ color: f.badge === 'A' ? 'var(--success)' : f.badge === 'D' ? 'var(--danger)' : 'var(--warning)' }}
                  >
                    {f.badge}
                  </strong>
                  {f.path}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-[var(--success)]">+{f.additions}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Section 3: Blackboard Highlight & File Leases */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          <span>共享黑板摘要</span>
          <span className="font-mono">
            {detail.artifacts.length} 产物 · {detail.leases.length} 锁
          </span>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
          {latestReviewOrArtifact ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold text-[var(--text-primary)]">{latestReviewOrArtifact.title}</span>
                <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                  {latestReviewOrArtifact.kind}
                </span>
              </div>
              <p className="line-clamp-5 whitespace-pre-wrap text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                {latestReviewOrArtifact.content}
              </p>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('artifacts');
                  setMobileInspectorOpen(false);
                }}
                className="text-[11px] font-medium text-[var(--info)] hover:underline"
              >
                查看完整黑板 →
              </button>
            </div>
          ) : (
            <div className="text-[11.5px] text-[var(--text-muted)]">暂无黑板产物或评审报告。</div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  const showDesktopInspector =
    Boolean(detail) && inspectorOpen && (activeTab === 'bus' || activeTab === 'artifacts');

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* ==================== Slim 48px Topbar ==================== */}
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 sm:px-4">
        {/* Left: Mobile Menu + Brand + Segmented Page Switcher + Live Status */}
        <div className="flex min-w-0 items-center gap-2">
          {activePage === 'workbench' && (
            <button
              type="button"
              onClick={() => setMobileSidebarOpen(true)}
              aria-label="打开任务侧栏"
              className="aw-btn h-7.5 w-7.5 p-0 text-[var(--text-secondary)] lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
          )}

          <div className="flex items-center gap-2 pr-1">
            <div
              className="grid h-6.5 w-6.5 shrink-0 place-items-center rounded-lg text-[11px] font-extrabold tracking-tighter"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              AW
            </div>
            <span className="hidden text-sm font-bold tracking-tight text-[var(--text-primary)] sm:inline">AIWork</span>
          </div>

          <nav
            aria-label="主导航"
            className="inline-flex shrink-0 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => switchPage('workbench')}
              aria-label="中控工作台"
              title="中控工作台"
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition ${
                activePage === 'workbench'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold shadow-2xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">工作台</span>
            </button>
            <button
              type="button"
              onClick={() => switchPage('billing')}
              aria-label="实时消耗账单"
              title="实时消耗账单"
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition ${
                activePage === 'billing'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold shadow-2xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <ReceiptText className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">账单</span>
              {(billingSummary?.totals.runningCount ?? 0) > 0 && (
                <span className="h-1.5 w-1.5 rounded-full animate-pulse" style={{ background: 'var(--success)' }} />
              )}
            </button>
          </nav>

          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(mcpUrl);
              notify('ok', `已复制 MCP 总线地址：${mcpUrl}`);
            }}
            title={`MCP 总线：${mcpUrl}（点击复制）`}
            className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] md:inline-flex"
          >
            {wsConnected ? (
              <Wifi className="h-3 w-3 shrink-0" style={{ color: 'var(--success)' }} />
            ) : (
              <WifiOff className="h-3 w-3 shrink-0" style={{ color: 'var(--danger)' }} />
            )}
            <span className="font-mono">{wsConnected ? `在线 · ${mcpPort}` : '重连中'}</span>
          </button>
        </div>

        {/* Center: Collapsed Single-Row Agent Telemetry Strip (Click to open Floating Quota Popover) */}
        {settings && (
          <div className="flex shrink-0 items-center" ref={quotaPopoverRef}>
            {/* Full 3-Agent Strip on xl+ (>=1280px) */}
            <div className="hidden items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 xl:flex">
              {AGENT_IDS.map((id) => {
                const cfg = settings.agents[id];
                const h = health?.agents.find((a) => a.id === id);
                const summary = summarizeAgentQuota(agentRuntime?.[id]);
                const running = (h?.activeRuns ?? 0) > 0;
                const ready = cfg.enabled && h?.available;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setShowQuotaPopover((v) => !v)}
                    title={`${cfg.name}（点击展开模型与完整额度）`}
                    className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] transition ${
                      showQuotaPopover
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${running ? 'animate-pulse' : ''}`}
                      style={{
                        background: running
                          ? 'var(--info)'
                          : ready
                            ? AGENT_META[id].color
                            : 'var(--text-muted)'
                      }}
                    />
                    <span className="font-medium">{AGENT_META[id].label}</span>
                    {summary.percent != null && (
                      <span className="hidden h-1 w-7 overflow-hidden rounded-full bg-[var(--border-subtle)] 2xl:inline-block">
                        <span
                          className="block h-full rounded-full"
                          style={{
                            width: `${summary.percent}%`,
                            background: summary.percent <= 15 ? 'var(--warning)' : AGENT_META[id].color
                          }}
                        />
                      </span>
                    )}
                    <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">{summary.label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setShowQuotaPopover((v) => !v)}
                aria-label="展开 Agent 额度详情"
                className="rounded-md px-1.5 py-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                <ChevronDown className={`h-3.5 w-3.5 transition ${showQuotaPopover ? 'rotate-180' : ''}`} />
              </button>
            </div>

            {/* Compact Trigger on < xl (<1280px) */}
            <button
              type="button"
              onClick={() => setShowQuotaPopover((v) => !v)}
              className="aw-btn h-7.5 px-2.5 text-[11.5px] xl:hidden"
            >
              <span className="flex items-center gap-1">
                {AGENT_IDS.map((id) => (
                  <span key={id} className="h-1.5 w-1.5 rounded-full" style={{ background: AGENT_META[id].color }} />
                ))}
              </span>
              <span>Agent 额度</span>
              <ChevronDown className={`h-3 w-3 text-[var(--text-muted)] transition ${showQuotaPopover ? 'rotate-180' : ''}`} />
            </button>

            {/* Floating Agent Telemetry Popover */}
            {showQuotaPopover && (
              <div className="aw-popover fixed left-3 right-3 top-13 z-50 mx-auto max-w-3xl rounded-xl p-4 sm:left-1/2 sm:right-auto sm:w-[700px] sm:-translate-x-1/2">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">Agent 模型与实时额度</span>
                    <span className="text-[11px] text-[var(--text-muted)]">可在此直接切换各角色默认模型</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void refreshRuntime(true)}
                      className="aw-btn px-2 py-1 text-[11px]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      立即刷新
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuotaPopover(false)}
                      aria-label="收起额度面板"
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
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
              </div>
            )}
          </div>
        )}

        {/* Right: Approval Pill + Utility Cluster */}
        <div className="flex shrink-0 items-center gap-1.5">
          {pendingApprovalTasks.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setSelectedTaskId(pendingApprovalTasks[0].id);
                switchPage('workbench');
                setActiveTab('bus');
              }}
              title="点击跳转到待审批任务"
              className="aw-btn aw-btn-warning h-7.5 px-2.5 text-[11.5px]"
            >
              <span className="h-2 w-2 rounded-full animate-pulse" style={{ background: 'var(--warning)' }} />
              <span>待审批 ({pendingApprovalTasks.length})</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void toggleDesktopNotify()}
            title={desktopNotify ? '桌面通知已开启（点击关闭）' : '开启桌面通知（审批/熔断/待合并自动提醒）'}
            aria-label={desktopNotify ? '关闭桌面通知' : '开启桌面通知'}
            className={`aw-btn h-7.5 w-7.5 p-0 ${desktopNotify ? 'aw-btn-active' : 'text-[var(--text-secondary)]'}`}
          >
            {desktopNotify ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '当前：Obsidian 炭黑（点击切换 Swiss 冷白）' : '当前：Swiss 冷白（点击切换 Obsidian 炭黑）'}
            aria-label="切换亮暗主题"
            className="aw-btn h-7.5 w-7.5 p-0 text-[var(--text-secondary)]"
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => {
              void refreshTopState();
              void refreshRuntime(true);
            }}
            title="刷新 Agent 状态和额度"
            aria-label="刷新 Agent 状态和额度"
            className="aw-btn hidden h-7.5 w-7.5 p-0 text-[var(--text-secondary)] sm:inline-flex"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            title="工作台与 Agent 设置"
            className="aw-btn h-7.5 px-2.5 text-[var(--text-secondary)]"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">设置</span>
          </button>

          <button
            type="button"
            onClick={requestShutdown}
            disabled={shuttingDown}
            title="安全退出 AIWork 后台服务"
            className="aw-btn aw-btn-danger h-7.5 px-2.5"
          >
            <Power className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">{shuttingDown ? '退出中…' : '退出'}</span>
          </button>
        </div>
      </header>

      {/* ==================== PAGE BODY ==================== */}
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
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Desktop Persistent Left Sidebar (lg+) */}
          <aside className="hidden w-[268px] shrink-0 border-r border-[var(--border-subtle)] lg:block">
            {sidebarContent}
          </aside>

          {/* Mobile / Tablet Slide-Over Sidebar Drawer (<lg) */}
          {mobileSidebarOpen && (
            <div
              className="fixed inset-0 z-40 flex backdrop-blur-xs lg:hidden"
              style={{ background: 'var(--bg-backdrop)' }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setMobileSidebarOpen(false);
              }}
            >
              <div className="h-full w-[284px] max-w-[85vw] border-r border-[var(--border-strong)] shadow-2xl">
                {sidebarContent}
              </div>
            </div>
          )}

          {/* Main Task Workspace */}
          <main className="flex flex-1 min-w-0 flex-col bg-[var(--bg-app)]">
            {!detail && selectedTaskId ? (
              <div role="status" className="m-auto p-6 text-xs text-[var(--text-muted)]">
                {detailError?.taskId === selectedTaskId ? detailError.message : '正在读取任务详情…'}
              </div>
            ) : !detail ? (
              <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7">
                  <div
                    className="mx-auto grid h-11 w-11 place-items-center rounded-xl text-sm font-extrabold"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    AW
                  </div>
                  <h2 className="mt-4 text-base font-semibold text-[var(--text-primary)]">AIWork 多 Agent 编程中控台</h2>
                  <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                    点击左侧「派发新任务」（或按 <kbd className="rounded border border-[var(--border-subtle)] px-1 font-mono">N</kbd>），让 Codex、Antigravity 与 DeepSeek 在隔离工作树中协同编码、自动验收并对比合并。
                  </p>
                  <button
                    type="button"
                    onClick={() => setShowNewTask(true)}
                    className="aw-btn aw-btn-primary mt-4 px-4 py-2"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    派发第一个任务
                  </button>
                  {health && health.agents.some((a) => !a.available) && (
                    <div
                      className="mt-4 space-y-1 rounded-xl border p-3 text-left text-[11px]"
                      style={{
                        borderColor: 'var(--warning-border)',
                        background: 'var(--warning-soft)',
                        color: 'var(--warning)'
                      }}
                    >
                      <div className="font-semibold">检测到待配置的 CLI：</div>
                      {health.agents
                        .filter((a) => !a.available)
                        .map((a) => (
                          <div key={a.id} className="text-[var(--text-primary)]">
                            • <b>{a.name}</b>：{a.hint}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Clean Task Header */}
                <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 sm:px-5">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <h2 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)] sm:text-[15px]">
                        {detail.task.title}
                      </h2>
                      <span
                        className="shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
                        style={{
                          color: STATUS_META[detail.task.status].fg,
                          background: STATUS_META[detail.task.status].bg,
                          borderColor: STATUS_META[detail.task.status].border
                        }}
                      >
                        {STATUS_META[detail.task.status].label}
                      </span>
                      {activeTaskProject && (
                        <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
                          <FolderGit2 className="h-3 w-3 text-[var(--text-muted)]" />
                          {activeTaskProject.name}
                        </span>
                      )}
                      <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] md:inline-flex">
                        <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
                        {detail.task.isolationMode === 'per_agent'
                          ? `并行双树 · ${activePerAgentWorkspaces.length}/${perAgentWorkspaces.length} 活跃`
                          : (detail.task.branchName ?? '直接目录')}
                      </span>
                      <span className="hidden font-mono text-[11px] text-[var(--text-muted)] lg:inline">
                        接力 {detail.task.hopCount}/{detail.task.maxHops}
                      </span>
                    </div>

                    {/* Streamlined Action Group (Unified Direct Dispatch replaces 3 buttons) */}
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowTaskModels((v) => !v)}
                        className={`aw-btn h-7.5 px-2.5 text-[11.5px] ${
                          showTaskModels || Object.keys(detail.task.modelOverrides ?? {}).length > 0
                            ? 'aw-btn-active'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">模型覆盖</span>
                        {Object.keys(detail.task.modelOverrides ?? {}).length > 0 && (
                          <span className="rounded-full bg-[var(--accent)] px-1.5 text-[10px] text-[var(--accent-fg)]">
                            {Object.keys(detail.task.modelOverrides).length}
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowDirectDispatch(true)}
                        className="aw-btn aw-btn-primary h-7.5 px-3 text-[11.5px]"
                      >
                        <Play className="h-3 w-3" />
                        直接派发 ▾
                      </button>

                      {(activeTab === 'bus' || activeTab === 'artifacts') && (
                        <>
                          {/* xl+ toggles docked inspector */}
                          <button
                            type="button"
                            onClick={() => setInspectorOpen((v) => !v)}
                            title={inspectorOpen ? '收起右侧分栏面板' : '展开右侧分栏面板'}
                            className={`aw-btn hidden h-7.5 px-2.5 text-[11.5px] xl:inline-flex ${
                              inspectorOpen ? 'aw-btn-active' : 'text-[var(--text-secondary)]'
                            }`}
                          >
                            <PanelRight className="h-3.5 w-3.5" />
                            分栏
                          </button>
                          {/* <xl opens slide-over inspector drawer */}
                          <button
                            type="button"
                            onClick={() => setMobileInspectorOpen(true)}
                            title="查看右侧分栏概览"
                            className="aw-btn h-7.5 w-7.5 p-0 text-[var(--text-secondary)] xl:hidden"
                          >
                            <PanelRight className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        onClick={requestDeleteTask}
                        title="删除任务"
                        aria-label="删除任务"
                        className="aw-btn aw-btn-danger h-7.5 w-7.5 p-0"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Collapsible Task-Level Model Overrides */}
                  {showTaskModels && settings && (
                    <div className="mt-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3">
                      <div className="mb-2 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                        <span className="font-medium">本任务角色模型覆盖（仅影响本任务下次派发，不改全局默认）</span>
                        <button
                          type="button"
                          onClick={() => setShowTaskModels(false)}
                          className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          收起
                        </button>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                        {AGENT_IDS.map((aid) => {
                          const globalModel =
                            settings.agents[aid].model ?? agentRuntime?.[aid]?.defaultModel ?? '配置默认';
                          const options = agentRuntime?.[aid]?.models ?? [];
                          const currentOverride = detail.task.modelOverrides?.[aid] ?? '';
                          return (
                            <div key={aid}>
                              <label className="mb-1 block text-[10.5px] font-semibold text-[var(--text-secondary)]">
                                {AGENT_META[aid].label}
                              </label>
                              <select
                                value={currentOverride}
                                onChange={async (e) => {
                                  const val = e.target.value || null;
                                  try {
                                    const res = await api.updateTaskModels(detail.task.id, { [aid]: val });
                                    setDetail((prev) =>
                                      prev?.task.id === res.task.id ? { ...prev, task: res.task } : prev
                                    );
                                    notify(
                                      'ok',
                                      val
                                        ? `${AGENT_META[aid].label} 本任务已切换为 ${val}`
                                        : `${AGENT_META[aid].label} 已恢复跟随全局模型`
                                    );
                                  } catch (err) {
                                    notify('err', err instanceof Error ? err.message : String(err));
                                  }
                                }}
                                className="aw-input w-full px-2.5 py-1.5 text-[11px]"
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
                </div>

                {/* Underline Tab Bar */}
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 sm:px-5">
                  <div className="no-scrollbar flex items-center gap-0.5 overflow-x-auto">
                    {(
                      [
                        { key: 'bus' as TabKey, label: '对话总线', count: String(detail.messages.length), icon: MessageSquare },
                        { key: 'runs' as TabKey, label: '实时运行流', count: String(detail.runs.length), icon: Terminal },
                        {
                          key: 'artifacts' as TabKey,
                          label: '共享黑板',
                          count: `${detail.artifacts.length}${detail.leases.length > 0 ? ` · 锁${detail.leases.length}` : ''}`,
                          icon: Layers
                        },
                        { key: 'diff' as TabKey, label: '代码 Diff & 合并', count: null, icon: FileCode2 }
                      ] as const
                    ).map((tab) => {
                      const Icon = tab.icon;
                      const active = activeTab === tab.key;
                      return (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setActiveTab(tab.key)}
                          className={`relative flex shrink-0 items-center gap-1.5 px-3 py-2.5 text-xs font-medium transition ${
                            active
                              ? 'text-[var(--text-primary)] font-semibold'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" />
                          <span>{tab.label}</span>
                          {tab.count && (
                            <span className="rounded-full bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                              {tab.count}
                            </span>
                          )}
                          {active && (
                            <span
                              className="absolute bottom-0 left-2.5 right-2.5 h-0.5 rounded-t-full"
                              style={{ background: 'var(--accent)' }}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {taskTotals.tokens > 0 && (
                    <div className="hidden shrink-0 font-mono text-[11px] text-[var(--text-muted)] tabular-nums md:block">
                      {formatTokens(taskTotals.tokens)} tok
                      {taskTotals.costUsd > 0 ? ` · ${formatMoney(taskTotals.costUsd, 'USD')}` : ''}
                      {taskTotals.costCny > 0 ? ` · ${formatMoney(taskTotals.costCny, 'CNY')}` : ''}
                    </div>
                  )}
                </div>

                {/* Workspace Split Body: Center Tab + Optional Conductor Right Inspector */}
                <div className="flex flex-1 min-h-0 overflow-hidden">
                  <div className="flex flex-1 min-w-0 flex-col overflow-hidden">
                    {/* ==================== TAB 1: Message Bus ==================== */}
                    {activeTab === 'bus' && (
                      <div className="flex h-full flex-col">
                        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
                          <div className="mx-auto max-w-[840px] space-y-4">
                            {(detail.task.status === 'waiting_approval' || detail.task.status === 'halted') && (
                              <ApprovalCard task={detail.task} busy={approvalBusy} onResolve={handleApproval} />
                            )}

                            {detail.olderMessages && (
                              <button
                                type="button"
                                disabled={loadingOlder === detail.task.id}
                                onClick={() => void loadOlderMessages()}
                                className="aw-btn mx-auto block px-3.5 py-1.5 text-xs"
                              >
                                {loadingOlder === detail.task.id ? '正在加载…' : '加载更多早期消息'}
                              </button>
                            )}

                            {detail.messages.map((m) => {
                              const fromMeta = AGENT_META[m.fromAgent] ?? AGENT_META.system;
                              const toMeta = AGENT_META[m.toAgent] ?? AGENT_META.all;
                              const isHuman = m.fromAgent === 'human';
                              const isApproval = m.kind === 'approval_request';
                              return (
                                <div key={m.id} className="flex items-start gap-3">
                                  <div
                                    className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg border font-mono text-[10.5px] font-bold"
                                    style={{
                                      background: fromMeta.soft,
                                      color: fromMeta.color,
                                      borderColor: fromMeta.border
                                    }}
                                  >
                                    {fromMeta.short}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                                      <span className="font-semibold text-[var(--text-primary)]">{fromMeta.label}</span>
                                      <span className="text-[var(--text-muted)]">→</span>
                                      <span
                                        className="rounded border px-1.5 py-0.2 text-[10.5px] font-medium"
                                        style={{
                                          color: toMeta.color,
                                          background: toMeta.soft,
                                          borderColor: toMeta.border
                                        }}
                                      >
                                        {toMeta.label}
                                      </span>
                                      <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                                        {m.kind}
                                      </span>
                                      {m.artifactId && (
                                        <button
                                          type="button"
                                          onClick={() => setActiveTab('artifacts')}
                                          className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--accent)] hover:underline"
                                        >
                                          📎 {m.artifactId}
                                        </button>
                                      )}
                                      <span className="ml-auto font-mono text-[10.5px] text-[var(--text-muted)]">
                                        {new Date(m.createdAt).toLocaleTimeString()}
                                      </span>
                                    </div>

                                    <div
                                      className="rounded-xl border px-3.5 py-3"
                                      style={
                                        isApproval
                                          ? {
                                              borderColor: 'var(--warning-border)',
                                              background: 'var(--warning-soft)'
                                            }
                                          : isHuman
                                            ? {
                                                borderColor: 'var(--accent-border)',
                                                background: 'var(--accent-soft)'
                                              }
                                            : {
                                                borderColor: 'var(--border-subtle)',
                                                background: 'var(--bg-surface)'
                                              }
                                      }
                                    >
                                      <MarkdownView content={m.content} />
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                            <div ref={messagesEndRef} />
                          </div>
                        </div>

                        {/* Floating Bottom Command Composer */}
                        <div className="shrink-0 px-4 pb-3 pt-2 sm:px-6">
                          <form onSubmit={handleSendMessage} className="aw-composer mx-auto max-w-[840px] rounded-xl p-2.5">
                            <div className="mb-2 flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] text-[var(--text-muted)]">派发给：</span>
                              {(['codex', 'antigravity', 'deepseek', 'all'] as ParticipantId[]).map((pid) => {
                                const active = targetAgent === pid;
                                return (
                                  <button
                                    key={pid}
                                    type="button"
                                    onClick={() => setTargetAgent(pid)}
                                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                                      active
                                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold'
                                        : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                                    }`}
                                  >
                                    {pid !== 'all' && (
                                      <span
                                        className="h-1.5 w-1.5 rounded-full"
                                        style={{ background: AGENT_META[pid].color }}
                                      />
                                    )}
                                    {AGENT_META[pid].label}
                                  </button>
                                );
                              })}
                              <span className="ml-auto hidden text-[10.5px] text-[var(--text-muted)] sm:inline">
                                Ctrl + Enter 发送并唤醒
                              </span>
                            </div>

                            <div className="flex items-end gap-2">
                              <textarea
                                rows={2}
                                value={messageText}
                                onChange={(e) => setMessageText(e.target.value)}
                                onKeyDown={(e) => {
                                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSendMessage();
                                  }
                                }}
                                placeholder={`给 ${AGENT_META[targetAgent].label} 发送指令或评审意见，发送后自动唤醒执行…`}
                                className="max-h-32 min-h-[40px] flex-1 resize-none border-0 bg-transparent px-1 py-1 text-xs leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                              />
                              <button
                                type="submit"
                                disabled={!messageText.trim()}
                                className="aw-btn aw-btn-primary h-8.5 shrink-0 px-3.5"
                              >
                                <Send className="h-3.5 w-3.5" />
                                <span className="hidden sm:inline">发送唤醒</span>
                              </button>
                            </div>
                          </form>
                        </div>
                      </div>
                    )}

                    {/* ==================== TAB 2: Live Runs & Logs ==================== */}
                    {activeTab === 'runs' && (
                      <div className="flex h-full flex-col md:flex-row">
                        <div className="flex shrink-0 gap-2 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5 md:w-64 md:flex-col md:overflow-y-auto md:border-b-0 md:border-r">
                          {detail.runs.length === 0 ? (
                            <div className="p-4 text-center text-xs text-[var(--text-muted)]">暂无运行记录</div>
                          ) : (
                            detail.runs.map((r) => {
                              const active = selectedRunId === r.id;
                              const meta = AGENT_META[r.agentId];
                              return (
                                <div
                                  key={r.id}
                                  onClick={() => setSelectedRunId(r.id)}
                                  className={`min-w-[200px] shrink-0 cursor-pointer rounded-xl border p-2.5 transition md:min-w-0 ${
                                    active
                                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                                  }`}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span
                                      className="rounded border px-1.5 py-0.5 text-[10px] font-semibold"
                                      style={{ color: meta.color, background: meta.soft, borderColor: meta.border }}
                                    >
                                      {meta.label}
                                    </span>
                                    <span className="font-mono text-[10px] text-[var(--text-muted)]">{r.status}</span>
                                  </div>
                                  <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                                    <span className="truncate">触发: {r.trigger}</span>
                                    <span className="shrink-0 font-mono">{new Date(r.startedAt).toLocaleTimeString()}</span>
                                  </div>
                                  {(r.totalTokens > 0 || r.durationMs > 0) && (
                                    <div className="mt-1.5 flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                                      <span>
                                        {formatTokens(r.totalTokens)} · {formatDuration(r.durationMs)}
                                      </span>
                                      <span style={{ color: r.billingMode === 'api' ? 'var(--agent-ds)' : 'var(--agent-agy)' }}>
                                        {r.billingMode === 'api'
                                          ? formatMoney(r.costCny, 'CNY')
                                          : formatMoney(r.costUsd, 'USD')}
                                      </span>
                                    </div>
                                  )}
                                  {r.status === 'running' && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void api
                                          .cancelRun(r.id)
                                          .then(() => notify('ok', '已发送停止信号'))
                                          .catch((err) => notify('err', err instanceof Error ? err.message : String(err)));
                                      }}
                                      className="aw-btn aw-btn-danger mt-2 w-full py-1 text-[11px]"
                                    >
                                      <Square className="h-3 w-3" />
                                      强行终止进程
                                    </button>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>

                        <RunLogsPane
                          runId={selectedRunId}
                          runStatus={detail.runs.find((r) => r.id === selectedRunId)?.status}
                          registerLogListener={registerLogListener}
                        />
                      </div>
                    )}

                    {/* ==================== TAB 3: Shared Blackboard ==================== */}
                    {activeTab === 'artifacts' && (
                      <div className="grid h-full grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-y-auto lg:grid-cols-3 lg:divide-x lg:divide-y-0 lg:overflow-hidden">
                        <div className="space-y-3 p-4 sm:p-5 lg:col-span-2 lg:overflow-y-auto">
                          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            共享黑板产物（契约 / 方案 / 评审 / 验收报告）
                          </h3>
                          {detail.artifacts.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                              暂无产物。Agent 调用 MCP 的 <code className="font-mono">post_artifact</code> 或你在右侧手动发布后会显示在这里。
                            </div>
                          ) : (
                            detail.artifacts.map((art) => (
                              <div
                                key={art.id}
                                className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-2.5">
                                  <div className="flex items-center gap-2">
                                    <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--accent)]">
                                      {art.kind}
                                    </span>
                                    <span className="text-xs font-semibold text-[var(--text-primary)]">{art.title}</span>
                                  </div>
                                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                    {art.id} · {art.author}
                                  </span>
                                </div>
                                <div className="max-h-96 overflow-y-auto p-4">
                                  <MarkdownView content={art.content} />
                                </div>
                              </div>
                            ))
                          )}
                        </div>

                        <div className="space-y-5 bg-[var(--bg-sidebar)] p-4 sm:p-5 lg:overflow-y-auto">
                          <div>
                            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                              <Lock className="h-3.5 w-3.5" />
                              活跃文件租约锁 ({detail.leases.length})
                            </h3>
                            <div className="mt-2.5 space-y-2">
                              {detail.leases.length === 0 ? (
                                <div className="text-xs text-[var(--text-muted)]">当前无活跃文件锁</div>
                              ) : (
                                detail.leases.map((lease) => {
                                  const meta = AGENT_META[lease.agentId];
                                  return (
                                    <div
                                      key={lease.id}
                                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs"
                                    >
                                      <div className="flex items-center justify-between">
                                        <span
                                          className="rounded border px-1.5 py-0.5 text-[10px] font-semibold"
                                          style={{ color: meta.color, background: meta.soft, borderColor: meta.border }}
                                        >
                                          {meta.label}
                                        </span>
                                        <span className="text-[10px] text-[var(--text-muted)]">{lease.reason}</span>
                                      </div>
                                      <div className="mt-1.5 font-mono text-[11px] text-[var(--text-primary)]">
                                        {lease.pathPattern}
                                      </div>
                                    </div>
                                  );
                                })
                              )}
                            </div>
                          </div>

                          <form onSubmit={handlePostArtifact} className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
                            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                              手动发布黑板文档
                            </h3>
                            <input
                              value={newArtTitle}
                              onChange={(e) => setNewArtTitle(e.target.value)}
                              placeholder="标题，例如：接口契约 v1"
                              className="aw-input w-full px-3 py-1.5 text-xs"
                            />
                            <select
                              value={newArtKind}
                              onChange={(e) => setNewArtKind(e.target.value as ArtifactRecord['kind'])}
                              className="aw-input w-full px-3 py-1.5 text-xs"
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
                              placeholder="支持 Markdown，输入共享给所有 Agent 的规范、接口定义或背景信息..."
                              className="aw-input w-full px-3 py-2 text-xs"
                            />
                            <button type="submit" className="aw-btn aw-btn-primary w-full py-2">
                              发布到共享黑板
                            </button>
                          </form>
                        </div>
                      </div>
                    )}

                    {/* ==================== TAB 4: Code Diff & Merge (2-Row Sticky Toolbar) ==================== */}
                    {activeTab === 'diff' && (
                      <div className="flex h-full flex-col">
                        <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 sm:px-5">
                          {/* Row 1: Branch Pills + Refresh + Merge Check + Unified/Split + Judge */}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {detail.task.isolationMode === 'per_agent' &&
                                (perAgentWorkspaces.length === 0 ? (
                                  <span className="text-xs text-[var(--text-muted)]">
                                    尚无 Agent 创建独立工作树，派发后自动生成
                                  </span>
                                ) : (
                                  perAgentWorkspaces.map((ws) => {
                                    const selected = effectiveDiffAgent === ws.agentId;
                                    const meta = AGENT_META[ws.agentId];
                                    const statusTag =
                                      ws.status === 'merged' ? '已合并' : ws.status === 'discarded' ? '已丢弃' : '活跃';
                                    return (
                                      <button
                                        key={ws.agentId}
                                        type="button"
                                        onClick={() => setSelectedDiffAgent(ws.agentId)}
                                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
                                          selected
                                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold'
                                            : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                                        }`}
                                      >
                                        <span className="h-2 w-2 rounded-full" style={{ background: meta.color }} />
                                        <span>{meta.label}</span>
                                        <span className="font-mono text-[10px] text-[var(--text-muted)]">{statusTag}</span>
                                        {ws.lastVerification && (
                                          <span
                                            title={ws.lastVerification.status === 'passed' ? '验收通过' : '验收未通过'}
                                            className="h-2 w-2 rounded-full"
                                            style={{
                                              background:
                                                ws.lastVerification.status === 'passed'
                                                  ? 'var(--success)'
                                                  : 'var(--danger)'
                                            }}
                                          />
                                        )}
                                      </button>
                                    );
                                  })
                                ))}

                              <button
                                type="button"
                                onClick={() => void loadDiff(detail.task.id, effectiveDiffAgent)}
                                className="aw-btn h-7 px-2.5 text-[11.5px]"
                              >
                                <RefreshCw className={`h-3 w-3 ${diffLoading ? 'animate-spin' : ''}`} />
                                刷新
                              </button>

                              {diff?.mergeCheck && (
                                <span
                                  className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                                  style={
                                    diff.mergeCheck.clean
                                      ? {
                                          borderColor: 'var(--success-border)',
                                          background: 'var(--success-soft)',
                                          color: 'var(--success)'
                                        }
                                      : {
                                          borderColor: 'var(--danger-border)',
                                          background: 'var(--danger-soft)',
                                          color: 'var(--danger)'
                                        }
                                  }
                                >
                                  {diff.mergeCheck.clean ? (
                                    <CheckCircle2 className="h-3 w-3" />
                                  ) : (
                                    <AlertTriangle className="h-3 w-3" />
                                  )}
                                  {diff.mergeCheck.message}
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {/* Unified / Split Toggle */}
                              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() => setDiffViewMode('unified')}
                                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                                    diffViewMode === 'unified'
                                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                                      : 'text-[var(--text-secondary)]'
                                  }`}
                                >
                                  Unified
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDiffViewMode('split')}
                                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                                    diffViewMode === 'split'
                                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold'
                                      : 'text-[var(--text-secondary)]'
                                  }`}
                                >
                                  Split
                                </button>
                              </div>

                              {detail.task.isolationMode === 'per_agent' && activePerAgentWorkspaces.length >= 2 && (
                                <>
                                  <select
                                    aria-label="选择 AI 对比裁判"
                                    value={judgeAgent}
                                    onChange={(e) => setJudgeAgent(e.target.value as AgentId)}
                                    className="aw-input h-7 px-2 text-[11px]"
                                  >
                                    {AGENT_IDS.map((aid) => (
                                      <option key={aid} value={aid}>
                                        裁判：{AGENT_META[aid].label}
                                      </option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    disabled={comparingTaskId === detail.task.id}
                                    onClick={() => void handleCompareBranches()}
                                    title="新开干净只读会话，汇总各活跃分支 Diff 与验收结果，输出对比评审报告"
                                    className="aw-btn aw-btn-warning h-7 px-2.5 text-[11.5px]"
                                  >
                                    <Scale className="h-3.5 w-3.5" />
                                    {comparingTaskId === detail.task.id ? '评审中…' : 'AI 对比评审'}
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {/* Row 2: Verify Gate + Discard / Merge Actions */}
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                            <div className="flex min-w-[240px] flex-1 flex-wrap items-center gap-1.5">
                              <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                              <input
                                value={verifyCommandInput}
                                onChange={(e) => setVerifyCommandInput(e.target.value)}
                                placeholder="输入验收命令，例如 npm.cmd test"
                                className="aw-input h-7 min-w-[180px] flex-1 max-w-md px-2.5 font-mono text-[11.5px]"
                              />
                              <button
                                type="button"
                                disabled={
                                  verifyingTaskId === detail.task.id ||
                                  (detail.task.isolationMode === 'per_agent' && currentWorkspace?.status !== 'active')
                                }
                                onClick={() => void handleVerify()}
                                className="aw-btn h-7 px-2.5 text-[11.5px]"
                              >
                                <RefreshCw className={`h-3 w-3 ${verifyingTaskId === detail.task.id ? 'animate-spin' : ''}`} />
                                {verifyingTaskId === detail.task.id ? '验收中…' : '执行验收'}
                              </button>

                              {currentVerification && (
                                <button
                                  type="button"
                                  onClick={() => setShowVerifyOutput((v) => !v)}
                                  className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                                  style={
                                    currentVerification.status === 'passed'
                                      ? {
                                          borderColor: 'var(--success-border)',
                                          background: 'var(--success-soft)',
                                          color: 'var(--success)'
                                        }
                                      : {
                                          borderColor: 'var(--danger-border)',
                                          background: 'var(--danger-soft)',
                                          color: 'var(--danger)'
                                        }
                                  }
                                >
                                  {currentVerification.status === 'passed' ? (
                                    <CheckCircle2 className="h-3 w-3" />
                                  ) : (
                                    <XCircle className="h-3 w-3" />
                                  )}
                                  {currentVerification.status === 'passed'
                                    ? `通过 ${(currentVerification.durationMs / 1000).toFixed(1)}s`
                                    : currentVerification.status === 'timeout'
                                      ? '超时'
                                      : `失败 (exit=${currentVerification.exitCode ?? 'null'})`}
                                  {showVerifyOutput ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                </button>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {((detail.task.isolationMode === 'shared' && detail.task.branchName) ||
                                (detail.task.isolationMode === 'per_agent' &&
                                  currentWorkspace?.status === 'active' &&
                                  currentWorkspace.branchName)) && (
                                <>
                                  {detail.task.isolationMode === 'per_agent' &&
                                    activePerAgentWorkspaces.length >= 2 &&
                                    effectiveDiffAgent && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setConfirmDialog({
                                            title: '丢弃其余候选分支',
                                            description: `确认保留 ${AGENT_META[effectiveDiffAgent].label} 的分支，并丢弃其余 ${activePerAgentWorkspaces.length - 1} 个活跃分支吗？`,
                                            confirmLabel: '确认丢弃其余',
                                            tone: 'warning',
                                            onConfirm: async () => {
                                              try {
                                                const r = await api.discardWorktree(detail.task.id, {
                                                  discardOthersExcept: effectiveDiffAgent
                                                });
                                                notify('ok', `已丢弃其余分支：${(r.discarded ?? []).join('、')}`);
                                                if (displayedDiffTask.current === detail.task.id) {
                                                  await loadDiff(detail.task.id, effectiveDiffAgent);
                                                }
                                              } catch (err) {
                                                notify('err', err instanceof Error ? err.message : String(err));
                                              }
                                            }
                                          });
                                        }}
                                        className="aw-btn h-7 px-2.5 text-[11.5px]"
                                      >
                                        丢弃其余
                                      </button>
                                    )}

                                  <button
                                    type="button"
                                    onClick={() => {
                                      const label = effectiveDiffAgent
                                        ? `${AGENT_META[effectiveDiffAgent].label} 的工作树`
                                        : '当前 Worktree';
                                      setConfirmDialog({
                                        title: `确认丢弃 ${label}`,
                                        description: `确认丢弃 ${label} 的所有未合并改动并移除工作树吗？此操作不可撤销。`,
                                        confirmLabel: '确认丢弃',
                                        tone: 'danger',
                                        onConfirm: async () => {
                                          try {
                                            await api.discardWorktree(
                                              detail.task.id,
                                              effectiveDiffAgent ? { agentId: effectiveDiffAgent } : undefined
                                            );
                                            notify('ok', `已丢弃 ${label}`);
                                            if (displayedDiffTask.current === detail.task.id) {
                                              await loadDiff(detail.task.id, effectiveDiffAgent);
                                            }
                                          } catch (err) {
                                            notify('err', err instanceof Error ? err.message : String(err));
                                          }
                                        }
                                      });
                                    }}
                                    className="aw-btn aw-btn-danger h-7 px-2.5 text-[11.5px]"
                                  >
                                    丢弃
                                  </button>

                                  <button
                                    type="button"
                                    onClick={requestMerge}
                                    className="aw-btn aw-btn-primary h-7 px-3 text-[11.5px]"
                                  >
                                    <GitMerge className="h-3.5 w-3.5" />
                                    合并回 {currentWorkspace?.baseBranch ?? detail.task.baseBranch}
                                  </button>
                                </>
                              )}

                              {detail.task.isolationMode === 'per_agent' &&
                                currentWorkspace?.status === 'merged' &&
                                activePerAgentWorkspaces.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmDialog({
                                        title: '清理剩余未合并分支',
                                        description: `已合并 ${AGENT_META[currentWorkspace.agentId].label}，确认一键丢弃剩余 ${activePerAgentWorkspaces.length} 个未合并分支吗？`,
                                        confirmLabel: '一键清理',
                                        tone: 'warning',
                                        onConfirm: async () => {
                                          try {
                                            const r = await api.discardWorktree(detail.task.id);
                                            notify('ok', `已清理剩余分支：${(r.discarded ?? []).join('、')}`);
                                          } catch (err) {
                                            notify('err', err instanceof Error ? err.message : String(err));
                                          }
                                        }
                                      });
                                    }}
                                    className="aw-btn aw-btn-warning h-7 px-2.5 text-[11.5px]"
                                  >
                                    清理其余未合并分支 ({activePerAgentWorkspaces.length})
                                  </button>
                                )}
                            </div>
                          </div>

                          {/* Expandable Verify Output Drawer */}
                          {showVerifyOutput && currentVerification && (
                            <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                                <span className="font-mono">
                                  $ {currentVerification.command} ·{' '}
                                  {new Date(currentVerification.ranAt).toLocaleTimeString()}
                                </span>
                                {currentVerification.artifactId && (
                                  <button
                                    type="button"
                                    onClick={() => setActiveTab('artifacts')}
                                    className="text-[var(--info)] hover:underline"
                                  >
                                    📎 查看黑板报告 {currentVerification.artifactId}
                                  </button>
                                )}
                              </div>
                              <pre className="m-0 max-h-52 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                {currentVerification.output || '(命令无输出)'}
                              </pre>
                            </div>
                          )}
                        </div>

                        {/* Diff Viewer Body */}
                        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
                          {!diff ? (
                            <div className="text-xs text-[var(--text-muted)]">
                              {currentDiff?.error ?? '正在加载 Git 变更…'}
                            </div>
                          ) : !diff.isGitRepo ? (
                            <div className="text-xs text-[var(--text-muted)]">当前目标目录不是 Git 仓库。</div>
                          ) : !diff.hasChanges ? (
                            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-xs text-[var(--text-muted)]">
                              当前工作树尚无代码变更。
                            </div>
                          ) : (
                            <DiffViewer
                              diffText={diff.diffText}
                              statusLines={diff.statusLines}
                              mode={diffViewMode}
                              focusFilePath={focusDiffFile}
                            />
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Conductor-Style Docked Right Inspector (xl+) */}
                  {showDesktopInspector && (
                    <aside className="hidden w-[284px] shrink-0 border-l border-[var(--border-subtle)] xl:block">
                      {inspectorContent}
                    </aside>
                  )}

                  {/* Slide-Over Right Inspector Drawer (<xl) */}
                  {mobileInspectorOpen && inspectorContent && (
                    <div
                      className="fixed inset-0 z-40 flex justify-end backdrop-blur-xs xl:hidden"
                      style={{ background: 'var(--bg-backdrop)' }}
                      onClick={(e) => {
                        if (e.target === e.currentTarget) setMobileInspectorOpen(false);
                      }}
                    >
                      <div className="h-full w-[300px] max-w-[85vw] border-l border-[var(--border-strong)] shadow-2xl">
                        {inspectorContent}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </main>
        </div>
      )}

      {/* ==================== Toast Notification ==================== */}
      {toast && (
        <div
          className="aw-popover fixed bottom-5 right-5 z-[70] flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-medium"
          style={{
            borderColor: toast.kind === 'ok' ? 'var(--success-border)' : 'var(--danger-border)',
            color: toast.kind === 'ok' ? 'var(--success)' : 'var(--danger)'
          }}
        >
          {toast.kind === 'ok' ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
          <span className="text-[var(--text-primary)]">{toast.text}</span>
        </div>
      )}

      {/* ==================== Modals & Drawers ==================== */}
      {showDirectDispatch && detail && (
        <DirectDispatchModal
          defaultAgent={detail.task.leadAgent}
          onClose={() => setShowDirectDispatch(false)}
          onDispatch={handleDirectDispatch}
        />
      )}

      {confirmDialog && (
        <ConfirmModal
          dialog={confirmDialog}
          onClose={() => setConfirmDialog((current) => current === confirmDialog ? null : current)}
        />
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
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
          style={{ background: 'var(--bg-backdrop)' }}
        >
          <div className="aw-popover w-full max-w-md rounded-2xl p-6 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-[var(--text-primary)]">
              <Power className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[var(--text-primary)]">AIWork 服务已安全退出</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              所有后台 Agent 子进程已清理，数据库状态已安全落盘。现在可以更新代码或重新构建。
            </p>
            <div className="mt-4 space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 text-left text-[11px] text-[var(--text-secondary)]">
              <div>
                • 双击项目根目录下的 <code className="font-mono text-[var(--text-primary)]">启动AIWork.cmd</code> 立即启动
              </div>
              <div>
                • 双击项目根目录下的 <code className="font-mono text-[var(--text-primary)]">更新并重启AIWork.cmd</code> 构建并重启
              </div>
              <div>
                • 或终端运行 <code className="font-mono text-[var(--text-primary)]">npm.cmd run restart</code>
              </div>
            </div>
            <button
              type="button"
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
              className="aw-btn aw-btn-primary mt-5 px-4 py-2"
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
          mcpUrl={mcpUrl}
          theme={theme}
          onThemeChange={setTheme}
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
