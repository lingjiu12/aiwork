import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildAgentPrompt,
  buildCodexExecArgs,
  buildDeepSeekRunPatch,
  classifyAgentJsonEvent,
  resolveBinary
} from '../adapters/agentAdapters.js';
import { splitModelArgs } from '../adapters/agentModels.js';
import { spawnCli } from '../adapters/cliProcess.js';
import { parseAgyModels, parseAgyUsage } from '../adapters/agentRuntime.js';
import { estimateRunCost, extractUsageFromEvent } from '../billing/pricing.js';
import { createServer } from '../index.js';
import { WorkbenchDB } from '../db/database.js';
import { GitWorktreeManager } from '../git/worktreeManager.js';
import type { ServerEvent } from '../types.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Directory leases cover equivalent Windows paths and repository-wide reservations', (t) => {
  const tmpDir = createTempDir('aiwork-lease-regression-');
  const db = new WorkbenchDB(path.join(tmpDir, 'test.sqlite'));
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Leases', description: 'Paths', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex', 'deepseek'], leadAgent: 'codex' });
  db.reservePaths({ taskId: task.id, agentId: 'codex', paths: ['src/'], reason: 'editing' });
  for (const candidate of ['src/file.ts', './src/file.ts', 'src/../src/file.ts', ...(process.platform === 'win32' ? ['SRC/file.ts'] : [])]) {
    const result = db.reservePaths({ taskId: task.id, agentId: 'deepseek', paths: [candidate], reason: 'editing' });
    assert.equal(result.granted.length, 0, candidate);
    assert.equal(result.conflicts.length, 1, candidate);
  }
  assert.equal(db.releasePaths(task.id, 'codex', ['./src\\']), 1);
  db.reservePaths({ taskId: task.id, agentId: 'codex', paths: ['.'], reason: 'whole repository' });
  assert.equal(db.reservePaths({ taskId: task.id, agentId: 'deepseek', paths: ['other.ts'], reason: 'editing' }).conflicts.length, 1);
});

test('Restart backfill preserves recorded tokens and costs while repairing duration', (t) => {
  const tmpDir = createTempDir('aiwork-backfill-regression-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  let db = new WorkbenchDB(dbPath);
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Billing', description: 'History', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['deepseek'], leadAgent: 'deepseek' });
  const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'test' });
  const usage = { inputTokens: 100, cachedTokens: 200, outputTokens: 50, reasoningTokens: 10, totalTokens: 350 };
  const costs = estimateRunCost('deepseek', null, usage);
  db.updateRun(run.id, { ...usage, ...costs, status: 'completed', durationMs: 0,
    endedAt: new Date(Date.parse(run.startedAt) + 2000).toISOString() });
  db.close();
  db = new WorkbenchDB(dbPath);
  const restored = db.getRun(run.id)!;
  for (const [key, value] of Object.entries({ ...usage, ...costs })) assert.equal(restored[key as keyof typeof restored], value, key);
  assert.equal(restored.durationMs, 2000);
});

test('Diff includes new files, excludes unrelated base commits, and leaves the real index untouched', async (t) => {
  const tmpDir = createTempDir('aiwork-diff-regression-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const gitCmd = (...args: string[]) => execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  gitCmd('init', '-b', 'main');
  gitCmd('config', 'user.name', 'AIWork Test');
  gitCmd('config', 'user.email', 'test@aiwork.local');
  fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.worktrees/\n');
  gitCmd('add', '.gitignore');
  gitCmd('commit', '-m', 'init');
  const git = new GitWorktreeManager();
  const wt = await git.ensureWorktree(tmpDir, 'task-diff-regression');
  fs.writeFileSync(path.join(wt.worktreePath, 'new-file.ts'), 'export const added = true;\n');
  fs.writeFileSync(path.join(tmpDir, 'base-only.ts'), 'export const unrelated = true;\n');
  gitCmd('add', 'base-only.ts');
  gitCmd('commit', '-m', 'unrelated base change');
  const report = await git.getDiff(tmpDir, wt.worktreePath, wt.branchName, wt.baseBranch);
  assert.match(report.diffText, /\+export const added = true/);
  assert.doesNotMatch(report.diffText, /base-only\.ts/);
  assert.match(report.diffStat, /new-file\.ts/);
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: wt.worktreePath, encoding: 'utf8' }), '');
});

