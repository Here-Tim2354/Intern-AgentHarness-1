import type OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import {
  createVisibleTextStreamFilter,
  decodeUtf8Chunks,
  OpenAIAdapter,
  splitIntoCodePointChunks,
  Utf16SurrogateBuffer,
} from '../src/llm/index.js';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { SimulationLLMClient } from '../src/simulation/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { displayWidth, wrapText } from '../src/tui/text-utils.js';
import type { AgentStreamEvent, LLMStreamEvent } from '../src/types/index.js';

async function* toAsyncIterable<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

describe('CJK 安全流式编解码与过滤', () => {
  it('Utf16SurrogateBuffer 不拆开 CJK 扩展区与 Emoji 代理对', () => {
    const extB = '𠀀'; // U+20000: \uD840\uDC00
    const emoji = '🚀';
    const buf = new Utf16SurrogateBuffer();

    expect(buf.push(`你${extB[0]!}`)).toBe('你');
    expect(buf.push(`${extB[1]!}好${emoji[0]!}`)).toBe(`${extB}好`);
    expect(buf.push(`${emoji[1]!}！`)).toBe(`${emoji}！`);
    expect(buf.flush()).toBe('');
  });

  it('decodeUtf8Chunks 在 3/4 字节中文跨分片时不产生替换字符 U+FFFD', async () => {
    const source = '广州天气晴朗𠀀测试完成';
    const bytes = new TextEncoder().encode(source);
    const sliced: Uint8Array[] = [];
    // 故意按 1 字节切开全部多字节 UTF-8 序列
    for (let i = 0; i < bytes.length; i += 1) {
      sliced.push(bytes.subarray(i, i + 1));
    }

    const decoded = (await decodeUtf8Chunks(toAsyncIterable(sliced))).join('');
    expect(decoded).toBe(source);
    expect(decoded).not.toContain('\uFFFD');
  });

  it('splitIntoCodePointChunks 与 displayWidth 正确处理 CJK 扩展 B 汉字', () => {
    const text = '你好𠀀世界';
    expect(splitIntoCodePointChunks(text, 2)).toEqual(['你好', '𠀀世', '界']);
    expect(displayWidth('𠀀')).toBe(2);
    expect(displayWidth('你好𠀀')).toBe(6);

    const wrapped = wrapText('中文测试𠀀换行边界', 8);
    expect(wrapped.join('')).toBe('中文测试𠀀换行边界');
    for (const line of wrapped) {
      expect(displayWidth(line)).toBeLessThanOrEqual(8);
    }
  });

  it('createVisibleTextStreamFilter 过滤跨分片 <think> 与 <tool_call> 且保留完整代理对', () => {
    const textOut: string[] = [];
    const reasonOut: string[] = [];
    const filter = createVisibleTextStreamFilter((ev) => {
      if (ev.type === 'text_delta') textOut.push(ev.delta);
      else reasonOut.push(ev.delta);
    });

    const raw =
      '先看<th' + 'ink>内部推𠀀理</thi' + 'nk>正式回复<tool_' + 'call>{"x":1}</tool_call>𠀀尾注';
    // 按单个 UTF-16 code unit 极端切分，同时拆分代理对和 XML 标签
    for (let i = 0; i < raw.length; i += 1) {
      filter.pushText(raw[i]!);
    }
    filter.flush();

    expect(textOut.join('')).toBe('先看正式回复𠀀尾注');
    expect(reasonOut.join('')).toBe('内部推𠀀理');
    for (const piece of [...textOut, ...reasonOut]) {
      expect(/[\uD800-\uDBFF]$/.test(piece)).toBe(false);
    }
  });
});

