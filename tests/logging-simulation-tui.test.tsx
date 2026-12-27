import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it } from 'vitest';
import { attachLoggerToRuntime, JsonlFileLogSink, StructuredLogger } from '../src/logging/index.js';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { runSimulationSuite, SimulationLLMClient } from '../src/simulation/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { TuiApp } from '../src/tui/App.js';

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes for test assertions
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

describe('StructuredLogger 结构化日志系统与 Trace 桥接', () => {
  it('支持分级过滤、环形缓冲、条件查询、单槽异常隔离与 JSONL 落盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-log-'));
    const logPath = join(dir, 'runtime.jsonl');

    try {
      const logger = new StructuredLogger({
        minLevel: 'info',
        maxMemoryEntries: 25,
      });
      logger.addSink(new JsonlFileLogSink(logPath));
      logger.addSink({
        name: 'broken-sink',
        write() {
          throw new Error('模拟坏日志槽异常');
        },
      });

      logger.debug('trace.core', '这条 debug 应被过滤');
      logger.info('trace.core', '调用工具 weather', { sessionId: 's1', loopName: 'core', step: 1 });
      logger.warn('trace.core', '触发强打断 Steering', {
        sessionId: 's1',
        loopName: 'core',
        step: 2,
      });
      logger.error('runtime', '上游连接异常', { sessionId: 's2', data: { code: 503 } });

      expect(logger.query()).toHaveLength(3);
      expect(logger.query({ level: 'warn' })).toHaveLength(1);
      expect(logger.query({ sessionId: 's2' })).toHaveLength(1);
      expect(logger.query({ search: 'weather' })).toHaveLength(1);
      expect(logger.getMemorySink()?.countByLevel()).toEqual({
        debug: 0,
        info: 1,
        warn: 1,
        error: 1,
      });

      expect(existsSync(logPath)).toBe(true);
      const lines = readFileSync(logPath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(3);
      expect(JSON.parse(lines[2]!).level).toBe('error');

      logger.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attachLoggerToRuntime 自动桥接核心、压缩与记忆整理循环事件', async () => {
    const { runtime, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
      logLevel: 'debug',
    });

    try {
      runtime.createSession({ id: 'log-1', userId: 'tim' });
      await runtime.chat('log-1', '帮我查广州天气并记一条带伞待办');
      await runtime.chat('log-1', '记住我的偏好：用 pnpm 管理依赖');
      await runtime.dreamMemory({ userId: 'tim' });

      const coreLogs = logger.query({ loopName: 'core' });
      const dreamLogs = logger.query({ loopName: 'memory_dream' });
      expect(coreLogs.some((e) => e.message.includes('调用工具 weather'))).toBe(true);
      expect(dreamLogs.some((e) => e.message.includes('记忆整理完成'))).toBe(true);

      // 显式重复挂接与解绑测试
      const extraLogger = new StructuredLogger({ minLevel: 'info' });
      const detach = attachLoggerToRuntime(runtime, extraLogger);
      await runtime.chat('log-1', '帮我算一下 6*7');
      expect(extraLogger.query().length).toBeGreaterThan(0);
      detach();
    } finally {
      runtime.dispose();
      logger.close();
    }
  });
});

