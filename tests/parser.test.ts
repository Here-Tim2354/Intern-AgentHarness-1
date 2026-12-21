import { describe, expect, it } from 'vitest';
import { parseModelOutput, parseToolArguments } from '../src/llm/parser.js';

describe('parseToolArguments', () => {
  it('空字符串解析为空对象', () => {
    expect(parseToolArguments('   ')).toEqual({ arguments: {} });
  });

  it('非对象 JSON 返回解析错误', () => {
    const res = parseToolArguments('[1, 2, 3]');
    expect(res.parseError).toContain('JSON 对象');
  });

  it('非法 JSON 返回解析错误而非抛异常', () => {
    const res = parseToolArguments('{bad json');
    expect(res.parseError).toContain('JSON 解析失败');
  });
});

describe('parseModelOutput', () => {
  it('优先解析原生 tool_calls 与 reasoning_content', () => {
    const parsed = parseModelOutput({
      content: null,
      reasoning: '先查广州天气，再决定要不要记待办',
      toolCalls: [
        {
          id: 'call_1',
          name: 'weather',
          arguments: '{"city":"广州"}',
        },
      ],
    });

    expect(parsed.kind).toBe('tool_call');
    if (parsed.kind === 'tool_call') {
      expect(parsed.protocol).toBe('native');
      expect(parsed.thought).toBe('先查广州天气，再决定要不要记待办');
      expect(parsed.toolCalls).toHaveLength(1);
      expect(parsed.toolCalls[0]?.arguments).toEqual({ city: '广州' });
      expect(parsed.toolCalls[0]?.parseError).toBeUndefined();
    }
  });

  it('原生 tool_calls 参数损坏时保留 parseError 交给循环自纠', () => {
    const parsed = parseModelOutput({
      content: null,
      toolCalls: [
        {
          id: 'call_bad',
          name: 'calculator',
          arguments: '{"expression": 1 +',
        },
      ],
    });

    expect(parsed.kind).toBe('tool_call');
    if (parsed.kind === 'tool_call') {
      expect(parsed.toolCalls[0]?.parseError).toContain('JSON 解析失败');
    }
  });

  it('从 <think> 标签剥离思考过程并提取最终答案', () => {
    const parsed = parseModelOutput({
      content: '<think>这是一个简单问候，直接回复即可</think>\n你好，请问有什么可以帮你？',
      toolCalls: [],
    });

    expect(parsed).toEqual({
      kind: 'final_answer',
      thought: '这是一个简单问候，直接回复即可',
      answer: '你好，请问有什么可以帮你？',
    });
  });

  it('兜底解析 <tool_call> 文本标签', () => {
    const parsed = parseModelOutput({
      content:
        '<thought>需要计算总价</thought>\n<tool_call>{"name":"calculator","arguments":{"expression":"(12+8)*3"}}</tool_call>',
      toolCalls: [],
    });

    expect(parsed.kind).toBe('tool_call');
    if (parsed.kind === 'tool_call') {
      expect(parsed.protocol).toBe('text_fallback');
      expect(parsed.thought).toBe('需要计算总价');
      expect(parsed.toolCalls[0]?.name).toBe('calculator');
      expect(parsed.toolCalls[0]?.arguments).toEqual({ expression: '(12+8)*3' });
    }
  });

  it('兜底解析经典 ReAct Thought/Action/Action Input 文本格式', () => {
    const parsed = parseModelOutput({
      content: [
        'Thought: 先把带伞加进待办',
        'Action: todo',
        'Action Input: ```json',
        '{"action": "add", "title": "出门带伞"}',
        '```',
      ].join('\n'),
      toolCalls: [],
    });

    expect(parsed.kind).toBe('tool_call');
    if (parsed.kind === 'tool_call') {
      expect(parsed.protocol).toBe('text_fallback');
      expect(parsed.thought).toBe('先把带伞加进待办');
      expect(parsed.toolCalls[0]?.name).toBe('todo');
      expect(parsed.toolCalls[0]?.arguments).toEqual({ action: 'add', title: '出门带伞' });
    }
  });

  it('解析经典 ReAct Thought + Final Answer 格式', () => {
    const parsed = parseModelOutput({
      content: 'Thought: 信息已充足\nFinal Answer: 广州今天多云转小雨，已为你记下带伞待办。',
      toolCalls: [],
    });

    expect(parsed).toEqual({
      kind: 'final_answer',
      thought: '信息已充足',
      answer: '广州今天多云转小雨，已为你记下带伞待办。',
    });
  });
});
