import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/session/index.js';
import { TodoStore, createDefaultTools } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import type { Tool } from '../src/types/index.js';
import { ScriptedLLMClient, type ScriptedTurn } from './fake-llm.js';

function createSteerManager(turns: ScriptedTurn[], extraTools: Tool[] = []) {
  const todoStore = new TodoStore();
  const { tools } = createDefaultTools({ todoStore, weatherProvider: new MockWeatherProvider() });
  const registry = new ToolRegistry().registerMany([...tools, ...extraTools]);
  const llm = new ScriptedLLMClient(turns);
  const manager = new SessionManager({
    llm,
    registry,
    todoStore,
    maxSteps: 8,
  });
  return { manager, llm, todoStore, registry };
}

describe('Session 排队与 CST-Pilot 强打断 Steering', () => {
  it('抢占点 A：LLM 请求进行中收到 steer，立刻强打断当前请求并转向新指令', async () => {
    let firstRequestAborted = false;
    let firstRequestStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => {
      firstRequestStarted = resolve;
    });

    const { manager, llm } = createSteerManager([
      // 第 1 次 LLM 调用故意挂起，等待被 steer 强打断
      async (req) => {
        firstRequestStarted();
        await new Promise<void>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            firstRequestAborted = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
        return { content: '永远不会返回', toolCalls: [] };
      },
      // 转向后的第 2 次 LLM 调用立即处理新指令
      async () => ({ content: '已立刻转向：北京今天晴间多云 4°C。', toolCalls: [] }),
    ]);

    manager.createSession({ id: 's-steer-llm' });
    const started = manager.submit('s-steer-llm', '帮我写一份两千字的长报告', 'queue');
    expect(started.disposition).toBe('started');

    await firstStartedGate;

    // 强打断转向
    const steered = manager.steer('s-steer-llm', '别写了，直接告诉我北京天气');
    expect(steered.disposition).toBe('steered');

    const result = await started.runPromise!;
    expect(firstRequestAborted).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.answer).toContain('北京');
    expect(result.traces.some((t) => t.type === 'steered' && t.payload.phase === 'llm_request')).toBe(
      true,
    );

    // 历史中保留干净的 steered 标记，并紧接新用户指令，无残缺 tool_calls
    const persisted = manager.getMessages('s-steer-llm');
    expect(persisted.some((m) => m.role === 'assistant' && m.steered === true)).toBe(true);
    expect(llm.requests[1]!.messages.at(-1)).toEqual({
      role: 'user',
      content: '别写了，直接告诉我北京天气',
    });
  });

  it('抢占点 B：多工具执行期间收到 steer，中断慢工具、跳过后续工具并补齐合法 tool 消息', async () => {
    let slowToolAborted = false;
    let secondToolExecuted = false;
    let slowToolStarted!: () => void;
    const slowStartedGate = new Promise<void>((resolve) => {
      slowToolStarted = resolve;
    });

    const slowTool: Tool = {
      name: 'slow_fetch',
      description: '模拟长耗时外部工具',
      parameters: { type: 'object', properties: {} },
      async execute(_args, ctx) {
        slowToolStarted();
        await new Promise<void>((_resolve, reject) => {
          ctx.signal?.addEventListener('abort', () => {
            slowToolAborted = true;
            reject(new Error('工具被 Steering 中断'));
          });
        });
        return 'never';
      },
    };

    const secondTool: Tool = {
      name: 'second_step',
      description: '第二个待执行工具',
      parameters: { type: 'object', properties: {} },
      async execute() {
        secondToolExecuted = true;
        return 'should be skipped';
      },
    };

    const { manager, llm } = createSteerManager(
      [
        {
          content: null,
          toolCalls: [
            { id: 'tc_1', name: 'slow_fetch', arguments: '{}' },
            { id: 'tc_2', name: 'second_step', arguments: '{}' },
          ],
        },
        { content: '已中断旧工具并改做新计算：10。', toolCalls: [] },
      ],
      [slowTool, secondTool],
    );

    manager.createSession({ id: 's-steer-tool' });
    const started = manager.submit('s-steer-tool', '依次跑两个耗时工具');

    await slowStartedGate;
    manager.steer('s-steer-tool', '停下，改成直接回答 10');

    const result = await started.runPromise!;
    expect(slowToolAborted).toBe(true);
    expect(secondToolExecuted).toBe(false);
    expect(result.status).toBe('completed');
    expect(result.answer).toContain('10');

    // 验证发给第 2 次 LLM 请求时 tc_1 与 tc_2 都有严格配对的 role='tool' 消息
    const secondReqMsgs = llm.requests[1]!.messages;
    const toolMsgs = secondReqMsgs.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['tc_1', 'tc_2']);
    expect(toolMsgs[1]?.content).toContain('skipped because the user sent a new steering instruction');
    expect(secondReqMsgs.at(-1)).toEqual({ role: 'user', content: '停下，改成直接回答 10' });
  });

  it('运行中 enqueue 排队消息不打断当前回答，结束后自动按序衔接执行', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const { manager, llm } = createSteerManager([
      async () => {
        await gate;
        return { content: '第一条任务完成。', toolCalls: [] };
      },
      async () => ({ content: '接着处理完排队中的第二条任务。', toolCalls: [] }),
    ]);

    manager.createSession({ id: 's-queue' });
    const first = manager.submit('s-queue', '先做任务一', 'queue');
    expect(first.disposition).toBe('started');

    const queued = manager.enqueue('s-queue', '等任务一做完再做任务二');
    expect(queued.disposition).toBe('queued');
    expect(manager.getSession('s-queue').queuedFollowUps).toBe(1);

    releaseFirst();
    const res = await first.runPromise!;

    expect(res.status).toBe('completed');
    expect(res.steps).toBe(2);
    expect(res.answer).toContain('第二条任务');
    expect(res.traces.some((t) => t.type === 'follow_up_dequeued')).toBe(true);
    expect(manager.getSession('s-queue').queuedFollowUps).toBe(0);

    // 验证第二条排队消息看到了第一条的完整回答
    const secondReq = llm.requests[1]!;
    expect(secondReq.messages.some((m) => m.content === '第一条任务完成。')).toBe(true);
    expect(secondReq.messages.at(-1)).toEqual({
      role: 'user',
      content: '等任务一做完再做任务二',
    });
  });

  it('abortSession 主动取消运行中的任务并保持历史干净，取消后可继续对话', async () => {
    let started!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      started = resolve;
    });

    const { manager } = createSteerManager([
      async (req) => {
        started();
        await new Promise<void>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        });
        return { content: 'never', toolCalls: [] };
      },
      { content: '取消后的新对话正常完成', toolCalls: [] },
    ]);

    manager.createSession({ id: 's-abort' });
    const run = manager.submit('s-abort', '一个会被取消的请求');
    await startedGate;

    expect(manager.abortSession('s-abort')).toBe(true);
    const abortedRes = await run.runPromise!;
    expect(abortedRes.status).toBe('aborted');
    expect(manager.getMessages('s-abort')).toHaveLength(1);

    const next = await manager.chat('s-abort', '重新开始');
    expect(next.status).toBe('completed');
    expect(next.answer).toBe('取消后的新对话正常完成');
  });
});
