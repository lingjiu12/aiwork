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
  ServerEvent,
  TaskDetailResponse,
  TaskModelOverrides,
  TaskRecord,
  WorkbenchSettings,
  WorkflowMode
} from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init
  });
  if (!res.ok) {
    const errText = await res.text();
    let message = errText;
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (typeof parsed.error === 'string') message = parsed.error;
    } catch {
      // ignore
    }
    throw new Error(message || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  getHealth: () => request<HealthResponse>('/api/health'),
  getBillingSummary: (range: 'today' | '7d' | 'all' = 'all', detail: BillingRunQuery = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams({ range });
    if (detail.page) params.set('runPage', String(detail.page));
    if (detail.agent) params.set('runAgent', detail.agent);
    if (detail.status) params.set('runStatus', detail.status);
    if (detail.search) params.set('runSearch', detail.search);
    return request<BillingSummaryResponse>(`/api/billing/summary?${params.toString()}`, { signal });
  },
  getAgentRuntime: (refresh: boolean) => request<Record<AgentId, AgentRuntimeInfo>>(`/api/agents/runtime${refresh ? '?refresh=1' : ''}`),
  setAgentModel: (id: AgentId, model: string | null) =>
    request<WorkbenchSettings>(`/api/agents/${id}/model`, { method: 'PATCH', body: JSON.stringify({ model }) }),
  getSettings: () => request<WorkbenchSettings>('/api/settings'),
  saveSettings: (settings: WorkbenchSettings) =>
    request<WorkbenchSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  listProjects: () => request<ProjectWithStatus[]>('/api/projects'),
  createProject: (payload: {
    name: string;
    repoPath: string;
    verifyCommand?: string | null;
    defaultWorkflowMode?: WorkflowMode;
    defaultLeadAgent?: AgentId;
  }) => request<ProjectWithStatus>('/api/projects', { method: 'POST', body: JSON.stringify(payload) }),
  updateProject: (
    id: string,
    payload: {
      name?: string;
      repoPath?: string;
      verifyCommand?: string | null;
      defaultWorkflowMode?: WorkflowMode;
      defaultLeadAgent?: AgentId;
    }
  ) => request<ProjectWithStatus>(`/api/projects/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteProject: (id: string) => request<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),
  listTasks: (projectId?: string) =>
    request<TaskRecord[]>(projectId ? `/api/tasks?projectId=${encodeURIComponent(projectId)}` : '/api/tasks'),
  getTaskDetail: (id: string, signal?: AbortSignal) => request<TaskDetailResponse>(`/api/tasks/${id}`, { signal }),
  getOlderMessages: (id: string, before: string) =>
    request<Pick<TaskDetailResponse, 'messages' | 'olderMessages'>>(`/api/tasks/${id}/messages?${new URLSearchParams({ before })}`),
  createTask: (payload: {
    projectId?: string | null;
    title: string;
    description: string;
    repoPath: string;
    workflowMode: WorkflowMode;
    assignedAgents: AgentId[];
    leadAgent: AgentId;
    modelOverrides?: TaskModelOverrides;
    maxHops?: number;
    autoStart?: boolean;
  }) => request<{ task: TaskRecord; startError?: string }>('/api/tasks', { method: 'POST', body: JSON.stringify(payload) }),
  updateTaskModels: (taskId: string, modelOverrides: TaskModelOverrides) =>
    request<{ task: TaskRecord }>(`/api/tasks/${taskId}/models`, {
      method: 'PATCH',
      body: JSON.stringify({ modelOverrides })
    }),
  deleteTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}`, { method: 'DELETE' }),
  sendMessage: (
    taskId: string,
    payload: { toAgent: ParticipantId; content: string; triggerAgent?: boolean }
  ) =>
    request<{ wokenAgents?: AgentId[]; skippedReason?: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ fromAgent: 'human', kind: 'handoff', ...payload })
    }),
  dispatchAgent: (taskId: string, agentId: AgentId, instruction: string) =>
    request(`/api/tasks/${taskId}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({ agentId, instruction })
    }),
  cancelRun: (runId: string) =>
    request<{ ok: boolean }>(`/api/runs/${runId}/cancel`, { method: 'POST', body: '{}' }),
  resolveApproval: (taskId: string, decision: 'approve' | 'reject', note: string, resumeAgent?: AgentId) =>
    request<{ task: TaskRecord }>(`/api/tasks/${taskId}/approval`, {
      method: 'POST',
      body: JSON.stringify({ decision, note, resumeAgent })
    }),
  postArtifact: (payload: {
    taskId: string;
    author: 'human';
    title: string;
    kind: ArtifactRecord['kind'];
    content: string;
  }) => request<{ artifact: ArtifactRecord }>('/api/bus/artifact', { method: 'POST', body: JSON.stringify(payload) }),
  getDiff: (taskId: string, signal?: AbortSignal) => request<DiffReport>(`/api/tasks/${taskId}/diff`, { signal }),
  mergeTask: (taskId: string, commitMessage?: string) =>
    request<{ ok: boolean; message: string; task: TaskRecord }>(`/api/tasks/${taskId}/merge`, {
      method: 'POST',
      body: JSON.stringify({ commitMessage, cleanup: true })
    }),
  discardWorktree: (taskId: string) =>
    request<{ ok: boolean; task: TaskRecord }>(`/api/tasks/${taskId}/discard`, { method: 'POST', body: '{}' }),
  shutdownServer: (force = false) =>
    request<{ ok: boolean; cancelledRuns: number; message: string }>('/api/system/shutdown', {
      method: 'POST',
      body: JSON.stringify({ force })
    })
};

export function connectEventStream(onEvent: (event: ServerEvent) => void, onStatus?: (connected: boolean) => void) {
  let ws: WebSocket | null = null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onopen = () => onStatus?.(true);
    ws.onmessage = (e) => {
      try {
        onEvent(JSON.parse(e.data) as ServerEvent);
      } catch {
        // ignore
      }
    };
    ws.onclose = () => {
      onStatus?.(false);
      if (!closed) {
        timer = setTimeout(connect, 2000);
      }
    };
    ws.onerror = () => {
      ws?.close();
    };
  };

  connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
