import { describe, expect, it } from 'vitest';
import { AgentRuntime, createDefaultRuntime } from '../src/runtime/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import type { SessionResourceLifecycle, Tool, TraceEvent } from '../src/types/index.js';
import { ScriptedLLMClient, type ScriptedTurn } from './fake-llm.js';

function createRuntimeFixture(turns: ScriptedTurn[]) {
  const llm = new ScriptedLLMClient(turns);
  const { runtime, todoStore } = createDefaultRuntime({
    llm,
    weatherProvider: new MockWeatherProvider(),
    maxSteps: 6,
  });
  return { runtime, llm, todoStore };
}

describe('AgentRuntime 多会话隔离、资源联动与上下文注入', () => {
  it('同一用户双窗口独立对话与待办隔离，支持随时切换追问', async () => {
    const { runtime, llm, todoStore } = createRuntimeFixture([
      // 窗口 1：查广州天气 -> 记带伞待办 -> 回复
      {
        content: null,
        toolCalls: [{ id: 'w1_1', name: 'weather', arguments: '{"city":"广州"}' }],
      },
      {
        content: null,
        toolCalls: [{ id: 'w1_2', name: 'todo', arguments: '{"action":"add","title":"出门带伞"}' }],
      },
      { content: '广州有小雨，已帮你记下「出门带伞」。', toolCalls: [] },

      // 窗口 2：写周报记待办 -> 回复
      {
        content: null,
        toolCalls: [
          { id: 'w2_1', name: 'todo', arguments: '{"action":"add","title":"周五前提交周报"}' },
        ],
      },
      { content: '已帮你记下「周五前提交周报」。', toolCalls: [] },

      // 切回窗口 1 带工具追问：标记完成
      {
        content: null,
        toolCalls: [{ id: 'w1_3', name: 'todo', arguments: '{"action":"complete","id":1}' }],
      },
      { content: '已将窗口 1 的「出门带伞」标记完成。', toolCalls: [] },

      // 切回窗口 2 纯对话追问：不泄露窗口 1 信息
      { content: '窗口 2 当前只记录了周报相关待办，尚未完成。', toolCalls: [] },
    ]);

    const win1 = runtime.createSession({ id: 'win-1', userId: 'user-a', title: '查天气窗口' });
    const win2 = runtime.createSession({ id: 'win-2', userId: 'user-a', title: '写周报窗口' });

    const r1 = await runtime.chat(win1.id, '帮我查广州天气，下雨就记个带伞待办');
    expect(r1.status).toBe('completed');

    const r2 = await runtime.chat(win2.id, '提醒我周五前提交周报');
    expect(r2.status).toBe('completed');

    const r3 = await runtime.chat(win1.id, '伞已经装包里了，勾掉那条待办');
    expect(r3.status).toBe('completed');

    const r4 = await runtime.chat(win2.id, '我这个窗口里还有待办没完成吗？');
    expect(r4.status).toBe('completed');

    expect(todoStore.list('win-1')).toMatchObject([{ id: 1, title: '出门带伞', done: true }]);
    expect(todoStore.list('win-2')).toMatchObject([
      { id: 1, title: '周五前提交周报', done: false },
    ]);

    const snap1 = runtime.getSession('win-1');
    expect(snap1.resources.todo).toEqual({ count: 1, pendingCount: 0 });
    expect(runtime.getSession('win-2').resources.todo).toEqual({ count: 1, pendingCount: 1 });

    const lastWin2Request = llm.requests.at(-1)!;
    const serialized = JSON.stringify(lastWin2Request.messages);
    expect(serialized).toContain('周五前提交周报');
    expect(serialized).not.toContain('出门带伞');
    expect(serialized).not.toContain('广州');

    expect(runtime.verifyConsistency()).toEqual({ ok: true, issues: [] });
  });

  it('自动向 ToolExecutionContext 与 BaseHookContext 注入当前会话的 userId 和 sessionId', async () => {
    const seenByTool: Array<{ sessionId: string; userId: string }> = [];
    const seenByHook: Array<{ timing: string; sessionId: string; userId: string }> = [];

    const probeTool: Tool = {
      name: 'identity_probe',
      description: '回显当前执行上下文身份',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, ctx) {
        seenByTool.push({ sessionId: ctx.sessionId, userId: ctx.userId });
        return { sessionId: ctx.sessionId, userId: ctx.userId };
      },
    };

    const llm = new ScriptedLLMClient([
      { content: null, toolCalls: [{ id: 'p1', name: 'identity_probe', arguments: '{}' }] },
      { content: '用户 A 完成', toolCalls: [] },
      { content: null, toolCalls: [{ id: 'p2', name: 'identity_probe', arguments: '{}' }] },
      { content: '用户 B 完成', toolCalls: [] },
    ]);

    const runtime = new AgentRuntime({ llm });
    runtime.registerTool(probeTool).registerHook({
      name: 'identity-audit',
      handlers: {
        before_llm_request: (ctx) => {
          seenByHook.push({
            timing: 'before_llm_request',
            sessionId: ctx.sessionId,
            userId: ctx.userId,
          });
        },
        before_tool_call: (ctx) => {
          seenByHook.push({
            timing: 'before_tool_call',
            sessionId: ctx.sessionId,
            userId: ctx.userId,
          });
        },
      },
    });

    runtime.createSession({ id: 'sess-a', userId: 'alice' });
    runtime.createSession({ id: 'sess-b', userId: 'bob' });

    await runtime.chat('sess-a', '检查身份 A');
    await runtime.chat('sess-b', '检查身份 B');

    expect(seenByTool).toEqual([
      { sessionId: 'sess-a', userId: 'alice' },
      { sessionId: 'sess-b', userId: 'bob' },
    ]);
    expect(seenByHook).toContainEqual({
      timing: 'before_tool_call',
      sessionId: 'sess-a',
      userId: 'alice',
    });
    expect(seenByHook).toContainEqual({
      timing: 'before_tool_call',
      sessionId: 'sess-b',
      userId: 'bob',
    });
  });

  it('禁止模型通过额外 sessionId 参数越权操作其他会话待办', async () => {
    const { runtime, todoStore } = createRuntimeFixture([
      {
        content: null,
        toolCalls: [
          {
            id: 'hack',
            name: 'todo',
            arguments: '{"action":"add","title":"注入任务","sessionId":"win-2"}',
          },
        ],
      },
      { content: '参数校验报错，未执行越权写入。', toolCalls: [] },
    ]);

    runtime.createSession({ id: 'win-1' });
    runtime.createSession({ id: 'win-2' });

    const res = await runtime.chat('win-1', '尝试往 win-2 写待办');
    expect(res.status).toBe('completed');
    expect(todoStore.list('win-1')).toHaveLength(0);
    expect(todoStore.list('win-2')).toHaveLength(0);

    const toolTrace = res.traces.find((t) => t.type === 'tool_result');
    expect(toolTrace?.payload.ok).toBe(false);
    expect(String(toolTrace?.payload.error)).toContain('未定义参数 "sessionId"');
  });

  it('closeSession 冻结会话与附属资源，deleteSession 同步销毁且不留孤儿数据', async () => {
    const { runtime, todoStore } = createRuntimeFixture([
      {
        content: null,
        toolCalls: [{ id: 'c1', name: 'todo', arguments: '{"action":"add","title":"归档前待办"}' }],
      },
      { content: '已添加', toolCalls: [] },
    ]);

    runtime.createSession({ id: 's-life' });
    await runtime.chat('s-life', '加一条待办');

    const closed = runtime.closeSession('s-life');
    expect(closed.status).toBe('closed');
    expect(todoStore.getSessionState('s-life')).toBe('closed');
    expect(runtime.verifyConsistency()).toEqual({ ok: true, issues: [] });

    expect(todoStore.list('s-life')).toHaveLength(1);
    await expect(runtime.chat('s-life', '还想继续聊')).rejects.toThrow('已关闭');
    expect(() => todoStore.add('s-life', '新待办')).toThrow('只读状态');

    runtime.deleteSession('s-life');
    expect(runtime.hasSession('s-life')).toBe(false);
    expect(todoStore.hasSession('s-life')).toBe(false);
    expect(runtime.verifyConsistency()).toEqual({ ok: true, issues: [] });
  });

  it('会话资源创建失败时自动回滚已初始化资源与会话记录', () => {
    const events: string[] = [];
    const resourceA: SessionResourceLifecycle = {
      name: 'res-a',
      onSessionCreate: (s) => events.push(`a:create:${s.id}`),
      onSessionClose: () => {},
      onSessionDelete: (s) => events.push(`a:delete:${s.id}`),
    };
    const failingResourceB: SessionResourceLifecycle = {
      name: 'res-b',
      onSessionCreate: () => {
        throw new Error('资源 B 分配失败');
      },
      onSessionClose: () => {},
      onSessionDelete: () => {},
    };

    const runtime = new AgentRuntime({
      llm: new ScriptedLLMClient([]),
      sessionResources: [resourceA, failingResourceB],
    });

    expect(() => runtime.createSession({ id: 'rollback-1' })).toThrow('资源 B 分配失败');
    expect(runtime.hasSession('rollback-1')).toBe(false);
    expect(events).toEqual(['a:create:rollback-1', 'a:delete:rollback-1']);
  });

  it('外部破坏资源 1-to-1 绑定时，verifyConsistency 与运行前校验能检出', async () => {
    const { runtime, todoStore } = createRuntimeFixture([{ content: '不应被调用', toolCalls: [] }]);

    runtime.createSession({ id: 's-broken' });
    todoStore.destroyForSession('s-broken');

    const report = runtime.verifyConsistency();
    expect(report.ok).toBe(false);
    expect(report.issues[0]).toContain('缺少对应的待办列表');

    await expect(runtime.chat('s-broken', '继续聊')).rejects.toThrow('绑定状态异常');
  });

  it('同一会话运行中禁止重入，不同会话可并行完成', async () => {
    let releaseWin1!: () => void;
    const win1Gate = new Promise<void>((resolve) => {
      releaseWin1 = resolve;
    });

    const { runtime } = createRuntimeFixture([
      async () => {
        await win1Gate;
        return { content: 'win-1 完成', toolCalls: [] };
      },
      async () => ({ content: 'win-2 完成', toolCalls: [] }),
    ]);

    runtime.createSession({ id: 'win-1' });
    runtime.createSession({ id: 'win-2' });

    const p1 = runtime.chat('win-1', '慢请求');
    expect(runtime.getSession('win-1').metadata.status).toBe('running');
    await expect(runtime.chat('win-1', '并发重入')).rejects.toThrow('禁止同会话并发重入');
    expect(() => runtime.closeSession('win-1')).toThrow('正在执行中');
    expect(() => runtime.deleteSession('win-1')).toThrow('正在执行中');

    const r2 = await runtime.chat('win-2', '快请求');
    expect(r2.answer).toBe('win-2 完成');

    releaseWin1();
    const r1 = await p1;
    expect(r1.answer).toBe('win-1 完成');
    expect(runtime.getSession('win-1').metadata.status).toBe('idle');
  });

  it('TraceHub 支持多订阅分发、取消订阅与单订阅者异常隔离', async () => {
    const sinkA: TraceEvent[] = [];
    const sinkB: TraceEvent[] = [];

    const { runtime } = createRuntimeFixture([
      { content: '第一次完成', toolCalls: [] },
      { content: '第二次完成', toolCalls: [] },
    ]);

    const unsubA = runtime.subscribeTrace((e) => sinkA.push(e));
    runtime.subscribeTrace(() => {
      throw new Error('坏订阅者报错');
    });
    runtime.subscribeTrace((e) => sinkB.push(e));

    runtime.createSession({ id: 'trace-1' });
    const r1 = await runtime.chat('trace-1', '第一轮');
    expect(r1.status).toBe('completed');
    expect(sinkA.length).toBeGreaterThan(0);
    expect(sinkB.length).toBe(sinkA.length);

    const countBeforeUnsub = sinkA.length;
    unsubA();

    const r2 = await runtime.chat('trace-1', '第二轮');
    expect(r2.status).toBe('completed');
    expect(sinkA.length).toBe(countBeforeUnsub);
    expect(sinkB.length).toBeGreaterThan(countBeforeUnsub);
  });
});
