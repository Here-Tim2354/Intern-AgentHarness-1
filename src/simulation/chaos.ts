import type { AgentHook, LLMChatRequest, LLMClient, RawLLMResponse } from '../types/index.js';

export class TokenBudgetExceededError extends Error {
  constructor(usedTokens: number, maxTokens: number) {
    super(`已触发压测 Token 预算熔断上限（已用 ${usedTokens} / 上限 ${maxTokens}）`);
    this.name = 'TokenBudgetExceededError';
  }
}

export interface ChaosLLMStats {
  totalCalls: number;
  succeededCalls: number;
  injectedFailures: number;
  upstreamErrors: number;
  abortedCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  responsesApiCalls: number;
  chatCompletionsCalls: number;
}

export interface ChaosLLMOptions {
  inner: LLMClient;
  /** 注入瞬时上游 503 故障概率（0..1），默认 0 */
  failureRate?: number;
  /** 注入长尾延迟尖刺概率（0..1），默认 0 */
  slowSpikeRate?: number;
  /** 长尾尖刺附加延迟（毫秒），默认 120 */
  slowSpikeMs?: number;
  /** 真实模型超长压测的硬 Token 预算熔断上限（防止刷爆额度） */
  maxTotalTokens?: number;
  /** 可选确定性随机种子，便于复现故障序列 */
  seed?: number;
}

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 混沌故障注入与 Token 预算监控 LLM 包装器：
 * - 可包裹 SimulationLLMClient 或真实 OpenAIAdapter
 * - 精准统计真实 Token 消耗、协议命中分布与故障数，并执行预算熔断
 */
export class ChaosLLMClient implements LLMClient {
  private readonly inner: LLMClient;
  private readonly failureRate: number;
  private readonly slowSpikeRate: number;
  private readonly slowSpikeMs: number;
  private readonly maxTotalTokens?: number;
  private readonly rng: () => number;

  private readonly stats: ChaosLLMStats = {
    totalCalls: 0,
    succeededCalls: 0,
    injectedFailures: 0,
    upstreamErrors: 0,
    abortedCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    responsesApiCalls: 0,
    chatCompletionsCalls: 0,
  };

  constructor(options: ChaosLLMOptions) {
    this.inner = options.inner;
    this.failureRate = Math.max(0, Math.min(1, options.failureRate ?? 0));
    this.slowSpikeRate = Math.max(0, Math.min(1, options.slowSpikeRate ?? 0));
    this.slowSpikeMs = Math.max(0, options.slowSpikeMs ?? 120);
    this.maxTotalTokens = options.maxTotalTokens;
    this.rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;
  }

  getStats(): ChaosLLMStats {
    return { ...this.stats };
  }

  isBudgetExhausted(): boolean {
    return this.maxTotalTokens !== undefined && this.stats.totalTokens >= this.maxTotalTokens;
  }

  async chat(request: LLMChatRequest): Promise<RawLLMResponse> {
    if (this.isBudgetExhausted()) {
      throw new TokenBudgetExceededError(this.stats.totalTokens, this.maxTotalTokens!);
    }

    this.stats.totalCalls += 1;

    if (this.slowSpikeRate > 0 && this.rng() < this.slowSpikeRate) {
      await sleepAbortable(this.slowSpikeMs, request.signal);
    }

    if (this.failureRate > 0 && this.rng() < this.failureRate) {
      this.stats.injectedFailures += 1;
      throw Object.assign(new Error('模拟上游模型 503 瞬时抖动'), { status: 503 });
    }

    try {
      const res = await this.inner.chat(request);
      this.stats.succeededCalls += 1;
      if (res.api === 'responses') {
        this.stats.responsesApiCalls += 1;
      } else if (res.api === 'chat_completions') {
        this.stats.chatCompletionsCalls += 1;
      }
      if (res.usage) {
        this.stats.promptTokens += res.usage.promptTokens ?? 0;
        this.stats.completionTokens += res.usage.completionTokens ?? 0;
        this.stats.totalTokens +=
          res.usage.totalTokens ??
          (res.usage.promptTokens ?? 0) + (res.usage.completionTokens ?? 0);
      }
      return res;
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (request.signal?.aborted || name === 'AbortError' || name === 'APIUserAbortError') {
        this.stats.abortedCalls += 1;
      } else {
        this.stats.upstreamErrors += 1;
      }
      throw err;
    }
  }
}

/**
 * 混沌 Hook：按比例在 before_llm_request 与 after_tool_call 抛出异常，
 * 验证 HookRunner 错误隔离在长时压测下绝不拖垮主循环。
 */
export function createFlakyChaosHook(options: {
  errorRate: number;
  seed?: number;
  onFault?: () => void;
}): AgentHook {
  const rate = Math.max(0, Math.min(1, options.errorRate));
  const rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;

  return {
    name: 'chaos:flaky-hook',
    priority: 5,
    handlers: {
      before_llm_request: () => {
        if (rate > 0 && rng() < rate) {
          options.onFault?.();
          throw new Error('混沌注入：before_llm_request 瞬时异常');
        }
        return undefined;
      },
      after_tool_call: () => {
        if (rate > 0 && rng() < rate) {
          options.onFault?.();
          throw new Error('混沌注入：after_tool_call 瞬时异常');
        }
        return undefined;
      },
    },
  };
}
