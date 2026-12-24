import { describe, expect, it } from 'vitest';
import {
  TodoStore,
  createDefaultTools,
  evaluateArithmetic,
} from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';

describe('ToolRegistry', () => {
  it('支持工具注册、Schema 导出并禁止重名', () => {
    const { tools } = createDefaultTools();
    const registry = new ToolRegistry().registerMany(tools);

    expect(registry.getDefinitions().map((t) => t.name)).toEqual([
      'todo',
      'calculator',
      'weather',
    ]);

    expect(() => registry.register(tools[0]!)).toThrow('已注册');
  });

  it('参数校验失败时返回结构化错误而非抛异常', async () => {
    const { tools } = createDefaultTools();
    const registry = new ToolRegistry().registerMany(tools);

    const res = await registry.execute(
      {
        id: 'call_1',
        name: 'todo',
        rawArguments: '{"action":"invalid","extra":1}',
        arguments: { action: 'invalid', extra: 1 },
      },
      { sessionId: 's1', userId: 'user-test', step: 1 },
    );

    expect(res.ok).toBe(false);
    expect(res.error).toContain('参数校验失败');
    expect(res.error).toContain('extra');
  });

  it('工具内部抛出异常时捕获为 ok=false 结果', async () => {
    const registry = new ToolRegistry().register({
      name: 'boom',
      description: '总是报错的测试工具',
      parameters: { type: 'object', properties: {} },
      async execute() {
        throw new Error('下游服务超时');
      },
    });

    const res = await registry.execute(
      { id: 'c1', name: 'boom', rawArguments: '{}', arguments: {} },
      { sessionId: 's1', userId: 'user-test', step: 1 },
    );

    expect(res.ok).toBe(false);
    expect(res.error).toContain('下游服务超时');
  });
});

describe('Built-in tools', () => {
  it('calculator 支持优先级、括号、负数并拒绝除零', () => {
    expect(evaluateArithmetic('(12.5 + 7.5) * 3 / 2 - 5')).toBe(25);
    expect(evaluateArithmetic('-3 * (4 + 2)')).toBe(-18);
    expect(() => evaluateArithmetic('10 / (2 - 2)')).toThrow('除数不能为 0');
    expect(() => evaluateArithmetic('process.exit(1)')).toThrow('非法字符');
  });

  it('todo 工具按 sessionId 隔离数据并拒绝未初始化会话', async () => {
    const store = new TodoStore();
    store.createForSession('win-1');
    store.createForSession('win-2');

    const { tools } = createDefaultTools(store);
    const registry = new ToolRegistry().registerMany(tools);

    await registry.execute(
      {
        id: '1',
        name: 'todo',
        rawArguments: '{"action":"add","title":"带伞"}',
        arguments: { action: 'add', title: '带伞' },
      },
      { sessionId: 'win-1', userId: 'user-a', step: 1 },
    );

    await registry.execute(
      {
        id: '2',
        name: 'todo',
        rawArguments: '{"action":"add","title":"写周报"}',
        arguments: { action: 'add', title: '写周报' },
      },
      { sessionId: 'win-2', userId: 'user-a', step: 1 },
    );

    const unbound = await registry.execute(
      {
        id: '3',
        name: 'todo',
        rawArguments: '{"action":"add","title":"越权写入"}',
        arguments: { action: 'add', title: '越权写入' },
      },
      { sessionId: 'unbound-session', userId: 'user-a', step: 1 },
    );

    expect(unbound.ok).toBe(false);
    expect(unbound.error).toContain('未绑定待办列表');
    expect(store.list('win-1').map((i) => i.title)).toEqual(['带伞']);
    expect(store.list('win-2').map((i) => i.title)).toEqual(['写周报']);
  });
});
