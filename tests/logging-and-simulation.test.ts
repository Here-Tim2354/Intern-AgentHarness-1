import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attachLoggerToRuntime, JsonlFileLogSink, StructuredLogger } from '../src/logging/index.js';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { runSimulationSuite, SimulationLLMClient } from '../src/simulation/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';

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
