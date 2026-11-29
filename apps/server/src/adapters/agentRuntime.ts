import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { AgentConfig, AgentId, WorkbenchSettings } from '../types.js';
import { spawnCli } from './cliProcess.js';
import { detectLocalProxyUrl, killProcessTree, resolveBinary } from './agentAdapters.js';
import { AGY_DEFAULT_MODEL, AGY_MODELS, DSH_MODELS, MODEL_ID, splitModelArgs } from './agentModels.js';

const availabilityMs = 25_000;
const agySnapshotMaxAgeMs = 5 * 60_000;
const modelOption = z.object({ id: z.string().regex(MODEL_ID), label: z.string().min(1) });
type ModelOption = z.infer<typeof modelOption>;

interface QuotaMetric {
  label: string;
  value: string;
  remainingPercent?: number;
  resetsAt?: string;
}

interface Quota {
  status: 'ready' | 'stale' | 'unavailable';
  updatedAt: string | null;
  metrics: QuotaMetric[];
  message?: string;
}

interface AgentRuntimeInfo {
  models: ModelOption[];
  modelSource?: 'provider' | 'cache' | 'bundled';
  defaultModel: string | null;
  quota: Quota;
}

function unavailable(message: string): Quota {
  return { status: 'unavailable', updatedAt: null, metrics: [], message };
}

function available(metrics: QuotaMetric[], updatedAt = new Date().toISOString()): Quota {
  return { status: 'ready', updatedAt, metrics };
}

function percentMetric(label: string, percent: number, resetsAt?: string): QuotaMetric {
  const remainingPercent = Math.min(100, Math.max(0, percent));
  return { label, value: `${Number(remainingPercent.toFixed(1))}%`, remainingPercent, resetsAt };
}

const codexWindow = z.object({
  usedPercent: z.number(), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish()
});
const codexBucket = z.object({
  limitName: z.string().nullish(),
  primary: codexWindow.nullish(),
  secondary: codexWindow.nullish(),
  credits: z.object({ unlimited: z.boolean(), balance: z.string().nullish() }).nullish()
});
const codexLimits = z.object({ rateLimits: codexBucket, rateLimitsByLimitId: z.record(codexBucket).nullish() });
const codexModels = z.object({ data: z.array(z.object({
  model: z.string(), displayName: z.string(), hidden: z.boolean().optional(), isDefault: z.boolean().optional()
})) });
const codexConfig = z.object({ config: z.object({ model: z.string().nullish() }) });
const codexCacheEntry = z.object({ slug: z.string().regex(MODEL_ID), display_name: z.string(), visibility: z.literal('list') });

async function readCodexCachedModels(): Promise<ModelOption[]> {
  try {
    const home = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    const cached = z.object({ models: z.array(z.unknown()) }).parse(JSON.parse(await readFile(path.join(home, 'models_cache.json'), 'utf8')));
    return cached.models.flatMap((item) => {
      const entry = codexCacheEntry.safeParse(item);
      return entry.success ? [{ id: entry.data.slug, label: entry.data.display_name }] : [];
    });
  } catch {
    return [];
  }
}

function readCodexRpc(binary: string): Promise<Map<number, unknown>> {
  return new Promise((resolve) => {
    const child = spawnCli(binary, ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    });
    const replies = new Map<number, unknown>();
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish();
    }, 8000);

    function finish() {
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      resolve(replies);
    }

    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.on('error', finish);
    child.once('error', finish);
    child.once('close', finish);
    lines.on('line', (line) => {
      try {
        const { id, result } = JSON.parse(line) as { id?: number; result?: unknown };
        if (id === 1) {
          if (!result) return finish();
          send({ method: 'initialized' });
          send({ id: 2, method: 'model/list', params: { limit: 100 } });
          send({ id: 3, method: 'config/read', params: { includeLayers: false } });
          send({ id: 4, method: 'account/rateLimits/read' });
        } else if (id === 2 || id === 3 || id === 4) {
          replies.set(id, result);
          if (replies.size === 3) finish();
        }
      } catch {
        // Ignore non-protocol output from CLI wrappers.
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'aiwork', version: '0.1.0' } } });
  });
}

