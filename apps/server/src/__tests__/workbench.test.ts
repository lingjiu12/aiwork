import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildAgentPrompt,
  buildCodexExecArgs,
  buildDeepSeekRunPatch,
  classifyAgentJsonEvent
} from '../adapters/agentAdapters.js';
import { splitModelArgs } from '../adapters/agentModels.js';
import { spawnCli } from '../adapters/cliProcess.js';
import { parseAgyModels, parseAgyUsage } from '../adapters/agentRuntime.js';
import { estimateRunCost, extractUsageFromEvent } from '../billing/pricing.js';
import { createServer } from '../index.js';
import type { ServerEvent } from '../types.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Antigravity discovery accepts tab-separated model and quota rows from the CLI', () => {
  assert.deepEqual(parseAgyModels('gemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-low    Gemini 4 Neon (Low)\r\n'), [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' }
  ]);
  assert.deepEqual(parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-03T13:33:36Z\r\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t0%\t1970-01-01T00:00:00Z\r\n'), [
    { label: 'Gemini Models · 每周', value: '87%', remainingPercent: 87, resetsAt: '2026-12-03T13:33:36.000Z' },
    { label: 'Claude and GPT models · 5 小时', value: '0%', remainingPercent: 0, resetsAt: undefined }
  ]);
});

test('Agent model changes persist and the runtime endpoint displays genuine snapshot values', async (t) => {
  const tmpDir = createTempDir('aiwork-models-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.unlinkSync(path.join(tmpDir, 'agy-quota.json'));
    fs.unlinkSync(path.join(tmpDir, 'test.sqlite'));
    fs.rmdirSync(tmpDir);
  });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(tmpDir, 'agy-quota.json'), JSON.stringify({
    updatedAt: now,
    quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: '2027-02-09T10:00:00Z' } }
  }));
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.codex.extraArgs = ['--model=previous-model', '-c', 'model="last-model"', '--ephemeral'];
  settings.agents.deepseek.enabled = false;
  settings.agents.antigravity.binaryPath = process.execPath;
  db.saveSettings(settings);

  const modelUrl = '/api/agents/codex/model';
  const invalid = await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: '--invalid' } });
  assert.equal(invalid.statusCode, 400);

  const updated = await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: 'vendor/new-model' } });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(splitModelArgs(db.getSettings().agents.codex), { model: 'last-model', args: ['--ephemeral'] });
  await app.inject({ method: 'PUT', url: '/api/settings', payload: settings });
  assert.equal(db.getSettings().agents.codex.model, 'vendor/new-model');

  const runtime = await app.inject({ method: 'GET', url: '/api/agents/runtime' });
  assert.equal(runtime.statusCode, 200);
  assert.equal(runtime.headers['access-control-allow-origin'], undefined);
  assert.equal(runtime.json().antigravity.quota.updatedAt, now);
  assert.deepEqual(runtime.json().antigravity.quota.metrics, [
    { label: 'gemini · 每周', value: '0%', remainingPercent: 0, resetsAt: '2027-02-09T10:00:00Z' }
  ]);

  await app.inject({ method: 'PATCH', url: modelUrl, payload: { model: null } });
  assert.equal(db.getSettings().agents.codex.model, null);
});

