import { describe, expect, it } from 'vitest';
import {
  COMPACTION_SUMMARY_MARKER,
  runCompactionLoop,
  splitMessagesByTurnBoundary,
} from '../src/loops/index.js';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import type { Message, TraceEvent } from '../src/types/index.js';
import { ScriptedLLMClient } from './fake-llm.js';

describe('独立压缩循环 runCompactionLoop', () => {
  it('按完整 Turn 边界切分，绝不劈断 assistant(toolCalls) 与 tool 配对', () => {
    const messages: Message[] = [
      { role: 'system', content: '系统指令' },
      // Turn 1（带工具调用）
      { role: 'user', content: '查广州天气' },
      {
        role: 'assistant',
        content: null,
        protocol: 'native',
        toolCalls: [
          {
            id: 'c1',
            name: 'weather',
            rawArguments: '{"city":"广州"}',
            arguments: { city: '广州' },
          },
        ],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'weather', content: '{"condition":"小雨"}' },
      { role: 'assistant', content: '广州有小雨' },
      // Turn 2
      { role: 'user', content: '记个带伞待办' },
      { role: 'assistant', content: '已记录' },
      // Turn 3
      { role: 'user', content: '现在还有什么要做的？' },
      { role: 'assistant', content: '记得带伞' },
    ];

    const split = splitMessagesByTurnBoundary(messages, 2);
    expect(split.compactedTurnCount).toBe(1);
    expect(split.compactedMessages).toHaveLength(4);
    expect(split.keptMessages[0]).toEqual({ role: 'user', content: '记个带伞待办' });
    // 保留区首条不是孤立的 tool 消息
    expect(split.keptMessages[0]?.role).toBe('user');
  });

  it('独立调度压缩 LLM 生成滚动摘要并标注 loopName = compaction', async () => {
    const compactionLlm = new ScriptedLLMClient([
      {
        content: '1. 用户目标：查天气并记待办\n2. 事实：广州小雨\n3. 待办：出门带伞',
        toolCalls: [],
      },
    ]);

    const history: Message[] = [
      { role: 'system', content: '系统指令' },
      { role: 'system', content: `${COMPACTION_SUMMARY_MARKER}\n既有摘要：用户常驻广州` },
      { role: 'user', content: '帮我查广州天气' },
      { role: 'assistant', content: '广州有小雨' },
      { role: 'user', content: '顺便记个带伞待办' },
      { role: 'assistant', content: '已记带伞' },
      { role: 'user', content: '明天呢？' },
      { role: 'assistant', content: '明天预计转晴' },
    ];

    const result = await runCompactionLoop({
      sessionId: 'c-1',
      messages: history,
      keepRecentTurns: 1,
      llm: compactionLlm,
    });

    expect(result.compacted).toBe(true);
    expect(result.usedFallback).toBe(false);
    expect(result.compactedTurnCount).toBe(2);
    expect(result.traces.every((t) => t.loopName === 'compaction')).toBe(true);
    expect(result.messages[0]).toEqual({ role: 'system', content: '系统指令' });
    expect(result.messages[1]?.content).toContain(COMPACTION_SUMMARY_MARKER);
    expect(result.messages[2]).toEqual({ role: 'user', content: '明天呢？' });

    // 确认把既有摘要传入压缩模型做滚动更新
    expect(compactionLlm.requests[0]!.messages[1]?.content).toContain('既有摘要：用户常驻广州');
    expect(compactionLlm.requests[0]!.tools).toEqual([]);
  });

  it('压缩模型调用失败时自动降级为确定性规则摘要，不中断流程', async () => {
    const failingLlm = new ScriptedLLMClient([new Error('压缩接口超时')]);

    const history: Message[] = [
      { role: 'system', content: '系统指令' },
      { role: 'user', content: '第一轮问题：预算 5000 元' },
      { role: 'assistant', content: '已记住预算 5000 元' },
      { role: 'user', content: '第二轮问题' },
      { role: 'assistant', content: '第二轮回复' },
    ];

    const result = await runCompactionLoop({
      sessionId: 'c-2',
      messages: history,
      keepRecentTurns: 1,
      llm: failingLlm,
    });

    expect(result.compacted).toBe(true);
    expect(result.usedFallback).toBe(true);
    expect(result.summary).toContain('预算 5000 元');
    expect(result.messages[1]?.content).toContain('预算 5000 元');
  });

  it('通过 AutoCompactionHook 挂载在 AgentRuntime 上，超阈值自动压缩并把压缩 Trace 汇入 TraceHub', async () => {
    const compactionLlm = new ScriptedLLMClient([
      { content: '用户目标是准备周五上线发布，核心约束是必须在 18:00 前完成回归。', toolCalls: [] },
    ]);

    const mainLlm = new ScriptedLLMClient([
      { content: '收到，已记下你周五 18:00 前要完成上线回归。', toolCalls: [] },
      { content: '另外也已记下测试环境端口是 8787。', toolCalls: [] },
      { content: '根据历史摘要，你的截止时间是周五 18:00 前。', toolCalls: [] },
    ]);

    let compactionTriggeredCount = 0;
    const observedTraces: TraceEvent[] = [];
    const { runtime } = createDefaultRuntime({
      llm: mainLlm,
      weatherProvider: new MockWeatherProvider(),
      autoCompaction: {
        maxContextChars: 120,
        keepRecentTurns: 2,
        llm: compactionLlm,
        onCompacted: () => {
          compactionTriggeredCount += 1;
        },
      },
      onTrace: (event) => observedTraces.push(event),
    });

    runtime.createSession({ id: 'long-1' });
    await runtime.chat('long-1', '我们的目标是周五上线发布，必须在 18:00 前完成全量回归测试。');
    await runtime.chat('long-1', '补充一下，本地验证服务端口是 8787，数据库使用 SQLite。');
    const r3 = await runtime.chat('long-1', '我前面说的上线截止时间是几点？');

    expect(r3.status).toBe('completed');
    expect(compactionTriggeredCount).toBeGreaterThanOrEqual(1);
    expect(
      observedTraces.some((t) => t.loopName === 'compaction' && t.type === 'compaction_end'),
    ).toBe(true);

    // 第 3 轮发给主模型的上下文包含压缩摘要，而不是把所有旧轮原文堆进去
    const thirdReq = mainLlm.requests[2]!;
    expect(thirdReq.messages.some((m) => m.content?.includes(COMPACTION_SUMMARY_MARKER))).toBe(
      true,
    );
    expect(thirdReq.messages.some((m) => m.content?.includes('18:00'))).toBe(true);

    // 第 3 轮自动压缩结果已直接写回会话历史（保留最近 2 轮）
    expect(runtime.getSession('long-1').hasCompactionSummary).toBe(true);

    // 手动 compactSession 进一步收紧到仅保留 1 轮，验证滚动二次压缩写回
    const manual = await runtime.compactSession('long-1', {
      keepRecentTurns: 1,
      llm: new ScriptedLLMClient([{ content: '手动压缩最终摘要', toolCalls: [] }]),
    });
    expect(manual.compacted).toBe(true);
    expect(runtime.getSession('long-1').hasCompactionSummary).toBe(true);
  });
});
