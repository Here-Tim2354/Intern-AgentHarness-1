import { StructuredLogger } from '../logging/logger.js';
import { JsonlFileLogSink } from '../logging/sinks.js';
import { attachLoggerToRuntime } from '../logging/trace-bridge.js';
import { createDefaultRuntime } from '../runtime/defaults.js';
import { MockWeatherProvider } from '../tools/weather.js';
import type { LogLevel } from '../types/index.js';
import { SimulationLLMClient } from './sim-llm.js';

export interface SimulationSuiteOptions {
  /** 并发模拟的会话总数，默认 6 */
  sessions?: number;
  /** 每个会话执行的轮次数，默认 4 */
  turnsPerSession?: number;
  /** 最大同时运行会话数，默认 4 */
  concurrency?: number;
  /** 模拟用户数（用于检验跨用户隔离），默认 2 */
  users?: number;
  /** 是否在部分会话执行强打断 Steering 模拟，默认 true */
  includeSteering?: boolean;
  /** 是否执行上下文压缩模拟，默认 true */
  includeCompaction?: boolean;
  /** 是否在结束时执行记忆整理循环，默认 true */
  includeDream?: boolean;
  /** 模拟单次 LLM 响应延迟（毫秒），默认 15 */
  latencyMs?: number;
  /** 可选落盘 SQLite 路径 */
  memoryDbPath?: string;
  /** 可选落盘 JSONL 会话目录 */
  sessionsDir?: string;
  /** 可选落盘 JSONL 日志文件 */
  logFile?: string;
  logLevel?: LogLevel;
  /** 外部复用已有 logger（如 TUI 面板实时共享） */
  logger?: StructuredLogger;
  onProgress?: (progress: SimulationProgress) => void;
}

export interface SimulationProgress {
  phase: 'running' | 'compacting' | 'dreaming' | 'done';
  completedSessions: number;
  totalSessions: number;
  completedTurns: number;
  totalTurns: number;
  steeredCount: number;
  toolCallCount: number;
}

export interface SimulationReport {
  durationMs: number;
  totalSessions: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  steeredCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  compactionCount: number;
  dreamCount: number;
  activeMemoryCount: number;
  consistencyOk: boolean;
  consistencyIssues: string[];
  avgTurnLatencyMs: number;
  p95TurnLatencyMs: number;
  throughputTurnsPerSec: number;
  logCountsByLevel: Record<LogLevel, number>;
  logFilePath?: string;
}

const TURN_SCRIPT = [
  '帮我查广州天气，下雨就记一条带伞待办',
  '记住我的开发偏好：主力使用 TypeScript 和 pnpm，测试用 vitest',
  '帮我算一下 (24 + 16) * 3 - 20',
  '我以前记住的开发偏好是什么？顺便查下历史会话',
  '帮我查北京天气并查看当前待办列表',
  '记住项目构建约定：提交前必须跑 pnpm check',
  '帮我算一下 (100 - 28) / 6 + 15',
  '提醒我周五 18 点前提交项目复盘周报',
];

function computeP95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx] ?? 0;
}

/**
 * 大规模离线压测与端到端模拟引擎：
 * - 使用真实的 AgentRuntime、runCoreLoop、SqliteMemoryStore、SessionTranscriptStore 与 StructuredLogger
 * - 零 API Key 并发验证多用户多会话隔离、链式工具调用、CST-Pilot 强打断 Steering、压缩与记忆整理
 */