test('Settings rejects malformed values without corrupting dispatch configuration', async (t) => {
  const tmpDir = createTempDir('aiwork-settings-regression-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const original = db.getSettings();
  for (const payload of [{ agents: { codex: { extraArgs: null } } }, { maxAgentHops: -1 },
    { runTimeoutSec: 0 }, { agents: { codex: { id: 'deepseek' } } }, { autoWakeup: 'yes' }, null]) {
    const response = await app.inject({ method: 'PUT', url: '/api/settings', payload: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.deepEqual(db.getSettings(), original);
  }
});

test('Per-agent isolation refuses a directory that cannot create isolated Git worktrees', async (t) => {
  const tmpDir = createTempDir('aiwork-isolation-regression-');
  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  let executed = false;
  runners.execute = async () => { executed = true; throw new Error('Must not execute'); };
  const task = db.createTask({ title: 'Isolation', description: 'Independent agents', repoPath: tmpDir,
    workflowMode: 'parallel_split', isolationMode: 'per_agent', assignedAgents: ['codex', 'deepseek'], leadAgent: 'codex' });
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'implement'), /独立|隔离/);
  assert.equal(executed, false);
  assert.equal(db.getTask(task.id)?.status, 'blocked');
  db.updateTask(task.id, { agentWorkspaces: { codex: { agentId: 'codex', worktreePath: tmpDir,
    branchName: null, baseBranch: null, status: 'active' } } });
  await assert.rejects(orchestrator.dispatchAgent(task.id, 'codex', 'retry historical fallback'), /独立|隔离/);
  assert.equal(executed, false);
});

test('CLI discovery respects an explicit path and a configured command on PATH', () => {
  assert.equal(resolveBinary(path.join(os.tmpdir(), 'aiwork-missing-cli', 'codex.exe'), 'codex'), null);
  assert.equal(path.resolve(resolveBinary('node', 'codex')!), path.resolve(process.execPath));
});

test('Deleting a task cleans merged per-agent worktrees retained by cleanup=false', async (t) => {
  const tmpDir = createTempDir('aiwork-retained-worktree-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir);
  const cmd = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  cmd('init', '-b', 'main');
  cmd('config', 'user.name', 'AIWork Test');
  cmd('config', 'user.email', 'test@aiwork.local');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.worktrees/\n');
  cmd('add', '.gitignore');
  cmd('commit', '-m', 'init');
  const { app, db, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite') });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const task = db.createTask({ title: 'Retained worktree', description: 'Cleanup', repoPath: repoDir,
    workflowMode: 'direct', isolationMode: 'per_agent', assignedAgents: ['codex'], leadAgent: 'codex' });
  const prepared = await orchestrator.ensureAgentWorkspace(task, 'codex');
  const ws = prepared.agentWorkspaces.codex!;
  fs.writeFileSync(path.join(ws.worktreePath, 'added.txt'), 'new content\n');
  const merged = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/merge`, payload: { agentId: 'codex', cleanup: false } });
  assert.equal(merged.statusCode, 200);
  assert.equal(fs.existsSync(ws.worktreePath), true);
  assert.equal(db.getTask(task.id)?.agentWorkspaces.codex?.status, 'merged');
  const removed = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(removed.statusCode, 200);
  assert.equal(fs.existsSync(ws.worktreePath), false);
  assert.equal(cmd('branch', '--list', ws.branchName!), '');
});

test('MCP can retrieve a complete referenced artifact and rejects artifacts from another task', async (t) => {
  const tmpDir = createTempDir('aiwork-artifact-regression-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), busToken: 'artifact-test-token' });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const makeTask = () => db.createTask({ title: 'Contract', description: 'Full content', repoPath: tmpDir,
    workflowMode: 'direct', assignedAgents: ['codex'], leadAgent: 'codex' });
  const task = makeTask();
  const content = 'Contract details\n'.repeat(100) + 'MANDATORY_END_OF_CONTRACT';
  const artifact = db.createArtifact({ taskId: task.id, author: 'human', title: 'Full contract', kind: 'contract', content });
  const call = (artifactId: string) => app.inject({ method: 'POST', url: '/mcp', headers: {
    authorization: 'Bearer artifact-test-token', accept: 'application/json, text/event-stream'
  }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'get_task_context', arguments: { task_id: task.id, artifact_id: artifactId }
  } } });
  const response = await call(artifact.id);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.json().result.content[0].text).artifact.content, content);
  const foreign = db.createArtifact({ taskId: makeTask().id, author: 'human', title: 'Other task', kind: 'note', content: 'private' });
  assert.equal((await call(foreign.id)).json().result.isError, true);
});

test('Default verification migrates Windows PowerShell-incompatible command chains', { skip: process.platform !== 'win32' }, (t) => {
  const tmpDir = createTempDir('aiwork-verify-default-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  let db = new WorkbenchDB(dbPath);
  t.after(() => { db.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const project = db.listProjects()[0];
  db.updateProject(project.id, { verifyCommand: 'npm.cmd run build && npm.cmd run test' });
  db.close();
  db = new WorkbenchDB(dbPath);
  const command = db.getProject(project.id)!.verifyCommand!;
  const script = `[void][System.Management.Automation.ScriptBlock]::Create('${command.replaceAll("'", "''")}')`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'pipe', windowsHide: true });
});

test('Diff viewer decodes Git-quoted UTF-8 paths and keeps hunk line numbers accurate', async () => {
  const componentUrl = new URL('../../../web/src/components/DiffViewer.tsx', import.meta.url).href;
  const { parseUnifiedDiff } = await import(componentUrl);
  const report = parseUnifiedDiff('diff --git "a/\\344\\270\\255\\346\\226\\207 file.ts" "b/\\344\\270\\255\\346\\226\\207 file.ts"\n' +
    'index 1111111..2222222 100644\n--- "a/old"\n+++ "b/new"\n@@ -1 +1 @@\n-old\n+new\n');
  assert.equal(report[0].path, '中文 file.ts');
  assert.equal(report[0].lines.length, 3);
  assert.equal(report[0].lines[2].newLn, 1);
});

test('Log snapshots preserve only newer matching live events and count them once', async () => {
  const componentUrl = new URL('../../../web/src/components/RunLogsPane.tsx', import.meta.url).href;
  const { mergeLogSnapshot } = await import(componentUrl);
  const entry = (sequence: number, stream = 'assistant') => ({ id: `log-${sequence}`, sequence, runId: 'run-a',
    taskId: 'task-a', agentId: 'deepseek', stream, text: `match ${sequence}`, timestamp: '2026-01-01T00:00:00.000Z' });
  const snapshot = { runId: 'run-a', snapshotSequence: 10, logs: [entry(10)], olderLogs: true, totalCount: 10, matchingCount: 2 };
  const live = [entry(8), entry(10), entry(11, 'tool'), entry(12), entry(12), { ...entry(13), runId: 'run-b' }];
  const merged = mergeLogSnapshot(snapshot, live, { stream: 'assistant', search: 'match' });
  assert.deepEqual(merged.logs.map((row: { id: string }) => row.id), ['log-10', 'log-12']);
  assert.equal(merged.totalCount, 12);
  assert.equal(merged.matchingCount, 3);
  const toolPage = mergeLogSnapshot({ ...snapshot, logs: [], matchingCount: 0 }, live, { stream: 'tool' });
  assert.deepEqual(toolPage.logs.map((row: { id: string }) => row.id), ['log-11']);
  assert.equal(toolPage.totalCount, 12);
  assert.equal(toolPage.matchingCount, 1);
});

test('Launcher ignores a stale PID that belongs to another Node application', { skip: process.platform !== 'win32' }, (t) => {
  const tmpDir = createTempDir('aiwork-launcher-regression-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const launcher = fileURLToPath(new URL('../../../../scripts/aiwork-launcher.ps1', import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = `
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(${quote(launcher)}, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Launcher parse failed' }
    $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Stop-AIWorkInstance' }, $true)
    Invoke-Expression $definition.Extent.Text
    $pidFile = ${quote(path.join(tmpDir, 'fixture.pid'))}
    $serverEntry = 'C:\\AIWork\\apps\\server\\dist\\index.js'
    $baseUrl = 'http://127.0.0.1:1'
    $script:stopCalls = 0
    function Test-AIWorkHealth { return $false }
    function Get-Process { param($Id, $ErrorAction) return [pscustomobject]@{ Id = $Id; ProcessName = 'node' } }
    function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) return [pscustomobject]@{ CommandLine = $script:commandLine } }
    function Stop-Process { param($Id, [switch]$Force, $ErrorAction) $script:stopCalls++ }
    $script:commandLine = 'node C:\\unrelated\\server.js'
    Set-Content -LiteralPath $pidFile -Value '12345'
    Stop-AIWorkInstance
    if ($script:stopCalls -ne 0) { throw 'Killed an unrelated Node process' }
    $script:commandLine = 'node "C:\\AIWork\\apps\\server\\dist\\index.js"'
    Set-Content -LiteralPath $pidFile -Value '12345'
    Stop-AIWorkInstance
    if ($script:stopCalls -ne 1) { throw 'Did not stop the verified AIWork process' }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'pipe', windowsHide: true });
});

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

  const agyDelta = classifyAgentJsonEvent(
    { event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hi' } },
    '{}',
    ''
  );
  assert.equal(agyDelta.skipLog, true);

  const agyTool = classifyAgentJsonEvent(
    { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'call_mcp_tool', duration_seconds: 1.5 } },
    '{}',
    ''
  );
  assert.equal(agyTool.stream, 'tool');
  assert.match(agyTool.text, /call_mcp_tool/);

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
    isolationMode: 'shared' as const,
    status: 'in_progress' as const,
    assignedAgents: ['deepseek' as const],
    leadAgent: 'deepseek' as const,
    modelOverrides: {},
    agentWorkspaces: {},
    hopCount: 0,
    maxHops: 6,
    failureCount: 0,
    pendingApprovalReason: null,
    pendingApproval: null,
    lastVerification: null,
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

