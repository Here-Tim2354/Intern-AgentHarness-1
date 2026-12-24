import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type {
  LLMChatRequest,
  LLMClient,
  Message,
  RawLLMResponse,
  RawLLMToolCall,
  ToolDefinition,
} from '../types/index.js';

export interface OpenAIAdapterConfig {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

function toOpenAIMessages(messages: Message[]): ChatCompletionMessageParam[] {
  return messages.map((msg): ChatCompletionMessageParam => {
    switch (msg.role) {
      case 'system':
        return { role: 'system', content: msg.content };
      case 'user':
        return { role: 'user', content: msg.content };
      case 'assistant': {
        if (msg.protocol !== 'text_fallback' && msg.toolCalls && msg.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: msg.content,
            tool_calls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: tc.rawArguments,
              },
            })),
          };
        }
        return {
          role: 'assistant',
          content: msg.content ?? '',
        };
      }
      case 'tool':
        return {
          role: 'tool',
          tool_call_id: msg.toolCallId,
          content: msg.content,
        };
      default: {
        const exhaustiveCheck: never = msg;
        throw new Error(`未知消息角色: ${JSON.stringify(exhaustiveCheck)}`);
      }
    }
  });
}

function toOpenAITools(tools: ToolDefinition[]): ChatCompletionTool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as unknown as Record<string, unknown>,
    },
  }));
}

function readOptionalReasoning(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as Record<string, unknown>;
  if (typeof record.reasoning_content === 'string') {
    return record.reasoning_content;
  }
  if (typeof record.reasoning === 'string') {
    return record.reasoning;
  }
  return null;
}

export class OpenAIAdapter implements LLMClient {
  private readonly client: OpenAI;
  private readonly model: string;

  constructor(config: OpenAIAdapterConfig = {}) {
    const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('未检测到 OPENAI_API_KEY，请在环境变量或 .env 中配置后重试');
    }

    const baseURL = config.baseURL ?? process.env.OPENAI_BASE_URL ?? undefined;
    const timeoutMs =
      config.timeoutMs ??
      (process.env.AGENT_TIMEOUT_MS ? Number(process.env.AGENT_TIMEOUT_MS) : 30000);

    this.model = config.model ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
    this.client = new OpenAI({
      apiKey,
      baseURL,
      timeout: Number.isFinite(timeoutMs) ? timeoutMs : 30000,
      maxRetries: config.maxRetries ?? 1,
    });
  }

  async chat(request: LLMChatRequest): Promise<RawLLMResponse> {
    const tools = toOpenAITools(request.tools);

    const completion = await this.client.chat.completions.create(
      {
        model: this.model,
        messages: toOpenAIMessages(request.messages),
        tools: tools.length > 0 ? tools : undefined,
        tool_choice: tools.length > 0 ? 'auto' : undefined,
        temperature: request.temperature,
      },
      {
        signal: request.signal,
      },
    );

    const choice = completion.choices[0];
    if (!choice) {
      throw new Error('模型响应缺少 choices[0]');
    }

    const message = choice.message;
    const toolCalls: RawLLMToolCall[] = (message.tool_calls ?? [])
      .filter((tc) => tc.type === 'function')
      .map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      }));

    return {
      content: message.content ?? null,
      reasoning: readOptionalReasoning(message),
      toolCalls,
      finishReason: choice.finish_reason,
      model: completion.model,
      usage: completion.usage
        ? {
            promptTokens: completion.usage.prompt_tokens,
            completionTokens: completion.usage.completion_tokens,
            totalTokens: completion.usage.total_tokens,
          }
        : undefined,
    };
  }
}
