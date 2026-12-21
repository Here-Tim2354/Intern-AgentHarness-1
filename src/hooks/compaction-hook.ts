import {
  estimateMessageChars,
  runCompactionLoop,
} from '../loops/compaction.js';
import type {
  AgentHook,
  CompactionResult,
  LLMClient,
  TraceEvent,
} from '../types/index.js';

export interface AutoCompactionHookOptions {
  /** 触发压缩的上下文字符阈值 */
  maxContextChars: number;
  /** 保留最近完整用户轮次数，默认 2 */
  keepRecentTurns?: number;
  /** 用于执行独立压缩循环的模型客户端（缺省时使用确定性规则摘要） */
  llm?: LLMClient;
  /** 压缩超时（毫秒） */
  timeoutMs?: number;
  /** 可选回调：将独立压缩结果同步回外部会话存储 */
  onCompacted?: (sessionId: string, result: CompactionResult) => void;
  /** 可选 Trace 回调 */
  onTrace?: (event: TraceEvent) => void;
}

/**
 * 纯代码触发钩子：在 before_llm_request 检查上下文长度，
 * 超过阈值时调度独立生命周期的 runCompactionLoop 完成压缩并替换本次请求上下文。
 */
export function createAutoCompactionHook(options: AutoCompactionHookOptions): AgentHook {
  const cachedSummaries = new Map<string, string>();

  return {
    name: 'builtin:auto-compaction',
    priority: 20,
    handlers: {
      before_llm_request: async ({ sessionId, messages, signal }) => {
        if (estimateMessageChars(messages) <= options.maxContextChars) {
          return undefined;
        }

        const result = await runCompactionLoop({
          sessionId,
          messages,
          previousSummary: cachedSummaries.get(sessionId),
          keepRecentTurns: options.keepRecentTurns ?? 2,
          llm: options.llm,
          timeoutMs: options.timeoutMs,
          signal,
          onTrace: options.onTrace,
        });

        if (!result.compacted) {
          return undefined;
        }

        cachedSummaries.set(sessionId, result.summary);
        options.onCompacted?.(sessionId, result);
        return { messages: result.messages };
      },
    },
  };
}
