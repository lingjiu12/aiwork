export type AgentId = 'codex' | 'antigravity' | 'deepseek';
export type ParticipantId = AgentId | 'human' | 'system' | 'all';
export type BillingMode = 'api' | 'subscription';
export type TaskStatus =
  | 'queued'
  | 'in_progress'
  | 'waiting_approval'
  | 'ready_for_merge'
  | 'done'
  | 'blocked'
  | 'halted';
export type WorkflowMode = 'direct' | 'plan_code_review' | 'parallel_split';
export type IsolationMode = 'shared' | 'per_agent';
export type TaskModelOverrides = Partial<Record<AgentId, string | null>>;

export interface AgentWorkspaceRecord {
  agentId: AgentId;
  worktreePath: string;
  branchName: string | null;
  baseBranch: string | null;
  status: 'active' | 'merged' | 'discarded';
  lastVerification?: VerificationResult | null;
}

export type ApprovalCategory =
  | 'permission'
  | 'decision'
  | 'circuit_hop'
  | 'circuit_fail'
  | 'budget'
  | 'other';

export interface ApprovalRequestInfo {
  category: ApprovalCategory;
  title: string;
  reason: string;
  requestedBy: ParticipantId;
  command?: string | null;
  targetPaths?: string[];
  options?: string[];
  createdAt: string;
}