async function readCodex(config: AgentConfig, binary: string | null): Promise<AgentRuntimeInfo> {
  const unavailableQuota = unavailable(binary ? '请确认 Codex CLI 已登录，并支持读取账户限额。' : '未找到 Codex CLI。');
  const replies = binary ? await readCodexRpc(binary) : new Map();
  const catalog = codexModels.safeParse(replies.get(2));
  const configured = codexConfig.safeParse(replies.get(3));
  const limits = codexLimits.safeParse(replies.get(4));
  const models = catalog.data?.data.filter((item) => !item.hidden && MODEL_ID.test(item.model)) ?? [];
  const defaultModel = splitModelArgs(config).model ?? configured.data?.config.model ?? models.find((item) => item.isDefault)?.model ?? null;
  const metrics: QuotaMetric[] = [];

  if (limits.success) {
    const { rateLimits, rateLimitsByLimitId } = limits.data;
    const groups = { codex: rateLimits, ...rateLimitsByLimitId };
    for (const [id, bucket] of Object.entries(groups)) {
      const prefix = id === 'codex' ? '' : `${bucket.limitName ?? id} · `;
      for (const [index, window] of [bucket.primary, bucket.secondary].entries()) {
        if (!window) continue;
        const minutes = window.windowDurationMins;
        let label = index === 0 ? '主要限额' : '次要限额';
        if (minutes) {
          label = minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
        }
        const reset = window.resetsAt ? new Date(window.resetsAt * 1000) : null;
        metrics.push(percentMetric(`${prefix}${label}`, 100 - window.usedPercent, reset?.toISOString()));
      }
      if (id === 'codex' && (bucket.credits?.unlimited || bucket.credits?.balance != null)) {
        metrics.push({ label: '账户点数', value: bucket.credits.unlimited ? '无限' : bucket.credits.balance! });
      }
    }
  }

  return {
    models: models.length ? models.map((item) => ({ id: item.model, label: item.displayName })) : await readCodexCachedModels(),
    modelSource: models.length ? 'provider' : 'cache',
    defaultModel,
    quota: metrics.length ? available(metrics) : unavailableQuota
  };
}

const agySnapshot = z.object({
  updatedAt: z.string().datetime(),
  quota: z.record(z.object({
    remaining_fraction: z.number().nullish(), remaining_amount: z.number().nullish(),
    reset_time: z.string().nullish(), disabled: z.boolean().nullish()
  }).passthrough())
});

async function readAgyQuota(snapshotPath: string): Promise<Quota> {
  try {
    const snapshot = agySnapshot.parse(JSON.parse(await readFile(snapshotPath, 'utf8')));
    const metrics: QuotaMetric[] = [];
    for (const [id, bucket] of Object.entries(snapshot.quota)) {
      if (bucket.disabled) continue;
      const label = id.replace(/-weekly$/, ' · 每周').replace(/-five-hour$|-5h$/, ' · 5 小时');
      const resetsAt = bucket.reset_time && Number.isFinite(Date.parse(bucket.reset_time)) ? bucket.reset_time : undefined;
      if (bucket.remaining_fraction != null) metrics.push(percentMetric(label, bucket.remaining_fraction * 100, resetsAt));
      else if (bucket.remaining_amount != null) metrics.push({ label, value: String(bucket.remaining_amount), resetsAt });
    }
    if (metrics.length) {
      const quota = available(metrics, snapshot.updatedAt);
      if (Date.now() - Date.parse(snapshot.updatedAt) >= agySnapshotMaxAgeMs) {
        return { ...quota, status: 'stale', message: '请在 agy 会话中运行 /usage 更新额度。' };
      }
      return quota;
    }
  } catch {
    // No valid status line snapshot has been recorded yet.
  }
  return unavailable('等待 Antigravity 额度。');
}

function readProviderOutput(binary: string, args: string[], timeoutMs: number, env = process.env, stopOnLogin = false) {
  return new Promise<{ stdout: string; loginRequired: boolean }>((resolve) => {
    const child = spawnCli(binary, args, {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let diagnostics = '';
    let loginRequired = false;
    const stop = () => {
      killProcessTree(child);
      finish(false);
    };
    const timer = setTimeout(stop, timeoutMs);
    function finish(ok: boolean) {
      clearTimeout(timer);
      resolve({ stdout: ok ? stdout : '', loginRequired });
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 256_000) stop();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (!stopOnLogin) return;
      diagnostics = (diagnostics + chunk).slice(-4096);
      if (/starting OAuth flow|authentication required|waiting for authentication/i.test(diagnostics)) {
        loginRequired = true;
        stop();
      }
    });
    child.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
  });
}

export function parseAgyModels(stdout: string): ModelOption[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^(\S+)(?:\t+| {2,})(\S.*)$/);
    const parsed = match && modelOption.safeParse({ id: match[1], label: match[2] });
    return parsed && parsed.success ? [parsed.data] : [];
  });
}

