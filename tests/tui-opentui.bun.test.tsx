import { describe, expect, it } from 'bun:test';
import { testRender } from '@opentui/react/test-utils';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { SimulationLLMClient } from '../src/simulation/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { TuiApp } from '../src/tui/App.js';

describe('OpenTUI 页面渲染校验', () => {
  it('渲染顶栏、5 个功能标签、右侧状态栏、对话消息与单行工具摘要', async () => {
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
        expect(frame).toContain('[SIM]');
        expect(frame).toContain('win-1');
        expect(frame).toContain('1 对话');
        expect(frame).toContain('2 日志');
        expect(frame).toContain('3 会话');
        expect(frame).toContain('4 记忆');
        expect(frame).toContain('5 压测');
        expect(frame).toContain('待办');
        expect(frame).toContain('记忆');
        expect(frame).toContain('实时运行日志');
        expect(frame).toContain('42');
        expect(frame).toContain('IDLE');
      } finally {
        renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('渲染悬浮命令面板并支持窄屏单栏底部日志条回退', async () => {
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
        expect(paletteFrame).toContain('新建会话');
        expect(paletteFrame).toContain('切到日志视图');
        expect(paletteFrame).toContain('1/16');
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
        expect(narrowFrame).toContain('实时运行日志');
        expect(narrowFrame).toContain('IDLE');
      } finally {
        narrowSetup.renderer.destroy();
      }
    } finally {
      runtime.dispose();
      logger.close();
    }
  });
});
