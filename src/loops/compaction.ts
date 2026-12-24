import { TraceLogger } from '../trace/logger.js';
import {
  COMPACTION_SUMMARY_MARKER,
  type CompactionLoopParams,
  type CompactionResult,
  type Message,
} from '../types/index.js';
import { COMPACTION_SYSTEM_PROMPT } from './prompts.js';

export const COMPACTION_LOOP_NAME = 'compaction';
export { COMPACTION_SUMMARY_MARKER };

export interface MessageTurnSplit {
  systemMessages: Message[];
  compactedMessages: Message[];
  keptMessages: Message[];
  compactedTurnCount: number;
}

export function estimateMessageChars(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.content) {
      total += msg.content.length;
    }
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        total += tc.name.length + tc.rawArguments.length;
      }
    }
  }
  return total;
}

/**
 * 按完整用户轮次（Turn）切分消息：
 * - 头部 system 消息始终保留（排除旧摘要消息，避免嵌套摘要）
 * - 切分点只落在 role === 'user'（且非文本兜底 Observation）处，绝不劈断 assistant(toolCalls) 与 tool 配对
 */
export function splitMessagesByTurnBoundary(
  messages: readonly Message[],
  keepRecentTurns = 2,
): MessageTurnSplit {
  const systemMessages: Message[] = [];
  let cursor = 0;
  while (cursor < messages.length) {
    const sys = messages[cursor];
    if (!sys || sys.role !== 'system') {
      break;
    }
    if (!sys.content.startsWith(COMPACTION_SUMMARY_MARKER)) {
      systemMessages.push({ ...sys });
    }
    cursor += 1;
  }

  const body = messages.slice(cursor);
  const turnStartIndices: number[] = [];
  for (let i = 0; i < body.length; i += 1) {
    const msg = body[i]!;
    if (msg.role === 'user' && !msg.content.startsWith('[Observation]')) {
      turnStartIndices.push(i);
    }
  }

  if (turnStartIndices.length <= keepRecentTurns) {
    return {
      systemMessages,
      compactedMessages: [],
      keptMessages: body.map((m) => ({ ...m })),
      compactedTurnCount: 0,
    };
  }

  const keepFromTurn = turnStartIndices.length - keepRecentTurns;
  const splitBodyIndex = turnStartIndices[keepFromTurn]!;

  return {
    systemMessages,
    compactedMessages: body.slice(0, splitBodyIndex).map((m) => ({ ...m })),
    keptMessages: body.slice(splitBodyIndex).map((m) => ({ ...m })),
    compactedTurnCount: keepFromTurn,
  };
}

function formatMessagesForSummary(
  messages: readonly Message[],
  maxToolOutputChars: number,
): string {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      lines.push(`用户: ${msg.content}`);
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const calls = msg.toolCalls.map((tc) => `${tc.name}(${tc.rawArguments})`).join(', ');
        lines.push(`助手调用工具: ${calls}`);
      }
      if (msg.content) {
        lines.push(`助手: ${msg.content}`);
      }
    } else if (msg.role === 'tool') {
      const clipped =
        msg.content.length > maxToolOutputChars
          ? `${msg.content.slice(0, maxToolOutputChars)}...[已截断]`
          : msg.content;
      lines.push(`工具[${msg.toolName}]: ${clipped}`);
    }
  }
  return lines.join('\n');
}

export function buildRuleBasedSummary(
  compactedMessages: readonly Message[],
  previousSummary?: string,
  maxToolOutputChars = 240,
): string {
  const userPoints: string[] = [];
  const toolPoints: string[] = [];
  const assistantPoints: string[] = [];

  for (const msg of compactedMessages) {
    if (msg.role === 'user' && !msg.content.startsWith('[Observation]')) {
      userPoints.push(msg.content.slice(0, 120));
    } else if (msg.role === 'tool') {
      const clipped =
        msg.content.length > maxToolOutputChars
          ? `${msg.content.slice(0, maxToolOutputChars)}...`
          : msg.content;
      toolPoints.push(`${msg.toolName}: ${clipped}`);
    } else if (msg.role === 'assistant' && msg.content && !msg.toolCalls?.length) {
      assistantPoints.push(msg.content.slice(0, 140));
    }
  }

  const sections: string[] = [];
  if (previousSummary?.trim()) {
    sections.push(`既有摘要：\n${previousSummary.trim()}`);
  }
  if (userPoints.length > 0) {
    sections.push(`用户提问要点：\n- ${userPoints.join('\n- ')}`);
  }
  if (toolPoints.length > 0) {
    sections.push(`关键工具结果：\n- ${toolPoints.join('\n- ')}`);
  }
  if (assistantPoints.length > 0) {
    sections.push(`历史答复结论：\n- ${assistantPoints.join('\n- ')}`);
  }

  return sections.join('\n\n') || '暂无可摘要的历史内容。';
}

