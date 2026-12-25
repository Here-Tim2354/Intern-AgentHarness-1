import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { OpenAIAdapter } from '../llm/client.js';
import { StructuredLogger } from '../logging/logger.js';
import { JsonlFileLogSink } from '../logging/sinks.js';
import { SqliteMemoryStore } from '../memory/sqlite-store.js';
import { createDefaultRuntime } from '../runtime/defaults.js';
import { MockWeatherProvider } from '../tools/weather.js';
import type { LLMClient, LogLevel } from '../types/index.js';
import {
  ChaosLLMClient,
  type ChaosLLMStats,
  createFlakyChaosHook,
  TokenBudgetExceededError,
} from './chaos.js';
import { verifyRuntimeHealth } from './invariants.js';
import { SimulationLLMClient } from './sim-llm.js';

export type SoakMode = 'sim' | 'live';

export interface SoakTelemetrySample {
  timestamp: string;
  elapsedMs: number;
  epoch: number;
  rssMB: number;
  heapUsedMB: number;
  activeSessions: number;
  totalCreatedSessions: number;
  totalDeletedSessions: number;
  completedTurns: number;
  failedTurns: number;
  steeredCount: number;
  abortedCount: number;
  compactionCount: number;
  dreamCount: number;
  restartsCompleted: number;
  totalTokens: number;
  sqliteBytes: number;
  jsonlFileCount: number;
  invariantIssuesCount: number;
}

export interface SoakTestOptions {
  /** 'sim' 离线高速压测 | 'live' 真实模型压测（默认走 Responses API） */
  mode: SoakMode;
  /** 总浸泡时长（毫秒），支持数秒验证到数小时长跑（如 4 * 3600 * 1000） */
  durationMs: number;
  /** 并发工作协程数（含 1 个长程锚点会话协程 + N-1 个生命周期轮转协程） */
  concurrency?: number;
  /** 隔离用户数量，默认 3（live 默认 2） */
  users?: number;
  /** 落盘工作目录，写入 memory.sqlite、sessions/、soak.jsonl 与 soak-metrics.jsonl */
  workDir: string;
  /** 自动压缩触发字符阈值，用于长程会话反复检验滚动压缩写回 */
  maxContextChars?: number;
  /** 真实模型硬 Token 预算上限，达到后优雅停机并输出完整报告 */
  maxTotalTokens?: number;
  /** 模拟 LLM 延迟（毫秒，仅 sim 模式），默认 12 */
  simLatencyMs?: number;
  /** 每轮结束后的节流间隔（毫秒）：sim 默认 0，live 默认 1500（避免长跑打满限流或过快耗尽预算） */
  turnDelayMs?: number;
  /** 注入上游 503 故障概率（0..1），sim 默认 0.06，live 默认 0 */
  chaosFailureRate?: number;
  /** 混沌 Hook 异常概率（0..1），默认 0.05 */
  flakyHookRate?: number;
  /** 浸泡期间执行的完整「优雅关闭 -> 磁盘恢复重启」演练次数，默认 1 */
  restartCount?: number;
  /** 周期性记忆整理间隔（毫秒） */
  dreamEveryMs?: number;
  /** 周期性遥测采样间隔（毫秒） */
  sampleIntervalMs?: number;
  logLevel?: LogLevel;
  /** 可选外部传入自定义 LLM */
  llm?: LLMClient;
  /** 外部停止信号（如 SIGINT / Ctrl+C） */
  signal?: AbortSignal;
  onSample?: (sample: SoakTelemetrySample) => void;
}

export interface SoakTestReport {
  mode: SoakMode;
  durationMs: number;
  stoppedReason: 'duration_reached' | 'token_budget_reached' | 'aborted';
  restartsCompleted: number;
  totalCreatedSessions: number;
  totalDeletedSessions: number;
  anchorTurns: number;
  anchorMaxMessagesObserved: number;
  anchorRecallPassed: boolean;
  completedTurns: number;
  failedTurns: number;
  recoveredFailures: number;
  lifecycleGuardsPassed: number;
  steeredCount: number;
  abortedCount: number;
  toolCallCount: number;
  compactionCount: number;
  dreamCount: number;
  hookErrorsIsolated: number;
  crossUserLeakCount: number;
  protocolOk: boolean;
  consistencyOk: boolean;
  invariantIssues: string[];
  initialHeapMB: number;
  finalHeapMB: number;
  peakRssMB: number;
  heapGrowthMB: number;
  avgTurnLatencyMs: number;
  p95TurnLatencyMs: number;
  p99TurnLatencyMs: number;
  llmStats: ChaosLLMStats;
  samplesCount: number;
  metricsFilePath: string;
  logFilePath: string;
}

