import { parseModelOutput } from '../llm/parser.js';
import type {
  AgentRunResult,
  LLMClient,
  Message,
  ToolResult,
  TraceEvent,
} from '../types.js';
import type { ToolRegistry } from '../tools/registry.js';
import { TraceLogger, type TraceSink } from '../trace/logger.js';
import { DEFAULT_SYSTEM_PROMPT } from './prompt.js';

export interface ReActAgentOptions {
  llm: LLMClient;
  registry: ToolRegistry;
  sessionId?: string;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  onTrace?: TraceSink;
}

function formatFallbackObservations(results: ToolResult[]): string {
  return results
    .map((r) => `[Observation][tool=${r.toolName}][ok=${r.ok}]\n${r.content}`)
    .join('\n\n');
}

export class ReActAgent {
  private readonly llm: LLMClient;
  private readonly registry: ToolRegistry;
  private readonly sessionId: string;
  private readonly maxSteps: number;
  private readonly temperature?: number;
  private readonly messages: Message[];
  private readonly onTrace?: TraceSink;

  constructor(options: ReActAgentOptions) {
    this.llm = options.llm;
    this.registry = options.registry;
    this.sessionId = options.sessionId ?? 'default';
    this.maxSteps = options.maxSteps ?? 8;
    this.temperature = options.temperature;
    this.onTrace = options.onTrace;
    this.messages = [
      {
        role: 'system',
        content: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      },
    ];
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  async run(userInput: string): Promise<AgentRunResult> {
    const logger = new TraceLogger(this.onTrace);
    const turnStartIndex = this.messages.length;

    // Step 1: 接收用户输入并写入当前对话历史
    this.messages.push({ role: 'user', content: userInput });
    logger.record(this.sessionId, 0, 'run_start', {
      inputLength: userInput.length,
      historyMessages: this.messages.length,
    });

    const toolDefinitions = this.registry.getDefinitions();
    let executedSteps = 0;

    try {
      for (let step = 1; step <= this.maxSteps; step += 1) {
        executedSteps = step;

        // Step 2: 请求模型决策（直接回答或调用工具）
        logger.record(this.sessionId, step, 'llm_request', {
          messageCount: this.messages.length,
          toolCount: toolDefinitions.length,
        });

        const llmStart = Date.now();
        const rawResponse = await this.llm.chat({
          messages: this.messages,
          tools: toolDefinitions,
          temperature: this.temperature,
        });
        const llmDurationMs = Date.now() - llmStart;

        const parsed = parseModelOutput(rawResponse);
        logger.record(
          this.sessionId,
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

        // 分支 A: 模型给出最终答案，结束循环
        if (parsed.kind === 'final_answer') {
          this.messages.push({
            role: 'assistant',
            content: parsed.answer,
            thought: parsed.thought,
          });
          logger.record(this.sessionId, step, 'run_complete', {
            status: 'completed',
            answerLength: parsed.answer.length,
          });
          return this.buildResult('completed', parsed.answer, executedSteps, logger.getEvents());
        }

        // Step 3: 记录助手行动并按序执行每个工具调用
        this.messages.push({
          role: 'assistant',
          content: parsed.content ?? null,
          thought: parsed.thought,
          toolCalls: parsed.toolCalls,
          protocol: parsed.protocol,
        });

        const results: ToolResult[] = [];
        for (const call of parsed.toolCalls) {
          logger.record(this.sessionId, step, 'tool_call', {
            toolCallId: call.id,
            toolName: call.name,
            arguments: call.arguments,
            parseError: call.parseError,
          });

          const result = await this.registry.execute(call, {
            sessionId: this.sessionId,
            step,
          });
          results.push(result);

          logger.record(
            this.sessionId,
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

        // Step 4: 将工具结果（Observation）按协议写回历史，进入下一轮决策
        if (parsed.protocol === 'native') {
          for (const result of results) {
            this.messages.push({
              role: 'tool',
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              content: result.content,
              isError: !result.ok,
            });
          }
        } else {
          this.messages.push({
            role: 'user',
            content: formatFallbackObservations(results),
          });
        }
      }

      // 达到最大轮次上限，安全终止并保持消息历史完整
      const stopAnswer = `已达到最大执行轮次上限（${this.maxSteps} 轮），流程已安全中止。请缩小任务范围或继续追问。`;
      this.messages.push({ role: 'assistant', content: stopAnswer });
      logger.record(this.sessionId, executedSteps, 'max_steps_reached', {
        maxSteps: this.maxSteps,
      });

      return this.buildResult('max_steps_exceeded', stopAnswer, executedSteps, logger.getEvents());
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      // 回滚本轮未完成的半截消息，避免污染后续对话协议顺序
      this.messages.length = turnStartIndex;

      logger.record(this.sessionId, executedSteps, 'error', {
        message: errorMessage,
      });

      return this.buildResult(
        'error',
        `执行失败：${errorMessage}`,
        executedSteps,
        logger.getEvents(),
        errorMessage,
      );
    }
  }

  private buildResult(
    status: AgentRunResult['status'],
    answer: string,
    steps: number,
    traces: TraceEvent[],
    error?: string,
  ): AgentRunResult {
    return {
      status,
      answer,
      steps,
      sessionId: this.sessionId,
      messages: this.getMessages(),
      traces,
      error,
    };
  }
}
