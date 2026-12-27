import { describe, expect, it } from 'bun:test';
import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { SimulationLLMClient } from '../src/simulation/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { TuiApp } from '../src/tui/App.js';
import { filterCommands } from '../src/tui/commands.js';
import type { LLMClient } from '../src/types/index.js';

describe('OpenTUI 页面渲染校验', () => {
  it('渲染顶栏、4 个用户功能标签、右侧状态栏、对话消息与单行工具摘要', async () => {
    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '主窗口' });
      await runtime.chat('win-1', '帮我查广州天气并记一条带伞待办');
      await runtime.chat('win-1', '记住我的偏好：用 pnpm 管理依赖');
      await runtime.chat('win-1', '帮我算一下 6*7');

      const { renderer, renderOnce, captureCharFrame } = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="sim"
          dbPath=":memory:"
          dreamIntervalMin={30}
        />,
        { width: 120, height: 32 },
      );

      try {
        await renderOnce();
        const frame = captureCharFrame();
        expect(frame).toContain('AgentHarness');
        expect(frame).toContain('[离线模式]');
        expect(frame).toContain('win-1');
        expect(frame).toContain('1 对话');
        expect(frame).toContain('2 会话');
        expect(frame).toContain('3 记忆');
        expect(frame).toContain('4 日志');
        expect(frame).toContain('待办');
        expect(frame).toContain('记忆');
        expect(frame).toContain('最近动态');
        expect(frame).toContain('42');
        expect(frame).toContain('就绪');
        expect(frame).toContain('▶');
        expect(frame).not.toContain('压测');
        expect(frame).not.toContain('[SIM]');
      } finally {
        renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('支持展开模型思考过程与完整工具调用参数和结果', async () => {
    let callCount = 0;
    const thinkingLLM: LLMClient = {
      async chat() {
        callCount += 1;
        if (callCount === 1) {
          return {
            reasoning: '先调用计算器核验表达式 12*8，再向用户给出精确答案。',
            content: null,
            toolCalls: [
              {
                id: 'call-calc-1',
                name: 'calculator',
                arguments: JSON.stringify({ expression: '12*8' }),
              },
            ],
            finishReason: 'tool_calls',
          };
        }
        return {
          reasoning: '计算器已返回 96，可以直接回复。',
          content: '12 * 8 的结果是 96。',
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    };

    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: thinkingLLM,
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '详情窗口' });
      await runtime.chat('win-1', '计算 12*8');

      const collapsed = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="live"
          dbPath=":memory:"
          dreamIntervalMin={30}
        />,
        { width: 120, height: 32 },
      );
      try {
        await collapsed.renderOnce();
        const frame = collapsed.captureCharFrame();
        expect(frame).toContain('▶ 思考过程');
        expect(frame).toContain('▶ ● calculator');
        expect(frame).not.toContain('点击收起');
      } finally {
        collapsed.renderer.destroy();
      }

      const expanded = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="live"
          dbPath=":memory:"
          dreamIntervalMin={30}
          initialDetailsExpanded
        />,
        { width: 120, height: 36 },
      );
      try {
        await expanded.renderOnce();
        const frame = expanded.captureCharFrame();
        expect(frame).toContain('▼ 思考过程');
        expect(frame).toContain('先调用计算器核验表达式 12*8');
        expect(frame).toContain('参数');
        expect(frame).toContain('结果');
        expect(frame).toContain('"expression": "12*8"');
        expect(frame).toContain('"result": 96');
        expect(frame).toContain('计算器已返回 96');
      } finally {
        expanded.renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('渲染悬浮命令面板并支持窄屏单栏底部动态条回退', async () => {
    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '主窗口' });
      await runtime.chat('win-1', '帮我算一下 6*7');

      const paletteSetup = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="sim"
          dbPath=":memory:"
          dreamIntervalMin={30}
          initialPaletteOpen
        />,
        { width: 120, height: 32 },
      );

      try {
        await paletteSetup.renderOnce();
        const paletteFrame = paletteSetup.captureCharFrame();
        expect(paletteFrame).toContain('命令面板');
        expect(paletteFrame).toContain('新建对话');
        expect(paletteFrame).toContain('切到日志页');
        expect(paletteFrame).toContain('1/16');
        expect(paletteFrame).not.toContain('压测');
        expect(filterCommands('details')[0]?.title).toBe('展开或收起过程详情');
      } finally {
        paletteSetup.renderer.destroy();
      }

      const narrowSetup = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="sim"
          dbPath=":memory:"
          dreamIntervalMin={30}
        />,
        { width: 80, height: 24 },
      );

      try {
        await narrowSetup.renderOnce();
        const narrowFrame = narrowSetup.captureCharFrame();
        expect(narrowFrame).toContain('最近动态');
        expect(narrowFrame).toContain('就绪');
        expect(narrowFrame).not.toContain('压测');
      } finally {
        narrowSetup.renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('原生渲染助手回复中的 Markdown、代码块与 CJK 表格', async () => {
    const mdReply = [
      '# 汇总说明',
      '',
      '包含 **加粗** 与 `pnpm check`。',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| 会话管理 | 已落盘 |',
      '| 表格渲染 | 已启用 |',
      '',
      '```ts',
      'const ok = true;',
      '```',
    ].join('\n');

    const mdLLM: LLMClient = {
      async chat() {
        return {
          content: mdReply,
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    };

    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: mdLLM,
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: 'MD窗口' });
      await runtime.chat('win-1', '用表格总结一下');

      const { renderer, renderOnce, captureCharFrame } = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          mode="live"
          dbPath=":memory:"
          dreamIntervalMin={30}
        />,
        { width: 120, height: 32 },
      );

      try {
        await renderOnce();
        const frame = captureCharFrame();
        expect(frame).toContain('汇总说明');
        expect(frame).toContain('加粗');
        expect(frame).toContain('pnpm check');
        expect(frame).toContain('┌');
        expect(frame).toContain('模块');
        expect(frame).toContain('会话管理');
        expect(frame).toContain('表格渲染');
        expect(frame).toContain('└');
        expect(frame).toContain('const ok = true;');
        expect(frame).not.toContain('**加粗**');
      } finally {
        renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('在会话页支持上下键预览待办并按 Enter 进入选中会话', async () => {
    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '工作窗口' });
      runtime.createSession({ id: 'win-2', userId: 'tim', title: '研究窗口' });
      todoStore.add('win-1', '整理周报');
      todoStore.add('win-2', '阅读论文');
      await runtime.chat('win-2', '帮我算一下 9*9');

      const { renderer, renderOnce, captureCharFrame, mockInput } = await testRender(
        <TuiApp
          runtime={runtime}
          todoStore={todoStore}
          memoryStore={memoryStore}
          sessionStore={sessionStore}
          logger={logger}
          initialSessionId="win-1"
          initialTab="sessions"
          mode="sim"
          dbPath=":memory:"
          dreamIntervalMin={30}
        />,
        { width: 120, height: 30 },
      );

      try {
        await renderOnce();
        const initialFrame = captureCharFrame();
        expect(initialFrame).toContain('▸ win-1');
        expect(initialFrame).toContain('整理周报');
        expect(initialFrame).toContain('↑↓ 选择 · Enter 进入');

        await act(async () => {
          mockInput.pressArrow('down');
        });
        await renderOnce();
        const movedFrame = captureCharFrame();
        expect(movedFrame).toContain('▸ win-2');
        expect(movedFrame).toContain('选中会话待办（win-2）');
        expect(movedFrame).toContain('阅读论文');

        await act(async () => {
          mockInput.pressEnter();
        });
        await renderOnce();
        const enteredFrame = captureCharFrame();
        expect(enteredFrame).toContain('已进入会话 win-2');
        expect(enteredFrame).toContain('81');
      } finally {
        renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });
});