/** 解析人类可读时长字符串（如 '30s'、'5m'、'4h'、'1500ms'）为毫秒 */
export function parseDurationMs(spec: string | number): number {
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec) || spec <= 0) {
      throw new Error(`非法时长数值: ${spec}`);
    }
    return Math.floor(spec);
  }
  const clean = spec.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(clean);
  if (!match) {
    throw new Error(`非法时长格式 "${spec}"，请使用如 30s、5m、2h、4h`);
  }
  const num = Number(match[1]);
  const unit = match[2] ?? 's';
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  const total = Math.floor(num * mult);
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error(`非法时长值: "${spec}"`);
  }
  return total;
}

function mb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

function getFileSizeSafe(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

function countJsonlFiles(dir: string): number {
  try {
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length : 0;
  } catch {
    return 0;
  }
}

function sleepUntilOrAbort(ms: number, deadlineMs: number, signal?: AbortSignal): Promise<void> {
  const waitMs = Math.min(ms, Math.max(0, deadlineMs - Date.now()));
  if (waitMs <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const CHURN_PROMPTS_SIM = [
  '帮我查广州天气，下雨就记一条带伞待办',
  '帮我算一下 (45 + 15) * 4 - 30',
  '记住我的工作偏好：优先用 TypeScript 和 pnpm 管理仓库',
  '提醒我周五 18 点前提交周报并查看待办列表',
  '我以前记住的工作偏好是什么？顺便查下历史会话',
];

const CHURN_PROMPTS_LIVE = [
  '请调用 calculator 工具计算 (27 * 13) + 49，只用一句话告诉我结果。',
  '请调用 todo 工具新增一条待办「检查压测日志」，完成后简短回复。',
  '请调用 todo 工具查看当前待办列表并简短回复。',
];

/**
 * 超长工程浸泡压测引擎（支持数秒回归到 4+ 小时真实模型长跑）：
 * - 轨道 A：长程锚点会话持续对话 + 反复自动滚动压缩写回 + 锚点回忆核验
 * - 轨道 B：高并发多会话生命周期风暴（创建、运行中重入/关闭/删除拦截、Steering、Follow-up、Abort、只读冻结、删档回收）
 * - 轨道 C：多用户多项目记忆隔离、周期 Dream 整理与 SQLite WAL 检查点
 * - 轨道 D：周期性内存/磁盘/不变量遥测采样 + 中途完整重启恢复演练
 */
export async function runSoakTest(options: SoakTestOptions): Promise<SoakTestReport> {
  const mode = options.mode;
  const totalDurationMs = Math.max(500, options.durationMs);
  const concurrency = Math.max(2, options.concurrency ?? (mode === 'live' ? 2 : 4));
  const userCount = Math.max(2, options.users ?? (mode === 'live' ? 2 : 3));
  const restartCount = Math.max(0, options.restartCount ?? 1);
  const epochs = restartCount + 1;
  const maxContextChars = options.maxContextChars ?? (mode === 'live' ? 2200 : 1400);
  const chaosFailureRate = options.chaosFailureRate ?? (mode === 'live' ? 0 : 0.06);
  const flakyHookRate = options.flakyHookRate ?? 0.05;
  const simLatencyMs = Math.max(0, options.simLatencyMs ?? 12);
  const turnDelayMs = Math.max(0, options.turnDelayMs ?? (mode === 'live' ? 1500 : 0));
  const dreamEveryMs =
    options.dreamEveryMs ?? Math.max(1500, Math.min(30 * 60_000, Math.floor(totalDurationMs / 3)));
  const sampleIntervalMs =
    options.sampleIntervalMs ?? Math.max(400, Math.min(15_000, Math.floor(totalDurationMs / 5)));

  mkdirSync(options.workDir, { recursive: true });
  const dbPath = join(options.workDir, 'memory.sqlite');
  const sessionsDir = join(options.workDir, 'sessions');
  const logFilePath = join(options.workDir, 'soak.jsonl');
  const metricsFilePath = join(options.workDir, 'soak-metrics.jsonl');

  const baseInnerLLM: LLMClient =
    options.llm ??
    (mode === 'live'
      ? new OpenAIAdapter({ timeoutMs: 90_000, maxRetries: 2 })
      : new SimulationLLMClient({ latencyMs: simLatencyMs }));

  const chaosLLM = new ChaosLLMClient({
    inner: baseInnerLLM,
    failureRate: chaosFailureRate,
    slowSpikeRate: mode === 'sim' ? 0.05 : 0,
    slowSpikeMs: 40,
    maxTotalTokens: options.maxTotalTokens ?? (mode === 'live' ? 150_000 : undefined),
    seed: 20261225,
  });

  const logger = new StructuredLogger({
    minLevel: options.logLevel ?? 'info',
    maxMemoryEntries: 2000,
  });
  logger.addSink(new JsonlFileLogSink(logFilePath, 'soak-jsonl'));

  const startedAt = Date.now();
  const hardDeadline = startedAt + totalDurationMs;
  const initialHeapMB = mb(process.memoryUsage().heapUsed);
  let peakRssMB = mb(process.memoryUsage().rss);

  let stoppedReason: SoakTestReport['stoppedReason'] = 'duration_reached';
  let restartsCompleted = 0;
  let totalCreatedSessions = 0;
  let totalDeletedSessions = 0;
  let anchorTurns = 0;
  let anchorMaxMessagesObserved = 0;
  let anchorRecallPassed = false;
  let completedTurns = 0;
  let failedTurns = 0;
  let recoveredFailures = 0;
  let lifecycleGuardsPassed = 0;
  let steeredCount = 0;
  let abortedCount = 0;
  let toolCallCount = 0;
  let compactionCount = 0;
  let dreamCount = 0;
  let hookErrorsIsolated = 0;
  let crossUserLeakCount = 0;
  let samplesCount = 0;
  let churnSeq = 0;
  let lastDreamAt = startedAt;

  const invariantIssues: string[] = [];
  const turnLatencies: number[] = [];
  const ANCHOR_ID = 'soak-anchor-1';
  const ANCHOR_USER = 'soak-user-1';
  const ANCHOR_PROJECT = '/soak/main';

  const shouldStop = (): boolean => {
    if (options.signal?.aborted) {
      stoppedReason = 'aborted';
      return true;
    }
    if (chaosLLM.isBudgetExhausted()) {
      stoppedReason = 'token_budget_reached';
      return true;
    }
    if (Date.now() >= hardDeadline) {
      stoppedReason = 'duration_reached';
      return true;
    }
    return false;
  };

  logger.info(
    'soak',
    `启动长时浸泡压测（mode=${mode}，duration=${totalDurationMs}ms，concurrency=${concurrency}，restarts=${restartCount}）`,
  );

  let finalProtocolOk = true;
  let finalConsistencyOk = true;

  try {
    for (let epoch = 0; epoch < epochs; epoch += 1) {
      if (shouldStop()) {
        break;
      }

      const epochDeadline =
        epoch === epochs - 1
          ? hardDeadline
          : Math.min(
              hardDeadline,
              startedAt + Math.floor(((epoch + 1) * totalDurationMs) / epochs),
            );

      const memoryStore = new SqliteMemoryStore({
        dbPath,
        maxActivePerScope: 40,
      });

      const bundle = createDefaultRuntime({
        llm: chaosLLM,
        weatherProvider: new MockWeatherProvider(),
        memoryStore,
        sessionsDir,
        logger,
        maxSteps: 6,
        autoCompaction: {
          maxContextChars,
          keepRecentTurns: 1,
          llm: chaosLLM,
          timeoutMs: mode === 'live' ? 90_000 : 10_000,
        },
        extraHooks:
          flakyHookRate > 0
            ? [
                createFlakyChaosHook({
                  errorRate: flakyHookRate,
                  seed: 1000 + epoch,
                }),
              ]
            : undefined,
      });
      const { runtime, todoStore } = bundle;

      const detachMetrics = runtime.subscribeTrace((event) => {
        if (event.type === 'tool_call') toolCallCount += 1;
        else if (event.type === 'steered') steeredCount += 1;
        else if (event.type === 'compaction_end') compactionCount += 1;
        else if (event.type === 'memory_dream_end') dreamCount += 1;
        else if (event.type === 'hook_error') hookErrorsIsolated += 1;
      });

      const recordSample = () => {
        const mem = process.memoryUsage();
        const rss = mb(mem.rss);
        const heap = mb(mem.heapUsed);
        if (rss > peakRssMB) peakRssMB = rss;

        const health = verifyRuntimeHealth(runtime);
        if (!health.ok) {
          for (const issue of health.issues) {
            if (!invariantIssues.includes(issue)) {
              invariantIssues.push(issue);
            }
          }
        }

        const sample: SoakTelemetrySample = {
          timestamp: new Date().toISOString(),
          elapsedMs: Date.now() - startedAt,
          epoch,
          rssMB: rss,
          heapUsedMB: heap,
          activeSessions: runtime.listSessions().length,
          totalCreatedSessions,
          totalDeletedSessions,
          completedTurns,
          failedTurns,
          steeredCount,
          abortedCount,
          compactionCount,
          dreamCount,
          restartsCompleted,
          totalTokens: chaosLLM.getStats().totalTokens,
          sqliteBytes: getFileSizeSafe(dbPath),
          jsonlFileCount: countJsonlFiles(sessionsDir),
          invariantIssuesCount: invariantIssues.length,
        };
        samplesCount += 1;
        appendFileSync(metricsFilePath, `${JSON.stringify(sample)}\n`, 'utf8');
        options.onSample?.(sample);
      };

      try {
        // 首次启动创建锚点长程会话 + 各用户隔离私有记忆；重启后验证锚点自动恢复
        if (epoch === 0) {
          runtime.createSession({
            id: ANCHOR_ID,
            userId: ANCHOR_USER,
            projectPath: ANCHOR_PROJECT,
            title: '长程锚点会话',
          });
          totalCreatedSessions += 1;

          for (let u = 1; u <= userCount; u += 1) {
            memoryStore.save({
              userId: `soak-user-${u}`,
              projectPath: ANCHOR_PROJECT,
              kind: 'semantic',
              title: `用户${u}私有密钥标签`,
              content: `PRIVATE_MARKER_USER_${u} 仅属于 soak-user-${u}`,
              tags: ['隔离校验', `user${u}`],
              importance: 5,
              pinned: true,
            });
          }

          for (let attempt = 0; attempt < 3; attempt += 1) {
            const seedRes = await runtime.chat(
              ANCHOR_ID,
              mode === 'live'
                ? '请记住这两个核心锚点：项目总预算固定为 9800 元，主控端口固定为 7654。不要调用工具，直接简短复述这两个数字确认。'
                : '记住核心锚点：项目总预算 9800 元，主控端口 7654。',
            );
            if (seedRes.status === 'completed') {
              anchorTurns += 1;
              completedTurns += 1;
              break;
            }
            if (chaosLLM.isBudgetExhausted()) {
              stoppedReason = 'token_budget_reached';
              break;
            }
          }
        } else {
          // 重启后验证：锚点会话与 1-to-1 资源必须完整恢复
          if (!runtime.hasSession(ANCHOR_ID)) {
            invariantIssues.push(`第 ${epoch} 次重启后丢失锚点会话 ${ANCHOR_ID}`);
          }
          const postRestartHealth = verifyRuntimeHealth(runtime, {
            sessionsDir,
            expectNoRunning: true,
          });
          if (!postRestartHealth.ok) {
            invariantIssues.push(...postRestartHealth.issues.map((s) => `[重启后校验] ${s}`));
          }
          restartsCompleted += 1;
          logger.info(
            'soak',
            `完成第 ${restartsCompleted} 次重启恢复演练（恢复会话 ${runtime.listSessions().length} 个，健康=${postRestartHealth.ok}）`,
          );
        }

        const sampler = setInterval(recordSample, sampleIntervalMs);
        sampler.unref();

        const epochDone = () => shouldStop() || Date.now() >= epochDeadline;

        // 轨道 A：长程锚点会话持续推进，反复触发自动压缩写回并观察消息数收敛
        const anchorWorker = async (): Promise<void> => {
          let round = 0;
          while (!epochDone()) {
            round += 1;
            const t0 = Date.now();
            const prompt =
              mode === 'live'
                ? `第 ${anchorTurns + 1} 轮长程状态记录：已完成模块 M${round} 的接口联调，延迟稳定在 ${20 + (round % 15)}ms，请勿调用工具，用一句话确认并附带一句简短进展总结。`
                : `第 ${anchorTurns + 1} 轮长程状态记录：已完成模块 M${round} 的联调测试与指标采集，一切正常。帮我算一下 (${round} + 10) * 2`;
            try {
              const res = await runtime.chat(ANCHOR_ID, prompt);
              const msgCount = runtime.getMessages(ANCHOR_ID).length;
              if (msgCount > anchorMaxMessagesObserved) {
                anchorMaxMessagesObserved = msgCount;
              }
              if (res.status === 'completed') {
                anchorTurns += 1;
                completedTurns += 1;
              } else if (res.status === 'error') {
                if (chaosLLM.isBudgetExhausted()) {
                  stoppedReason = 'token_budget_reached';
                  break;
                }
                failedTurns += 1;
                // 验证报错回滚后下一轮可直接恢复
                if (!epochDone()) {
                  const retry = await runtime.chat(
                    ANCHOR_ID,
                    '确认上一轮故障回滚后上下文仍正常，直接简短回复。',
                  );
                  if (retry.status === 'completed') {
                    recoveredFailures += 1;
                    anchorTurns += 1;
                    completedTurns += 1;
                  } else if (chaosLLM.isBudgetExhausted()) {
                    stoppedReason = 'token_budget_reached';
                    break;
                  }
                }
              }
            } catch (err) {
              if (err instanceof TokenBudgetExceededError) {
                stoppedReason = 'token_budget_reached';
                break;
              }
              failedTurns += 1;
            }
            turnLatencies.push(Date.now() - t0);

            // 周期触发 Dream 整理与 SQLite WAL 检查点
            if (Date.now() - lastDreamAt >= dreamEveryMs && !epochDone()) {
              lastDreamAt = Date.now();
              try {
                await runtime.dreamAllDirtyMemories({
                  maxSteps: 4,
                  timeoutMs: mode === 'live' ? 60_000 : 10_000,
                });
                memoryStore.checkpoint();
              } catch (err) {
                if (err instanceof TokenBudgetExceededError) {
                  stoppedReason = 'token_budget_reached';
                  break;
                }
              }
            }

            if (turnDelayMs > 0 && !epochDone()) {
              await sleepUntilOrAbort(turnDelayMs, epochDeadline, options.signal);
            }
          }
        };

        // 轨道 B & C：高并发多会话生命周期风暴 + 边界轰炸 + 多用户记忆隔离核查
        const churnWorker = async (workerIdx: number): Promise<void> => {
          const prompts = mode === 'live' ? CHURN_PROMPTS_LIVE : CHURN_PROMPTS_SIM;
          while (!epochDone()) {
            churnSeq += 1;
            const seq = churnSeq;
            const userIdx = (seq % userCount) + 1;
            const userId = `soak-user-${userIdx}`;
            const otherUserIdx = (userIdx % userCount) + 1;
            const projectPath = `/soak/proj-${(seq % 2) + 1}`;
            const sessionId = `churn-e${epoch}-w${workerIdx}-${seq}`;

            runtime.createSession({
              id: sessionId,
              userId,
              projectPath,
              title: `轮转会话 #${seq}`,
            });
            totalCreatedSessions += 1;

            // 跨用户记忆隔离断言：绝不能检索到其他用户的私有标记
            const crossHits = memoryStore.search({
              userId,
              projectPath: ANCHOR_PROJECT,
              scope: 'all',
              query: `PRIVATE_MARKER_USER_${otherUserIdx}`,
              touchAccess: false,
            });
            if (crossHits.some((h) => h.entry.userId !== userId)) {
              crossUserLeakCount += 1;
              invariantIssues.push(`严重越权：用户 ${userId} 检索到了其他用户记忆`);
            }

            const t0 = Date.now();
            try {
              const prompt = prompts[seq % prompts.length]!;
              const submitted = runtime.submit(sessionId, prompt, 'queue');

              // 生命周期边界安全性轰炸：会话处于 running 时，并发重入/关闭/删除/压缩必须全部拒绝
              if (runtime.getSession(sessionId).metadata.status === 'running') {
                try {
                  await runtime.chat(sessionId, '非法重入');
                  invariantIssues.push(
                    `生命周期漏洞：会话 ${sessionId} 运行中允许了 chat 并发重入`,
                  );
                } catch {
                  lifecycleGuardsPassed += 1;
                }
                try {
                  runtime.closeSession(sessionId);
                  invariantIssues.push(`生命周期漏洞：会话 ${sessionId} 运行中允许了 closeSession`);
                } catch {
                  lifecycleGuardsPassed += 1;
                }
                try {
                  runtime.deleteSession(sessionId);
                  invariantIssues.push(
                    `生命周期漏洞：会话 ${sessionId} 运行中允许了 deleteSession`,
                  );
                } catch {
                  lifecycleGuardsPassed += 1;
                }
                try {
                  await runtime.compactSession(sessionId);
                  invariantIssues.push(
                    `生命周期漏洞：会话 ${sessionId} 运行中允许了 compactSession`,
                  );
                } catch {
                  lifecycleGuardsPassed += 1;
                }
              }

              // 按模式轮换注入 Steering / Follow-up / Abort（短延迟以覆盖在途 LLM 抢占）
              const actionKind = seq % 4;
              if (actionKind === 1) {
                await new Promise<void>((r) => setTimeout(r, mode === 'live' ? 160 : 4));
                if (runtime.getSession(sessionId).metadata.status === 'running') {
                  runtime.steer(
                    sessionId,
                    mode === 'live'
                      ? '停下原任务，直接回答 8 乘以 7 等于几，只输出数字。'
                      : '停下，直接算 8 * 7',
                  );
                }
              } else if (actionKind === 2) {
                if (runtime.getSession(sessionId).metadata.status === 'running') {
                  runtime.enqueue(
                    sessionId,
                    mode === 'live'
                      ? '上一条结束后用 5 个字以内回复「排队完成」。'
                      : '排队追加：帮我算 3 + 5',
                  );
                }
              } else if (actionKind === 3 && mode === 'sim') {
                await new Promise<void>((r) => setTimeout(r, 3));
                if (runtime.abortSession(sessionId)) {
                  abortedCount += 1;
                }
              }

              const res = await submitted.runPromise!;
              if (res.status === 'completed') {
                completedTurns += 1;
              } else if (chaosLLM.isBudgetExhausted()) {
                stoppedReason = 'token_budget_reached';
              } else if (res.status === 'aborted') {
                // 取消后验证可干净恢复继续对话
                if (!epochDone()) {
                  const afterAbort = await runtime.chat(sessionId, '取消后恢复：帮我算 2 + 2');
                  if (afterAbort.status === 'completed') {
                    completedTurns += 1;
                    recoveredFailures += 1;
                  }
                }
              } else if (res.status === 'error') {
                failedTurns += 1;
                if (!epochDone()) {
                  const retry = await runtime.chat(sessionId, '重试：帮我算 1 + 1');
                  if (retry.status === 'completed') {
                    recoveredFailures += 1;
                    completedTurns += 1;
                  }
                }
              }

              // 随机写入一条情景记忆给后续 Dream 整理提供素材
              if (seq % 3 === 0 && !chaosLLM.isBudgetExhausted()) {
                memoryStore.save({
                  userId,
                  projectPath,
                  sourceSessionId: sessionId,
                  kind: 'episodic',
                  title: `轮转事件 ${seq % 2}`,
                  content: `会话 ${sessionId} 完成一次压测记录，编号 ${seq % 2}。`,
                  tags: ['soak'],
                  importance: 2,
                });
              }

              // 完整收尾：关闭冻结校验只读 -> 删除回收校验无孤儿
              runtime.closeSession(sessionId);
              try {
                await runtime.chat(sessionId, '已关闭写入');
                invariantIssues.push(`生命周期漏洞：已关闭会话 ${sessionId} 仍允许继续 chat`);
              } catch {
                lifecycleGuardsPassed += 1;
              }
              try {
                todoStore.add(sessionId, '只读待办写入');
                invariantIssues.push(
                  `生命周期漏洞：已关闭会话 ${sessionId} 的 TodoStore 仍允许写入`,
                );
              } catch {
                lifecycleGuardsPassed += 1;
              }

              runtime.deleteSession(sessionId);
              totalDeletedSessions += 1;

              if (chaosLLM.isBudgetExhausted()) {
                stoppedReason = 'token_budget_reached';
                break;
              }
            } catch (err) {
              if (err instanceof TokenBudgetExceededError) {
                stoppedReason = 'token_budget_reached';
                // 尝试安全清理本次临时会话
                try {
                  if (
                    runtime.hasSession(sessionId) &&
                    runtime.getSession(sessionId).metadata.status !== 'running'
                  ) {
                    runtime.deleteSession(sessionId);
                    totalDeletedSessions += 1;
                  }
                } catch {
                  // ignore cleanup
                }
                break;
              }
              failedTurns += 1;
              try {
                if (
                  runtime.hasSession(sessionId) &&
                  runtime.getSession(sessionId).metadata.status !== 'running'
                ) {
                  runtime.deleteSession(sessionId);
                  totalDeletedSessions += 1;
                }
              } catch {
                // ignore cleanup
              }
            }
            turnLatencies.push(Date.now() - t0);
            if (turnDelayMs > 0 && !epochDone()) {
              await sleepUntilOrAbort(turnDelayMs, epochDeadline, options.signal);
            }
          }
        };

        try {
          await Promise.all([
            anchorWorker(),
            ...Array.from({ length: concurrency - 1 }, (_, i) => churnWorker(i + 1)),
          ]);
        } finally {
          clearInterval(sampler);
        }

        // 在最后一个 epoch 结束前做一次最终锚点回忆核验 + 最终健康全检
        if (epoch === epochs - 1 && !chaosLLM.isBudgetExhausted() && !options.signal?.aborted) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              const recallRes = await runtime.chat(
                ANCHOR_ID,
                mode === 'live'
                  ? '请回忆我们最早定的项目总预算和主控端口分别是多少？直接输出这两个数字，不要调用工具。'
                  : '我以前记住的核心锚点预算和端口是什么？',
              );
              if (recallRes.status === 'completed') {
                completedTurns += 1;
                const serializedContext = JSON.stringify(runtime.getMessages(ANCHOR_ID));
                anchorRecallPassed =
                  mode === 'live'
                    ? recallRes.answer.includes('9800') && recallRes.answer.includes('7654')
                    : (recallRes.answer.includes('9800') && recallRes.answer.includes('7654')) ||
                      (serializedContext.includes('9800') && serializedContext.includes('7654'));
                break;
              }
              if (chaosLLM.isBudgetExhausted()) {
                break;
              }
            } catch {
              break;
            }
          }
        }

        const endHealth = verifyRuntimeHealth(runtime, {
          sessionsDir,
          expectNoRunning: true,
        });
        if (!endHealth.ok) {
          invariantIssues.push(...endHealth.issues);
        }
        finalConsistencyOk = finalConsistencyOk && runtime.verifyConsistency().ok;
        finalProtocolOk = finalProtocolOk && endHealth.ok;

        recordSample();
      } finally {
        detachMetrics();
        runtime.dispose();
      }
    }

    const finalHeapMB = mb(process.memoryUsage().heapUsed);
    const durationMs = Math.max(1, Date.now() - startedAt);
    const avgTurnLatencyMs =
      turnLatencies.length > 0
        ? Math.round(turnLatencies.reduce((a, b) => a + b, 0) / turnLatencies.length)
        : 0;

    const report: SoakTestReport = {
      mode,
      durationMs,
      stoppedReason,
      restartsCompleted,
      totalCreatedSessions,
      totalDeletedSessions,
      anchorTurns,
      anchorMaxMessagesObserved,
      anchorRecallPassed,
      completedTurns,
      failedTurns,
      recoveredFailures,
      lifecycleGuardsPassed,
      steeredCount,
      abortedCount,
      toolCallCount,
      compactionCount,
      dreamCount,
      hookErrorsIsolated,
      crossUserLeakCount,
      protocolOk: finalProtocolOk && invariantIssues.length === 0,
      consistencyOk: finalConsistencyOk,
      invariantIssues,
      initialHeapMB,
      finalHeapMB,
      peakRssMB,
      heapGrowthMB: Number((finalHeapMB - initialHeapMB).toFixed(2)),
      avgTurnLatencyMs,
      p95TurnLatencyMs: percentile(turnLatencies, 0.95),
      p99TurnLatencyMs: percentile(turnLatencies, 0.99),
      llmStats: chaosLLM.getStats(),
      samplesCount,
      metricsFilePath,
      logFilePath,
    };

    logger.info(
      'soak',
      `长时浸泡压测结束（reason=${stoppedReason}，completed=${completedTurns}，restarts=${restartsCompleted}，guards=${lifecycleGuardsPassed}，issues=${invariantIssues.length}）`,
      { durationMs },
    );

    return report;
  } finally {
    logger.close();
  }
}
