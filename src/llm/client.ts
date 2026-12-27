import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type {
  LLMChatRequest,
  LLMClient,
  LLMProtocolApi,
  LLMStreamEvent,
  Message,
  RawLLMResponse,
  RawLLMToolCall,
  TokenUsage,
  ToolDefinition,
} from '../types/index.js';
import { createVisibleTextStreamFilter } from './stream.js';

export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max';

/**
 * 协议偏好模式：
 * - 'auto'（默认）：优先调用 OpenAI Responses API；仅当上游明确不支持 /responses 时自动降级至 Chat Completions
 * - 'responses'：强制使用 Responses API
 * - 'chat_completions'：强制使用传统 Chat Completions API
 */
export type OpenAIApiMode = 'auto' | 'responses' | 'chat_completions';

export interface OpenAIAdapterConfig {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  /** 接口协议模式，默认 'auto'（优先 Responses API） */
  apiMode?: OpenAIApiMode;
  /** 思考/推理强度档位（如 high），支持 OpenAI Responses reasoning 与 DeepSeek thinking */
  reasoningEffort?: ReasoningEffort;
  timeoutMs?: number;
  maxRetries?: number;
  /** 仅供离线单元测试注入自定义 OpenAI 客户端实例 */
  client?: OpenAI;
}

type CompatAssistantMessageParam = ChatCompletionMessageParam & {
  reasoning_content?: string;
};

export interface ResponsesPayload {
  model: string;
  store: false;
  instructions?: string;
  input: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: 'auto';
  reasoning?: { effort: string };
  temperature?: number;
}

function isDeepSeekTarget(baseURL: string | undefined, model: string): boolean {
  if (baseURL?.toLowerCase().includes('deepseek.com')) {
    return true;
  }
  return model.toLowerCase().startsWith('deepseek');
}

function parseReasoningEffort(raw?: string): ReasoningEffort | undefined {
  const clean = raw?.trim().toLowerCase();
  if (
    clean === 'off' ||
    clean === 'low' ||
    clean === 'medium' ||
    clean === 'high' ||
    clean === 'max'
  ) {
    return clean;
  }
  return undefined;
}

export function parseOpenAIApiMode(raw?: string): OpenAIApiMode | undefined {
  const clean = raw?.trim().toLowerCase();
  if (clean === 'auto' || clean === 'responses' || clean === 'chat_completions') {
    return clean;
  }
  return undefined;
}

/**
 * 将内部消息与工具定义转换为 OpenAI Responses API 请求体：
 * - 首条 system 消息映射为 instructions，后续 system 块（如简要记忆、历史摘要）保留在 input 中
 * - 多步工具调用按 Responses 协议拆为 reasoning 项、function_call 项与 function_call_output 项
 * - 固定 store: false，由本地 AgentHarness 完全掌握会话状态、压缩与强打断回滚
 */
export function buildResponsesPayload(
  request: LLMChatRequest,
  options: {
    model: string;
    reasoningEffort?: ReasoningEffort;
    isDeepSeek: boolean;
  },
): ResponsesPayload {
  let instructions: string | undefined;
  const input: Array<Record<string, unknown>> = [];

  for (let i = 0; i < request.messages.length; i += 1) {
    const msg = request.messages[i]!;
    if (msg.role === 'system') {
      if (i === 0 && instructions === undefined) {
        instructions = msg.content;
      } else {
        input.push({
          type: 'message',
          role: 'system',
          content: msg.content,
        });
      }
      continue;
    }

    if (msg.role === 'user') {
      input.push({
        type: 'message',
        role: 'user',
        content: msg.content,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.reasoningItems?.length) {
        for (const item of msg.reasoningItems) {
          if (typeof item === 'object' && item !== null) {
            input.push(item as Record<string, unknown>);
          }
        }
      }
      if (msg.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: msg.content,
        });
      }
      if (msg.protocol !== 'text_fallback' && msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: tc.rawArguments,
          });
        }
      }
      continue;
    }

    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: msg.content,
      });
    }
  }

  const thinkingEnabled = Boolean(options.reasoningEffort && options.reasoningEffort !== 'off');
  const payload: ResponsesPayload = {
    model: options.model,
    store: false,
    input,
  };

  if (instructions) {
    payload.instructions = instructions;
  }

  if (request.tools.length > 0) {
    payload.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as unknown as Record<string, unknown>,
      strict: false,
    }));
    payload.tool_choice = 'auto';
  }

  if (thinkingEnabled && options.reasoningEffort) {
    payload.reasoning = { effort: options.reasoningEffort };
  }

  // 思考模式不强传 temperature，避免部分推理模型拒收
  const disallowTemperature =
    thinkingEnabled && (options.isDeepSeek || options.model.toLowerCase().startsWith('o'));
  if (request.temperature !== undefined && !disallowTemperature) {
    payload.temperature = request.temperature;
  }

  return payload;
}

