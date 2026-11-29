import type { AgentId, BillingMode, UsageMetrics } from '../types.js';

export interface ModelRate {
  /** Input price per 1M uncached tokens */
  inputPerMillion: number;
  /** Cached input read price per 1M tokens */
  cachedInputPerMillion: number;
  /** Output price per 1M tokens */
  outputPerMillion: number;
  currency: 'CNY' | 'USD';
  billingMode: BillingMode;
}

const USD_TO_CNY = 7.25;

const DEFAULT_RATES: Record<AgentId, ModelRate> = {
  deepseek: {
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 3.0,
    currency: 'CNY',
    billingMode: 'api'
  },
  codex: {
    inputPerMillion: 2.5,
    cachedInputPerMillion: 0.25,
    outputPerMillion: 15.0,
    currency: 'USD',
    billingMode: 'subscription'
  },
  antigravity: {
    inputPerMillion: 1.25,
    cachedInputPerMillion: 0.125,
    outputPerMillion: 10.0,
    currency: 'USD',
    billingMode: 'subscription'
  }
};

export function resolveModelRate(agentId: AgentId, model: string | null): ModelRate {
  const m = (model ?? '').toLowerCase();
  if (agentId === 'deepseek') {
    if (m.includes('pro') || m.includes('reasoner')) {
      return {
        inputPerMillion: 4.0,
        cachedInputPerMillion: 0.4,
        outputPerMillion: 12.0,
        currency: 'CNY',
        billingMode: 'api'
      };
    }
    return DEFAULT_RATES.deepseek;
  }

  if (agentId === 'antigravity') {
    if (m.includes('flash')) {
      return {
        inputPerMillion: 0.3,
        cachedInputPerMillion: 0.03,
        outputPerMillion: 2.5,
        currency: 'USD',
        billingMode: 'subscription'
      };
    }
    if (m.includes('opus')) {
      return {
        inputPerMillion: 15.0,
        cachedInputPerMillion: 1.5,
        outputPerMillion: 75.0,
        currency: 'USD',
        billingMode: 'subscription'
      };
    }
    if (m.includes('sonnet')) {
      return {
        inputPerMillion: 3.0,
        cachedInputPerMillion: 0.3,
        outputPerMillion: 15.0,
        currency: 'USD',
        billingMode: 'subscription'
      };
    }
    return DEFAULT_RATES.antigravity;
  }

  // Codex / OpenAI
  if (m.includes('mini') || m.includes('nano')) {
    return {
      inputPerMillion: 0.4,
      cachedInputPerMillion: 0.04,
      outputPerMillion: 1.6,
      currency: 'USD',
      billingMode: 'subscription'
    };
  }
  return DEFAULT_RATES.codex;
}

export function createEmptyUsage(): UsageMetrics {
  return {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0
  };
}

export function addUsage(acc: UsageMetrics, delta: UsageMetrics): UsageMetrics {
  const inputTokens = acc.inputTokens + delta.inputTokens;
  const cachedTokens = acc.cachedTokens + delta.cachedTokens;
  const outputTokens = acc.outputTokens + delta.outputTokens;
  const reasoningTokens = acc.reasoningTokens + delta.reasoningTokens;
  const totalTokens = Math.max(
    acc.totalTokens + delta.totalTokens,
    inputTokens + cachedTokens + outputTokens
  );
  return { inputTokens, cachedTokens, outputTokens, reasoningTokens, totalTokens };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * Extracts a usage delta from a single parsed NDJSON event across Codex, DeepSeek Harness, and Antigravity.
 * Note on semantics:
 * - Returned `inputTokens` represents UNCACHED input tokens, `cachedTokens` represents cache-read tokens,
 *   so `totalInput = inputTokens + cachedTokens`.
 */
export function extractUsageFromEvent(obj: Record<string, unknown>): UsageMetrics | null {
  const eventType = String(obj.type ?? obj.event ?? '');

  // 1. Codex: {"type":"turn.completed","usage":{"input_tokens":437479,"cached_input_tokens":418048,"output_tokens":2175,"reasoning_output_tokens":292}}
  if (eventType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const rawInput = num(u.input_tokens);
    const cached = num(u.cached_input_tokens);
    const uncachedInput = Math.max(0, rawInput - cached);
    const output = num(u.output_tokens);
    const reasoning = num(u.reasoning_output_tokens);
    const total = num(u.total_tokens) || rawInput + output;
    if (total === 0 && rawInput === 0 && output === 0) return null;
    return {
      inputTokens: uncachedInput,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
  }

  // 2. DeepSeek Harness: {"type":"status","phase":"step_end","usage":{"inputTokens":235,"outputTokens":1263,"cacheReadTokens":63744,"cacheWriteTokens":0,"totalTokens":65242}}
  if (eventType === 'status' && obj.phase === 'step_end' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const uncachedInput = num(u.inputTokens) + num(u.cacheWriteTokens);
    const cached = num(u.cacheReadTokens);
    const output = num(u.outputTokens);
    const reasoning = num(u.reasoningTokens);
    const total = num(u.totalTokens) || uncachedInput + cached + output;
    if (total === 0) return null;
    return {
      inputTokens: uncachedInput,
      cachedTokens: cached,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    };
  }

  // 3. Antigravity: {"event":"result","result":{"usage":{...}}}
  if (eventType === 'result' && obj.result && typeof obj.result === 'object') {
    const res = obj.result as Record<string, unknown>;
    if (res.usage && typeof res.usage === 'object') {
      const u = res.usage as Record<string, unknown>;
      const rawInput = num(u.input_tokens) || num(u.inputTokens) || num(u.prompt_tokens) || num(u.promptTokens);
      const cached =
        num(u.cached_input_tokens) ||
        num(u.cached_tokens) ||
        num(u.cache_read_tokens) ||
        num(u.cacheReadTokens);
      const output =
        num(u.output_tokens) || num(u.outputTokens) || num(u.completion_tokens) || num(u.completionTokens);
      const reasoning =
        num(u.reasoning_output_tokens) ||
        num(u.reasoning_tokens) ||
        num(u.thoughts_tokens) ||
        num(u.thoughtsTokenCount);
      const uncachedInput = rawInput >= cached ? rawInput - cached : rawInput;
      const total = num(u.total_tokens) || num(u.totalTokens) || uncachedInput + cached + output;
      if (total === 0) return null;
      return {
        inputTokens: uncachedInput,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: reasoning,
        totalTokens: total
      };
    }
  }

  return null;
}

export function estimateRunCost(
  agentId: AgentId,
  model: string | null,
  usage: UsageMetrics
): { costUsd: number; costCny: number; billingMode: BillingMode } {
  const rate = resolveModelRate(agentId, model);
  const rawCost =
    (usage.inputTokens / 1_000_000) * rate.inputPerMillion +
    (usage.cachedTokens / 1_000_000) * rate.cachedInputPerMillion +
    (usage.outputTokens / 1_000_000) * rate.outputPerMillion;

  const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  if (rate.currency === 'CNY') {
    return {
      costCny: round6(rawCost),
      costUsd: round6(rawCost / USD_TO_CNY),
      billingMode: rate.billingMode
    };
  }
  return {
    costUsd: round6(rawCost),
    costCny: round6(rawCost * USD_TO_CNY),
    billingMode: rate.billingMode
  };
}