export function parseAgyUsage(stdout: string): QuotaMetric[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [group, period, value, reset] = line.trim().split('\t');
    if (!group || !period || !/^\d+(?:\.\d+)?%$/.test(value ?? '')) return [];
    const date = Date.parse(reset?.trim());
    const resetsAt = Number.isFinite(date) && date > 0 ? new Date(date).toISOString() : undefined;
    const window = { 'Weekly Limit Remaining': '每周', 'Five Hour Limit Remaining': '5 小时' }[period] ?? period;
    return [percentMetric(`${group} · ${window}`, Number.parseFloat(value), resetsAt)];
  });
}

const deepseekBalance = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(z.object({ currency: z.enum(['CNY', 'USD']), total_balance: z.string().regex(/^-?\d+(\.\d+)?$/) }))
});

const dshRuntime = z.object({
  status: z.string(), balance: deepseekBalance.optional(), models: z.array(modelOption)
});

async function readDeepSeekRuntime(binary: string, basePatch: string) {
  const patchPath = path.join(os.tmpdir(), `aiwork-dsh-runtime-${randomUUID()}.yml`);
  const scripts = path.dirname(basePatch);
  const patch = [
    { id: 'headless-startup', disabled: true },
    { id: 'headless-runner', disabled: true },
    { id: 'sandbox-policy', inject: [], config: { mode: 'workspace-write', workspaceRoot: path.dirname(scripts) } },
    { insert: [{ id: 'aiwork-runtime-probe', name: path.join(scripts, 'dsh-runtime-probe.mjs').replaceAll('\\', '/') }] }
  ];
  try {
    await writeFile(patchPath, JSON.stringify(patch), { flag: 'wx' });
    const { stdout } = await readProviderOutput(binary, ['--profile', 'headless', '--patch', basePatch, '--patch', patchPath], 11_000);
    const output = stdout.split(/\r?\n/).find((line) => line.startsWith('AIWORK_DSH_RUNTIME '));
    if (output) return dshRuntime.parse(JSON.parse(output.slice('AIWORK_DSH_RUNTIME '.length)));
  } catch {
    // Raw Harness output and credentials stay out of the browser response.
  } finally {
    await unlink(patchPath).catch(() => undefined);
  }
  return { status: 'probe-failed', models: [] };
}

export class AgentRuntimeMonitor {
  private cache = new Map<AgentId, { key: string; checkedAt: number; value: AgentRuntimeInfo }>();
  private pending = new Map<string, Promise<AgentRuntimeInfo>>();
  private agyCatalog: { binary: string; checkedAt: number; models: ModelOption[]; supportsUsage: boolean; loginRequired: boolean } | null = null;

  constructor(private agySnapshotPath: string, private deepSeekPatchPath: string) {}

  async read(settings: WorkbenchSettings, refresh: boolean): Promise<Record<AgentId, AgentRuntimeInfo>> {
    const { codex, antigravity, deepseek } = settings.agents;
    const [c, a, d] = await Promise.all([this.readAgent(codex, refresh), this.readAgent(antigravity, refresh), this.readAgent(deepseek, refresh)]);
    return { codex: c, antigravity: a, deepseek: d };
  }

