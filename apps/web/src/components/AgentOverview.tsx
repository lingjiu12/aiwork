import { useState, type FormEvent } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import type { AgentConfig, AgentHealth, AgentRuntimeInfo, QuotaMetric } from '../types';

interface Props {
  config: AgentConfig;
  health?: AgentHealth;
  runtime?: AgentRuntimeInfo;
  disconnected: boolean;
  onModelChange: (model: string | null) => Promise<boolean>;
}

const quotaLabel = { codex: '账户限额', antigravity: '模型额度', deepseek: 'API 余额' };
const modelSourceLabel = { provider: '可选模型', cache: '缓存模型', bundled: '内置模型' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function QuotaRow({ metric }: { metric: QuotaMetric }) {
  const hasPercent = metric.remainingPercent != null;
  const reset = metric.resetsAt ? dateFormat.format(new Date(metric.resetsAt)) : null;
  const low = hasPercent && metric.remainingPercent! <= 15;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-[11px]">
      <span className="truncate text-[var(--text-secondary)]" title={metric.label}>
        {metric.label}
      </span>
      <span className="font-medium tabular-nums text-[var(--text-primary)]">
        {hasPercent ? `剩余 ${metric.value}` : metric.value}
      </span>
      {hasPercent && (
        <div
          role="progressbar"
          aria-label={`${metric.label} 剩余额度`}
          aria-valuenow={metric.remainingPercent}
          className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-app)]"
        >
          <div
            className="h-full rounded-full transition-all"
            style={{
              width: `${metric.remainingPercent}%`,
              background: low ? 'var(--warning)' : 'var(--success)'
            }}
          />
        </div>
      )}
      {reset && <span className="col-start-2 text-[10px] leading-none text-[var(--text-muted)]">{reset} 重置</span>}
    </div>
  );
}

export function AgentOverview({ config, health, runtime, disconnected, onModelChange }: Props) {
  const [customModel, setCustomModel] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const models = new Map(runtime?.models.map(({ id, label }) => [id, label]));
  const customSelection = config.model && !models.has(config.model) ? config.model : null;
  const selectId = `model-${config.id}`;
  const modelGroup = runtime?.modelSource ? modelSourceLabel[runtime.modelSource] : '可选模型';
  const modelListStatus = models.size ? `${modelGroup} ${models.size} 个` : runtime ? '未读取到模型列表' : '正在读取模型列表…';

  const ready = config.enabled && health?.available;
  const activeRuns = health?.activeRuns ?? 0;
  const statusLabel = !config.enabled ? '已停用' : activeRuns ? `运行中 (${activeRuns})` : ready ? '就绪' : health ? '待安装' : '检测中';
  const quota = runtime?.quota;
  const stale = disconnected || quota?.status === 'stale';
  const visibleMetrics = quota?.metrics.slice(0, 2) ?? [];
  const extraMetrics = quota?.metrics.slice(2) ?? [];
  const defaultModel = runtime?.defaultModel;
  const defaultLabel = defaultModel ? `配置默认 (${models.get(defaultModel) ?? defaultModel})` : '使用配置默认模型';

  async function saveModel(model: string | null) {
    setSaving(true);
    try {
      if (await onModelChange(model)) setCustomModel(null);
    } finally {
      setSaving(false);
    }
  }

  function submitCustomModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (customModel?.trim()) void saveModel(customModel.trim());
  }

  const statusColor = activeRuns ? 'var(--info)' : ready ? 'var(--success)' : 'var(--text-muted)';

  return (
    <section
      aria-label={config.name}
      className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: config.color }} />
          <h2 className="truncate text-xs font-semibold text-[var(--text-primary)]">{config.name}</h2>
        </div>
        <span
          title={health?.hint ?? health?.version ?? undefined}
          className="shrink-0 text-[10.5px] font-medium"
          style={{ color: statusColor }}
        >
          {statusLabel}
        </span>
      </div>

      <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
        {customModel === null ? <label htmlFor={selectId}>默认模型</label> : <span>自定义模型</span>}
        <span>{modelListStatus}</span>
      </div>
      {customModel === null ? (
        <div className="relative">
          <select
            id={selectId}
            aria-label={`${config.name} 模型`}
            title="用于下一次派发"
            value={config.model ?? ''}
            disabled={saving}
            onChange={(event) => {
              const next = event.target.value;
              if (next === ':custom') setCustomModel(config.model ?? '');
              else void saveModel(next || null);
            }}
            className="aw-input w-full appearance-none truncate px-2.5 py-1.5 pr-7 text-xs disabled:opacity-60"
          >
            <option value="">{defaultLabel}</option>
            {models.size > 0 && (
              <optgroup label={modelGroup}>
                {Array.from(models, ([id, label]) => (
                  <option key={id} value={id}>
                    {label === id ? id : `${label} · ${id}`}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="自定义">
              {customSelection && <option value={customSelection}>{customSelection}</option>}
              <option value=":custom">输入模型 ID…</option>
            </optgroup>
          </select>
          <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-2 h-3 w-3 text-[var(--text-muted)]" />
        </div>
      ) : (
        <form onSubmit={submitCustomModel} className="flex items-center gap-1">
          <input
            autoFocus
            required
            maxLength={128}
            disabled={saving}
            aria-label={`${config.name} 自定义模型 ID`}
            placeholder="模型 ID"
            value={customModel}
            onChange={(event) => setCustomModel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !saving) setCustomModel(null);
            }}
            className="aw-input w-full min-w-0 px-2 py-1.5 font-mono text-xs"
          />
          <button
            type="submit"
            disabled={saving}
            aria-label="保存模型"
            className="rounded p-1.5 text-[var(--success)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => setCustomModel(null)}
            aria-label="取消模型编辑"
            className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </form>
      )}

      <div className="mt-2 space-y-1.5 border-t border-[var(--border-subtle)] pt-2" title={quota?.message}>
        <div className="flex justify-between gap-2 text-[10px] text-[var(--text-muted)]">
          <span>{quotaLabel[config.id]}</span>
          {quota?.updatedAt && (
            <time dateTime={quota.updatedAt} style={stale ? { color: 'var(--warning)' } : undefined}>
              {stale ? '上次获取' : '更新于'} {timeFormat.format(new Date(quota.updatedAt))}
            </time>
          )}
        </div>
        {visibleMetrics.map((metric, index) => (
          <QuotaRow key={`${metric.label}-${index}`} metric={metric} />
        ))}
        {extraMetrics.length > 0 && (
          <details className="text-[11px] text-[var(--text-secondary)]">
            <summary className="cursor-pointer hover:text-[var(--text-primary)]">更多额度 ({extraMetrics.length})</summary>
            <div className="mt-1 space-y-1.5">
              {extraMetrics.map((metric, index) => (
                <QuotaRow key={`${metric.label}-${index}`} metric={metric} />
              ))}
            </div>
          </details>
        )}
        {(disconnected || quota?.message || !quota) && (
          <p className="text-[11px] leading-relaxed" style={{ color: stale ? 'var(--warning)' : 'var(--text-muted)' }}>
            {disconnected ? '额度刷新失败，稍后重试。' : quota?.message ?? '正在读取额度…'}
          </p>
        )}
      </div>
    </section>
  );
}
