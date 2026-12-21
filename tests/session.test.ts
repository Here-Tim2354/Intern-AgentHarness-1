import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/session/manager.js';
import { TodoStore, createDefaultTools } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { ScriptedLLMClient, type ScriptedTurn } from './fake-llm.js';

function createManager(turns: ScriptedTurn[]) {
  const todoStore = new TodoStore();
  const { tools } = createDefaultTools({
    todoStore,
    weatherProvider: new MockWeatherProvider(),
  });
  const registry = new ToolRegistry().registerMany(tools);
  const llm = new ScriptedLLMClient(turns);
  const manager = new SessionManager({
    llm,
    registry,
    todoStore,
    maxSteps: 6,
  });
  return { manager, llm, todoStore, registry };
}

describe('SessionManager 多会话隔离与续聊', () => {
  it('同一用户双窗口独立对话与待办隔离，支持随时切换追问', async () => {
    const { manager, llm } = createManager([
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
        toolCalls: [{ id: 'w2_1', name: 'todo', arguments: '{"action":"add","title":"周五前提交周报"}' }],
      },
      { content: '已帮你记下「周五前提交周报」。', toolCalls: [] },

      // 切回窗口 1 带工具追问：查看当前待办并标记完成
      {
        content: null,
        toolCalls: [{ id: 'w1_3', name: 'todo', arguments: '{"action":"complete","id":1}' }],
      },
      { content: '已将窗口 1 的「出门带伞」标记完成。', toolCalls: [] },

      // 切回窗口 2 纯对话追问：不泄露窗口 1 的天气或待办
      { content: '窗口 2 当前只记录了周报相关待办，尚未完成。', toolCalls: [] },
    ]);

    const win1 = manager.createSession({ id: 'win-1', userId: 'user-a', title: '查天气窗口' });
    const win2 = manager.createSession({ id: 'win-2', userId: 'user-a', title: '写周报窗口' });

    const r1 = await manager.chat(win1.id, '帮我查广州天气，下雨就记个带伞待办');
    expect(r1.status).toBe('completed');

    const r2 = await manager.chat(win2.id, '提醒我周五前提交周报');
    expect(r2.status).toBe('completed');

    // 切回窗口 1 续聊
    const r3 = await manager.chat(win1.id, '伞已经装包里了，勾掉那条待办');
    expect(r3.status).toBe('completed');

    // 切回窗口 2 续聊
    const r4 = await manager.chat(win2.id, '我这个窗口里还有待办没完成吗？');
    expect(r4.status).toBe('completed');

    // 验证两窗口的待办完全隔离
    expect(manager.getTodos('win-1')).toMatchObject([{ id: 1, title: '出门带伞', done: true }]);
    expect(manager.getTodos('win-2')).toMatchObject([
      { id: 1, title: '周五前提交周报', done: false },
    ]);

    // 验证切回窗口 2 时发给模型的历史不包含窗口 1 的“广州”或“带伞”
    const lastWin2Request = llm.requests.at(-1)!;
    const serialized = JSON.stringify(lastWin2Request.messages);
    expect(serialized).toContain('周五前提交周报');
    expect(serialized).not.toContain('出门带伞');
    expect(serialized).not.toContain('广州');

    expect(manager.verifyConsistency()).toEqual({ ok: true, issues: [] });
  });

  it('支持按 userId 过滤列出会话并统计待办数', async () => {
    const { manager } = createManager([
      {
        content: null,
        toolCalls: [{ id: 'a1', name: 'todo', arguments: '{"action":"add","title":"任务A"}' }],
      },
      { content: '已记录任务A', toolCalls: [] },
    ]);

    manager.createSession({ id: 'a-1', userId: 'user-a', title: 'A窗口1' });
    manager.createSession({ id: 'b-1', userId: 'user-b', title: 'B窗口1' });

    await manager.chat('a-1', '记个任务A');

    const aSessions = manager.listSessions('user-a');
    expect(aSessions).toHaveLength(1);
    expect(aSessions[0]).toMatchObject({
      metadata: { id: 'a-1', userId: 'user-a', status: 'idle' },
      todoCount: 1,
      pendingTodoCount: 1,
    });
    expect(manager.listSessions('user-b')).toHaveLength(1);
  });
});

