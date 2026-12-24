import { describe, expect, it } from 'vitest';
import { createPromptInjectionHook, HookRegistry } from '../src/hooks/index.js';
import { createInitialMessages, runCoreLoop } from '../src/loops/index.js';
import { createDefaultTools, TodoStore } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { ScriptedLLMClient, type ScriptedTurn } from './fake-llm.js';

function createLoopFixture(
  turns: ScriptedTurn[],
  options?: { maxSteps?: number; sessionId?: string },
) {
  const sessionId = options?.sessionId ?? 'test-session';
  const todoStore = new TodoStore();
  todoStore.createForSession(sessionId);
  const { tools } = createDefaultTools({
    todoStore,
    weatherProvider: new MockWeatherProvider(),
  });
  const registry = new ToolRegistry().registerMany(tools);
  const llm = new ScriptedLLMClient(turns);
  const maxSteps = options?.maxSteps ?? 6;
  return { sessionId, llm, todoStore, registry, maxSteps };
}

describe('runCoreLoop 无状态核心执行循环', () => {
  it('无需工具时单轮直接回答，且不原地修改传入的 messages', async () => {
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
      {
        content: '你好，我可以帮你查天气、做计算和管理待办。',
        reasoning: '普通问候不需要调用工具',
        toolCalls: [],
      },
    ]);

    const initial = createInitialMessages();
    const result = await runCoreLoop({
      sessionId,
      messages: initial,
      userInput: '你好',
      llm,
      registry,
      maxSteps,
    });

    expect(result.status).toBe('completed');
    expect(result.loopName).toBe('core');
    expect(result.steps).toBe(1);
    expect(result.answer).toContain('管理待办');
    expect(initial).toHaveLength(1);
    expect(result.messages).toHaveLength(3);
    expect(result.newMessages).toHaveLength(2);
    expect(llm.requests).toHaveLength(1);
    expect(result.traces.map((t) => t.type)).toEqual([
      'run_start',
      'turn_start',
      'llm_request',
      'llm_response',
      'turn_end',
      'run_complete',
    ]);
  });

  it('支持多轮链式工具调用：先查天气，再记待办，最后回复', async () => {
    const { sessionId, llm, registry, todoStore, maxSteps } = createLoopFixture([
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

    const result = await runCoreLoop({
      sessionId,
      userInput: '帮我查下广州天气，有雨就记个带伞待办',
      llm,
      registry,
      maxSteps,
    });

    expect(result.status).toBe('completed');
    expect(result.steps).toBe(3);
    expect(result.answer).toContain('出门带伞');
    expect(todoStore.list(sessionId)).toHaveLength(1);
    expect(todoStore.list(sessionId)[0]?.title).toBe('出门带伞');

    const secondReqMessages = llm.requests[1]!.messages;
    expect(secondReqMessages.at(-2)?.role).toBe('assistant');
    expect(secondReqMessages.at(-1)?.role).toBe('tool');
    expect(result.traces.filter((t) => t.type === 'tool_result')).toHaveLength(2);
  });

  it('纯文本 ReAct 兜底时以 user Observation 回注，避免孤立 tool 消息', async () => {
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
      {
        content: 'Thought: 计算表达式\nAction: calculator\nAction Input: {"expression":"6*7"}',
        toolCalls: [],
      },
      {
        content: 'Thought: 已有结果\nFinal Answer: 计算结果是 42。',
        toolCalls: [],
      },
    ]);

    const result = await runCoreLoop({
      sessionId,
      userInput: '6 乘以 7 等于多少？',
      llm,
      registry,
      maxSteps,
    });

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
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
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

    const result = await runCoreLoop({
      sessionId,
      userInput: '算一下 2 加 3',
      llm,
      registry,
      maxSteps,
    });

    expect(result.status).toBe('completed');
    expect(result.steps).toBe(4);
    expect(result.answer).toBe('修正后算得结果是 5。');

    const toolTraces = result.traces.filter((t) => t.type === 'tool_result');
    expect(toolTraces.map((t) => t.payload.ok)).toEqual([false, false, true]);
  });

  it('超过最大轮次上限时安全终止并保持消息完整', async () => {
    const { sessionId, llm, registry } = createLoopFixture(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'weather', arguments: '{"city":"广州"}' }] },
        { content: null, toolCalls: [{ id: 'c2', name: 'weather', arguments: '{"city":"北京"}' }] },
      ],
      { maxSteps: 2 },
    );

    const result = await runCoreLoop({
      sessionId,
      userInput: '一直查天气',
      llm,
      registry,
      maxSteps: 2,
    });

    expect(result.status).toBe('max_steps_exceeded');
    expect(result.steps).toBe(2);
    expect(result.messages.at(-1)?.role).toBe('assistant');
    expect(result.traces.some((t) => t.type === 'max_steps_reached')).toBe(true);
  });

  it('LLM 接口抛错时返回未污染的原始消息副本且 newMessages 为空', async () => {
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
      new Error('网络超时'),
      { content: '重试后正常回复', toolCalls: [] },
    ]);

    const history = createInitialMessages();
    const failed = await runCoreLoop({
      sessionId,
      messages: history,
      userInput: '第一次尝试',
      llm,
      registry,
      maxSteps,
    });

    expect(failed.status).toBe('error');
    expect(failed.error).toContain('网络超时');
    expect(failed.messages).toHaveLength(1);
    expect(failed.newMessages).toHaveLength(0);

    const retried = await runCoreLoop({
      sessionId,
      messages: failed.messages,
      userInput: '第二次尝试',
      llm,
      registry,
      maxSteps,
    });
    expect(retried.status).toBe('completed');
    expect(retried.answer).toBe('重试后正常回复');
    expect(retried.messages).toHaveLength(3);
  });

  it('多轮追问通过显式传入上一轮 messages 接续上下文', async () => {
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
      { content: null, toolCalls: [{ id: 'c1', name: 'weather', arguments: '{"city":"广州"}' }] },
      { content: '广州今天多云转小雨，21°C。', toolCalls: [] },
      { content: '结合刚才查的广州小雨天气，建议带一把折叠伞。', toolCalls: [] },
    ]);

    const r1 = await runCoreLoop({
      sessionId,
      userInput: '广州今天天气怎么样？',
      llm,
      registry,
      maxSteps,
    });
    expect(r1.status).toBe('completed');

    const r2 = await runCoreLoop({
      sessionId,
      messages: r1.messages,
      userInput: '那出门要带伞吗？',
      llm,
      registry,
      maxSteps,
    });
    expect(r2.status).toBe('completed');
    expect(r2.answer).toContain('折叠伞');

    const thirdReq = llm.requests[2]!;
    expect(
      thirdReq.messages.some((m) => m.role === 'tool' && m.content.includes('多云转小雨')),
    ).toBe(true);
    expect(thirdReq.messages.at(-1)).toEqual({ role: 'user', content: '那出门要带伞吗？' });
  });

  it('通过独立 Hook 在 before_llm_request 注入临时上下文，不污染持久化历史', async () => {
    const { sessionId, llm, registry, maxSteps } = createLoopFixture([
      { content: '收到注入信息', toolCalls: [] },
    ]);

    const hooks = new HookRegistry().register(
      createPromptInjectionHook({
        name: 'memory-preview',
        placement: 'before_current_user',
        resolve: () => '[Memory] 用户偏好简短回答',
      }),
    );

    const result = await runCoreLoop({
      sessionId,
      userInput: '你好',
      llm,
      registry,
      maxSteps,
      hooks,
    });

    expect(result.status).toBe('completed');
    const sentUserMsg = llm.requests[0]!.messages.at(-1);
    expect(sentUserMsg?.role).toBe('user');
    expect(sentUserMsg?.content).toContain('[Memory] 用户偏好简短回答');
    expect(sentUserMsg?.content).toContain('你好');
    expect(result.messages.some((m) => m.content?.includes('用户偏好简短回答'))).toBe(false);
  });
});