test('Verify Runner executes commands, writes test_report artifacts, and blocks when worktree is missing', async (t) => {
  const tmpDir = createTempDir('aiwork-verify-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const proj = db.createProject({
    name: 'VerifyProj',
    repoPath: tmpDir,
    verifyCommand: 'node -e "console.log(\'VERIFY_PASS_OK\')"'
  });
  const task = db.createTask({
    projectId: proj.id,
    title: 'Verify Gate Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['codex'],
    leadAgent: 'codex'
  });

  // 1. Default project verifyCommand succeeds and records artifact + lastVerification
  const passRes = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/verify`, payload: {} });
  assert.equal(passRes.statusCode, 200);
  const passJson = passRes.json();
  assert.equal(passJson.ok, true);
  assert.equal(passJson.verification.status, 'passed');
  assert.equal(passJson.verification.exitCode, 0);
  assert.match(passJson.verification.output, /VERIFY_PASS_OK/);
  assert.ok(passJson.artifact.id);
  assert.equal(passJson.artifact.kind, 'test_report');
  assert.equal(db.getTask(task.id)?.lastVerification?.artifactId, passJson.artifact.id);

  // 2. Failing override command records failed status & exit code
  const failRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/verify`,
    payload: { command: 'node -e "console.error(\'BOOM_FAIL\'); process.exit(2)"' }
  });
  assert.equal(failRes.statusCode, 200);
  const failJson = failRes.json();
  assert.equal(failJson.ok, false);
  assert.equal(failJson.verification.status, 'failed');
  assert.equal(failJson.verification.exitCode, 2);
  assert.match(failJson.verification.output, /BOOM_FAIL/);
  assert.equal(db.listArtifacts(task.id).filter((a) => a.kind === 'test_report').length, 2);

  // 3. Missing worktree rejects verify with 409
  db.updateTask(task.id, { worktreePath: path.join(tmpDir, 'missing-wt'), branchName: 'aiwork/missing', baseBranch: 'main' });
  const blockedRes = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/verify`, payload: {} });
  assert.equal(blockedRes.statusCode, 409);
});

test('Structured MCP approval request persists rich metadata and defaults resume to requesting agent', async (t) => {
  const tmpDir = createTempDir('aiwork-approval-');
  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0, busToken: 'approval-token' });
  const dispatched: string[] = [];
  runners.execute = async (input) => {
    dispatched.push(input.agentConfig.id);
    return {
      exitCode: 0,
      summary: 'stubbed resume ok',
      sessionId: null,
      modelUsed: null,
      usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      durationMs: 1,
      timedOut: false,
      cancelled: false
    };
  };
  const settings = db.getSettings();
  settings.agents.codex.enabled = true;
  settings.agents.deepseek.enabled = true;
  db.saveSettings(settings);
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Structured Approval Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'plan_code_review',
    assignedAgents: ['codex', 'deepseek'],
    leadAgent: 'codex'
  });

  const reqCall = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer approval-token',
      accept: 'application/json, text/event-stream'
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'request_human_approval',
        arguments: {
          task_id: task.id,
          agent_id: 'deepseek',
          category: 'permission',
          title: '申请安装新依赖包',
          reason: '需要安装 lodash 以完成数据聚合',
          command: 'npm install lodash',
          target_paths: ['package.json', 'package-lock.json'],
          options: ['同意安装', '改用原生 JS 实现']
        }
      }
    }
  });
  assert.equal(reqCall.statusCode, 200);

  const waiting = db.getTask(task.id)!;
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.pendingApproval?.category, 'permission');
  assert.equal(waiting.pendingApproval?.title, '申请安装新依赖包');
  assert.equal(waiting.pendingApproval?.requestedBy, 'deepseek');
  assert.equal(waiting.pendingApproval?.command, 'npm install lodash');
  assert.deepEqual(waiting.pendingApproval?.targetPaths, ['package.json', 'package-lock.json']);
  assert.deepEqual(waiting.pendingApproval?.options, ['同意安装', '改用原生 JS 实现']);

  // Approve without explicit resumeAgent -> clears pendingApproval and targets deepseek (not leadAgent codex)
  const approveRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/approval`,
    payload: { decision: 'approve', note: '采用选项：改用原生 JS 实现' }
  });
  assert.equal(approveRes.statusCode, 200);
  const resumed = db.getTask(task.id)!;
  assert.equal(resumed.status, 'in_progress');
  assert.equal(resumed.pendingApproval, null);
  assert.equal(resumed.pendingApprovalReason, null);
  const decisionMsg = db.listMessages(task.id).find((m) => m.kind === 'approval_decision');
  assert.equal(decisionMsg?.toAgent, 'deepseek');
  for (let i = 0; i < 60 && (dispatched.length === 0 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  assert.deepEqual(dispatched, ['deepseek']);
});