test('Shutdown rejects foreign origins and accepts a local request', async (t) => {
  const tmpDir = createTempDir('aiwork-shutdown-');
  let shutdownCalled = false;
  const { app, db } = await createServer({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    onShutdown: () => {
      shutdownCalled = true;
    }
  });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const denied = await app.inject({
    method: 'POST',
    url: '/api/system/shutdown',
    headers: { origin: 'https://example.org' },
    payload: {}
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(shutdownCalled, false);
  const res = await app.inject({ method: 'POST', url: '/api/system/shutdown', payload: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.json().ok, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(shutdownCalled, true);
});

test('Billing usage parser, cost estimator, and /api/billing/summary aggregate runs accurately', async (t) => {
  const codexUsage = extractUsageFromEvent({
    type: 'turn.completed',
    usage: { input_tokens: 100000, cached_input_tokens: 80000, output_tokens: 2000, reasoning_output_tokens: 500 }
  });
  assert.deepEqual(codexUsage, {
    inputTokens: 20000,
    cachedTokens: 80000,
    outputTokens: 2000,
    reasoningTokens: 500,
    totalTokens: 102000
  });

  const dshUsage = extractUsageFromEvent({
    type: 'status',
    phase: 'step_end',
    usage: { inputTokens: 1000, cacheReadTokens: 50000, cacheWriteTokens: 0, outputTokens: 1500, totalTokens: 52500 }
  });
  assert.deepEqual(dshUsage, {
    inputTokens: 1000,
    cachedTokens: 50000,
    outputTokens: 1500,
    reasoningTokens: 0,
    totalTokens: 52500
  });

  const agyUsage = extractUsageFromEvent({
    event: 'result',
    result: { usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 500 } }
  });
  assert.deepEqual(agyUsage, {
    inputTokens: 3000,
    cachedTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 0,
    totalTokens: 4500
  });

  const dshCost = estimateRunCost('deepseek', 'deepseek-flash', dshUsage!);
  assert.equal(dshCost.billingMode, 'api');
  assert.ok(dshCost.costCny > 0);

  const tmpDir = createTempDir('aiwork-billing-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Billing Summary Test',
    description: 'Check billing endpoint',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex'
  });

  const r1 = db.createRun({ taskId: task.id, agentId: 'deepseek', modelUsed: 'deepseek-flash', billingMode: 'api', trigger: 'manual', prompt: 'p1' });
  db.updateRun(r1.id, {
    status: 'completed',
    ...dshUsage!,
    durationMs: 4200,
    costCny: dshCost.costCny,
    costUsd: dshCost.costUsd,
    endedAt: new Date().toISOString()
  });

  const r2 = db.createRun({ taskId: task.id, agentId: 'codex', modelUsed: 'gpt-6-astra', billingMode: 'subscription', trigger: 'wakeup', prompt: 'p2' });
  const codexCost = estimateRunCost('codex', 'gpt-6-astra', codexUsage!);
  db.updateRun(r2.id, {
    status: 'completed',
    ...codexUsage!,
    durationMs: 12500,
    costCny: codexCost.costCny,
    costUsd: codexCost.costUsd,
    endedAt: new Date().toISOString()
  });

  const res = await app.inject({
    method: 'GET',
    url: '/api/billing/summary?range=all'
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  const body = res.json();
  assert.equal(body.totals.runsCount, 2);
  assert.equal(body.totals.totalTokens, 102000 + 52500);
  assert.equal(body.totals.durationMs, 16700);
  assert.ok(body.totals.apiCostCny > 0);
  assert.ok(body.totals.subscriptionEquivUsd > 0);
  assert.equal(body.byTask.length, 1);
  assert.equal(body.runs.length, 2);
});

test('Projects CRUD, live Git inspection, verifyCommand prompt injection, and task model overrides', async (t) => {
  const tmpDir = createTempDir('aiwork-proj-');
  const repoDir = path.join(tmpDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@aiwork.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'AIWork Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'index.ts'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  // Create 1 dirty untracked file so dirtyCount === 1
  fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'unsaved\n', 'utf8');

  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Register project
  const createProj = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      name: 'Demo Repo',
      repoPath: repoDir,
      verifyCommand: 'npm.cmd test',
      defaultWorkflowMode: 'plan_code_review',
      defaultLeadAgent: 'antigravity'
    }
  });
  assert.equal(createProj.statusCode, 200);
  assert.equal(createProj.headers['access-control-allow-origin'], undefined);
  const proj = createProj.json();
  assert.equal(proj.name, 'Demo Repo');
  assert.equal(proj.isGitRepo, true);
  assert.equal(proj.currentBranch, 'main');
  assert.equal(proj.dirtyCount, 1);
  assert.equal(proj.verifyCommand, 'npm.cmd test');

  // Duplicate repo path rejected with 409
  const dupProj = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name: 'Dup', repoPath: repoDir }
  });
  assert.equal(dupProj.statusCode, 409);

  // 2. Create task linked to project with per-role modelOverrides
  const createTask = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      projectId: proj.id,
      title: 'Feature with per-role models',
      description: 'Test project link and model overrides',
      workflowMode: 'plan_code_review',
      assignedAgents: ['antigravity', 'codex', 'deepseek'],
      leadAgent: 'antigravity',
      modelOverrides: {
        antigravity: 'gemini-4-neon-high',
        deepseek: 'deepseek-v4-pro'
      },
      autoStart: false
    }
  });
  assert.equal(createTask.statusCode, 200);
  const { task } = createTask.json();
  assert.equal(task.projectId, proj.id);
  assert.equal(path.resolve(task.repoPath), path.resolve(repoDir));
  assert.deepEqual(task.modelOverrides, {
    antigravity: 'gemini-4-neon-high',
    deepseek: 'deepseek-v4-pro'
  });

  // Global defaults remain untouched
  assert.equal(db.getSettings().agents.antigravity.model, null);
  assert.equal(db.getSettings().agents.deepseek.model, null);

  // Prompt builder injects project's verifyCommand
  const prompt = buildAgentPrompt({
    task,
    agentId: 'codex',
    instruction: 'implement',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: 'D:\\aiwork\\scripts\\aiwork-bus.mjs',
    verifyCommand: proj.verifyCommand
  });
  assert.match(prompt, /npm\.cmd test/);

  // 3. Filter tasks by projectId & update task-level model overrides mid-task
  const filteredTasks = await app.inject({ method: 'GET', url: `/api/tasks?projectId=${proj.id}` });
  assert.equal(filteredTasks.statusCode, 200);
  assert.equal(filteredTasks.json().length, 1);

  const invalidPatch = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/models`,
    payload: { modelOverrides: { codex: '--bad-model' } }
  });
  assert.equal(invalidPatch.statusCode, 400);

  const patchModels = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}/models`,
    payload: { modelOverrides: { codex: 'gpt-6-astra', deepseek: null } }
  });
  assert.equal(patchModels.statusCode, 200);
  assert.deepEqual(patchModels.json().task.modelOverrides, {
    antigravity: 'gemini-4-neon-high',
    codex: 'gpt-6-astra'
  });

  // 4. Deleting project keeps task intact and clears projectId
  const delProj = await app.inject({ method: 'DELETE', url: `/api/projects/${proj.id}` });
  assert.equal(delProj.statusCode, 200);
  const taskAfter = db.getTask(task.id);
  assert.ok(taskAfter);
  assert.equal(taskAfter.projectId, null);

  // 5. Human message to @all on a 'done' task still reactivates task (instead of silently ignoring)
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.antigravity.enabled = false;
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);
  db.updateTask(task.id, { status: 'done' });
  const humanBroadcast = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/messages`,
    payload: { fromAgent: 'human', toAgent: 'all', content: 'ping all', triggerAgent: true }
  });
  assert.equal(humanBroadcast.statusCode, 200);
  assert.equal(db.getTask(task.id)?.status, 'in_progress');

  // 6. getLatestSessionId only resumes sessions recorded in the same workingDir
  const runWt = db.createRun({
    taskId: task.id,
    agentId: 'deepseek',
    workingDir: path.join(repoDir, '.worktrees', task.id),
    trigger: 'manual',
    prompt: 'wt run'
  });
  db.updateRun(runWt.id, { sessionId: 'sess-wt-1', status: 'completed' });
  assert.equal(db.getLatestSessionId(task.id, 'deepseek', path.join(repoDir, '.worktrees', task.id)), 'sess-wt-1');
  assert.equal(db.getLatestSessionId(task.id, 'deepseek', repoDir), null);
});

test('SQLite + MCP Bus + Circuit Breaker + File Leases end-to-end', async () => {
  const tmpDir = createTempDir('aiwork-test-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const { app, db } = await createServer({ dbPath, port: 0, busToken: 'integration-only-token' });
  // Disable auto-spawn of external CLIs during unit test by disabling wakeup execution?
  // Instead, test circuit breaker directly with autoWakeup=true and maxHops=1 + disabled agent runner.
  const settings = db.getSettings();
  settings.agents.codex.enabled = false;
  settings.agents.antigravity.enabled = false;
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: {
        title: 'Test MCP Bus Collaboration',
        description: 'Verify shared MCP tools and circuit breaker',
        repoPath: tmpDir,
        workflowMode: 'plan_code_review',
        assignedAgents: ['antigravity', 'codex', 'deepseek'],
        leadAgent: 'antigravity',
        maxHops: 1,
        autoStart: false
      }
    });
    assert.equal(createRes.statusCode, 200);
    const { task } = createRes.json() as { task: { id: string } };

    // 1. Call MCP endpoint: post_artifact
    const mcpHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer integration-only-token',
      accept: 'application/json, text/event-stream'
    };

    const artCall = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_artifact',
          arguments: {
            task_id: task.id,
            author: 'antigravity',
            title: 'API Contract v1',
            kind: 'contract',
            content: 'POST /login -> { token: string }'
          }
        }
      }
    });
    assert.equal(artCall.statusCode, 200);
    const artifacts = db.listArtifacts(task.id);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].title, 'API Contract v1');

    // 2. Call MCP endpoint: reserve_paths (conflict detection)
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'reserve_paths',
          arguments: { task_id: task.id, agent_id: 'codex', action: 'reserve', paths: ['src/auth.ts'] }
        }
      }
    });
    const leaseConflict = db.reservePaths({
      taskId: task.id,
      agentId: 'deepseek',
      paths: ['src/auth.ts'],
      reason: 'edit'
    });
    assert.equal(leaseConflict.conflicts.length, 1);

    // 3. Call MCP endpoint: send_message hop 1 (allowed) -> hop 2 (trips circuit breaker maxHops=1)
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'send_message',
          arguments: {
            task_id: task.id,
            from_agent: 'antigravity',
            to_agent: 'codex',
            content: 'Please implement /login',
            artifact_id: artifacts[0].id
          }
        }
      }
    });
    assert.equal(db.getTask(task.id)?.hopCount, 1);

    // Codex reads inbox via MCP
    const unreadBefore = db.readInbox(task.id, 'codex', false);
    assert.equal(unreadBefore.length, 1);
    assert.equal(unreadBefore[0].artifactId, artifacts[0].id);

    // Second hop exceeds maxHops=1 -> trips circuit breaker to waiting_approval
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'send_message',
          arguments: {
            task_id: task.id,
            from_agent: 'codex',
            to_agent: 'deepseek',
            content: 'Please review /login'
          }
        }
      }
    });
    const trippedTask = db.getTask(task.id);
    assert.equal(trippedTask?.status, 'waiting_approval');
    assert.match(trippedTask?.pendingApprovalReason ?? '', /防死循环熔断/);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitWorktreeManager creates worktree, inspects diff, and merges cleanly', async () => {
  const repoDir = createTempDir('aiwork-git-');
  const dbPath = path.join(repoDir, 'db.sqlite');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@aiwork.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'AIWork Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const { app, db, git } = await createServer({ dbPath, port: 0 });
  try {
    const wt = await git.ensureWorktree(repoDir, 'task-wt01');
    assert.equal(wt.isGitRepo, true);
    assert.equal(wt.branchName, 'aiwork/task-wt01');
    assert.ok(fs.existsSync(wt.worktreePath));

    fs.writeFileSync(path.join(wt.worktreePath, 'hello.txt'), 'v1\nv2 from agent\n', 'utf8');
    const diff = await git.getDiff(repoDir, wt.worktreePath, wt.branchName, wt.baseBranch);
    assert.equal(diff.hasChanges, true);
    assert.match(diff.diffText, /v2 from agent/);

    const merged = await git.commitAndMerge(repoDir, wt.worktreePath, wt.branchName!, wt.baseBranch!, 'add v2', true);
    assert.equal(merged.merged, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'hello.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v1\nv2 from agent\n');
  } finally {
    await app.close();
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Dispatch reserves the Agent, keeps approvals, and finalizes setup failures', async (t) => {
  const tmpDir = createTempDir('aiwork-dispatch-');
  const { app, db, bus, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const failures: string[] = [];
  let starts = 0;
  let busToken = '';
  runners.execute = async (input) => {
    starts++;
    busToken = input.busToken;
    await held;
    throw new Error('fixture setup failed');
  };
  bus.on('run:updated', (event: ServerEvent) => {
    if (event.type === 'run:updated' && event.run.status === 'failed') failures.push(event.run.id);
  });
  t.after(async () => {
    release();
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const makeTask = (title: string) => db.createTask({ title, description: 'fixture', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex', 'antigravity'], leadAgent: 'codex' });
  const task = makeTask('Dispatch lifecycle');
  const other = makeTask('Separate task');
  const dispatch = (agentId: 'codex' | 'deepseek' = 'codex') => app.inject({ method: 'POST', url: `/api/tasks/${task.id}/dispatch`,
    payload: { agentId, instruction: 'fixture' } });
  const concurrent = await Promise.all([dispatch(), dispatch()]);
  assert.deepEqual(concurrent.map((res) => res.statusCode).sort(), [200, 409]);
  assert.equal(starts, 1);
  assert.equal(db.listMessages(task.id).filter((message) => message.fromAgent === 'human').length, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/discard` })).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` })).statusCode, 409);

  const mcpCall = (taskId: string) => app.inject({ method: 'POST', url: '/mcp',
    headers: { authorization: `Bearer ${busToken}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_task_context', arguments: { task_id: taskId } } } });
  assert.equal((await mcpCall(task.id)).json().result.isError, undefined);
  assert.equal((await mcpCall(other.id)).json().result.isError, true);

  const queued = db.createMessage({ taskId: task.id, fromAgent: 'antigravity', toAgent: 'codex', content: 'queued handoff' });
  assert.deepEqual(orchestrator.handleBusMessage(task.id, queued.id).wokenAgents, ['codex']);
  db.updateTask(task.id, { status: 'waiting_approval', pendingApprovalReason: 'fixture approval' });
  assert.equal((await dispatch()).statusCode, 409);
  const statusOverride = await app.inject({ method: 'POST', url: '/api/bus/status', headers: { authorization: `Bearer ${busToken}` },
    payload: { taskId: task.id, agentId: 'codex', status: 'in_progress' } });
  assert.equal(statusOverride.statusCode, 409);
  release();
  for (let i = 0; i < 30 && orchestrator.getActiveRunCount(); i++) await delay(10);
  assert.equal(orchestrator.getActiveRunCount(), 0);
  assert.equal(failures.length, 1);
  assert.equal(db.getRun(failures[0])?.errorText, 'fixture setup failed');
  assert.equal(db.getTask(task.id)?.pendingApprovalReason, 'fixture approval');
  assert.equal(starts, 1);
  assert.equal((await mcpCall(task.id)).statusCode, 401);

  const settings = db.getSettings();
  settings.agents.deepseek.enabled = false;
  db.saveSettings(settings);
  db.updateTask(task.id, { status: 'queued' });
  assert.equal((await dispatch('deepseek')).statusCode, 409);
  assert.equal(starts, 1);
});

