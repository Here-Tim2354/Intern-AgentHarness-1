import type OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import {
  buildResponsesPayload,
  OpenAIAdapter,
  parseResponsesApiResult,
} from '../src/llm/client.js';
import type { LLMChatRequest } from '../src/types/index.js';

describe('OpenAI Responses API 协议转换与优先降级', () => {
  it('buildResponsesPayload 正确拆分 instructions、后续 system 块、reasoningItems 与 function_call 配对', () => {
    const req: LLMChatRequest = {
      messages: [
        { role: 'system', content: '静态主系统提示词' },
        { role: 'system', content: '[简要长期记忆]\n- 常驻广州' },
        { role: 'user', content: '算一下 6*7' },
        {
          role: 'assistant',
          content: null,
          thought: '需要用 calculator',
          reasoningItems: [
            {
              type: 'reasoning',
              id: 'rs_1',
              content: [{ type: 'reasoning_text', text: '需要用 calculator' }],
              encrypted_content: 'enc_token_1',
            },
          ],
          protocol: 'native',
          toolCalls: [
            {
              id: 'call_42',
              name: 'calculator',
              rawArguments: '{"expression":"6*7"}',
              arguments: { expression: '6*7' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_42',
          toolName: 'calculator',
          content: '{"result":42}',
        },
      ],
      tools: [
        {
          name: 'calculator',
          description: '数学计算',
          parameters: {
            type: 'object',
            properties: { expression: { type: 'string' } },
            required: ['expression'],
          },
        },
      ],
      temperature: 0.2,
    };

    const payload = buildResponsesPayload(req, {
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      isDeepSeek: true,
    });

    expect(payload.store).toBe(false);
    expect(payload.instructions).toBe('静态主系统提示词');
    expect(payload.reasoning).toEqual({ effort: 'high' });
    // DeepSeek 思考模式不强传 temperature
    expect(payload.temperature).toBeUndefined();
    expect(payload.tools?.[0]).toMatchObject({
      type: 'function',
      name: 'calculator',
      strict: false,
    });

    expect(payload.input).toEqual([
      { type: 'message', role: 'system', content: '[简要长期记忆]\n- 常驻广州' },
      { type: 'message', role: 'user', content: '算一下 6*7' },
      {
        type: 'reasoning',
        id: 'rs_1',
        content: [{ type: 'reasoning_text', text: '需要用 calculator' }],
        encrypted_content: 'enc_token_1',
      },
      {
        type: 'function_call',
        call_id: 'call_42',
        name: 'calculator',
        arguments: '{"expression":"6*7"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_42',
        output: '{"result":42}',
      },
    ]);
  });

  it('parseResponsesApiResult 正确解析 reasoning_text、summary_text、function_call 与 usage', () => {
    const parsed = parseResponsesApiResult({
      id: 'resp_1',
      status: 'completed',
      model: 'deepseek-flash',
      output: [
        {
          type: 'reasoning',
          id: 'rs_1',
          content: [{ type: 'reasoning_text', text: '先查天气' }],
          summary: [{ type: 'summary_text', text: '查询广州天气' }],
          encrypted_content: 'enc_1',
        },
        {
          type: 'function_call',
          id: 'fc_item_1',
          call_id: 'call_weather_1',
          name: 'weather',
          arguments: '{"city":"广州"}',
        },
      ],
      usage: {
        input_tokens: 120,
        output_tokens: 35,
        total_tokens: 155,
      },
    });

    expect(parsed.api).toBe('responses');
    expect(parsed.reasoning).toBe('先查天气\n查询广州天气');
    expect(parsed.reasoningItems).toHaveLength(1);
    expect(parsed.toolCalls).toEqual([
      { id: 'call_weather_1', name: 'weather', arguments: '{"city":"广州"}' },
    ]);
    expect(parsed.usage).toEqual({
      promptTokens: 120,
      completionTokens: 35,
      totalTokens: 155,
    });
  });

  it('默认 auto 模式优先走 Responses API；遇到 404 不支持时自动降级 Chat Completions 并缓存状态', async () => {
    let responsesCalls = 0;
    let chatCalls = 0;

    // 场景 A：支持 Responses API，优先直接命中
    const mockSupportedClient = {
      responses: {
        create: async () => {
          responsesCalls += 1;
          return {
            status: 'completed',
            model: 'gpt-4.1',
            output_text: '来自 Responses API',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '来自 Responses API' }],
              },
            ],
          };
        },
      },
      chat: {
        completions: {
          create: async () => {
            chatCalls += 1;
            throw new Error('不应调用 Chat Completions');
          },
        },
      },
    } as unknown as OpenAI;

    const adapterA = new OpenAIAdapter({
      client: mockSupportedClient,
      model: 'gpt-4.1',
    });
    const resA = await adapterA.chat({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    expect(resA.api).toBe('responses');
    expect(resA.content).toBe('来自 Responses API');
    expect(responsesCalls).toBe(1);
    expect(chatCalls).toBe(0);

    // 场景 B：上游返回 404 不支持 /responses -> 自动降级 Chat Completions，且下次不再试探
    let fallbackResponsesCalls = 0;
    let fallbackChatCalls = 0;
    const mockFallbackClient = {
      responses: {
        create: async () => {
          fallbackResponsesCalls += 1;
          throw Object.assign(new Error('404 /responses not found'), { status: 404 });
        },
      },
      chat: {
        completions: {
          create: async () => {
            fallbackChatCalls += 1;
            return {
              model: 'legacy-model',
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '来自 Chat Completions 降级' },
                },
              ],
            };
          },
        },
      },
    } as unknown as OpenAI;

    const adapterB = new OpenAIAdapter({
      client: mockFallbackClient,
      model: 'legacy-model',
    });
    const resB1 = await adapterB.chat({ messages: [{ role: 'user', content: '1' }], tools: [] });
    const resB2 = await adapterB.chat({ messages: [{ role: 'user', content: '2' }], tools: [] });

    expect(resB1.api).toBe('chat_completions');
    expect(resB2.api).toBe('chat_completions');
    expect(fallbackResponsesCalls).toBe(1);
    expect(fallbackChatCalls).toBe(2);
    expect(adapterB.getModelInfo().activeApi).toBe('chat_completions');
  });

  it('鉴权 401 或 AbortError 不触发静默降级，直接抛错暴露问题', async () => {
    let chatCalls = 0;
    const mockAuthFailClient = {
      responses: {
        create: async () => {
          throw Object.assign(new Error('Invalid API key'), { status: 401 });
        },
      },
      chat: {
        completions: {
          create: async () => {
            chatCalls += 1;
            return {};
          },
        },
      },
    } as unknown as OpenAI;

    const adapter = new OpenAIAdapter({ client: mockAuthFailClient, model: 'gpt-4.1' });
    await expect(
      adapter.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toThrow('Invalid API key');
    expect(chatCalls).toBe(0);
  });
});