export async function runSimulationSuite(
  options: SimulationSuiteOptions = {},
): Promise<SimulationReport> {
  const totalSessions = Math.max(1, options.sessions ?? 6);
  const turnsPerSession = Math.max(1, options.turnsPerSession ?? 4);
  const concurrency = Math.max(1, Math.min(totalSessions, options.concurrency ?? 4));
  const userCount = Math.max(1, options.users ?? 2);
  const includeSteering = options.includeSteering !== false;
  const includeCompaction = options.includeCompaction !== false;
  const includeDream = options.includeDream !== false;
  const latencyMs = Math.max(0, options.latencyMs ?? 15);
  const totalTurns = totalSessions * turnsPerSession;

  const ownedLogger = !options.logger;
  const logger =
    options.logger ??
    new StructuredLogger({
      minLevel: options.logLevel ?? 'info',
      maxMemoryEntries: 5000,
    });
  if (options.logFile) {
    logger.addSink(new JsonlFileLogSink(options.logFile, 'sim-jsonl'));
  }

  const llm = new SimulationLLMClient({ latencyMs });
  const { runtime, memoryStore } = createDefaultRuntime({
    llm,
    weatherProvider: new MockWeatherProvider(),
    memoryStoreOptions: { dbPath: options.memoryDbPath ?? ':memory:' },
    sessionsDir: options.sessionsDir,
    maxSteps: 8,
  });

  const detachLog = attachLoggerToRuntime(runtime, logger);

  let toolCallCount = 0;
  let toolErrorCount = 0;
  let steeredCount = 0;
  let compactionCount = 0;
  let dreamCount = 0;
  let completedSessions = 0;
  let completedTurns = 0;
  let failedTurns = 0;
  const turnLatencies: number[] = [];

  const detachMetrics = runtime.subscribeTrace((event) => {
    if (event.type === 'tool_call') {
      toolCallCount += 1;
    } else if (event.type === 'tool_result' && event.payload.ok === false) {
      toolErrorCount += 1;
    } else if (event.type === 'steered') {
      steeredCount += 1;
    } else if (event.type === 'compaction_end') {
      compactionCount += 1;
    } else if (event.type === 'memory_dream_end') {
      dreamCount += 1;
    }
  });

  const emitProgress = (phase: SimulationProgress['phase']) => {
    options.onProgress?.({
      phase,
      completedSessions,
      totalSessions,
      completedTurns,
      totalTurns,
      steeredCount,
      toolCallCount,
    });
  };

  const startedAt = Date.now();
  logger.info(
    'simulation',
    `启动模拟压测：${totalSessions} 会话 × ${turnsPerSession} 轮（并发 ${concurrency}，用户 ${userCount}）`,
  );

  try {
    const sessionSpecs = Array.from({ length: totalSessions }, (_, idx) => {
      const userId = `sim-user-${(idx % userCount) + 1}`;
      const projectPath = `/sim/project-${(idx % 2) + 1}`;
      const id = `sim-sess-${idx + 1}`;
      runtime.createSession({
        id,
        userId,
        projectPath,
        title: `模拟会话 #${idx + 1}`,
      });
      return { idx, id, userId, projectPath };
    });

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < sessionSpecs.length) {
        const spec = sessionSpecs[cursor]!;
        cursor += 1;

        for (let turn = 0; turn < turnsPerSession; turn += 1) {
          const prompt = TURN_SCRIPT[(spec.idx + turn) % TURN_SCRIPT.length]!;
          const t0 = Date.now();

          try {
            // 每 3 个会话在第 1 轮演示一次真实强打断 Steering
            if (includeSteering && turn === 0 && spec.idx % 3 === 0 && latencyMs >= 5) {
              const submitted = runtime.submit(spec.id, prompt, 'queue');
              await new Promise<void>((r) => setTimeout(r, Math.max(2, Math.floor(latencyMs / 3))));
              runtime.steer(spec.id, '停下，改成直接算一下 6 * 7 + 8');
              const res = await submitted.runPromise!;
              if (res.status === 'completed') {
                completedTurns += 1;
              } else {
                failedTurns += 1;
              }
            } else {
              const res = await runtime.chat(spec.id, prompt);
              if (res.status === 'completed') {
                completedTurns += 1;
              } else {
                failedTurns += 1;
              }
            }
          } catch (err) {
            failedTurns += 1;
            logger.error(
              'simulation',
              `会话 ${spec.id} 第 ${turn + 1} 轮失败：${err instanceof Error ? err.message : String(err)}`,
              { sessionId: spec.id },
            );
          }

          turnLatencies.push(Date.now() - t0);
          emitProgress('running');
        }

        if (includeCompaction && turnsPerSession >= 3 && spec.idx % 2 === 0) {
          emitProgress('compacting');
          await runtime.compactSession(spec.id, { keepRecentTurns: 1 });
        }

        completedSessions += 1;
        emitProgress('running');
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (includeDream) {
      emitProgress('dreaming');
      await runtime.dreamAllDirtyMemories();
    }

    const consistency = runtime.verifyConsistency();
    let activeMemoryCount = 0;
    for (let u = 1; u <= userCount; u += 1) {
      const uid = `sim-user-${u}`;
      activeMemoryCount += memoryStore.list({
        userId: uid,
        projectPath: '/sim/project-1',
        scope: 'project',
      }).length;
      activeMemoryCount += memoryStore.list({
        userId: uid,
        projectPath: '/sim/project-2',
        scope: 'project',
      }).length;
      activeMemoryCount += memoryStore.list({ userId: uid, scope: 'global' }).length;
    }

    const durationMs = Math.max(1, Date.now() - startedAt);
    const avgTurnLatencyMs =
      turnLatencies.length > 0
        ? Math.round(turnLatencies.reduce((a, b) => a + b, 0) / turnLatencies.length)
        : 0;
    const p95TurnLatencyMs = computeP95(turnLatencies);
    const throughputTurnsPerSec = Number(((completedTurns * 1000) / durationMs).toFixed(2));
    const logCountsByLevel = logger.getMemorySink()?.countByLevel() ?? {
      debug: 0,
      info: 0,
      warn: 0,
      error: 0,
    };

    logger.info(
      'simulation',
      `模拟压测结束：${completedTurns}/${totalTurns} 轮完成，工具 ${toolCallCount} 次，Steering ${steeredCount} 次，压缩 ${compactionCount} 次，记忆整理 ${dreamCount} 次，一致性=${consistency.ok}`,
      { durationMs },
    );
    emitProgress('done');

    return {
      durationMs,
      totalSessions,
      totalTurns,
      completedTurns,
      failedTurns,
      steeredCount,
      toolCallCount,
      toolErrorCount,
      compactionCount,
      dreamCount,
      activeMemoryCount,
      consistencyOk: consistency.ok,
      consistencyIssues: consistency.issues,
      avgTurnLatencyMs,
      p95TurnLatencyMs,
      throughputTurnsPerSec,
      logCountsByLevel,
      logFilePath: options.logFile,
    };
  } finally {
    detachMetrics();
    detachLog();
    runtime.dispose();
    if (ownedLogger) {
      logger.close();
    }
  }
}