describe('Session 与 Todo 1-to-1 绑定校验及生命周期管理', () => {
  it('禁止重复创建同 ID 会话与非法 sessionId', () => {
    const { manager } = createManager([]);
    manager.createSession({ id: 'dup-1' });

    expect(() => manager.createSession({ id: 'dup-1' })).toThrow('已存在');
    expect(() => manager.createSession({ id: 'bad id with space' })).toThrow('非法 sessionId');
    expect(() => manager.createSession({ id: '   ' })).toThrow('不能为空');
  });

  it('禁止模型通过额外 sessionId 参数越权操作其他会话待办', async () => {
    const { manager } = createManager([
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

    manager.createSession({ id: 'win-1' });
    manager.createSession({ id: 'win-2' });

    const res = await manager.chat('win-1', '尝试往 win-2 写待办');
    expect(res.status).toBe('completed');
    expect(manager.getTodos('win-1')).toHaveLength(0);
    expect(manager.getTodos('win-2')).toHaveLength(0);

    const toolTrace = res.traces.find((t) => t.type === 'tool_result');
    expect(toolTrace?.payload.ok).toBe(false);
    expect(String(toolTrace?.payload.error)).toContain('未定义参数 "sessionId"');
  });

  it('closeSession 冻结会话与待办为只读，允许审计查询但禁止继续对话或写入', async () => {
    const { manager, todoStore } = createManager([
      {
        content: null,
        toolCalls: [{ id: 'c1', name: 'todo', arguments: '{"action":"add","title":"归档前待办"}' }],
      },
      { content: '已添加', toolCalls: [] },
    ]);

    manager.createSession({ id: 's-close' });
    await manager.chat('s-close', '加一条待办');

    const closed = manager.closeSession('s-close');
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).toBeTruthy();
    expect(todoStore.getSessionState('s-close')).toBe('closed');
    expect(manager.verifyConsistency()).toEqual({ ok: true, issues: [] });

    // 只读查询仍然可用
    expect(manager.getTodos('s-close')).toHaveLength(1);
    expect(manager.getMessages('s-close').length).toBeGreaterThan(1);

    // 禁止写入、禁止继续对话、禁止重复关闭
    await expect(manager.chat('s-close', '还想继续聊')).rejects.toThrow('已关闭');
    expect(() => todoStore.add('s-close', '新待办')).toThrow('只读状态');
    expect(() => manager.closeSession('s-close')).toThrow('已处于关闭状态');
  });

  it('deleteSession 同步销毁会话与对应待办，不残留孤儿数据', async () => {
    const { manager, todoStore } = createManager([
      {
        content: null,
        toolCalls: [{ id: 'c1', name: 'todo', arguments: '{"action":"add","title":"临时待办"}' }],
      },
      { content: '已记录', toolCalls: [] },
    ]);

    manager.createSession({ id: 's-del' });
    await manager.chat('s-del', '记一个临时待办');
    expect(todoStore.hasSession('s-del')).toBe(true);

    manager.deleteSession('s-del');

    expect(manager.hasSession('s-del')).toBe(false);
    expect(todoStore.hasSession('s-del')).toBe(false);
    expect(() => manager.getSession('s-del')).toThrow('不存在或已被删除');
    expect(() => todoStore.list('s-del')).toThrow('未绑定待办列表');
    expect(manager.verifyConsistency()).toEqual({ ok: true, issues: [] });
  });

  it('同一会话运行中禁止并发重入、关闭或删除；不同会话可安全并发执行', async () => {
    let releaseWin1!: () => void;
    const win1Gate = new Promise<void>((resolve) => {
      releaseWin1 = resolve;
    });

    const { manager } = createManager([
      async () => {
        await win1Gate;
        return { content: 'win-1 完成', toolCalls: [] };
      },
      async () => ({ content: 'win-2 完成', toolCalls: [] }),
    ]);

    manager.createSession({ id: 'win-1' });
    manager.createSession({ id: 'win-2' });

    const p1 = manager.chat('win-1', '慢请求');
    // win-1 正在 running
    expect(manager.getSession('win-1').metadata.status).toBe('running');
    await expect(manager.chat('win-1', '并发重入')).rejects.toThrow('禁止同会话并发重入');
    expect(() => manager.closeSession('win-1')).toThrow('正在执行中');
    expect(() => manager.deleteSession('win-1')).toThrow('正在执行中');

    // 不同会话 win-2 可以并行完成，不受 win-1 阻塞
    const r2 = await manager.chat('win-2', '快请求');
    expect(r2.answer).toBe('win-2 完成');

    releaseWin1();
    const r1 = await p1;
    expect(r1.answer).toBe('win-1 完成');
    expect(manager.getSession('win-1').metadata.status).toBe('idle');
  });

  it('外部破坏 1-to-1 绑定关系时，verifyConsistency 与 chat 前置校验可检出', async () => {
    const { manager, todoStore } = createManager([
      { content: '不应被调用', toolCalls: [] },
    ]);

    manager.createSession({ id: 's-broken' });
    // 模拟外部误删 TodoStore 槽位
    todoStore.destroyForSession('s-broken');

    const report = manager.verifyConsistency();
    expect(report.ok).toBe(false);
    expect(report.issues[0]).toContain('缺少对应的待办列表');

    await expect(manager.chat('s-broken', '继续聊')).rejects.toThrow('绑定状态异常');
  });
});