/**
 * 解析 OpenAI Responses API 响应为统一 RawLLMResponse：
 * - 提取 reasoning 项中的 reasoning_text / summary_text，并保留原始 reasoningItems 供多步回传
 * - 提取 function_call 项（以 call_id 作为工具配对主键）
 * - 提取 message 项中的 output_text（兜底读取顶层 output_text）
 */
export function parseResponsesApiResult(raw: unknown): RawLLMResponse {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Responses API 返回了无效响应对象');
  }
  const resp = raw as Record<string, unknown>;
  const outputItems = Array.isArray(resp.output) ? resp.output : [];

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const reasoningItems: unknown[] = [];
  const toolCalls: RawLLMToolCall[] = [];

  for (const item of outputItems) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const itemType = rec.type;

    if (itemType === 'reasoning') {
      reasoningItems.push(rec);
      if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (typeof part === 'object' && part !== null) {
            const text = (part as Record<string, unknown>).text;
            if (typeof text === 'string' && text.trim()) {
              reasoningParts.push(text.trim());
            }
          }
        }
      }
      if (Array.isArray(rec.summary)) {
        for (const part of rec.summary) {
          if (typeof part === 'object' && part !== null) {
            const text = (part as Record<string, unknown>).text;
            if (typeof text === 'string' && text.trim()) {
              reasoningParts.push(text.trim());
            }
          }
        }
      }
      continue;
    }

    if (itemType === 'function_call') {
      const callId =
        typeof rec.call_id === 'string' && rec.call_id
          ? rec.call_id
          : typeof rec.id === 'string'
            ? rec.id
            : '';
      const name = typeof rec.name === 'string' ? rec.name : '';
      const args = typeof rec.arguments === 'string' ? rec.arguments : '{}';
      toolCalls.push({ id: callId, name, arguments: args });
      continue;
    }

    if (itemType === 'message' && Array.isArray(rec.content)) {
      for (const part of rec.content) {
        if (typeof part === 'object' && part !== null) {
          const p = part as Record<string, unknown>;
          if (
            (p.type === 'output_text' || p.type === 'text') &&
            typeof p.text === 'string' &&
            p.text
          ) {
            textParts.push(p.text);
          }
        }
      }
    }
  }

  let content: string | null = textParts.length > 0 ? textParts.join('\n') : null;
  if (!content && typeof resp.output_text === 'string' && resp.output_text.length > 0) {
    content = resp.output_text;
  }

  const usageRec =
    typeof resp.usage === 'object' && resp.usage !== null
      ? (resp.usage as Record<string, unknown>)
      : undefined;

  return {
    content,
    reasoning: reasoningParts.length > 0 ? reasoningParts.join('\n') : null,
    reasoningItems: reasoningItems.length > 0 ? reasoningItems : undefined,
    toolCalls,
    finishReason: typeof resp.status === 'string' ? resp.status : null,
    model: typeof resp.model === 'string' ? resp.model : undefined,
    api: 'responses',
    usage: usageRec
      ? {
          promptTokens:
            typeof usageRec.input_tokens === 'number' ? usageRec.input_tokens : undefined,
          completionTokens:
            typeof usageRec.output_tokens === 'number' ? usageRec.output_tokens : undefined,
          totalTokens:
            typeof usageRec.total_tokens === 'number' ? usageRec.total_tokens : undefined,
        }
      : undefined,
  };
}

