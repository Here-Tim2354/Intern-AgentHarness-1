#!/usr/bin/env node
import 'dotenv/config';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import { Command } from 'commander';
import {
  ConsoleLogSink,
  createDefaultRuntime,
  DEFAULT_MEMORY_DREAM_INTERVAL_MS,
  ensureAppDir,
  formatLogLine,
  isValidLogLevel,
  type LogLevel,
  type MemoryStatus,
  MockWeatherProvider,
  OpenAIAdapter,
  parseDurationMs,
  parseOpenAIApiMode,
  type ReasoningEffort,
  runSimulationSuite,
  runSoakTest,
  SimulationLLMClient,
  type SoakMode,
} from './index.js';

interface InteractiveCliOptions {
  sim?: boolean;
  plain?: boolean;
  appDir?: string;
  persist?: boolean;
  db?: string;
  sessionsDir?: string;
  logFile?: string;
  logLevel?: string;
  project?: string;
  user?: string;
  maxSteps?: string;
  dreamInterval?: string;
  reasoning?: string;
  apiMode?: string;
  pwsh?: boolean;
}

interface SimSubcommandOptions {
  sessions: string;
  turns: string;
  concurrency: string;
  users: string;
  latency: string;
  steering: boolean;
  compaction: boolean;
  dream: boolean;
  db?: string;
  sessionsDir?: string;
  logFile?: string;
  logLevel?: string;
}

interface SoakSubcommandOptions {
  mode: string;
  duration: string;
  concurrency?: string;
  users?: string;
  restarts: string;
  maxTokens?: string;
  maxContextChars?: string;
  chaosRate?: string;
  flakyHookRate: string;
  latency?: string;
  turnDelay?: string;
  dreamEvery?: string;
  sampleEvery?: string;
  workDir?: string;
  logLevel?: string;
  reasoning?: string;
  apiMode?: string;
}