describe('OpenAIAdapter 双协议流式输出与降级', () => {
  it('Responses API 流式汇总文本、reasoningItems、toolCalls 与 usage', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'response.reasoning_summary_text.delta', delta: '思考' },
      { type: 'response.reasoning_summary_text.delta', delta: '中…' },
      { type: 'response.output_text.delta', delta: '你好，' },
      { type: 'response.output_text.delta', delta: '𠀀世界' },
      {
        type: 'response.completed',
        response: {
          model: 'deepseek-flash',
          status: 'completed',
          output: [
            { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: '思考中…' }] },
            {
              type: 'message',
              content: [{ type: 'output_text', text: '你好，𠀀世界' }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
        },
      },
    ];

    const fakeClient = {
      responses: {
        create: async () => toAsyncIterable(events),
      },
    } as unknown as OpenAI;

    const adapter = new OpenAIAdapter({ client: fakeClient, model: 'deepseek-flash' });
    const streamEvents: LLMStreamEvent[] = [];
    const result = await adapter.stream(
      { messages: [{ role: 'user', content: '测试' }], tools: [] },
      (ev) => streamEvents.push(ev),
    );

    expect(result.api).toBe('responses');
    expect(result.content).toBe('你好，𠀀世界');
    expect(result.reasoning).toBe('思考中…');
    expect(result.reasoningItems).toHaveLength(1);
    expect(result.usage?.totalTokens).toBe(16);
    expect(
      streamEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.delta)
        .join(''),
    ).toBe('你好，𠀀世界');
    expect(
      streamEvents
        .filter((e) => e.type === 'reasoning_delta')
        .map((e) => e.delta)
        .join(''),
    ).toBe('思考中…');
  });

  it('上游不支持 Responses API 时自动降级 Chat Completions 流式并合并 tool_calls', async () => {
    const extB = '𠀀';
    const chatChunks: Record<string, unknown>[] = [
      {
        model: 'gpt-4o-mini',
        choices: [{ delta: { reasoning_content: '先调用工具' }, finish_reason: null }],
      },
      {
        model: 'gpt-4o-mini',
        choices: [{ delta: { content: `结果${extB[0]!}` }, finish_reason: null }],
      },
      {
        model: 'gpt-4o-mini',
        choices: [{ delta: { content: `${extB[1]!}如下` }, finish_reason: null }],
      },
      {
        model: 'gpt-4o-mini',
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'calc', arguments: '{"expr":' } },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        model: 'gpt-4o-mini',
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"1+1"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      {
        model: 'gpt-4o-mini',
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      },
    ];

    const fakeClient = {
      responses: {
        create: async () => {
          throw Object.assign(new Error('/responses not found'), { status: 404 });
        },
      },
      chat: {
        completions: {
          create: async () => toAsyncIterable(chatChunks),
        },
      },
    } as unknown as OpenAI;

    const adapter = new OpenAIAdapter({ client: fakeClient, model: 'gpt-4o-mini' });
    const streamEvents: LLMStreamEvent[] = [];
    const result = await adapter.stream(
      { messages: [{ role: 'user', content: '算 1+1' }], tools: [] },
      (ev) => streamEvents.push(ev),
    );

    expect(result.api).toBe('chat_completions');
    expect(result.content).toBe('结果𠀀如下');
    expect(result.reasoning).toBe('先调用工具');
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'calc', arguments: '{"expr":"1+1"}' }]);
    expect(result.usage?.totalTokens).toBe(20);
    expect(
      streamEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.delta)
        .join(''),
    ).toBe('结果𠀀如下');
  });
});

describe('AgentRuntime.subscribeStream 与核心循环流式集成', () => {
  it('SimulationLLMClient 流式输出中文与工具链，并正确发出 start / reset / text_delta / end', async () => {
    const { runtime, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });
    const events: AgentStreamEvent[] = [];
    const detach = runtime.subscribeStream((ev) => events.push(ev));

    try {
      runtime.createSession({ id: 'stream-1', userId: 'tim' });
      const res = await runtime.chat('stream-1', '帮我查广州天气并记一条带伞待办');

      const textCombined = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta',
        )
        .map((e) => e.delta)
        .join('');

      expect(res.status).toBe('completed');
      expect(textCombined).toBe(res.answer);
      expect(events.some((e) => e.type === 'start')).toBe(true);
      expect(events.some((e) => e.type === 'reset' && e.reason === 'tool_call')).toBe(true);
      expect(events.some((e) => e.type === 'end' && e.status === 'completed')).toBe(true);
    } finally {
      detach();
      runtime.dispose();
      logger.close();
    }
  });
});
