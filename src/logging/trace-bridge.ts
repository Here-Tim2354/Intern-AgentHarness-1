import type { AgentRuntime } from '../runtime/agent-runtime.js';
import type { LogLevel, TraceEvent, TraceUnsubscribe } from '../types/index.js';
import type { StructuredLogger } from './logger.js';

export function mapTraceEventToLog(event: TraceEvent): {
  level: LogLevel;
  category: string;
  message: string;
} {
  const category = `trace.${event.loopName}`;
  const p = event.payload;

  switch (event.type) {
    case 'run_start':
      return {
        level: 'info',
        category,
        message: `开始执行输入（历史 ${String(p.historyMessages ?? 0)} 条，输入 ${String(p.inputLength ?? 0)} 字）`,
      };
    case 'turn_start':
      return {
        level: 'debug',
        category,
        message: `第 ${event.step} 轮开始（待投递 ${String(p.pendingCount ?? 0)} 条）`,
      };
    case 'llm_request':
      return {
        level: 'debug',
        category,
        message: `请求模型（消息 ${String(p.messageCount ?? 0)} 条，工具 ${String(p.toolCount ?? 0)} 个）`,
      };
    case 'llm_response':
      return {
        level: 'debug',
        category,
        message: `模型响应 kind=${String(p.kind)} protocol=${String(p.protocol ?? 'text')} toolCalls=${String(p.toolCallCount ?? 0)}`,
      };
    case 'tool_call':
      return {
        level: 'info',
        category,
        message: `调用工具 ${String(p.toolName)} ${JSON.stringify(p.arguments ?? {})}`,
      };
    case 'tool_result': {
      const ok = p.ok !== false;
      const preview = String(p.outputPreview ?? '').slice(0, 100);
      return {
        level: ok ? 'info' : 'warn',
        category,
        message: ok
          ? `工具完成 ${String(p.toolName)} -> ${preview}`
          : `工具失败 ${String(p.toolName)}: ${String(p.error ?? preview)}`,
      };
    }
    case 'turn_end':
      return {
        level: 'debug',
        category,
        message: `第 ${event.step} 轮结束（${String(p.kind ?? (p.steered ? 'steered' : 'done'))}）`,
      };
    case 'steered':
      return {
        level: 'warn',
        category,
        message: `触发强打断 Steering（phase=${String(p.phase ?? 'unknown')}）`,
      };
    case 'follow_up_dequeued':
      return {
        level: 'info',
        category,
        message: `出队 ${String(p.count ?? 1)} 条排队消息继续执行`,
      };
    case 'compaction_start':
      return {
        level: 'info',
        category,
        message: `启动上下文压缩（待折叠 ${String(p.compactedTurnCount ?? 0)} 轮）`,
      };
    case 'compaction_end':
      return {
        level: 'info',
        category,
        message: `压缩完成 ${String(p.compactedTurnCount ?? 0)} 轮（${String(p.beforeChars ?? 0)} -> ${String(p.afterChars ?? 0)} 字符，降级=${String(p.usedFallback ?? false)}）`,
      };
    case 'memory_dream_start':
      return {
        level: 'info',
        category,
        message: `启动记忆整理（user=${String(p.userId ?? '')} project=${String(p.projectPath ?? '(global)')}）`,
      };
    case 'memory_dream_end':
      return {
        level: 'info',
        category,
        message: `记忆整理完成（降级=${String(p.usedFallback ?? false)}）`,
      };
    case 'memory_dream_skipped':
      return {
        level: 'debug',
        category,
        message: `跳过记忆整理（reason=${String(p.reason ?? 'clean')}）`,
      };
    case 'hook_error':
      return {
        level: 'error',
        category,
        message: `Hook 异常 ${String(p.hookName ?? 'unknown')}@${String(p.timing ?? '')}: ${String(p.message ?? '')}`,
      };
    case 'max_steps_reached':
      return {
        level: 'warn',
        category,
        message: `达到最大轮次上限（${String(p.maxSteps ?? '')} 轮）`,
      };
    case 'error':
      return {
        level: 'error',
        category,
        message: `循环执行异常：${String(p.message ?? '')}`,
      };
    case 'run_complete':
      return {
        level: 'info',
        category,
        message: `执行完成（status=${String(p.status ?? 'completed')}，回复 ${String(p.answerLength ?? 0)} 字）`,
      };
    default:
      return {
        level: 'info',
        category,
        message: `事件 ${String(event.type)}`,
      };
  }
}

/**
 * 将 AgentRuntime 的全部 TraceEvent 自动桥接到 StructuredLogger。
 */
export function attachLoggerToRuntime(
  runtime: AgentRuntime,
  logger: StructuredLogger,
): TraceUnsubscribe {
  return runtime.subscribeTrace((event) => {
    const mapped = mapTraceEventToLog(event);
    logger.log(mapped.level, mapped.category, mapped.message, {
      sessionId: event.sessionId,
      loopName: event.loopName,
      step: event.step,
      durationMs: event.durationMs,
      data: event.payload,
    });
  });
}
