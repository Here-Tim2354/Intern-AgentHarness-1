import { describe, expect, it } from 'vitest';
import { ReActAgent } from '../src/core/react-loop.js';
import { TodoStore, createDefaultTools } from '../src/tools/builtin.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ScriptedLLMClient } from './fake-llm.js';

function createAgentWithTurns(
  turns: ConstructorParameters<typeof ScriptedLLMClient>[0],
  options?: { maxSteps?: number; sessionId?: string },
) {
  const sessionId = options?.sessionId ?? 'test-session';
  const todoStore = new TodoStore();
  todoStore.createForSession(sessionId);
  const { tools } = createDefaultTools(todoStore);
  const registry = new ToolRegistry().registerMany(tools);
  const llm = new ScriptedLLMClient(turns);
  const agent = new ReActAgent({
    llm,
    registry,
    sessionId,
    maxSteps: options?.maxSteps ?? 6,
  });
  return { agent, llm, todoStore, registry };
}

describe('ReActAgent loop', () => {
  it('无需工具时单轮直接回答', async () => {
    const { agent, llm } = createAgentWithTurns([
      {
        content: '你好，我可以帮你查天气、做计算和管理待办。',
        reasoning: '普通问候不需要调用工具',
        toolCalls: [],
      },
    ]);

    const result = await agent.run('你好');
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(1);
    expect(result.answer).toContain('管理待办');
    expect(llm.requests).toHaveLength(1);
    expect(result.traces.map((t) => t.type)).toEqual([
      'run_start',
      'llm_request',
      'llm_response',
      'run_complete',
    ]);
  });

  it('支持多轮链式工具调用：先查天气，再记待办，最后回复', async () => {
    const { agent, llm, todoStore } = createAgentWithTurns([
      {
        content: null,
        reasoning: '先查询广州天气',
        toolCalls: [{ id: 'c1', name: 'weather', arguments: '{"city":"广州"}' }],
      },
      {
        content: null,
        reasoning: '广州有小雨，帮用户加一条带伞待办',
        toolCalls: [{ id: 'c2', name: 'todo', arguments: '{"action":"add","title":"出门带伞"}' }],
      },
      {
        content: '广州今天多云转小雨（21°C），已为你新增待办「出门带伞」。',
        toolCalls: [],
      },
    ]);

    const result = await agent.run('帮我查下广州天气，有雨就记个带伞待办');

    expect(result.status).toBe('completed');
    expect(result.steps).toBe(3);
    expect(result.answer).toContain('出门带伞');
    expect(todoStore.list('test-session')).toHaveLength(1);
    expect(todoStore.list('test-session')[0]?.title).toBe('出门带伞');

    // 验证发给模型第 2 次请求时严格遵循 assistant(tool_calls) -> tool(tool_call_id)
    const secondReqMessages = llm.requests[1]!.messages;
    expect(secondReqMessages.at(-2)?.role).toBe('assistant');
    expect(secondReqMessages.at(-1)?.role).toBe('tool');
    expect(result.traces.filter((t) => t.type === 'tool_result')).toHaveLength(2);
  });

  it('纯文本 ReAct 兜底时以 user Observation 回注，避免孤立 tool 消息', async () => {
    const { agent, llm } = createAgentWithTurns([
      {
        content: 'Thought: 计算表达式\nAction: calculator\nAction Input: {"expression":"6*7"}',
        toolCalls: [],
      },
      {
        content: 'Thought: 已有结果\nFinal Answer: 计算结果是 42。',
        toolCalls: [],
      },
    ]);

    const result = await agent.run('6 乘以 7 等于多少？');
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(2);
    expect(result.answer).toBe('计算结果是 42。');

    const secondReqMessages = llm.requests[1]!.messages;
    const observationMsg = secondReqMessages.at(-1);
    expect(observationMsg?.role).toBe('user');
    expect(observationMsg?.content).toContain('[Observation][tool=calculator][ok=true]');
    expect(observationMsg?.content).toContain('42');
  });

  it('工具调用出错（未知工具或坏参数）时把错误作为 Observation 回传供模型自纠', async () => {
    const { agent } = createAgentWithTurns([
      {
        content: null,
        toolCalls: [{ id: 'bad_1', name: 'not_exist', arguments: '{}' }],
      },
      {
        content: null,
        toolCalls: [{ id: 'bad_2', name: 'calculator', arguments: '{"expression": bad' }],
      },
      {
        content: null,
        toolCalls: [{ id: 'ok_3', name: 'calculator', arguments: '{"expression":"2+3"}' }],
      },
      {
        content: '修正后算得结果是 5。',
        toolCalls: [],
      },
    ]);

    const result = await agent.run('算一下 2 加 3');
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(4);
    expect(result.answer).toBe('修正后算得结果是 5。');

    const toolTraces = result.traces.filter((t) => t.type === 'tool_result');
    expect(toolTraces.map((t) => t.payload.ok)).toEqual([false, false, true]);
  });

  it('超过最大轮次上限时安全终止并保持消息完整', async () => {
    const { agent } = createAgentWithTurns(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'weather', arguments: '{"city":"广州"}' }] },
        { content: null, toolCalls: [{ id: 'c2', name: 'weather', arguments: '{"city":"北京"}' }] },
      ],
      { maxSteps: 2 },
    );

    const result = await agent.run('一直查天气');
    expect(result.status).toBe('max_steps_exceeded');
    expect(result.steps).toBe(2);
    expect(result.messages.at(-1)?.role).toBe('assistant');
    expect(result.traces.some((t) => t.type === 'max_steps_reached')).toBe(true);
  });

  it('LLM 接口抛错时回滚本轮未完成消息，不影响后续重试', async () => {
    const { agent } = createAgentWithTurns([
      new Error('网络超时'),
      { content: '重试后正常回复', toolCalls: [] },
    ]);

    const failed = await agent.run('第一次尝试');
    expect(failed.status).toBe('error');
    expect(failed.error).toContain('网络超时');
    // 只有初始 system 消息，未残留半截 user 消息
    expect(agent.getMessages()).toHaveLength(1);

    const retried = await agent.run('第二次尝试');
    expect(retried.status).toBe('completed');
    expect(retried.answer).toBe('重试后正常回复');
    expect(agent.getMessages()).toHaveLength(3);
  });

  it('同一实例支持多轮追问并保留前文上下文', async () => {
    const { agent, llm } = createAgentWithTurns([
      { content: null, toolCalls: [{ id: 'c1', name: 'weather', arguments: '{"city":"广州"}' }] },
      { content: '广州今天多云转小雨，21°C。', toolCalls: [] },
      { content: '结合刚才查的广州小雨天气，建议带一把折叠伞。', toolCalls: [] },
    ]);

    const r1 = await agent.run('广州今天天气怎么样？');
    expect(r1.status).toBe('completed');

    const r2 = await agent.run('那出门要带伞吗？');
    expect(r2.status).toBe('completed');
    expect(r2.answer).toContain('折叠伞');

    // 第 3 次请求应携带前两轮完整历史
    const thirdReq = llm.requests[2]!;
    expect(thirdReq.messages.some((m) => m.role === 'tool' && m.content.includes('多云转小雨'))).toBe(
      true,
    );
    expect(thirdReq.messages.at(-1)).toEqual({ role: 'user', content: '那出门要带伞吗？' });
  });
});
