import { describe, expect, it } from 'vitest';
import {
  applyContextInjections,
  createPromptInjectionHook,
  createToolBlockHook,
  createToolOutputTruncationHook,
  HookRegistry,
} from '../src/hooks/index.js';
import { runCoreLoop } from '../src/loops/index.js';
import { createDefaultTools, TodoStore } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import type { HookTiming, Message } from '../src/types/index.js';
import { ScriptedLLMClient } from './fake-llm.js';

describe('HookRegistry 与纯代码 Hook 时机系统', () => {
  it('按确定顺序触发 8 个明确生命周期时机', async () => {
    const fired: HookTiming[] = [];
    const hooks = new HookRegistry().register({
      name: 'order-recorder',
      handlers: {
        agent_start: () => {
          fired.push('agent_start');
        },
        turn_start: () => {
          fired.push('turn_start');
        },
        before_llm_request: () => {
          fired.push('before_llm_request');
        },
        after_llm_response: () => {
          fired.push('after_llm_response');
        },
        before_tool_call: () => {
          fired.push('before_tool_call');
        },
        after_tool_call: () => {
          fired.push('after_tool_call');
        },
        turn_end: () => {
          fired.push('turn_end');
        },
        agent_end: () => {
          fired.push('agent_end');
        },
      },
    });

    const todoStore = new TodoStore();
    todoStore.createForSession('h-1');
    const { tools } = createDefaultTools({ todoStore, weatherProvider: new MockWeatherProvider() });
    const registry = new ToolRegistry().registerMany(tools);
    const llm = new ScriptedLLMClient([
      {
        content: null,
        toolCalls: [{ id: 't1', name: 'calculator', arguments: '{"expression":"2+2"}' }],
      },
      { content: '结果是 4', toolCalls: [] },
    ]);

    const res = await runCoreLoop({
      sessionId: 'h-1',
      userInput: '算一下 2+2',
      llm,
      registry,
      hooks,
    });

    expect(res.status).toBe('completed');
    expect(fired).toEqual([
      'agent_start',
      'turn_start',
      'before_llm_request',
      'after_llm_response',
      'before_tool_call',
      'after_tool_call',
      'turn_end',
      'turn_start',
      'before_llm_request',
      'after_llm_response',
      'turn_end',
      'agent_end',
    ]);
  });

  it('applyContextInjections 精确支持 4 种 placement 且不改动原数组', () => {
    const base: Message[] = [
      { role: 'system', content: '基础系统规则' },
      { role: 'user', content: '上一轮问题' },
      { role: 'assistant', content: '上一轮答复' },
      { role: 'user', content: '当前问题' },
    ];

    const assembled = applyContextInjections(base, [
      {
        id: 's',
        timing: 'before_llm_request',
        placement: 'system_static',
        content: '静态补充规则',
      },
      {
        id: 'a',
        timing: 'before_llm_request',
        placement: 'after_system',
        content: '[摘要] 历史重点',
      },
      {
        id: 'u',
        timing: 'before_llm_request',
        placement: 'before_current_user',
        content: '[Memory] 常驻广州',
      },
      {
        id: 't',
        timing: 'before_llm_request',
        placement: 'tail_ephemeral',
        content: '[提醒] 检查待办',
      },
    ]);

    // 原数组保持不变
    expect(base).toHaveLength(4);
    expect(base[0]?.content).toBe('基础系统规则');

    expect(assembled[0]).toEqual({ role: 'system', content: '基础系统规则\n\n静态补充规则' });
    expect(assembled[1]).toEqual({ role: 'system', content: '[摘要] 历史重点' });
    expect(assembled[4]).toEqual({ role: 'user', content: '[Memory] 常驻广州\n\n当前问题' });
    expect(assembled[5]).toEqual({ role: 'system', content: '[提醒] 检查待办' });
  });

  it('支持 before_tool_call 拦截与 after_tool_call 超长输出截断', async () => {
    const registry = new ToolRegistry().register({
      name: 'huge_doc',
      description: '返回超长文本的测试工具',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return 'A'.repeat(200);
      },
    });
    registry.register({
      name: 'danger_op',
      description: '受限工具',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return 'should not execute';
      },
    });

    const hooks = new HookRegistry()
      .register(
        createToolBlockHook({ blockedTools: ['danger_op'], reason: '策略禁止调用 danger_op' }),
      )
      .register(createToolOutputTruncationHook(50));

    const llm = new ScriptedLLMClient([
      {
        content: null,
        toolCalls: [
          { id: 'c1', name: 'danger_op', arguments: '{}' },
          { id: 'c2', name: 'huge_doc', arguments: '{}' },
        ],
      },
      { content: '已收到拦截提示和截断结果', toolCalls: [] },
    ]);

    const res = await runCoreLoop({
      sessionId: 'h-2',
      userInput: '测试拦截和截断',
      llm,
      registry,
      hooks,
    });

    expect(res.status).toBe('completed');
    const secondReqMsgs = llm.requests[1]!.messages;
    const blockedMsg = secondReqMsgs.find((m) => m.role === 'tool' && m.toolCallId === 'c1');
    const hugeMsg = secondReqMsgs.find((m) => m.role === 'tool' && m.toolCallId === 'c2');

    expect(blockedMsg?.content).toContain('策略禁止调用 danger_op');
    expect(hugeMsg?.content).toContain('[已截断，省略 150 字符]');
  });

  it('单个 Hook 抛异常时记录 hook_error Trace 并隔离错误，不拖垮主循环', async () => {
    const hooks = new HookRegistry()
      .register({
        name: 'buggy-hook',
        priority: 1,
        handlers: {
          before_llm_request: () => {
            throw new Error('hook 内部空指针');
          },
        },
      })
      .register(
        createPromptInjectionHook({
          name: 'healthy-hook',
          priority: 2,
          placement: 'tail_ephemeral',
          resolve: () => '健康 Hook 依然生效',
        }),
      );

    const registry = new ToolRegistry();
    const llm = new ScriptedLLMClient([{ content: '正常回复', toolCalls: [] }]);

    const res = await runCoreLoop({
      sessionId: 'h-3',
      userInput: '测试隔离',
      llm,
      registry,
      hooks,
    });

    expect(res.status).toBe('completed');
    expect(res.answer).toBe('正常回复');
    expect(
      res.traces.some((t) => t.type === 'hook_error' && t.payload.hookName === 'buggy-hook'),
    ).toBe(true);
    expect(llm.requests[0]!.messages.at(-1)?.content).toBe('健康 Hook 依然生效');
  });
});
