export type AgentId = 'codex' | 'antigravity' | 'deepseek';
export type ParticipantId = AgentId | 'human' | 'system' | 'all';
export type BillingMode = 'api' | 'subscription';

export interface UsageMetrics {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export type TaskStatus =
  | 'queued'
  | 'in_progress'
  | 'waiting_approval'
  | 'ready_for_merge'
  | 'done'
  | 'blocked'
  | 'halted';

export type WorkflowMode = 'direct' | 'plan_code_review' | 'parallel_split';
export type TaskModelOverrides = Partial<Record<AgentId, string | null>>;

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

export interface TaskRecord {
  id: string;
  projectId: string | null;
  title: string;
  description: string;
  repoPath: string;
  workflowMode: WorkflowMode;
  assignedAgents: AgentId[];
  leadAgent: AgentId;
  modelOverrides: TaskModelOverrides;
  status: TaskStatus;
  branchName: string | null;
  worktreePath: string | null;
  baseBranch: string | null;
  hopCount: number;
  maxHops: number;
  failureCount: number;
  pendingApprovalReason: string | null;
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

export interface RunLogEntry {
  id: string;
  runId: string;
  taskId: string;
  agentId: AgentId;
  stream: 'stdout' | 'stderr' | 'tool' | 'assistant' | 'system';
  text: string;
  timestamp: string;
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