test('Run logs lazy-load by run with cursor pagination, stream filtering, and escaped keyword search', async (t) => {
  const tmpDir = createTempDir('aiwork-runlogs-');
  const { app, db } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const task = db.createTask({
    title: 'Run Logs Pagination Fixture',
    description: 'fixture',
    repoPath: tmpDir,
    workflowMode: 'direct',
    assignedAgents: ['deepseek'],
    leadAgent: 'deepseek'
  });
  const run = db.createRun({ taskId: task.id, agentId: 'deepseek', trigger: 'manual', prompt: 'logs' });

  for (let i = 1; i <= 250; i++) {
    const stream = i % 50 === 0 ? 'stderr' : i % 10 === 0 ? 'tool' : 'stdout';
    const text = i === 120 ? 'mcp__aiwork-bus__send_message 100% ok' : `log-line-${i}`;
    db.appendRunLog({ runId: run.id, taskId: task.id, agentId: 'deepseek', stream, text });
  }

  // 1. Task detail lazy-loads runs without eagerly dumping logs
  const detail = (await app.inject(`/api/tasks/${task.id}`)).json();
  assert.equal(detail.runs.length, 1);
  assert.deepEqual(detail.logs, []);

  // 2. Latest page returns newest 200 logs in chronological ASC order with olderLogs=true
  const page1 = (await app.inject(`/api/runs/${run.id}/logs`)).json();
  assert.equal(page1.totalCount, 250);
  assert.equal(page1.snapshotSequence, page1.logs.at(-1).sequence);
  assert.equal(page1.matchingCount, 250);
  assert.equal(page1.logs.length, 200);
  assert.equal(page1.olderLogs, true);
  assert.equal(page1.logs[0].text, 'log-line-51');
  assert.equal(page1.logs.at(-1).text, 'log-line-250');

  // 3. Cursor pagination fetches the remaining 50 older logs cleanly
  const page2 = (await app.inject(`/api/runs/${run.id}/logs?before=${page1.logs[0].id}`)).json();
  assert.equal(page2.logs.length, 50);
  assert.equal(page2.olderLogs, false);
  assert.equal(page2.logs[0].text, 'log-line-1');
  assert.equal(page2.logs.at(-1).text, 'log-line-50');

  // 4. Stream filter returns only stderr logs (5 rows: 50, 100, 150, 200, 250)
  const stderrOnly = (await app.inject(`/api/runs/${run.id}/logs?stream=stderr`)).json();
  assert.equal(stderrOnly.totalCount, 250);
  assert.equal(stderrOnly.matchingCount, 5);
  assert.equal(stderrOnly.logs.length, 5);
  assert.equal(stderrOnly.olderLogs, false);

  // 5. Keyword search escapes SQL LIKE wildcards (_ and %) literally
  const searched = (await app.inject(`/api/runs/${run.id}/logs?stream=tool&search=${encodeURIComponent('__aiwork-bus__')}`)).json();
  assert.equal(searched.matchingCount, 1);
  assert.equal(searched.logs[0].text, 'mcp__aiwork-bus__send_message 100% ok');

  const literalPercent = (await app.inject(`/api/runs/${run.id}/logs?search=${encodeURIComponent('100%')}`)).json();
  assert.equal(literalPercent.matchingCount, 1);
  assert.equal(literalPercent.logs[0].text, 'mcp__aiwork-bus__send_message 100% ok');
});