  private readAgent(config: AgentConfig, refresh: boolean): Promise<AgentRuntimeInfo> {
    const binary = resolveBinary(config.binaryPath, config.id);
    const key = JSON.stringify([config.id, binary, config.enabled, splitModelArgs(config).model]);
    const cached = this.cache.get(config.id);
    const previous = cached?.key === key ? cached : undefined;
    if (previous && Date.now() - previous.checkedAt < (refresh ? 4000 : availabilityMs)) return Promise.resolve(previous.value);
    const pending = this.pending.get(key);
    if (pending) return pending;

    const read = this.query(config, binary).then((latest) => {
      const oldQuota = previous?.value.quota;
      if (latest.quota.status === 'unavailable' && oldQuota?.metrics.length) {
        latest.quota = { ...oldQuota, status: 'stale', message: latest.quota.message };
      }
      if (latest.modelSource === 'bundled' && previous?.value.models.length && previous.value.modelSource !== 'bundled') {
        latest.models = previous.value.models;
        latest.modelSource = 'cache';
      }
      latest.defaultModel ??= previous?.value.defaultModel ?? null;
      this.cache.set(config.id, { key, checkedAt: Date.now(), value: latest });
      return latest;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, read);
    return read;
  }

  private async query(config: AgentConfig, binary: string | null): Promise<AgentRuntimeInfo> {
    if (!config.enabled) return { models: [], defaultModel: null, quota: unavailable('Agent 已停用。') };
    if (config.id === 'codex') return readCodex(config, binary);

    if (config.id === 'antigravity') {
      return this.readAntigravity(config, binary);
    }

    const patch = await readFile(this.deepSeekPatchPath, 'utf8').catch(() => '');
    const defaultModel = patch.match(/^\s+model:\s*['"]?([^\s'"#]+)/m)?.[1] ?? null;
    const runtime = binary ? await readDeepSeekRuntime(binary, this.deepSeekPatchPath) : null;
    const models = runtime?.models.length ? runtime.models : DSH_MODELS;
    const modelSource = runtime?.models.length ? 'provider' : 'bundled';
    const balance = runtime?.balance;
    const metrics = balance?.balance_infos.map(({ currency, total_balance }) => ({
      label: `可用余额 · ${currency}`, value: `${currency === 'CNY' ? '¥' : '$'}${total_balance}`
    })) ?? [];
    const unavailableReasons: Record<string, string> = {
      'missing-key': 'Harness 未配置 API Key。可在 Harness 的模型设置中添加，或配置 DEEPSEEK_API_KEY。',
      'invalid-key': 'DeepSeek 拒绝了 Harness 当前使用的 API Key。',
      'service-error': 'DeepSeek 余额服务暂时不可用。',
      'network-error': '无法连接 DeepSeek 官方余额接口。',
      'ready': 'DeepSeek 返回了空余额列表。',
      'unsupported-endpoint': 'Harness 当前使用自定义网关，官方余额接口无法查询该账户。'
    };
    const reason = runtime ? unavailableReasons[runtime.status] ?? '无法通过 Harness 读取余额，请检查 CLI 和配置。' : '未找到 DeepSeek Harness CLI。';
    const quota = metrics.length
      ? { ...available(metrics), message: balance?.is_available ? undefined : '当前余额不足以调用 API。' }
      : unavailable(reason);
    return { models, modelSource, defaultModel, quota };
  }

  private async readAntigravity(config: AgentConfig, binary: string | null): Promise<AgentRuntimeInfo> {
    const defaultModel = splitModelArgs(config).model ?? AGY_DEFAULT_MODEL;
    const snapshot = await readAgyQuota(this.agySnapshotPath);
    if (!binary) return { models: AGY_MODELS, modelSource: 'bundled', defaultModel, quota: unavailable('未找到 Antigravity CLI。') };

    const proxy = await detectLocalProxyUrl();
    const proxyEnv = proxy ? {
      ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
      http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1'
    } : process.env;
    const env = { ...proxyEnv, NO_COLOR: '1', CLICOLOR: '0' };
    let catalog = this.agyCatalog?.binary === binary ? this.agyCatalog : null;
    if (!catalog || Date.now() - catalog.checkedAt >= (catalog.models.length ? agySnapshotMaxAgeMs : availabilityMs)) {
      const [version, listed] = await Promise.all([
        readProviderOutput(binary, ['--version'], 4000),
        readProviderOutput(binary, ['models'], 8500, env, true)
      ]);
      const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version.stdout.trim());
      const supportsUsage = parts !== null && (Number(parts[1]) > 1 || Number(parts[1]) === 1 &&
        (Number(parts[2]) > 5 || Number(parts[2]) === 5 && Number(parts[3]) >= 20));
      catalog = { binary, checkedAt: Date.now(), models: parseAgyModels(listed.stdout), supportsUsage, loginRequired: listed.loginRequired };
      this.agyCatalog = catalog;
    }

    let quota = snapshot;
    if (catalog.supportsUsage && catalog.models.length && !catalog.loginRequired) {
      const usage = await readProviderOutput(binary, ['--print', '/usage'], 9500, env, true);
      const metrics = parseAgyUsage(usage.stdout);
      if (metrics.length) quota = available(metrics);
      else if (usage.loginRequired) catalog.loginRequired = true;
    }
    if (quota.status === 'unavailable') {
      if (catalog.loginRequired) quota = unavailable('请先在 Antigravity CLI 登录。');
      else if (catalog.supportsUsage) quota = unavailable('Antigravity 未返回额度，请检查 CLI 登录或本机代理。');
      else quota = unavailable('请更新 Antigravity CLI，或配置状态栏额度快照。');
    }
    return {
      models: catalog.models.length ? catalog.models : AGY_MODELS,
      modelSource: catalog.models.length ? 'provider' : 'bundled',
      defaultModel, quota
    };
  }
}
