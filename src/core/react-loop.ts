import { parseModelOutput } from '../llm/parser.js';
import type { ToolRegistry } from '../tools/registry.js';
import { TraceLogger, type TraceSink } from '../trace/logger.js';
import type {
  AgentRunResult,
  LLMClient,
  Message,
  ToolResult,
} from '../types.js';
import { DEFAULT_SYSTEM_PROMPT } from './prompt.js';

export type ContextTransformer = (messages: readonly Message[]) => Message[] | Promise<Message[]>;

export interface AgentLoopParams {
  sessionId?: string;
  messages?: readonly Message[];
  userInput: string;
  llm: LLMClient;
  registry: ToolRegistry;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  onTrace?: TraceSink;
  transformContext?: ContextTransformer;
}

export function createInitialMessages(systemPrompt = DEFAULT_SYSTEM_PROMPT): Message[] {
  return [{ role: 'system', content: systemPrompt }];
}

function formatFallbackObservations(results: ToolResult[]): string {
  return results
    .map((r) => `[Observation][tool=${r.toolName}][ok=${r.ok}]\n${r.content}`)
    .join('\n\n');
}

export async function runAgentLoop(params: AgentLoopParams): Promise<AgentRunResult> {
  const sessionId = params.sessionId ?? 'default';
  const maxSteps = params.maxSteps ?? 8;
  const logger = new TraceLogger(params.onTrace);

  // 基于传入历史构造工作副本，不原地修改调用方数组
  const baseMessages: Message[] =
    params.messages && params.messages.length > 0
      ? params.messages.map((m) => ({ ...m }))
      : createInitialMessages(params.systemPrompt);

  const working: Message[] = [...baseMessages];
  const turnStartIndex = working.length;

  // Step 1: 写入用户输入
  working.push({ role: 'user', content: params.userInput });
  logger.record(sessionId, 0, 'run_start', {
    inputLength: params.userInput.length,
    historyMessages: working.length,
  });

  const toolDefinitions = params.registry.getDefinitions();
  let executedSteps = 0;

  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      executedSteps = step;

      // 预留上下文变换钩子（阶段 3 接入裁剪、压缩或记忆注入）
      const requestMessages = params.transformContext
        ? await params.transformContext(working)
        : working;

      // Step 2: 请求模型决策（直接回答或调用工具）
      logger.record(sessionId, step, 'llm_request', {
        messageCount: requestMessages.length,
        toolCount: toolDefinitions.length,
      });

      const llmStart = Date.now();
      const rawResponse = await params.llm.chat({
        messages: requestMessages,
        tools: toolDefinitions,
        temperature: params.temperature,
      });
      const llmDurationMs = Date.now() - llmStart;

      const parsed = parseModelOutput(rawResponse);
      logger.record(
        sessionId,
        step,
        'llm_response',
        {
          kind: parsed.kind,
          protocol: parsed.kind === 'tool_call' ? parsed.protocol : 'text',
          hasThought: Boolean(parsed.thought),
          toolCallCount: parsed.kind === 'tool_call' ? parsed.toolCalls.length : 0,
          usage: rawResponse.usage,
        },
        llmDurationMs,
      );

      // 分支 A: 模型产出最终答案，结束循环
      if (parsed.kind === 'final_answer') {
        working.push({
          role: 'assistant',
          content: parsed.answer,
          thought: parsed.thought,
        });
        logger.record(sessionId, step, 'run_complete', {
          status: 'completed',
          answerLength: parsed.answer.length,
        });
        return {
          status: 'completed',
          answer: parsed.answer,
          steps: executedSteps,
          sessionId,
          messages: working,
          newMessages: working.slice(turnStartIndex),
          traces: logger.getEvents(),
        };
      }

      // Step 3: 记录助手行动并按序执行每个工具调用
      working.push({
        role: 'assistant',
        content: parsed.content ?? null,
        thought: parsed.thought,
        toolCalls: parsed.toolCalls,
        protocol: parsed.protocol,
      });

      const results: ToolResult[] = [];
      for (const call of parsed.toolCalls) {
        logger.record(sessionId, step, 'tool_call', {
          toolCallId: call.id,
          toolName: call.name,
          arguments: call.arguments,
          parseError: call.parseError,
        });

        const result = await params.registry.execute(call, {
          sessionId,
          step,
        });
        results.push(result);

        logger.record(
          sessionId,
          step,
          'tool_result',
          {
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            ok: result.ok,
            error: result.error,
            outputPreview: result.content.slice(0, 200),
          },
          result.durationMs,
        );
      }

      // Step 4: 按协议将工具结果回注到工作消息序列，继续下一轮
      if (parsed.protocol === 'native') {
        for (const result of results) {
          working.push({
            role: 'tool',
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            content: result.content,
            isError: !result.ok,
          });
        }
      } else {
        working.push({
          role: 'user',
          content: formatFallbackObservations(results),
        });
      }
    }

    // 触及最大轮次上限，写入中止提示保持历史闭合
    const stopAnswer = `已达到最大执行轮次上限（${maxSteps} 轮），流程已安全中止。请缩小任务范围或继续追问。`;
    working.push({ role: 'assistant', content: stopAnswer });
    logger.record(sessionId, executedSteps, 'max_steps_reached', {
      maxSteps,
    });

    return {
      status: 'max_steps_exceeded',
      answer: stopAnswer,
      steps: executedSteps,
      sessionId,
      messages: working,
      newMessages: working.slice(turnStartIndex),
      traces: logger.getEvents(),
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    logger.record(sessionId, executedSteps, 'error', {
      message: errorMessage,
    });

    // 异常时返回未受污染的原始消息副本，newMessages 为空
    return {
      status: 'error',
      answer: `执行失败：${errorMessage}`,
      steps: executedSteps,
      sessionId,
      messages: baseMessages,
      newMessages: [],
      traces: logger.getEvents(),
      error: errorMessage,
    };
  }
}