function parseLogLevel(raw?: string, fallback: LogLevel = 'info'): LogLevel {
  const candidate = (raw ?? process.env.AGENT_LOG_LEVEL ?? fallback).trim().toLowerCase();
  return isValidLogLevel(candidate) ? candidate : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function printPlainHelp(): void {
  console.log(
    [
      '可用指令：',
      '  /new [标题]                 创建新会话并切换过去',
      '  /sessions                   列出所有会话及待办统计',
      '  /switch <id>                切换到指定会话继续聊',
      '  /todos                      查看当前会话的专属待办',
      '  /memories [active|all|...]  查看当前用户的长期记忆列表',
      '  /dream                      手动触发记忆整理循环（memory_dream）',
      '  /compact                    对当前会话执行上下文压缩',
      '  /logs [level]               查看最近结构化运行日志',
      '  /sim [会话] [轮数] [并发]    执行离线并发模拟压测',
      '  /close [id]                 关闭会话（冻结为只读归档）',
      '  /delete <id>                删除会话并同步销毁待办',
      '  /help                       查看指令帮助',
      '  /exit                       退出程序',
    ].join('\n'),
  );
}

async function runInteractive(opts: InteractiveCliOptions, command: Command): Promise<void> {
  const isSim = Boolean(opts.sim);
  const persistEnabled = opts.persist !== false;
  const app = persistEnabled ? ensureAppDir(opts.appDir) : undefined;

  const maxSteps = parsePositiveInt(
    opts.maxSteps ?? process.env.AGENT_MAX_STEPS,
    app?.config.maxSteps ?? 8,
  );
  const dbPath =
    (opts.db ?? process.env.AGENT_MEMORY_DB)?.trim() || (app ? app.paths.memoryDb : ':memory:');
  const sessionsDir =
    (opts.sessionsDir ?? process.env.AGENT_SESSIONS_DIR)?.trim() || app?.paths.sessionsDir;
  const todosFile = app?.paths.todosFile;
  const logFile = (opts.logFile ?? process.env.AGENT_LOG_FILE)?.trim() || app?.paths.logFile;
  const logLevel = parseLogLevel(opts.logLevel, app?.config.logLevel ?? 'info');
  const projectPath =
    (opts.project ?? process.env.AGENT_PROJECT_PATH)?.trim() || app?.config.projectPath;
  const userId =
    (opts.user ?? process.env.AGENT_USER_ID)?.trim() || app?.config.userId || 'default';

  const dreamIntervalRaw = opts.dreamInterval ?? process.env.AGENT_MEMORY_DREAM_INTERVAL_MIN;
  const dreamIntervalMs =
    dreamIntervalRaw !== undefined && Number.isFinite(Number(dreamIntervalRaw))
      ? Math.max(0, Number(dreamIntervalRaw)) * 60 * 1000
      : app
        ? app.config.dreamIntervalMin * 60 * 1000
        : DEFAULT_MEMORY_DREAM_INTERVAL_MS;
  const dreamIntervalMin = Math.round(dreamIntervalMs / 60_000);

  const reasoningEffort =
    parseReasoningEffort(opts.reasoning) ??
    parseReasoningEffort(process.env.OPENAI_REASONING_EFFORT) ??
    app?.config.reasoningEffort;
  const apiMode =
    parseOpenAIApiMode(opts.apiMode) ??
    parseOpenAIApiMode(process.env.OPENAI_API_MODE) ??
    app?.config.apiMode;
  const model = process.env.OPENAI_MODEL?.trim() || app?.config.model;
  const baseURL = process.env.OPENAI_BASE_URL?.trim() || app?.config.baseURL;
  const pwsh =
    command.getOptionValueSource('pwsh') === 'cli'
      ? opts.pwsh !== false
      : (app?.config.pwsh ?? true);

  const bundle = createDefaultRuntime({
    llm: isSim
      ? new SimulationLLMClient({ latencyMs: 120 })
      : reasoningEffort || apiMode || model || baseURL
        ? new OpenAIAdapter({ reasoningEffort, apiMode, model, baseURL })
        : undefined,
    weatherProvider: isSim ? new MockWeatherProvider() : undefined,
    maxSteps,
    memoryStoreOptions: { dbPath },
    sessionsDir,
    todosFile,
    logFile,
    logLevel,
    pwsh,
    memoryDreamSchedule: dreamIntervalMs > 0 ? { intervalMs: dreamIntervalMs } : false,
  });

  const { runtime, todoStore, memoryStore, sessionStore, logger } = bundle;
  logger.info(
    'runtime',
    `启动 CLI（mode=${isSim ? 'sim' : 'live'}，appDir=${app?.paths.appDir ?? 'memory'}，db=${dbPath}，sessions=${sessionsDir ?? 'memory'}，todos=${todosFile ?? 'memory'}，log=${logFile ?? 'memory'}）`,
  );

  const restoredSessions = runtime
    .listSessions()
    .sort((a, b) => b.metadata.updatedAt.localeCompare(a.metadata.updatedAt));
  const resumable = restoredSessions.find((s) => s.metadata.status !== 'closed');
  let activeSessionId: string;
  if (resumable) {
    activeSessionId = resumable.metadata.id;
  } else {
    const initial = runtime.createSession({
      id: runtime.hasSession('win-1') ? undefined : 'win-1',
      userId,
      title: '窗口1',
      projectPath,
    });
    activeSessionId = initial.id;
  }

  const useOpenTui = Boolean(input.isTTY && output.isTTY && !opts.plain);
  if (useOpenTui) {
    try {
      const { startTui } = await import('./tui/index.js');
      await startTui({
        runtime,
        todoStore,
        memoryStore,
        sessionStore,
        logger,
        initialSessionId: activeSessionId,
        mode: isSim ? 'sim' : 'live',
        appDir: app?.paths.appDir,
        dbPath,
        sessionsDir,
        logFile,
        projectPath,
        dreamIntervalMin,
      });
    } finally {
      runtime.dispose();
      logger.close();
    }
    return;
  }

  // 非 TTY 或指定 --plain 时回退为标准行交互模式，输出结构化日志行
  logger.addSink(new ConsoleLogSink((line) => console.log(`  ${line}`)));
  const rl = readline.createInterface({ input, output });
  console.log(
    `AgentHarness Plain CLI [${isSim ? 'SIM' : 'LIVE'}] 当前会话：${activeSessionId}（配置目录：${app?.paths.appDir ?? '内存'}，记忆库：${dbPath}，会话：${sessionsDir ?? '内存'}）。输入 /help 查看指令。`,
  );

  try {
    while (true) {
      const line = (await rl.question(`\n[${activeSessionId}] 你> `)).trim();
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        printPlainHelp();
        continue;
      }

      if (line === '/sessions') {
        for (const s of runtime.listSessions()) {
          const mark = s.metadata.id === activeSessionId ? '*' : ' ';
          const todoInfo = s.resources.todo as
            | { count?: number; pendingCount?: number }
            | undefined;
          console.log(
            `${mark} ${s.metadata.id} | ${s.metadata.title} | ${s.metadata.status} | 消息:${s.messageCount} | 待办:${todoInfo?.pendingCount ?? 0}/${todoInfo?.count ?? 0} | 摘要:${s.hasCompactionSummary ? '有' : '无'}`,
          );
        }
        continue;
      }

      if (line.startsWith('/new')) {
        const title = line.slice('/new'.length).trim() || undefined;
        const created = runtime.createSession({ title, userId, projectPath });
        activeSessionId = created.id;
        console.log(`已创建并切换至：${created.id}（${created.title}）`);
        continue;
      }

      if (line.startsWith('/switch')) {
        const targetId = line.slice('/switch'.length).trim();
        if (!targetId) {
          console.log('用法：/switch <sessionId>');
          continue;
        }
        try {
          const snap = runtime.getSession(targetId);
          activeSessionId = snap.metadata.id;
          console.log(`已切换至：${snap.metadata.id}（${snap.metadata.status}）`);
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line === '/todos') {
        const todos = todoStore.list(activeSessionId);
        if (todos.length === 0) {
          console.log(`会话 ${activeSessionId} 暂无待办。`);
        } else {
          for (const item of todos) {
            console.log(`  [${item.done ? 'x' : ' '}] #${item.id} ${item.title}`);
          }
        }
        continue;
      }

      if (line.startsWith('/memories')) {
        const arg = line.slice('/memories'.length).trim();
        const status: MemoryStatus | 'all' =
          arg === 'all' || arg === 'active' || arg === 'archived' || arg === 'superseded'
            ? arg
            : 'active';
        const snap = runtime.getSession(activeSessionId);
        const items = memoryStore.list({
          userId: snap.metadata.userId,
          projectPath: snap.metadata.projectPath,
          scope: 'all',
          status,
          limit: 50,
        });
        if (items.length === 0) {
          console.log(`当前筛选（${status}）下暂无记忆。`);
        } else {
          for (const item of items) {
            console.log(
              `  ${item.id} | ${item.kind}/${item.projectPath ? 'project' : 'global'} | ${item.status} | 重要:${item.importance} | 命中:${item.accessCount} | ${item.title}`,
            );
          }
        }
        continue;
      }

      if (line.startsWith('/logs')) {
        const arg = line.slice('/logs'.length).trim();
        const entries = logger.query({
          ...(isValidLogLevel(arg) ? { level: arg } : {}),
          limit: 20,
        });
        for (const e of entries) {
          console.log(`  ${formatLogLine(e)}`);
        }
        continue;
      }

      if (line.startsWith('/sim')) {
        const parts = line
          .slice('/sim'.length)
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((v) => Number(v));
        const report = await runSimulationSuite({
          sessions: parts[0] || 6,
          turnsPerSession: parts[1] || 4,
          concurrency: parts[2] || 3,
          latencyMs: 10,
          logger,
        });
        console.log(JSON.stringify(report, null, 2));
        continue;
      }

      if (line === '/dream') {
        try {
          const snap = runtime.getSession(activeSessionId);
          const result = await runtime.dreamMemory({
            userId: snap.metadata.userId,
            projectPath: snap.metadata.projectPath,
          });
          console.log(`整理完成（${result.status}，${result.steps} 步）：${result.summary}`);
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line === '/compact') {
        try {
          const compacted = await runtime.compactSession(activeSessionId);
          console.log(
            compacted.compacted
              ? `压缩完成：已折叠 ${compacted.compactedTurnCount} 轮。`
              : '当前历史较短，无需压缩。',
          );
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line.startsWith('/close')) {
        const targetId = line.slice('/close'.length).trim() || activeSessionId;
        try {
          const closed = runtime.closeSession(targetId);
          console.log(`会话 ${closed.id} 已关闭。`);
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line.startsWith('/delete')) {
        const targetId = line.slice('/delete'.length).trim();
        if (!targetId) {
          console.log('用法：/delete <sessionId>');
          continue;
        }
        try {
          runtime.deleteSession(targetId);
          console.log(`会话 ${targetId} 已删除。`);
          if (targetId === activeSessionId) {
            const remaining = runtime.listSessions();
            activeSessionId =
              remaining[0]?.metadata.id ??
              runtime.createSession({ title: '默认窗口', userId, projectPath }).id;
          }
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      try {
        let streamedChars = 0;
        let wroteHeader = false;
        const detachStream = runtime.subscribeStream((event) => {
          if (event.sessionId !== activeSessionId) return;
          if (event.type === 'reset') {
            if (streamedChars > 0) {
              output.write('\n');
              streamedChars = 0;
              wroteHeader = false;
            }
            return;
          }
          if (event.type === 'text_delta') {
            if (!wroteHeader) {
              output.write('\nAgent> ');
              wroteHeader = true;
            }
            output.write(event.delta);
            streamedChars += event.delta.length;
          }
        });
        let result: Awaited<ReturnType<typeof runtime.chat>>;
        try {
          result = await runtime.chat(activeSessionId, line);
        } finally {
          detachStream();
        }
        if (streamedChars > 0) {
          output.write(`\n[${result.status}, ${result.steps} step]\n`);
        } else {
          console.log(`\nAgent (${result.status}, ${result.steps} step)> ${result.answer}`);
        }
      } catch (err) {
        console.log(`\n无法发送：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    runtime.dispose();
    logger.close();
    rl.close();
  }
}

async function runBatchSimulation(opts: SimSubcommandOptions): Promise<void> {
  const sessions = parsePositiveInt(opts.sessions, 8);
  const turnsPerSession = parsePositiveInt(opts.turns, 4);
  const concurrency = parsePositiveInt(opts.concurrency, 4);
  const users = parsePositiveInt(opts.users, 2);
  const latencyMs = Math.max(0, Number(opts.latency) || 0);
  const logLevel = parseLogLevel(opts.logLevel);

  console.log(
    `启动大规模离线压测：${sessions} 会话 × ${turnsPerSession} 轮（并发 ${concurrency}，用户 ${users}，模拟延迟 ${latencyMs}ms）`,
  );

  const report = await runSimulationSuite({
    sessions,
    turnsPerSession,
    concurrency,
    users,
    latencyMs,
    includeSteering: opts.steering,
    includeCompaction: opts.compaction,
    includeDream: opts.dream,
    memoryDbPath: opts.db,
    sessionsDir: opts.sessionsDir,
    logFile: opts.logFile,
    logLevel,
    onProgress: (p) => {
      if (output.isTTY) {
        const pct = Math.round((p.completedTurns / Math.max(1, p.totalTurns)) * 100);
        output.write(
          `\r  [${p.phase.padEnd(10)}] ${pct}% (${p.completedTurns}/${p.totalTurns} 轮) · 会话 ${p.completedSessions}/${p.totalSessions} · 工具 ${p.toolCallCount} · Steering ${p.steeredCount}`,
        );
      }
    },
  });

  if (output.isTTY) {
    output.write('\n');
  }

  console.log('─'.repeat(72));
  console.log(`总耗时           : ${report.durationMs} ms`);
  console.log(
    `完成轮次         : ${report.completedTurns} / ${report.totalTurns} (失败 ${report.failedTurns})`,
  );
  console.log(`平均 / P95 延迟  : ${report.avgTurnLatencyMs} ms / ${report.p95TurnLatencyMs} ms`);
  console.log(`吞吐速率         : ${report.throughputTurnsPerSec} turns/s`);
  console.log(`工具调用 / 错误  : ${report.toolCallCount} / ${report.toolErrorCount}`);
  console.log(
    `高级机制触发     : Steering ${report.steeredCount} · 压缩 ${report.compactionCount} · 记忆整理 ${report.dreamCount}`,
  );
  console.log(`活跃记忆条目     : ${report.activeMemoryCount}`);
  console.log(
    `1-to-1 一致性    : ${report.consistencyOk ? 'OK' : `FAIL (${report.consistencyIssues.join('; ')})`}`,
  );
  console.log(
    `结构化日志统计   : debug=${report.logCountsByLevel.debug} info=${report.logCountsByLevel.info} warn=${report.logCountsByLevel.warn} error=${report.logCountsByLevel.error}`,
  );
  if (report.logFilePath) {
    console.log(`日志落盘路径     : ${report.logFilePath}`);
  }
  console.log('─'.repeat(72));

  if (report.failedTurns > 0 || !report.consistencyOk) {
    process.exitCode = 1;
  }
}

function parseReasoningEffort(raw?: string): ReasoningEffort | undefined {
  const clean = raw?.trim().toLowerCase();
  return clean === 'off' ||
    clean === 'low' ||
    clean === 'medium' ||
    clean === 'high' ||
    clean === 'max'
    ? clean
    : undefined;
}

async function runSoakCommand(opts: SoakSubcommandOptions): Promise<void> {
  const mode: SoakMode = opts.mode.trim().toLowerCase() === 'live' ? 'live' : 'sim';
  const durationMs = parseDurationMs(opts.duration);
  const concurrency = opts.concurrency ? parsePositiveInt(opts.concurrency, 4) : undefined;
  const users = opts.users ? parsePositiveInt(opts.users, 3) : undefined;
  const restartCount = Math.max(0, Number(opts.restarts) || 0);
  const maxTotalTokens = opts.maxTokens ? parsePositiveInt(opts.maxTokens, 150_000) : undefined;
  const maxContextChars = opts.maxContextChars
    ? parsePositiveInt(opts.maxContextChars, 1200)
    : undefined;
  const chaosFailureRate =
    opts.chaosRate !== undefined && Number.isFinite(Number(opts.chaosRate))
      ? Math.max(0, Math.min(1, Number(opts.chaosRate)))
      : undefined;
  const flakyHookRate = Math.max(0, Math.min(1, Number(opts.flakyHookRate) || 0));
  const simLatencyMs =
    opts.latency !== undefined && Number.isFinite(Number(opts.latency))
      ? Math.max(0, Number(opts.latency))
      : undefined;
  const turnDelayMs =
    opts.turnDelay !== undefined && Number.isFinite(Number(opts.turnDelay))
      ? Math.max(0, Number(opts.turnDelay))
      : undefined;
  const dreamEveryMs = opts.dreamEvery ? parseDurationMs(opts.dreamEvery) : undefined;
  const sampleIntervalMs = opts.sampleEvery ? parseDurationMs(opts.sampleEvery) : undefined;
  const logLevel = parseLogLevel(opts.logLevel);
  const workDir =
    opts.workDir?.trim() || join(tmpdir(), `intern-harness-soak-${mode}-${Date.now()}`);

  const reasoningEffort = parseReasoningEffort(opts.reasoning);
  const apiMode = parseOpenAIApiMode(opts.apiMode);
  const customLiveLLM =
    mode === 'live' && (reasoningEffort || apiMode)
      ? new OpenAIAdapter({ reasoningEffort, apiMode, timeoutMs: 90_000, maxRetries: 2 })
      : undefined;

  const abortController = new AbortController();
  const handleSignal = (sig: string) => {
    if (!abortController.signal.aborted) {
      console.log(`\n收到 ${sig}，正在等待在途轮次收尾、执行 SQLite 检查点并输出完整压测报告...`);
      abortController.abort();
    }
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  console.log(
    `启动超长工程浸泡压测（mode=${mode}，duration=${opts.duration}，restarts=${restartCount}，workDir=${workDir}）`,
  );

  const report = await runSoakTest({
    mode,
    durationMs,
    concurrency,
    users,
    restartCount,
    maxTotalTokens,
    maxContextChars,
    chaosFailureRate,
    flakyHookRate,
    simLatencyMs,
    turnDelayMs,
    dreamEveryMs,
    sampleIntervalMs,
    workDir,
    logLevel,
    llm: customLiveLLM,
    signal: abortController.signal,
    onSample: (s) => {
      const sec = (s.elapsedMs / 1000).toFixed(1);
      console.log(
        `  [t=${sec}s | ep=${s.epoch}] turns=${s.completedTurns} fail=${s.failedTurns} sess=${s.activeSessions} steer=${s.steeredCount} comp=${s.compactionCount} dream=${s.dreamCount} tok=${s.totalTokens} heap=${s.heapUsedMB}MB rss=${s.rssMB}MB issues=${s.invariantIssuesCount}`,
      );
    },
  });

  console.log('─'.repeat(76));
  console.log(`压测模式 / 停机原因 : ${report.mode} / ${report.stoppedReason}`);
  console.log(
    `总耗时 / 重启恢复   : ${(report.durationMs / 1000).toFixed(2)} s / 完成 ${report.restartsCompleted} 次磁盘恢复`,
  );
  console.log(
    `会话生命周期轮转    : 创建 ${report.totalCreatedSessions} · 销毁 ${report.totalDeletedSessions} · 守卫拦截 ${report.lifecycleGuardsPassed} 次`,
  );
  console.log(
    `对话吞吐与自愈      : 成功 ${report.completedTurns} · 失败 ${report.failedTurns} · 故障恢复 ${report.recoveredFailures}`,
  );
  console.log(
    `长程锚点会话        : ${report.anchorTurns} 轮 · 峰值消息 ${report.anchorMaxMessagesObserved} 条 · 锚点回忆 ${report.anchorRecallPassed ? 'PASS' : 'FAIL'}`,
  );
  console.log(
    `核心机制触发        : 工具 ${report.toolCallCount} · Steering ${report.steeredCount} · Abort ${report.abortedCount} · 压缩 ${report.compactionCount} · Dream ${report.dreamCount} · Hook 隔离 ${report.hookErrorsIsolated}`,
  );
  console.log(
    `延迟分布            : avg ${report.avgTurnLatencyMs}ms · P95 ${report.p95TurnLatencyMs}ms · P99 ${report.p99TurnLatencyMs}ms`,
  );
  console.log(
    `内存水位            : 初始 ${report.initialHeapMB}MB -> 结束 ${report.finalHeapMB}MB（净增 ${report.heapGrowthMB >= 0 ? '+' : ''}${report.heapGrowthMB}MB）· 峰值 RSS ${report.peakRssMB}MB`,
  );
  console.log(
    `模型协议与 Token    : calls=${report.llmStats.totalCalls} (responses=${report.llmStats.responsesApiCalls}, chat=${report.llmStats.chatCompletionsCalls}) · tokens=${report.llmStats.totalTokens}`,
  );
  console.log(
    `隔离与不变量健康    : 跨用户泄漏 ${report.crossUserLeakCount} · 协议 ${report.protocolOk ? 'OK' : 'FAIL'} · 一致性 ${report.consistencyOk ? 'OK' : 'FAIL'}`,
  );
  if (report.invariantIssues.length > 0) {
    console.log(`不变量异常明细      : ${report.invariantIssues.join(' | ')}`);
  }
  console.log(`遥测指标落盘        : ${report.metricsFilePath}`);
  console.log(`结构化日志落盘      : ${report.logFilePath}`);
  console.log('─'.repeat(76));

  if (!report.protocolOk || !report.consistencyOk || report.crossUserLeakCount > 0) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name('intern-agent-harness')
    .description('Agent Harness CLI / OpenTUI 与离线大规模模拟压测入口')
    .version('0.1.0')
    .option('--sim', '使用离线 SimulationLLMClient 启动 TUI（无需 API Key）')
    .option('--plain', '强制使用纯文本行交互模式（非 TTY 自动启用）')
    .option('--app-dir <dir>', '应用配置与持久化数据目录（默认 ./app）')
    .option('--no-persist', '禁用默认 app/ 目录落盘，改用纯内存模式')
    .option('--db <path>', '覆盖 SQLite 记忆库路径（默认 <appDir>/memory.sqlite）')
    .option('--sessions-dir <dir>', '覆盖会话 JSONL 落盘目录（默认 <appDir>/sessions）')
    .option('--log-file <path>', '覆盖结构化 JSONL 日志文件（默认 <appDir>/logs/app.jsonl）')
    .option('--log-level <level>', '日志级别（debug / info / warn / error）')
    .option('--project <path>', '预留项目路径作用域')
    .option('--user <id>', '当前用户 ID')
    .option('--max-steps <n>', '单轮最大循环步数')
    .option('--dream-interval <minutes>', '自动记忆整理周期（分钟，0 表示关闭）')
    .option('--reasoning <level>', '思考强度档位（off / low / medium / high / max）')
    .option(
      '--api-mode <mode>',
      '协议模式（auto 优先 Responses API / responses / chat_completions）',
    )
    .option('--no-pwsh', '禁用 pwsh 命令行工具')
    .action(async (opts: InteractiveCliOptions, command: Command) => {
      await runInteractive(opts, command);
    });

  program
    .command('sim')
    .description('运行多用户多会话离线并发模拟压测并输出统计报告')
    .option('-s, --sessions <n>', '并发会话总数', '8')
    .option('-t, --turns <n>', '每个会话执行轮数', '4')
    .option('-c, --concurrency <n>', '最大并发工作协程数', '4')
    .option('-u, --users <n>', '模拟用户数', '2')
    .option('--latency <ms>', '模拟单次模型延迟（毫秒）', '10')
    .option('--no-steering', '禁用强打断 Steering 模拟')
    .option('--no-compaction', '禁用上下文压缩模拟')
    .option('--no-dream', '禁用记忆整理循环模拟')
    .option('--db <path>', '可选 SQLite 落盘路径')
    .option('--sessions-dir <dir>', '可选 JSONL 会话落盘目录')
    .option('--log-file <path>', '可选 JSONL 日志落盘文件')
    .option('--log-level <level>', '日志级别（debug / info / warn / error）', 'info')
    .action(async (opts: SimSubcommandOptions) => {
      await runBatchSimulation(opts);
    });

  program
    .command('soak')
    .description(
      '运行长时工程浸泡压测（支持数秒回归到 4h+ 真实模型长跑、重启恢复、混沌故障与遥测采样）',
    )
    .option('-m, --mode <sim|live>', '压测模式（sim 离线高速 / live 真实模型）', 'sim')
    .option('-d, --duration <spec>', '总浸泡时长（如 30s、10m、2h、4h）', '30s')
    .option('-c, --concurrency <n>', '并发协程数（含 1 个长程锚点会话）')
    .option('-u, --users <n>', '多用户隔离数量')
    .option('-r, --restarts <n>', '中途优雅关闭并从磁盘恢复重启的演练次数', '1')
    .option('--max-tokens <n>', '真实模型硬 Token 预算上限（达到后优雅熔断）')
    .option('--max-context-chars <n>', '自动滚动压缩触发字符阈值')
    .option('--chaos-rate <n>', '注入上游 503 故障概率（0..1）')
    .option('--flaky-hook-rate <n>', '混沌 Hook 异常注入概率（0..1）', '0.05')
    .option('--latency <ms>', '模拟 LLM 单次延迟毫秒（仅 sim 模式）')
    .option('--turn-delay <ms>', '每轮间节流延迟毫秒（sim 默认 0，live 默认 1500）')
    .option('--dream-every <spec>', '记忆整理周期（如 10m、30m）')
    .option('--sample-every <spec>', '内存与不变量遥测采样周期（如 5s、30s）')
    .option('--work-dir <dir>', '落盘工作目录（存放 sqlite、sessions、日志与指标）')
    .option('--log-level <level>', '日志级别（debug / info / warn / error）', 'info')
    .option('--reasoning <level>', '真实模型思考强度（off / low / medium / high / max）')
    .option('--api-mode <mode>', '真实模型协议模式（auto / responses / chat_completions）')
    .action(async (opts: SoakSubcommandOptions) => {
      await runSoakCommand(opts);
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error('启动失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