/** 仅当上游明确不支持 Responses API 路径时返回 true，绝不对鉴权/限流/取消/参数错做静默降级 */
export function isResponsesUnsupportedError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const rec = err as { status?: unknown; name?: unknown; message?: unknown };
  if (rec.name === 'AbortError' || rec.name === 'APIUserAbortError') {
    return false;
  }
  const status = typeof rec.status === 'number' ? rec.status : undefined;
  if (status === 404 || status === 405 || status === 501) {
    return true;
  }
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return (
    msg.includes('responses api is not supported') ||
    msg.includes('unsupported endpoint') ||
    (msg.includes('/responses') && (msg.includes('not found') || msg.includes('not supported')))
  );
}

function toChatCompletionMessages(
  messages: Message[],
  requireReasoningContent: boolean,
): ChatCompletionMessageParam[] {
  return messages.map((msg): ChatCompletionMessageParam => {
    switch (msg.role) {
      case 'system':
        return { role: 'system', content: msg.content };
      case 'user':
        return { role: 'user', content: msg.content };
      case 'assistant': {
        if (msg.protocol !== 'text_fallback' && msg.toolCalls && msg.toolCalls.length > 0) {
          const out: CompatAssistantMessageParam = {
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
          if (requireReasoningContent) {
            out.reasoning_content = msg.thought ?? '';
          }
          return out;
        }
        const out: CompatAssistantMessageParam = {
          role: 'assistant',
          content: msg.content ?? '',
        };
        if (requireReasoningContent) {
          out.reasoning_content = msg.thought ?? '';
        }
        return out;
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

function toChatCompletionTools(tools: ToolDefinition[]): ChatCompletionTool[] {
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
  private readonly baseURL?: string;
  private readonly apiMode: OpenAIApiMode;
  private readonly reasoningEffort?: ReasoningEffort;
  private readonly isDeepSeek: boolean;
  private responsesUnsupported = false;

  constructor(config: OpenAIAdapterConfig = {}) {
    const useDeepSeekEnvFallback =
      !config.client &&
      !config.apiKey &&
      !process.env.OPENAI_API_KEY &&
      Boolean(process.env.DEEPSEEK_API_KEY);

    const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY ?? process.env.DEEPSEEK_API_KEY;
    if (!config.client && !apiKey) {
      throw new Error(
        '未检测到 OPENAI_API_KEY 或 DEEPSEEK_API_KEY，请在环境变量或 .env 中配置后重试',
      );
    }

    this.baseURL =
      config.baseURL ??
      process.env.OPENAI_BASE_URL ??
      (useDeepSeekEnvFallback ? 'https://api.deepseek.com' : undefined);

    this.model =
      config.model ??
      process.env.OPENAI_MODEL ??
      (useDeepSeekEnvFallback ? 'deepseek-flash' : 'gpt-4o-mini');

    this.isDeepSeek = isDeepSeekTarget(this.baseURL, this.model);
    this.apiMode = config.apiMode ?? parseOpenAIApiMode(process.env.OPENAI_API_MODE) ?? 'auto';
    this.reasoningEffort =
      config.reasoningEffort ??
      parseReasoningEffort(process.env.OPENAI_REASONING_EFFORT) ??
      (useDeepSeekEnvFallback ? 'high' : undefined);

    const defaultTimeoutMs =
      this.reasoningEffort && this.reasoningEffort !== 'off' ? 90_000 : 30_000;
    const timeoutMs =
      config.timeoutMs ??
      (process.env.AGENT_TIMEOUT_MS ? Number(process.env.AGENT_TIMEOUT_MS) : defaultTimeoutMs);

    this.client =
      config.client ??
      new OpenAI({
        apiKey: apiKey!,
        baseURL: this.baseURL,
        timeout: Number.isFinite(timeoutMs) ? timeoutMs : defaultTimeoutMs,
        maxRetries: config.maxRetries ?? 1,
      });
  }

  getModelInfo(): {
    model: string;
    baseURL?: string;
    apiMode: OpenAIApiMode;
    activeApi: LLMProtocolApi;
    reasoningEffort?: ReasoningEffort;
    isDeepSeek: boolean;
  } {
    const activeApi: LLMProtocolApi =
      this.apiMode === 'chat_completions' || this.responsesUnsupported
        ? 'chat_completions'
        : 'responses';
    return {
      model: this.model,
      baseURL: this.baseURL,
      apiMode: this.apiMode,
      activeApi,
      reasoningEffort: this.reasoningEffort,
      isDeepSeek: this.isDeepSeek,
    };
  }

  async chat(request: LLMChatRequest): Promise<RawLLMResponse> {
    if (this.apiMode === 'chat_completions') {
      return this.chatViaChatCompletions(request);
    }
    if (this.apiMode === 'responses') {
      return this.chatViaResponses(request);
    }
    if (this.responsesUnsupported) {
      return this.chatViaChatCompletions(request);
    }

    try {
      return await this.chatViaResponses(request);
    } catch (err) {
      if (isResponsesUnsupportedError(err)) {
        this.responsesUnsupported = true;
        return this.chatViaChatCompletions(request);
      }
      throw err;
    }
  }

  async stream(
    request: LLMChatRequest,
    onEvent: (event: LLMStreamEvent) => void,
  ): Promise<RawLLMResponse> {
    if (this.apiMode === 'chat_completions') {
      return this.streamViaChatCompletions(request, onEvent);
    }
    if (this.apiMode === 'responses') {
      return this.streamViaResponses(request, onEvent);
    }
    if (this.responsesUnsupported) {
      return this.streamViaChatCompletions(request, onEvent);
    }

    let emittedAny = false;
    const trackingOnEvent = (event: LLMStreamEvent) => {
      emittedAny = true;
      onEvent(event);
    };

    try {
      return await this.streamViaResponses(request, trackingOnEvent);
    } catch (err) {
      if (!emittedAny && isResponsesUnsupportedError(err)) {
        this.responsesUnsupported = true;
        return this.streamViaChatCompletions(request, onEvent);
      }
      throw err;
    }
  }

  private async streamViaResponses(
    request: LLMChatRequest,
    onEvent: (event: LLMStreamEvent) => void,
  ): Promise<RawLLMResponse> {
    const payload = {
      ...buildResponsesPayload(request, {
        model: this.model,
        reasoningEffort: this.reasoningEffort,
        isDeepSeek: this.isDeepSeek,
      }),
      stream: true,
    };

    const eventStream = (await this.client.responses.create(
      payload as unknown as Parameters<OpenAI['responses']['create']>[0],
      { signal: request.signal },
    )) as unknown as AsyncIterable<Record<string, unknown>>;

    const filter = createVisibleTextStreamFilter(onEvent);
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const outputItems: Record<string, unknown>[] = [];
    const fnCallByItemId = new Map<string, { callId: string; name: string; args: string }>();
    let completedResponse: unknown;

    for await (const event of eventStream) {
      const eventType = typeof event.type === 'string' ? event.type : '';

      if (eventType === 'response.output_text.delta' && typeof event.delta === 'string') {
        textParts.push(event.delta);
        filter.pushText(event.delta);
        continue;
      }

      if (
        (eventType === 'response.reasoning_summary_text.delta' ||
          eventType === 'response.reasoning_text.delta') &&
        typeof event.delta === 'string'
      ) {
        reasoningParts.push(event.delta);
        filter.pushReasoning(event.delta);
        continue;
      }

      if (
        eventType === 'response.output_item.added' &&
        typeof event.item === 'object' &&
        event.item
      ) {
        const item = event.item as Record<string, unknown>;
        if (item.type === 'function_call') {
          const itemId = typeof item.id === 'string' ? item.id : '';
          fnCallByItemId.set(itemId, {
            callId: typeof item.call_id === 'string' && item.call_id ? item.call_id : itemId,
            name: typeof item.name === 'string' ? item.name : '',
            args: typeof item.arguments === 'string' ? item.arguments : '',
          });
        }
        continue;
      }

      if (
        eventType === 'response.function_call_arguments.delta' &&
        typeof event.delta === 'string'
      ) {
        const itemId = typeof event.item_id === 'string' ? event.item_id : '';
        const existing = fnCallByItemId.get(itemId);
        if (existing) {
          existing.args += event.delta;
        }
        continue;
      }

      if (
        eventType === 'response.output_item.done' &&
        typeof event.item === 'object' &&
        event.item
      ) {
        outputItems.push(event.item as Record<string, unknown>);
        continue;
      }

      if (eventType === 'response.completed' && event.response) {
        completedResponse = event.response;
      }
    }

    filter.flush();

    if (completedResponse) {
      const parsed = parseResponsesApiResult(completedResponse);
      if (parsed.content || parsed.toolCalls.length > 0 || parsed.reasoningItems?.length) {
        return parsed;
      }
    }

    if (outputItems.length > 0) {
      return parseResponsesApiResult({
        model: this.model,
        status: 'completed',
        output: outputItems,
      });
    }

    const toolCalls: RawLLMToolCall[] = Array.from(fnCallByItemId.values()).map((tc) => ({
      id: tc.callId,
      name: tc.name,
      arguments: tc.args || '{}',
    }));
    return {
      content: textParts.length > 0 ? textParts.join('') : null,
      reasoning: reasoningParts.length > 0 ? reasoningParts.join('') : null,
      toolCalls,
      finishReason: 'completed',
      model: this.model,
      api: 'responses',
    };
  }

  private async streamViaChatCompletions(
    request: LLMChatRequest,
    onEvent: (event: LLMStreamEvent) => void,
  ): Promise<RawLLMResponse> {
    const tools = toChatCompletionTools(request.tools);
    const thinkingEnabled = Boolean(this.reasoningEffort && this.reasoningEffort !== 'off');
    const requireReasoningContent =
      this.isDeepSeek && (thinkingEnabled || this.model.toLowerCase().includes('reasoner'));

    const body: Record<string, unknown> = {
      model: this.model,
      messages: toChatCompletionMessages(request.messages, requireReasoningContent),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (request.temperature !== undefined && !requireReasoningContent) {
      body.temperature = request.temperature;
    }
    if (this.isDeepSeek) {
      if (thinkingEnabled) {
        body.thinking = { type: 'enabled' };
        body.reasoning_effort = this.reasoningEffort;
      } else if (this.reasoningEffort === 'off') {
        body.thinking = { type: 'disabled' };
      }
    } else if (thinkingEnabled) {
      body.reasoning_effort = this.reasoningEffort;
    }

    let chunkStream: AsyncIterable<Record<string, unknown>>;
    try {
      chunkStream = (await this.client.chat.completions.create(
        body as unknown as Parameters<OpenAI['chat']['completions']['create']>[0],
        { signal: request.signal },
      )) as unknown as AsyncIterable<Record<string, unknown>>;
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('stream_options')) {
        delete body.stream_options;
        chunkStream = (await this.client.chat.completions.create(
          body as unknown as Parameters<OpenAI['chat']['completions']['create']>[0],
          { signal: request.signal },
        )) as unknown as AsyncIterable<Record<string, unknown>>;
      } else {
        throw err;
      }
    }

    const filter = createVisibleTextStreamFilter(onEvent);
    const contentParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolMap = new Map<number, { id: string; name: string; arguments: string }>();
    let finishReason: string | null = null;
    let model = this.model;
    let usage: TokenUsage | undefined;

    for await (const chunk of chunkStream) {
      if (typeof chunk.model === 'string') {
        model = chunk.model;
      }
      if (typeof chunk.usage === 'object' && chunk.usage !== null) {
        const u = chunk.usage as Record<string, unknown>;
        usage = {
          promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined,
          completionTokens:
            typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined,
          totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : undefined,
        };
      }

      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      const choice = choices[0] as Record<string, unknown> | undefined;
      if (!choice) continue;

      if (typeof choice.finish_reason === 'string') {
        finishReason = choice.finish_reason;
      }

      const delta =
        typeof choice.delta === 'object' && choice.delta !== null
          ? (choice.delta as Record<string, unknown>)
          : undefined;
      if (!delta) continue;

      const reasoningDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (reasoningDelta) {
        reasoningParts.push(reasoningDelta);
        filter.pushReasoning(reasoningDelta);
      }

      if (typeof delta.content === 'string' && delta.content) {
        contentParts.push(delta.content);
        filter.pushText(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (typeof rawTc !== 'object' || rawTc === null) continue;
          const tc = rawTc as Record<string, unknown>;
          const index = typeof tc.index === 'number' ? tc.index : toolMap.size;
          const entry = toolMap.get(index) ?? { id: '', name: '', arguments: '' };
          if (typeof tc.id === 'string' && tc.id) {
            entry.id = tc.id;
          }
          if (typeof tc.function === 'object' && tc.function !== null) {
            const fn = tc.function as Record<string, unknown>;
            if (typeof fn.name === 'string' && fn.name) {
              entry.name += fn.name;
            }
            if (typeof fn.arguments === 'string' && fn.arguments) {
              entry.arguments += fn.arguments;
            }
          }
          toolMap.set(index, entry);
        }
      }
    }

    filter.flush();

    const toolCalls: RawLLMToolCall[] = Array.from(toolMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments || '{}',
      }));

    return {
      content: contentParts.length > 0 ? contentParts.join('') : null,
      reasoning: reasoningParts.length > 0 ? reasoningParts.join('') : null,
      toolCalls,
      finishReason,
      model,
      api: 'chat_completions',
      usage,
    };
  }

  private async chatViaResponses(request: LLMChatRequest): Promise<RawLLMResponse> {
    const payload = buildResponsesPayload(request, {
      model: this.model,
      reasoningEffort: this.reasoningEffort,
      isDeepSeek: this.isDeepSeek,
    });

    const response = await this.client.responses.create(
      payload as unknown as Parameters<OpenAI['responses']['create']>[0],
      {
        signal: request.signal,
      },
    );

    return parseResponsesApiResult(response);
  }

  private async chatViaChatCompletions(request: LLMChatRequest): Promise<RawLLMResponse> {
    const tools = toChatCompletionTools(request.tools);
    const thinkingEnabled = Boolean(this.reasoningEffort && this.reasoningEffort !== 'off');
    const requireReasoningContent =
      this.isDeepSeek && (thinkingEnabled || this.model.toLowerCase().includes('reasoner'));

    const body: Record<string, unknown> = {
      model: this.model,
      messages: toChatCompletionMessages(request.messages, requireReasoningContent),
    };

    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    if (request.temperature !== undefined && !requireReasoningContent) {
      body.temperature = request.temperature;
    }

    if (this.isDeepSeek) {
      if (thinkingEnabled) {
        body.thinking = { type: 'enabled' };
        body.reasoning_effort = this.reasoningEffort;
      } else if (this.reasoningEffort === 'off') {
        body.thinking = { type: 'disabled' };
      }
    } else if (thinkingEnabled) {
      body.reasoning_effort = this.reasoningEffort;
    }

    const completion = await this.client.chat.completions.create(
      body as unknown as Parameters<OpenAI['chat']['completions']['create']>[0],
      {
        signal: request.signal,
      },
    );

    if (!('choices' in completion)) {
      throw new Error('模型返回了非预期流式响应');
    }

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
      api: 'chat_completions',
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