describe('大规模离线并发模拟引擎 runSimulationSuite', () => {
  it('零 API Key 并发跑通 12 会话 × 4 轮（含工具链、Steering、压缩、记忆整理、SQLite 与日志落盘）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-sim-'));
    const dbPath = join(dir, 'sim-memory.sqlite');
    const sessionsDir = join(dir, 'sessions');
    const logFile = join(dir, 'sim.jsonl');

    try {
      const report = await runSimulationSuite({
        sessions: 12,
        turnsPerSession: 4,
        concurrency: 4,
        users: 3,
        latencyMs: 8,
        includeSteering: true,
        includeCompaction: true,
        includeDream: true,
        memoryDbPath: dbPath,
        sessionsDir,
        logFile,
        logLevel: 'info',
      });

      expect(report.totalSessions).toBe(12);
      expect(report.totalTurns).toBe(48);
      expect(report.completedTurns).toBe(48);
      expect(report.failedTurns).toBe(0);
      expect(report.toolCallCount).toBeGreaterThan(20);
      expect(report.steeredCount).toBeGreaterThan(0);
      expect(report.compactionCount).toBeGreaterThan(0);
      expect(report.dreamCount).toBeGreaterThan(0);
      expect(report.activeMemoryCount).toBeGreaterThan(0);
      expect(report.consistencyOk).toBe(true);
      expect(report.consistencyIssues).toEqual([]);

      expect(existsSync(dbPath)).toBe(true);
      expect(existsSync(logFile)).toBe(true);
      const logLines = readFileSync(logFile, 'utf8').trim().split('\n');
      expect(logLines.length).toBeGreaterThan(40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ink TUI 页面渲染校验', () => {
  it('真实渲染顶栏状态、5 个功能标签、对话消息与实时日志条，无乱码和异常', async () => {
    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '主窗口' });
      await runtime.chat('win-1', '帮我算一下 6*7');

      const out = new PassThrough() as PassThrough & {
        columns: number;
        rows: number;
        isTTY: boolean;
      };
      out.columns = 100;
      out.rows = 30;
      out.isTTY = true;

      let captured = '';
      out.on('data', (chunk) => {
        captured += chunk.toString('utf8');
      });

      const stdin = new PassThrough() as PassThrough & {
        isTTY: boolean;
        setRawMode: (mode: boolean) => void;
        ref: () => void;
        unref: () => void;
      };
      stdin.isTTY = true;
      stdin.setRawMode = () => {};
      stdin.ref = () => {};
      stdin.unref = () => {};

      const instance = render(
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
        {
          stdout: out as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
        },
      );

      await new Promise<void>((r) => setTimeout(r, 80));
      instance.unmount();

      const plain = stripAnsi(captured);
      expect(plain).toContain('AgentHarness');
      expect(plain).toContain('[SIM]');
      expect(plain).toContain('win-1');
      expect(plain).toContain('1 对话');
      expect(plain).toContain('2 日志');
      expect(plain).toContain('3 会话');
      expect(plain).toContain('4 记忆');
      expect(plain).toContain('5 压测');
      expect(plain).toContain('实时运行日志');
      expect(plain).toContain('42');
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('宽屏渲染右侧 Inspector 侧栏、命令面板浮层，窄屏自动回退为单栏底部日志条', async () => {
    const { runtime, todoStore, memoryStore, sessionStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 1 }),
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', title: '主窗口' });
      await runtime.chat('win-1', '帮我查广州天气并记一条带伞待办');
      await runtime.chat('win-1', '记住我的偏好：用 pnpm 管理依赖');

      const renderFrame = async (columns: number, rows: number, initialPaletteOpen = false) => {
        const out = new PassThrough() as PassThrough & {
          columns: number;
          rows: number;
          isTTY: boolean;
        };
        out.columns = columns;
        out.rows = rows;
        out.isTTY = true;

        let captured = '';
        out.on('data', (chunk) => {
          captured += chunk.toString('utf8');
        });

        const stdin = new PassThrough() as PassThrough & {
          isTTY: boolean;
          setRawMode: (mode: boolean) => void;
          ref: () => void;
          unref: () => void;
        };
        stdin.isTTY = true;
        stdin.setRawMode = () => {};
        stdin.ref = () => {};
        stdin.unref = () => {};

        const instance = render(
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
            initialPaletteOpen={initialPaletteOpen}
          />,
          {
            stdout: out as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
          },
        );
        await new Promise<void>((r) => setTimeout(r, 80));
        instance.unmount();
        return stripAnsi(captured);
      };

      const wide = await renderFrame(120, 32, false);
      expect(wide).toContain('待办');
      expect(wide).toContain('记忆');
      expect(wide).toContain('Ctrl+P 命令');
      expect(wide).toContain('Ctrl+B 侧栏');

      const palette = await renderFrame(120, 32, true);
      expect(palette).toContain('命令面板');
      expect(palette).toContain('新建会话');
      expect(palette).toContain('切到日志视图');
      expect(palette).toContain('1/16');

      const narrow = await renderFrame(80, 24, false);
      expect(narrow).toContain('实时运行日志');
      expect(narrow).toContain('IDLE');
    } finally {
      runtime.dispose();
      logger.close();
    }
  });
});