test('Per-agent worktrees isolate branches, support per-agent verify/merge/discard, and run ephemeral AI judge compare', async (t) => {
  const tmpDir = createTempDir('aiwork-peragent-');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir);
  const gitCmd = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  gitCmd('init', '-b', 'main');
  gitCmd('config', 'user.name', 'AIWork Test');
  gitCmd('config', 'user.email', 'test@aiwork.local');
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const version = 1;\n', 'utf8');
  gitCmd('add', 'app.js');
  gitCmd('commit', '-m', 'init');

  const { app, db, runners, orchestrator } = await createServer({ dbPath: path.join(tmpDir, 'test.sqlite'), port: 0 });
  const recordedRuns: Array<{ agentId: string; workingDir: string; previousSessionId: string | null; prompt: string }> = [];
  runners.execute = async (input) => {
    recordedRuns.push({
      agentId: input.agentConfig.id,
      workingDir: input.workingDir,
      previousSessionId: input.previousSessionId,
      prompt: input.prompt
    });
    // Simulate codex & deepseek writing different solutions in their own isolated worktrees
    if (input.agentConfig.id === 'codex') {
      fs.writeFileSync(path.join(input.workingDir, 'app.js'), 'export const version = 2;\nexport const winner = "codex";\n', 'utf8');
    } else if (input.agentConfig.id === 'deepseek') {
      fs.writeFileSync(path.join(input.workingDir, 'app.js'), 'export const version = 2;\nexport const winner = "deepseek";\n', 'utf8');
    }
    input.onSessionId(`sess-${input.agentConfig.id}-1`);
    return {
      exitCode: 0,
      summary: `${input.agentConfig.id} done`,
      sessionId: `sess-${input.agentConfig.id}-1`,
      modelUsed: null,
      usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
      durationMs: 5,
      timedOut: false,
      cancelled: false
    };
  };

  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Create per_agent task -> fans out to both codex & deepseek in separate branches
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: {
      title: 'Racing Demo',
      description: 'Implement winner export in app.js',
      repoPath: repoDir,
      workflowMode: 'parallel_split',
      isolationMode: 'per_agent',
      assignedAgents: ['codex', 'deepseek'],
      leadAgent: 'codex',
      autoStart: true
    }
  });
  assert.equal(createRes.statusCode, 200);
  const taskId = createRes.json().task.id as string;
  for (let i = 0; i < 60 && (recordedRuns.length < 2 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  assert.equal(recordedRuns.length, 2);

  const afterFanout = db.getTask(taskId)!;
  assert.equal(afterFanout.isolationMode, 'per_agent');
  assert.equal(afterFanout.agentWorkspaces.codex?.branchName, `aiwork/${taskId}/codex`);
  assert.equal(afterFanout.agentWorkspaces.deepseek?.branchName, `aiwork/${taskId}/deepseek`);
  assert.notEqual(afterFanout.agentWorkspaces.codex?.worktreePath, afterFanout.agentWorkspaces.deepseek?.worktreePath);

  // 1b. Agent -> Agent message in per_agent mode must NOT trigger mutual auto-wakeup ping-pong
  const politeMsg = db.createMessage({
    taskId,
    fromAgent: 'deepseek',
    toAgent: 'codex',
    content: 'deepseek done, FYI'
  });
  const wakeupRes = orchestrator.handleBusMessage(taskId, politeMsg.id);
  assert.deepEqual(wakeupRes.wokenAgents, []);
  assert.match(wakeupRes.skippedReason ?? '', /独立工作树模式/);
  assert.equal(recordedRuns.length, 2);

  // 2. Per-agent Diff sees each agent's isolated changes cleanly
  const codexDiff = (await app.inject(`/api/tasks/${taskId}/diff?agentId=codex`)).json();
  const dshDiff = (await app.inject(`/api/tasks/${taskId}/diff?agentId=deepseek`)).json();
  assert.match(codexDiff.diffText, /winner = "codex"/);
  assert.match(dshDiff.diffText, /winner = "deepseek"/);

  // 3. Per-agent Verify runs inside codex's worktree and stores result on agentWorkspaces.codex
  const verifyRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/verify`,
    payload: { agentId: 'codex', command: 'node -e "console.log(process.cwd())"' }
  });
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.json().ok, true);
  assert.equal(db.getTask(taskId)?.agentWorkspaces.codex?.lastVerification?.status, 'passed');

  // 4. AI Judge Compare picks non-competitor antigravity by default, uses fresh ephemeral session in repoDir
  const compareRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/compare`,
    payload: {}
  });
  assert.equal(compareRes.statusCode, 200);
  assert.equal(compareRes.json().judgeAgent, 'antigravity');
  assert.deepEqual(compareRes.json().candidates, ['codex', 'deepseek']);
  for (let i = 0; i < 60 && (recordedRuns.length < 3 || orchestrator.getActiveRunCount() > 0); i++) {
    await delay(25);
  }
  const judgeExec = recordedRuns[2];
  assert.equal(judgeExec.agentId, 'antigravity');
  assert.equal(judgeExec.previousSessionId, null);
  assert.equal(path.resolve(judgeExec.workingDir), path.resolve(repoDir));
  assert.match(judgeExec.prompt, /winner = "codex"/);
  assert.match(judgeExec.prompt, /winner = "deepseek"/);
  assert.match(judgeExec.prompt, /passed/);
  // Ephemeral judge run does NOT persist a sessionId onto DB
  assert.equal(db.getLatestSessionId(taskId, 'antigravity', repoDir), null);

  // 5. Merge codex only -> codex merged into main, deepseek remains active
  const mergeRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/merge`,
    payload: { agentId: 'codex' }
  });
  assert.equal(mergeRes.statusCode, 200);
  const afterMerge = db.getTask(taskId)!;
  assert.equal(afterMerge.agentWorkspaces.codex?.status, 'merged');
  assert.equal(afterMerge.agentWorkspaces.deepseek?.status, 'active');
  assert.notEqual(afterMerge.status, 'done');
  assert.match(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), /winner = "codex"/);

  // 6. Discard remaining branches -> deepseek discarded and task transitions to done
  const discardRes = await app.inject({
    method: 'POST',
    url: `/api/tasks/${taskId}/discard`,
    payload: { discardOthersExcept: 'codex' }
  });
  assert.equal(discardRes.statusCode, 200);
  const finalTask = db.getTask(taskId)!;
  assert.equal(finalTask.agentWorkspaces.deepseek?.status, 'discarded');
  assert.equal(finalTask.status, 'done');
});