export interface VerificationResult {
  id: string;
  command: string;
  workingDir: string;
  status: 'passed' | 'failed' | 'timeout';
  exitCode: number | null;
  durationMs: number;
  output: string;
  artifactId: string | null;
  ranAt: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  verifyCommand: string | null;
  defaultWorkflowMode: WorkflowMode;
  defaultLeadAgent: AgentId;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectWithStatus extends ProjectRecord {
  exists: boolean;
  isGitRepo: boolean;
  currentBranch: string | null;
  dirtyCount: number;
  taskCount: number;
}

export interface AgentConfig {
  id: AgentId;
  name: string;
  role: string;
  binaryPath: string;
  model: string | null;
  extraArgs: string[];
  enabled: boolean;
  color: string;
}

export interface WorkbenchSettings {
  port: number;
  defaultRepoPath: string;
  maxAgentHops: number;
  maxConsecutiveFailures: number;
  runTimeoutSec: number;
  autoWakeup: boolean;
  agents: Record<AgentId, AgentConfig>;
}

export interface AgentHealth {
  id: AgentId;
  name: string;
  role: string;
  binaryPath: string;
  resolvedPath: string | null;
  available: boolean;
  version: string | null;
  hint: string | null;
  activeRuns: number;
}

export interface HealthResponse {
  ok: boolean;
  port: number;
  mcpUrl: string;
  agents: AgentHealth[];
}

export interface QuotaMetric {
  label: string;
  value: string;
  remainingPercent?: number;
  resetsAt?: string;
}

export interface AgentRuntimeInfo {
  models: { id: string; label: string }[];
  modelSource?: 'provider' | 'cache' | 'bundled';
  defaultModel: string | null;
  quota: {
    status: 'ready' | 'stale' | 'unavailable';
    updatedAt: string | null;
    metrics: QuotaMetric[];
    message?: string;
  };
}

export interface TaskRecord {
  id: string;
  projectId: string | null;
  title: string;
  description: string;
  repoPath: string;
  workflowMode: WorkflowMode;
  isolationMode: IsolationMode;
  assignedAgents: AgentId[];
  leadAgent: AgentId;
  modelOverrides: TaskModelOverrides;
  status: TaskStatus;
  branchName: string | null;
  worktreePath: string | null;
  baseBranch: string | null;
  agentWorkspaces: Partial<Record<AgentId, AgentWorkspaceRecord>>;
  hopCount: number;
  maxHops: number;
  failureCount: number;
  pendingApprovalReason: string | null;
  pendingApproval: ApprovalRequestInfo | null;
  lastVerification: VerificationResult | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRecord {
  id: string;
  taskId: string;
  fromAgent: ParticipantId;
  toAgent: ParticipantId;
  kind: 'chat' | 'handoff' | 'artifact_ref' | 'approval_request' | 'approval_decision' | 'system';
  content: string;
  artifactId: string | null;
  replyTo: string | null;
  readBy: string[];
  createdAt: string;
}

export interface ArtifactRecord {
  id: string;
  taskId: string;
  author: ParticipantId;
  title: string;
  kind: 'spec' | 'contract' | 'review' | 'test_report' | 'diff_summary' | 'note';
  content: string;
  filePaths: string[];
  createdAt: string;
}

export interface RunRecord {
  id: string;
  taskId: string;
  agentId: AgentId;
  modelUsed: string | null;
  billingMode: BillingMode;
  trigger: 'manual' | 'wakeup' | 'pipeline' | 'steer';
  prompt: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';
  sessionId: string | null;
  exitCode: number | null;
  summary: string | null;
  errorText: string | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  startedAt: string;
  endedAt: string | null;
}

export interface BillingRunRow extends RunRecord {
  taskTitle: string;
  taskStatus: TaskStatus;
  repoPath: string;
}

export interface BillingAgentSummary {
  agentId: AgentId;
  runsCount: number;
  runningCount: number;
  completedCount: number;
  failedCount: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  billingMode: BillingMode;
}

export interface BillingTaskSummary {
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  repoPath: string;
  runsCount: number;
  agentsUsed: AgentId[];
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  costUsd: number;
  costCny: number;
  lastRunAt: string;
}

export interface BillingSummaryResponse {
  range: 'today' | '7d' | 'all';
  totals: {
    runsCount: number;
    runningCount: number;
    completedCount: number;
    failedCount: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    durationMs: number;
    apiCostCny: number;
    apiCostUsd: number;
    subscriptionEquivUsd: number;
    subscriptionEquivCny: number;
  };
  byAgent: BillingAgentSummary[];
  byTask: BillingTaskSummary[];
  runs: BillingRunRow[];
  runsPage: { page: number; pageSize: number; matchingCount: number };
}

export interface BillingRunQuery {
  page?: number;
  agent?: AgentId;
  status?: 'running' | 'completed' | 'failed';
  search?: string;
}

export type RunLogStream = 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system';

export interface RunLogEntry {
  id: string;
  sequence?: number;
  runId: string;
  taskId: string;
  agentId: AgentId;
  stream: RunLogStream;
  text: string;
  timestamp: string;
}

export interface RunLogQuery {
  before?: string;
  limit?: number;
  stream?: RunLogStream;
  search?: string;
}

export interface RunLogsPageResponse {
  runId: string;
  snapshotSequence?: number;
  logs: RunLogEntry[];
  olderLogs: boolean;
  totalCount: number;
  matchingCount: number;
}

export interface FileLeaseRecord {
  id: string;
  taskId: string;
  agentId: AgentId;
  pathPattern: string;
  reason: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface TaskDetailResponse {
  task: TaskRecord;
  messages: MessageRecord[];
  olderMessages: boolean;
  artifacts: ArtifactRecord[];
  runs: RunRecord[];
  logs: RunLogEntry[];
  leases: FileLeaseRecord[];
}

export interface DiffReport {
  isGitRepo: boolean;
  branchName: string | null;
  baseBranch: string | null;
  statusLines: string[];
  diffStat: string;
  diffText: string;
  hasChanges: boolean;
  mergeCheck?: {
    clean: boolean;
    message: string;
  };
}

export type ServerEvent =
  | { type: 'project:updated'; project: ProjectRecord }
  | { type: 'project:deleted'; projectId: string }
  | { type: 'task:updated'; task: TaskRecord }
  | { type: 'task:deleted'; taskId: string }
  | { type: 'message:created'; message: MessageRecord }
  | { type: 'artifact:created'; artifact: ArtifactRecord }
  | { type: 'lease:updated'; taskId: string; leases: FileLeaseRecord[] }
  | { type: 'run:updated'; run: RunRecord }
  | { type: 'run:log'; entry: RunLogEntry }
  | { type: 'settings:updated'; settings: WorkbenchSettings };