export function extractExistingSummary(messages: readonly Message[]): string | undefined {
  for (const msg of messages) {
    if (msg.role === 'system' && msg.content.startsWith(COMPACTION_SUMMARY_MARKER)) {
      return msg.content.slice(COMPACTION_SUMMARY_MARKER.length).trim();
    }
  }
  return undefined;
}

/**
 * 独立生命周期的上下文压缩循环（Compaction Loop）。
 * 读取既有摘要与滑出窗口的旧轮次，通过独立提示词和超时控制生成滚动摘要；
 * 模型调用不可用或失败时自动降级为确定性规则摘要，不拖垮主会话。
 */
export async function runCompactionLoop(
  params: CompactionLoopParams,
): Promise<CompactionResult> {
  const sessionId = params.sessionId ?? 'default';
  const keepRecentTurns = params.keepRecentTurns ?? 2;
  const maxToolChars = params.maxToolOutputCharsInSummaryInput ?? 500;
  const logger = new TraceLogger(params.onTrace, COMPACTION_LOOP_NAME);
  const startedAt = Date.now();

  const existingSummary = params.previousSummary ?? extractExistingSummary(params.messages);
  const split = splitMessagesByTurnBoundary(params.messages, keepRecentTurns);

  if (split.compactedMessages.length === 0) {
    return {
      compacted: false,
      summary: existingSummary ?? '',
      compactedTurnCount: 0,
      keptMessages: split.keptMessages,
      messages: params.messages.map((m) => ({ ...m })),
      usedFallback: false,
      traces: [],
    };
  }

  logger.record(sessionId, 1, 'compaction_start', {
    compactedTurnCount: split.compactedTurnCount,
    compactedMessageCount: split.compactedMessages.length,
    keptMessageCount: split.keptMessages.length,
    hasPreviousSummary: Boolean(existingSummary),
  });

  let summary = '';
  let usedFallback = false;

  if (params.llm) {
    const controller = new AbortController();
    const timeoutMs = params.timeoutMs ?? 20000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const transcript = formatMessagesForSummary(split.compactedMessages, maxToolChars);
      const userPrompt = existingSummary
        ? `【上一次压缩摘要】\n${existingSummary}\n\n【新增待压缩对话】\n${transcript}\n\n请合并输出更新后的结构化摘要。`
        : `【待压缩对话】\n${transcript}\n\n请输出结构化摘要。`;

      const response = await params.llm.chat({
        messages: [
          { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        tools: [],
        temperature: params.temperature ?? 0.2,
        signal: controller.signal,
      });

      if (response.content && response.content.trim()) {
        summary = response.content.trim();
      } else {
        usedFallback = true;
        summary = buildRuleBasedSummary(split.compactedMessages, existingSummary, maxToolChars);
      }
    } catch (err) {
      usedFallback = true;
      summary = buildRuleBasedSummary(split.compactedMessages, existingSummary, maxToolChars);
      logger.record(sessionId, 1, 'error', {
        phase: 'compaction_llm_fallback',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onExternalAbort);
    }
  } else {
    usedFallback = true;
    summary = buildRuleBasedSummary(split.compactedMessages, existingSummary, maxToolChars);
  }

  const summaryMessage: Message = {
    role: 'system',
    content: `${COMPACTION_SUMMARY_MARKER}\n${summary}`,
  };

  const compactedFullMessages: Message[] = [
    ...split.systemMessages,
    summaryMessage,
    ...split.keptMessages,
  ];

  logger.record(
    sessionId,
    1,
    'compaction_end',
    {
      compactedTurnCount: split.compactedTurnCount,
      usedFallback,
      summaryChars: summary.length,
      beforeChars: estimateMessageChars(params.messages),
      afterChars: estimateMessageChars(compactedFullMessages),
    },
    Date.now() - startedAt,
  );

  return {
    compacted: true,
    summary,
    compactedTurnCount: split.compactedTurnCount,
    keptMessages: split.keptMessages,
    messages: compactedFullMessages,
    usedFallback,
    traces: logger.getEvents(),
  };
}