test('Missing paths block dispatch without switching repos or dropping branch metadata', async (t) => {
  const tmp = createTempDir('aiwork-missing-worktree-');
  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const makeTask = (repoPath: string) => db.createTask({ title: 'fixture', description: 'fixture', repoPath,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  const task = makeTask(tmp);
  const metadata = { worktreePath: path.join(tmp, 'missing'), branchName: `aiwork/${task.id}`, baseBranch: 'main' };
  db.updateTask(task.id, metadata);
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'fixture'), /工作树不可用/);
  const blocked = db.getTask(task.id)!;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.worktreePath, metadata.worktreePath);
  assert.equal(blocked.branchName, metadata.branchName);
  assert.equal(db.listRuns(task.id).length, 0);

  const missingRepo = makeTask(path.join(tmp, 'other-missing'));
  await assert.rejects(orchestrator.dispatchAgent(missingRepo.id, 'codex', 'fixture'), /项目目录不可用/);
  assert.equal(db.getTask(missingRepo.id)?.worktreePath, null);
});

test('Merge preview includes uncommitted edits and a conflict leaves the base workspace clean', async (t) => {
  const tmp = createTempDir('aiwork-merge-conflict-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const cmd = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  cmd('init', '-b', 'main');
  cmd('config', 'user.name', 'AIWork Test');
  cmd('config', 'user.email', 'test@aiwork.local');
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'base\n');
  cmd('add', 'conflict.txt');
  cmd('commit', '-m', 'base');
  const { app, db, git } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const tree = await git.ensureWorktree(repo, 'fixture');
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'main version\n');
  cmd('commit', '-am', 'main edit');
  fs.writeFileSync(path.join(tree.worktreePath, 'conflict.txt'), 'task version\n');
  const preview = await git.getDiff(repo, tree.worktreePath, tree.branchName, tree.baseBranch);
  assert.equal(preview.mergeCheck?.clean, false);
  await assert.rejects(git.commitAndMerge(repo, tree.worktreePath, tree.branchName!, tree.baseBranch!, 'task edit'), /无法合并/);
  assert.equal(cmd('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
  assert.equal(fs.readFileSync(path.join(tree.worktreePath, 'conflict.txt'), 'utf8').trim(), 'task version');
});

test('Messages and billing paginate detail without truncating history or totals', async (t) => {
  const tmp = createTempDir('aiwork-pagination-');
  const { app, db } = await createServer({ dbPath: path.join(tmp, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Ledger fixture', description: 'fixture', repoPath: tmp,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  for (let i = 1; i <= 201; i++) db.createMessage({ taskId: task.id, fromAgent: 'human', toAgent: 'deepseek', content: String(i) });
  const detail = (await app.inject(`/api/tasks/${task.id}`)).json();
  assert.equal(detail.messages.at(-1).content, '201');
  assert.equal(detail.messages[0].content, '2');
  assert.equal(detail.olderMessages, true);
  assert.deepEqual((await app.inject(`/api/tasks/${task.id}/messages?before=${detail.messages[0].id}`)).json().messages.map((m: {content: string}) => m.content), ['1']);
  for (let i = 1; i <= 501; i++) {
    const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'fixture' });
    db.updateRun(run.id, { status: 'completed', costCny: 1, totalTokens: 10, endedAt: new Date().toISOString() });
  }
  const response = await app.inject('/api/billing/summary?runPage=6&runAgent=deepseek&runSearch=ledger');
  assert.equal(response.statusCode, 200);
  const billing = response.json();
  assert.equal(billing.totals.runsCount, 501);
  assert.equal(billing.totals.apiCostCny, 501);
  assert.equal(billing.byAgent.find((agent: {agentId: string}) => agent.agentId === 'deepseek').runsCount, 501);
  assert.equal(billing.byTask[0].runsCount, 501);
  assert.deepEqual(billing.runsPage, { page: 6, pageSize: 100, matchingCount: 501 });
  assert.equal(billing.runs.length, 1);
});

test('Windows adapter launches a batch shim whose directory and argument contain spaces', { skip: process.platform !== 'win32' }, async (t) => {
  const tmp = createTempDir('aiwork cli spaces-');
  const script = path.join(tmp, 'fixture.cmd');
  t.after(() => { fs.unlinkSync(script); fs.rmdirSync(tmp); });
  fs.writeFileSync(script, '@echo off\r\necho %~1\r\n');
  const child = spawnCli(script, ['model id with spaces'], { cwd: tmp, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(output.trim(), 'model id with spaces');
});

test('DeepSeek stdio MCP patch, Codex session resume args, and dsh log classification work as expected', () => {
  // 1. DeepSeek per-run patch mounts stdio MCP bridge with per-run token + optional model override
  const patch = buildDeepSeekRunPatch({
    mcpStdioPath: '/scripts/aiwork-mcp-stdio.mjs',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busToken: 'tok-abc',
    workingDir: '/work/task-1',
    model: 'deepseek-reasoner'
  }) as Array<Record<string, unknown>>;
  assert.equal(patch.length, 2);
  const inserted = (patch[0].insert as Array<Record<string, unknown>>)[0];
  assert.equal(inserted.id, 'aiwork-mcp-bus');
  assert.equal(inserted.name, '@deepseek-ai/dsh-mcp-client');
  const mcpCfg = inserted.config as Record<string, unknown>;
  assert.equal(mcpCfg.transport, 'stdio');
  assert.equal(mcpCfg.serverName, 'aiwork-bus');
  assert.deepEqual(mcpCfg.args, ['/scripts/aiwork-mcp-stdio.mjs', 'http://127.0.0.1:4388/mcp']);
  assert.deepEqual(mcpCfg.env, { AIWORK_BUS_TOKEN: 'tok-abc', AIWORK_MCP_URL: 'http://127.0.0.1:4388/mcp' });
  assert.equal((patch[1].config as Record<string, unknown>).model, 'deepseek-reasoner');

  // 2. Codex args: fresh run vs resumed session
  const freshArgs = buildCodexExecArgs({
    workingDir: '/work/task-1',
    repoGitDir: '/repo/.git',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    model: 'gpt-6-astra',
    extraArgs: [],
    previousSessionId: null
  });
  assert.equal(freshArgs.includes('resume'), false);
  assert.equal(freshArgs.at(-1), '-');

  const resumedArgs = buildCodexExecArgs({
    workingDir: '/work/task-1',
    repoGitDir: '/repo/.git',
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    model: 'gpt-6-astra',
    extraArgs: [],
    previousSessionId: '01a22746-5fed-7000-0000-000000000001'
  });
  const resumeIdx = resumedArgs.indexOf('resume');
  assert.ok(resumeIdx > resumedArgs.indexOf('--add-dir'), 'parent flags must precede resume');
  assert.equal(resumedArgs.at(-2), '01a22746-5fed-7000-0000-000000000001');
  assert.equal(resumedArgs.at(-1), '-');

  // 3. DeepSeek JSON stream classification separates thinking / tool_call / tool_result from assistant text
  const thinking = classifyAgentJsonEvent({ type: 'thinking', text: 'internal chain' }, '{}', '');
  assert.equal(thinking.stream, 'stdout');
  assert.equal(thinking.assistantText, undefined);

  const toolCall = classifyAgentJsonEvent({ type: 'tool_call', tool: 'mcp__aiwork-bus__send_message', input: { to: 'human' } }, '{}', '');
  assert.equal(toolCall.stream, 'tool');
  assert.equal(toolCall.assistantText, undefined);

  const toolResult = classifyAgentJsonEvent({ type: 'tool_result', status: 'completed', result: '{"ok":true}' }, '{}', '');
  assert.equal(toolResult.stream, 'tool');
  assert.equal(toolResult.assistantText, undefined);

  const textEv = classifyAgentJsonEvent({ type: 'text', text: '晚安' }, '{}', '');
  assert.equal(textEv.stream, 'assistant');
  assert.equal(textEv.assistantText, '晚安');

  const dupFinal = classifyAgentJsonEvent({ type: 'final', text: '晚安' }, '{}', '晚安');
  assert.equal(dupFinal.skipLog, true);
  assert.equal(dupFinal.assistantText, '晚安');

  // 4. Resumed session uses concise incremental prompt without repeating original task description
  const dummyTask = {
    id: 'task-demo',
    projectId: null,
    title: 'Demo',
    description: 'ORIGINAL_DESC_ONLY_ON_TURN1',
    repoPath: '/repo',
    worktreePath: null,
    branchName: null,
    baseBranch: null,
    workflowMode: 'direct' as const,
    status: 'in_progress' as const,
    assignedAgents: ['deepseek' as const],
    leadAgent: 'deepseek' as const,
    modelOverrides: {},
    hopCount: 0,
    maxHops: 6,
    failureCount: 0,
    pendingApprovalReason: null,
    createdAt: '',
    updatedAt: ''
  };
  const turn1Prompt = buildAgentPrompt({
    task: dummyTask,
    agentId: 'deepseek',
    instruction: 'init',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: '/scripts/aiwork-bus.mjs',
    verifyCommand: 'npm test',
    resumedSession: false
  });
  assert.match(turn1Prompt, /ORIGINAL_DESC_ONLY_ON_TURN1/);
  assert.match(turn1Prompt, /npm test/);

  const resumedPrompt = buildAgentPrompt({
    task: dummyTask,
    agentId: 'deepseek',
    instruction: '只需回复3',
    recentMessages: [],
    artifacts: [],
    mcpUrl: 'http://127.0.0.1:4388/mcp',
    busCliPath: '/scripts/aiwork-bus.mjs',
    verifyCommand: 'npm test',
    resumedSession: true
  });
  assert.doesNotMatch(resumedPrompt, /ORIGINAL_DESC_ONLY_ON_TURN1/);
  assert.doesNotMatch(resumedPrompt, /npm test/);
  assert.match(resumedPrompt, /只需回复3/);
});
