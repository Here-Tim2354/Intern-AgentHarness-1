import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ChaosLLMClient,
  createAutoCompactionHook,
  createDefaultRuntime,
  createFlakyChaosHook,
  MockWeatherProvider,
  parseDurationMs,
  runSoakTest,
  SimulationLLMClient,
  verifyMessageProtocol,
  verifyRuntimeHealth,
} from '../src/index.js';

describe('大规模压力测试：系统健壮性、生命周期安全性与长时浸泡', () => {
  it('1. 生命周期并发安全性轰炸：32 并发会话、运行中禁重入/关/删/压缩、冻结只读与零孤儿回收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-stress-life-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    const { runtime, todoStore, memoryStore, logger } = createDefaultRuntime({
      llm: new SimulationLLMClient({ latencyMs: 8 }),
      weatherProvider: new MockWeatherProvider(),
      sessionsDir,
      memoryStoreOptions: { dbPath },
      maxSteps: 6,
    });

    let lifecycleGuardsPassed = 0;
    let crossUserLeakCount = 0;
    let traceSubCount = 0;

    try {
      // 为 4 个用户写入私有隔离标记
      for (let u = 1; u <= 4; u += 1) {
        memoryStore.save({
          userId: `u-${u}`,
          projectPath: '/stress/shared-proj',
          kind: 'semantic',
          title: `私有凭证-${u}`,
          content: `SECRET_TOKEN_USER_${u}`,
          importance: 5,
        });
      }

      const sessionTotal = 32;
      const tasks = Array.from({ length: sessionTotal }, async (_, i) => {
        const userIdx = (i % 4) + 1;
        const otherIdx = (userIdx % 4) + 1;
        const userId = `u-${userIdx}`;
        const sid = `bomb-${i + 1}`;

        const unsub = runtime.subscribeTrace(() => {
          traceSubCount += 1;
        });

        try {
          runtime.createSession({
            id: sid,
            userId,
            projectPath: '/stress/shared-proj',
            title: `并发轰炸 #${i + 1}`,
          });

          // 重复创建同 ID 必须被拒绝
          expect(() => runtime.createSession({ id: sid, userId })).toThrow();
          lifecycleGuardsPassed += 1;

          // 跨用户记忆检索不得泄漏
          const leakHits = memoryStore.search({
            userId,
            projectPath: '/stress/shared-proj',
            scope: 'all',
            query: `SECRET_TOKEN_USER_${otherIdx}`,
            touchAccess: false,
          });
          if (leakHits.some((h) => h.entry.userId !== userId)) {
            crossUserLeakCount += 1;
          }

          const first = runtime.submit(sid, `帮我查广州天气并计算 (${i + 2} * 3) + 1`, 'queue');
          expect(first.disposition).toBe('started');
          expect(runtime.getSession(sid).metadata.status).toBe('running');

          // 运行态四大非法操作必须全部阻断
          await expect(runtime.chat(sid, '非法并发重入')).rejects.toThrow(/禁止同会话并发重入/);
          lifecycleGuardsPassed += 1;
          expect(() => runtime.closeSession(sid)).toThrow(/无法关闭/);
          lifecycleGuardsPassed += 1;
          expect(() => runtime.deleteSession(sid)).toThrow(/无法删除/);
          lifecycleGuardsPassed += 1;
          await expect(runtime.compactSession(sid)).rejects.toThrow(/无法压缩/);
          lifecycleGuardsPassed += 1;

          // 混合触发 Steering / Follow-up / Abort
          if (i % 3 === 0) {
            await new Promise<void>((r) => setTimeout(r, 2));
            runtime.steer(sid, '停下，直接算 9 * 9');
          } else if (i % 3 === 1) {
            runtime.enqueue(sid, '追加排队：提醒我交周报');
          } else {
            await new Promise<void>((r) => setTimeout(r, 2));
            runtime.abortSession(sid);
          }

          const res = await first.runPromise!;
          if (res.status === 'aborted') {
            const recovered = await runtime.chat(sid, '取消后恢复：帮我算 4 + 6');
            expect(recovered.status).toBe('completed');
            expect(recovered.answer).toContain('10');
          } else {
            expect(res.status).toBe('completed');
          }

          expect(verifyMessageProtocol(sid, runtime.getMessages(sid))).toEqual([]);

          // 关闭冻结后校验只读边界
          runtime.closeSession(sid);
          await expect(runtime.chat(sid, '已关闭写入')).rejects.toThrow(/已关闭/);
          lifecycleGuardsPassed += 1;
          expect(() => runtime.submit(sid, '已关闭投递', 'steer')).toThrow(/已关闭/);
          lifecycleGuardsPassed += 1;
          await expect(runtime.compactSession(sid)).rejects.toThrow(/已关闭/);
          lifecycleGuardsPassed += 1;
          expect(() => todoStore.add(sid, '已关闭待办')).toThrow();
          lifecycleGuardsPassed += 1;

          // 删除会话并校验资源与磁盘同步清理
          runtime.deleteSession(sid);
          expect(runtime.hasSession(sid)).toBe(false);
          expect(todoStore.hasSession(sid)).toBe(false);
          expect(existsSync(join(sessionsDir, `${sid}.jsonl`))).toBe(false);
        } finally {
          unsub();
        }
      });

      await Promise.all(tasks);

      expect(traceSubCount).toBeGreaterThan(0);
      expect(crossUserLeakCount).toBe(0);
      expect(lifecycleGuardsPassed).toBeGreaterThanOrEqual(sessionTotal * 9);
      expect(runtime.listSessions()).toHaveLength(0);

      const health = verifyRuntimeHealth(runtime, {
        sessionsDir,
        expectNoRunning: true,
      });
      expect(health).toEqual({ ok: true, checkedSessions: 0, issues: [] });
    } finally {
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. 超长对话自动滚动压缩写回、防压缩抖动、磁盘重启恢复与摘要缓存 LRU 上限', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-stress-comp-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');
    const simLLM = new SimulationLLMClient({ latencyMs: 1 });

    let compactionTriggers = 0;
    let maxObservedMessages = 0;

    try {
      const b1 = createDefaultRuntime({
        llm: simLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        memoryIndexHook: false,
        autoCompaction: {
          maxContextChars: 1600,
          keepRecentTurns: 1,
          llm: simLLM,
          maxCachedSessions: 16,
          onCompacted: () => {
            compactionTriggers += 1;
          },
        },
      });

      try {
        b1.runtime.createSession({ id: 'long-chat', userId: 'u-long', title: '24轮长程会话' });

        for (let turn = 1; turn <= 24; turn += 1) {
          const res = await b1.runtime.chat(
            'long-chat',
            `第 ${turn} 轮长工程日志：已完成模块 M${turn} 的协议核验与边界测试，延迟 18ms，状态正常。帮我算一下 (${turn} + 5) * 2`,
          );
          expect(res.status).toBe('completed');
          const count = b1.runtime.getMessages('long-chat').length;
          if (count > maxObservedMessages) {
            maxObservedMessages = count;
          }
        }

        // 24 轮含工具调用原本会膨胀至 97 条消息；写回工作历史后始终保持在有界窗口内
        expect(maxObservedMessages).toBeLessThanOrEqual(36);
        // 压缩按周期触发而非跨过阈值后每轮抖动触发（24 轮间歇触发）
        expect(compactionTriggers).toBeGreaterThanOrEqual(2);
        expect(compactionTriggers).toBeLessThanOrEqual(12);
        expect(b1.runtime.getSession('long-chat').hasCompactionSummary).toBe(true);

        const health1 = verifyRuntimeHealth(b1.runtime, {
          sessionsDir,
          expectNoRunning: true,
        });
        expect(health1).toEqual({ ok: true, checkedSessions: 1, issues: [] });

        // 验证 JSONL 落盘记录了 messages_replaced 事件
        const rawJsonl = readFileSync(join(sessionsDir, 'long-chat.jsonl'), 'utf8');
        expect(rawJsonl).toContain('"type":"messages_replaced"');
      } finally {
        b1.runtime.dispose();
        b1.logger.close();
      }

      // 模拟进程重启：从磁盘完整恢复会话且协议与资源 1-to-1 一致
      const b2 = createDefaultRuntime({
        llm: simLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
      });
      try {
        expect(b2.runtime.hasSession('long-chat')).toBe(true);
        expect(b2.runtime.getSession('long-chat').hasCompactionSummary).toBe(true);
        const health2 = verifyRuntimeHealth(b2.runtime, {
          sessionsDir,
          expectNoRunning: true,
        });
        expect(health2).toEqual({ ok: true, checkedSessions: 1, issues: [] });

        const resumed = await b2.runtime.chat('long-chat', '重启后继续：帮我算 12 + 34');
        expect(resumed.status).toBe('completed');
        expect(resumed.answer).toContain('46');
      } finally {
        b2.runtime.dispose();
        b2.logger.close();
      }

      // 验证 createAutoCompactionHook LRU 上限不会在多会话长跑下抛异常
      const hook = createAutoCompactionHook({
        maxContextChars: 120,
        keepRecentTurns: 1,
        maxCachedSessions: 16,
      });
      const b3 = createDefaultRuntime({
        llm: simLLM,
        weatherProvider: new MockWeatherProvider(),
        memoryIndexHook: false,
        extraHooks: [hook],
      });
      try {
        for (let i = 1; i <= 22; i += 1) {
          const sid = `lru-${i}`;
          b3.runtime.createSession({ id: sid, userId: 'u-lru' });
          await b3.runtime.chat(
            sid,
            `一段足够长的对话输入内容用于触发会话 ${sid} 的自动压缩缓存写入`.repeat(3),
          );
          await b3.runtime.chat(
            sid,
            `第二轮继续追加内容确保跨越阈值并写入摘要缓存 ${sid}`.repeat(3),
          );
        }
        expect(verifyRuntimeHealth(b3.runtime, { expectNoRunning: true }).ok).toBe(true);
      } finally {
        b3.runtime.dispose();
        b3.logger.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. 混沌故障注入、Flaky Hook 隔离回滚与硬 Token 预算熔断', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-stress-chaos-'));
    const chaosLLM = new ChaosLLMClient({
      inner: new SimulationLLMClient({ latencyMs: 2 }),
      failureRate: 0.28,
      slowSpikeRate: 0.15,
      slowSpikeMs: 12,
      seed: 42,
    });

    let hookFaults = 0;
    let isolatedHookEvents = 0;

    const { runtime, logger } = createDefaultRuntime({
      llm: chaosLLM,
      weatherProvider: new MockWeatherProvider(),
      extraHooks: [
        createFlakyChaosHook({
          errorRate: 0.35,
          seed: 99,
          onFault: () => {
            hookFaults += 1;
          },
        }),
      ],
    });

    try {
      const unsub = runtime.subscribeTrace((e) => {
        if (e.type === 'hook_error') isolatedHookEvents += 1;
      });
      runtime.createSession({ id: 'chaos-1', userId: 'u-chaos' });

      let succeeded = 0;
      let errored = 0;
      for (let i = 1; i <= 24; i += 1) {
        const res = await runtime.chat('chaos-1', `帮我算 (${i} + 3) * 2`);
        if (res.status === 'completed') succeeded += 1;
        else if (res.status === 'error') errored += 1;
        // 无论上一轮成功还是 503 失败回滚，消息协议必须始终 100% 合法
        expect(verifyMessageProtocol('chaos-1', runtime.getMessages('chaos-1'))).toEqual([]);
      }
      unsub();

      expect(succeeded).toBeGreaterThan(8);
      expect(errored).toBeGreaterThan(0);
      expect(chaosLLM.getStats().injectedFailures).toBeGreaterThan(0);
      expect(hookFaults).toBeGreaterThan(0);
      expect(isolatedHookEvents).toBeGreaterThan(0);
      expect(verifyRuntimeHealth(runtime, { expectNoRunning: true }).ok).toBe(true);

      // 测试硬 Token 预算熔断：给极低上限，验证浸泡引擎提前优雅停机且无资源泄漏
      const budgetDir = join(dir, 'budget-soak');
      const budgetReport = await runSoakTest({
        mode: 'sim',
        durationMs: 20_000,
        concurrency: 2,
        users: 2,
        restartCount: 0,
        maxTotalTokens: 350,
        simLatencyMs: 2,
        chaosFailureRate: 0,
        flakyHookRate: 0,
        workDir: budgetDir,
      });

      expect(budgetReport.stoppedReason).toBe('token_budget_reached');
      expect(budgetReport.durationMs).toBeLessThan(10_000);
      expect(budgetReport.protocolOk).toBe(true);
      expect(budgetReport.consistencyOk).toBe(true);
      expect(budgetReport.invariantIssues).toEqual([]);
    } finally {
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. 多纪元浸泡引擎（runSoakTest）：磁盘重启恢复、持续遥测落盘与不变量全通过', async () => {
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('5m')).toBe(300_000);
    expect(parseDurationMs('4h')).toBe(14_400_000);
    expect(() => parseDurationMs('bad-duration')).toThrow();

    const dir = mkdtempSync(join(tmpdir(), 'harness-stress-soak-'));
    try {
      const report = await runSoakTest({
        mode: 'sim',
        durationMs: 2600,
        concurrency: 4,
        users: 3,
        restartCount: 1,
        maxContextChars: 1400,
        simLatencyMs: 5,
        chaosFailureRate: 0.08,
        flakyHookRate: 0.12,
        dreamEveryMs: 700,
        sampleIntervalMs: 450,
        workDir: dir,
      });

      expect(report.stoppedReason).toBe('duration_reached');
      expect(report.restartsCompleted).toBe(1);
      expect(report.totalCreatedSessions).toBeGreaterThanOrEqual(8);
      expect(report.totalDeletedSessions).toBe(report.totalCreatedSessions - 1); // 仅保留锚点会话
      expect(report.completedTurns).toBeGreaterThanOrEqual(15);
      expect(report.lifecycleGuardsPassed).toBeGreaterThanOrEqual(30);
      expect(report.steeredCount).toBeGreaterThanOrEqual(1);
      expect(report.compactionCount).toBeGreaterThanOrEqual(1);
      expect(report.dreamCount).toBeGreaterThanOrEqual(1);
      expect(report.hookErrorsIsolated).toBeGreaterThanOrEqual(1);
      expect(report.anchorRecallPassed).toBe(true);
      expect(report.crossUserLeakCount).toBe(0);
      expect(report.protocolOk).toBe(true);
      expect(report.consistencyOk).toBe(true);
      expect(report.invariantIssues).toEqual([]);
      expect(report.samplesCount).toBeGreaterThanOrEqual(3);

      expect(existsSync(report.metricsFilePath)).toBe(true);
      expect(existsSync(report.logFilePath)).toBe(true);
      const metricLines = readFileSync(report.metricsFilePath, 'utf8').trim().split('\n');
      expect(metricLines.length).toBe(report.samplesCount);
      expect(() => JSON.parse(metricLines[0]!)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
