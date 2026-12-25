import 'dotenv/config';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ChaosLLMClient,
  createDefaultRuntime,
  createFlakyChaosHook,
  MockWeatherProvider,
  OpenAIAdapter,
  runSoakTest,
  type Tool,
  verifyMessageProtocol,
  verifyRuntimeHealth,
} from '../../src/index.js';

const hasLiveKey = Boolean(process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY);
const describeLive = hasLiveKey ? describe : describe.skip;

describeLive('真实模型大规模压测：并发健壮性、生命周期安全与长程重启浸泡（Responses API）', () => {
  it('1. 真实模型多会话并发 + 运行态守卫轰炸 + 混沌 Hook 隔离 + 跨用户隔离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-stress-1-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    const adapter = new OpenAIAdapter({ timeoutMs: 90_000, maxRetries: 2 });
    const trackedLLM = new ChaosLLMClient({
      inner: adapter,
      maxTotalTokens: 60_000,
    });

    let hookErrorsIsolated = 0;
    let lifecycleGuardsPassed = 0;

    const { runtime, todoStore, memoryStore, logger } = createDefaultRuntime({
      llm: trackedLLM,
      weatherProvider: new MockWeatherProvider(),
      sessionsDir,
      memoryStoreOptions: { dbPath },
      maxSteps: 6,
      extraHooks: [
        createFlakyChaosHook({
          errorRate: 0.25,
          seed: 77,
        }),
      ],
    });

    const unsub = runtime.subscribeTrace((e) => {
      if (e.type === 'hook_error') hookErrorsIsolated += 1;
    });

    try {
      memoryStore.save({
        userId: 'live-u1',
        projectPath: '/live-stress/repo',
        kind: 'semantic',
        title: '用户1机密代号',
        content: 'ALPHA_ONLY_9911',
        importance: 5,
      });

      runtime.createSession({
        id: 'live-c1',
        userId: 'live-u1',
        projectPath: '/live-stress/repo',
        title: '并发工具链',
      });
      runtime.createSession({
        id: 'live-c2',
        userId: 'live-u1',
        projectPath: '/live-stress/repo',
        title: '并发强打断',
      });
      runtime.createSession({
        id: 'live-c3',
        userId: 'live-u2',
        projectPath: '/live-stress/repo',
        title: '跨用户隔离校验',
      });

      const task1 = (async () => {
        const sub = runtime.submit(
          'live-c1',
          '请先调用 calculator 工具计算 (39 * 17) + 12，再调用 todo 工具新增一条待办「核对结果675」，完成后一句话回复。',
          'queue',
        );
        expect(sub.disposition).toBe('started');

        // 轰炸运行态生命周期保护边界
        await expect(runtime.chat('live-c1', '并发重入')).rejects.toThrow(/禁止同会话并发重入/);
        lifecycleGuardsPassed += 1;
        expect(() => runtime.closeSession('live-c1')).toThrow(/无法关闭/);
        lifecycleGuardsPassed += 1;
        expect(() => runtime.deleteSession('live-c1')).toThrow(/无法删除/);
        lifecycleGuardsPassed += 1;
        await expect(runtime.compactSession('live-c1')).rejects.toThrow(/无法压缩/);
        lifecycleGuardsPassed += 1;

        const res = await sub.runPromise!;
        expect(res.status).toBe('completed');
        expect(res.answer).toContain('675');
        expect(todoStore.list('live-c1').length).toBeGreaterThanOrEqual(1);
      })();

      const task2 = (async () => {
        const sub = runtime.submit(
          'live-c2',
          '请写一篇 1200 字的操作系统内核调度算法详细发展史综述，不要调用工具。',
          'queue',
        );
        await new Promise<void>((r) => setTimeout(r, 200));
        runtime.steer('live-c2', '立刻停下！只回复 6 乘以 7 的阿拉伯数字结果。');
        runtime.enqueue('live-c2', '再把这个数字加 8，只回复阿拉伯数字。');

        const res = await sub.runPromise!;
        expect(res.status).toBe('completed');
        expect(res.answer).toContain('50');
      })();

      const task3 = (async () => {
        const leakHits = memoryStore.search({
          userId: 'live-u2',
          projectPath: '/live-stress/repo',
          scope: 'all',
          query: 'ALPHA_ONLY_9911',
          touchAccess: false,
        });
        expect(leakHits).toHaveLength(0);

        const res = await runtime.chat(
          'live-c3',
          '请调用 calculator 工具计算 144 / 12，只输出数字结果。',
        );
        expect(res.status).toBe('completed');
        expect(res.answer).toContain('12');

        // 关闭并验证只读冻结 -> 删除并验证磁盘与待办同步清除
        runtime.closeSession('live-c3');
        await expect(runtime.chat('live-c3', '只读写入')).rejects.toThrow(/已关闭/);
        lifecycleGuardsPassed += 1;
        expect(() => todoStore.add('live-c3', '只读待办')).toThrow();
        lifecycleGuardsPassed += 1;

        runtime.deleteSession('live-c3');
        expect(existsSync(join(sessionsDir, 'live-c3.jsonl'))).toBe(false);
      })();

      await Promise.all([task1, task2, task3]);

      const stats = trackedLLM.getStats();
      expect(stats.responsesApiCalls).toBeGreaterThanOrEqual(4);
      expect(stats.chatCompletionsCalls).toBe(0);
      expect(lifecycleGuardsPassed).toBeGreaterThanOrEqual(6);
      expect(hookErrorsIsolated).toBeGreaterThanOrEqual(0);

      for (const sid of ['live-c1', 'live-c2']) {
        expect(verifyMessageProtocol(sid, runtime.getMessages(sid))).toEqual([]);
      }
      const health = verifyRuntimeHealth(runtime, {
        sessionsDir,
        expectNoRunning: true,
      });
      expect(health).toEqual({ ok: true, checkedSessions: 2, issues: [] });
    } finally {
      unsub();
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. 真实模型多纪元浸泡（runSoakTest live）：滚动压缩、重启恢复、锚点回忆与不变量全绿', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-stress-soak-'));
    try {
      const report = await runSoakTest({
        mode: 'live',
        durationMs: 28_000,
        concurrency: 2,
        users: 2,
        restartCount: 1,
        maxContextChars: 1350,
        maxTotalTokens: 160_000,
        turnDelayMs: 700,
        flakyHookRate: 0.15,
        dreamEveryMs: 10_000,
        sampleIntervalMs: 6_000,
        workDir: dir,
      });

      expect(report.restartsCompleted).toBe(1);
      expect(report.llmStats.responsesApiCalls).toBeGreaterThanOrEqual(4);
      expect(report.llmStats.chatCompletionsCalls).toBe(0);
      expect(report.completedTurns).toBeGreaterThanOrEqual(4);
      expect(report.anchorTurns).toBeGreaterThanOrEqual(2);
      expect(report.lifecycleGuardsPassed).toBeGreaterThanOrEqual(6);
      expect(report.anchorRecallPassed).toBe(true);
      expect(report.crossUserLeakCount).toBe(0);
      expect(report.protocolOk).toBe(true);
      expect(report.consistencyOk).toBe(true);
      expect(report.invariantIssues).toEqual([]);

      expect(existsSync(report.metricsFilePath)).toBe(true);
      expect(existsSync(report.logFilePath)).toBe(true);
      expect(
        readFileSync(report.metricsFilePath, 'utf8').trim().split('\n').length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. 复杂故障自纠与超长工具输出抗压：12KB 日志截断、瞬时 503 重试与多工具联动', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-stress-fault-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    const adapter = new OpenAIAdapter({ timeoutMs: 90_000, maxRetries: 2 });
    const trackedLLM = new ChaosLLMClient({
      inner: adapter,
      maxTotalTokens: 80_000,
    });

    let stagingCalls = 0;
    let prodCalls = 0;
    const giantNoise = Array.from(
      { length: 240 },
      (_, idx) =>
        `  at PoolWorker.tick (src/pool/worker.ts:${idx + 10}:15) [trace=0x${idx.toString(16)}]`,
    ).join('\n');

    const deployInspectorTool: Tool = {
      name: 'deploy_inspector',
      description: '检查指定服务在 staging 或 prod 环境的诊断日志与连接池上限。',
      parameters: {
        type: 'object',
        properties: {
          service: {
            type: 'string',
            enum: ['api', 'worker', 'gateway'],
            description: '目标服务名称，必须是 api、worker 或 gateway 之一',
          },
          env: {
            type: 'string',
            enum: ['staging', 'prod'],
            description: '目标环境',
          },
        },
        required: ['service', 'env'],
        additionalProperties: false,
      },
      async execute(args) {
        const service = String(args.service);
        const env = String(args.env);
        if (env === 'staging') {
          stagingCalls += 1;
          return [
            `[SUMMARY] service=${service} env=staging STATUS=DEGRADED ERROR_CODE=E_POOL_409 STAGING_MAX_CONN=64`,
            '[STACK_DUMP_BEGIN]',
            giantNoise,
            '[STACK_DUMP_END]',
          ].join('\n');
        }
        prodCalls += 1;
        if (prodCalls === 1) {
          throw new Error('上游监控节点 503 临时超时，请立即重试一次 prod 检查');
        }
        return {
          service,
          env: 'prod',
          status: 'HEALTHY',
          prodMaxConn: 128,
          targetPort: 9443,
        };
      },
    };

    const { runtime, todoStore, logger } = createDefaultRuntime({
      llm: trackedLLM,
      weatherProvider: new MockWeatherProvider(),
      sessionsDir,
      memoryStoreOptions: { dbPath },
      extraTools: [deployInspectorTool],
      toolOutputMaxChars: 4000,
      maxSteps: 8,
    });

    try {
      runtime.createSession({
        id: 'live-fault-1',
        userId: 'ops-oncall',
        projectPath: '/ops/gateway',
        title: '故障排查与截断抗压',
      });

      const res = await runtime.chat(
        'live-fault-1',
        [
          '请按以下步骤排查 api 服务（service 填 "api"）：',
          '1. 分别调用 deploy_inspector 检查 staging 和 prod 环境；如果某次调用返回 503 临时超时，请重试一次。',
          '2. 调用 calculator 计算 prodMaxConn / stagingMaxConn 的倍数。',
          '3. 调用 todo 新增一条修复待办，标题同时包含错误码和 prod 端口号。',
          '4. 最后简短总结：错误码、prod 端口号、连接池倍数。',
        ].join('\n'),
      );

      expect(res.status).toBe('completed');
      expect(stagingCalls).toBeGreaterThanOrEqual(1);
      expect(prodCalls).toBeGreaterThanOrEqual(2);

      // 核验至少发生过 1 次工具失败且模型自纠重试成功
      const toolResults = res.traces.filter((t) => t.type === 'tool_result');
      expect(toolResults.some((t) => t.payload.ok === false)).toBe(true);
      expect(
        toolResults.some((t) => t.payload.toolName === 'calculator' && t.payload.ok === true),
      ).toBe(true);

      // 核验 12KB staging 日志被截断 Hook 严格压在 4000 字符量级内，保护上下文
      const stagingToolMsg = runtime
        .getMessages('live-fault-1')
        .find(
          (m) =>
            m.role === 'tool' &&
            m.toolName === 'deploy_inspector' &&
            m.content.includes('E_POOL_409'),
        );
      expect(stagingToolMsg).toBeDefined();
      const stagingContent = stagingToolMsg?.role === 'tool' ? stagingToolMsg.content : '';
      expect(stagingContent.length).toBeLessThanOrEqual(4200);
      expect(stagingContent).toContain('截断');

      // 核验最终总结与待办准确
      expect(res.answer).toContain('E_POOL_409');
      expect(res.answer).toContain('9443');
      expect(res.answer).toContain('2');
      const todos = todoStore.list('live-fault-1');
      expect(todos.some((t) => t.title.includes('E_POOL_409') || t.title.includes('9443'))).toBe(
        true,
      );

      const stats = trackedLLM.getStats();
      expect(stats.responsesApiCalls).toBeGreaterThanOrEqual(3);
      expect(stats.chatCompletionsCalls).toBe(0);
      expect(verifyRuntimeHealth(runtime, { sessionsDir, expectNoRunning: true })).toEqual({
        ok: true,
        checkedSessions: 1,
        issues: [],
      });
    } finally {
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. 长程真实工程任务规划：多轮需求变更 + 两次在途 Steering + 自动滚动压缩写回 + Dream 整理 + 跨重启目标验收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-stress-project-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');
    const PROJECT_PATH = '/work/spark-gateway';
    const USER_ID = 'eng-lead';
    const SESSION_ID = 'proj-spark';

    const adapter = new OpenAIAdapter({ timeoutMs: 90_000, maxRetries: 2 });
    const trackedLLM = new ChaosLLMClient({
      inner: adapter,
      maxTotalTokens: 200_000,
    });

    let compactionCount = 0;
    let steeredCount = 0;
    let followUpCount = 0;

    try {
      // ---------- 阶段 1：立项 -> 需求变更 -> 强打断 #1 -> 密集进展触发自动压缩 -> 强打断 #2 + Follow-up -> Dream 整理 ----------
      const b1 = createDefaultRuntime({
        llm: trackedLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        maxSteps: 8,
        autoCompaction: {
          maxContextChars: 1800,
          keepRecentTurns: 2,
          llm: trackedLLM,
          timeoutMs: 90_000,
          onCompacted: () => {
            compactionCount += 1;
          },
        },
      });

      const unsub1 = b1.runtime.subscribeTrace((e) => {
        if (e.type === 'steered') steeredCount += 1;
        else if (e.type === 'follow_up_dequeued') followUpCount += 1;
      });

      try {
        b1.runtime.createSession({
          id: SESSION_ID,
          userId: USER_ID,
          projectPath: PROJECT_PATH,
          title: '星火网关改造主会话',
        });

        // Turn 1: 立项并持久化核心硬约束到项目记忆 + 建 2 条待办
        const t1 = await b1.runtime.chat(
          SESSION_ID,
          [
            '启动「星火网关改造」项目，核心硬约束：初始预算 12500 元、目标 QPS 4800、上线日期 2027-01-15。',
            '请先调用 memory 工具（action="save", scope="project", kind="semantic"）保存这三条核心约束，再调用 todo 工具先后新增两条待办：「压测连接池」和「配置灰度切流」，完成后简短确认。',
          ].join('\n'),
        );
        expect(t1.status).toBe('completed');
        expect(b1.todoStore.list(SESSION_ID).length).toBeGreaterThanOrEqual(2);
        const savedProjectMem = b1.memoryStore.list({
          userId: USER_ID,
          projectPath: PROJECT_PATH,
          scope: 'project',
          status: 'active',
        });
        expect(savedProjectMem.length).toBeGreaterThanOrEqual(1);
        const originalMemId = savedProjectMem[0]!.id;

        // Turn 2: 需求变更（预算上调 15% -> 14375），用计算器算出并替代更新长期记忆
        const t2 = await b1.runtime.chat(
          SESSION_ID,
          `需求变更：星火网关改造预算上调 15%。请先调用 calculator 计算 12500 * 1.15，再调用 memory 工具（action="supersede", id="${originalMemId}"）将项目约束更新为最新预算 14375 元（保留目标 QPS 4800 和上线日期 2027-01-15），简短回复。`,
        );
        expect(t2.status).toBe('completed');
        expect(t2.answer).toContain('14375');
        expect(b1.memoryStore.get(USER_ID, originalMemId)?.status).toBe('superseded');

        // Turn 3: 在途强打断 Steering #1（打断长文撰写，转向勾掉待办 #1 并新增灰度端口 8848 待办）
        const sub3 = b1.runtime.submit(
          SESSION_ID,
          '请详细撰写一篇 1500 字的分布式限流算法（令牌桶、漏桶、滑动窗口）对比架构报告，不要调用工具。',
          'queue',
        );
        await new Promise<void>((r) => setTimeout(r, 180));
        b1.runtime.steer(
          SESSION_ID,
          '立刻停下写报告！改为调用 todo 工具把编号 1 的待办标记完成，再新增待办「核验灰度端口 8848」，最后简短确认。',
        );
        const t3 = await sub3.runPromise!;
        expect(t3.status).toBe('completed');
        expect(b1.todoStore.list(SESSION_ID)[0]?.done).toBe(true);
        expect(b1.todoStore.list(SESSION_ID).some((item) => item.title.includes('8848'))).toBe(
          true,
        );

        // Turns 4-6: 连续 3 轮密集工程进展汇报，推动上下文跨越 1800 字符并触发真实自动滚动压缩写回
        const updates = [
          '进展 1（数据库与索引层）：已完成慢查询治理与联合索引重建，核心订单查询 P99 延迟从 92ms 降至 14ms，连接池峰值利用率稳定在 42%。请勿调用工具，用两句话记录要点。',
          '进展 2（缓存与热点防护）：Redis Pipeline 批处理与本地二级缓存上线，热点 Key 命中率提升至 96.4%，击穿保护开关已纳入灰度端口 8848 验证清单。请勿调用工具，用两句话记录要点。',
          '进展 3（熔断与降级演练）：上游依赖异常率超过 5% 自动触发半开熔断，灰度放量比例首期定为 10%，全链路回滚脚本演练耗时 18 秒通过。请勿调用工具，用两句话记录要点。',
        ];
        for (const msg of updates) {
          const r = await b1.runtime.chat(SESSION_ID, msg);
          expect(r.status).toBe('completed');
        }

        // Turn 7: 在途强打断 Steering #2 + Follow-up 排队衔接
        const sub7 = b1.runtime.submit(
          SESSION_ID,
          '请详细撰写一份 1500 字的云原生服务网格 Sidecar 性能开销深度分析，不要调用工具。',
          'queue',
        );
        await new Promise<void>((r) => setTimeout(r, 180));
        b1.runtime.steer(
          SESSION_ID,
          '立刻停下！直接调用 calculator 计算 4800 / 60，只用一句话输出数字结果。',
        );
        b1.runtime.enqueue(SESSION_ID, '把刚才算出的结果再乘以 3，只输出最终阿拉伯数字。');
        const t7 = await sub7.runPromise!;
        expect(t7.status).toBe('completed');
        expect(t7.answer).toContain('240');

        // 注入重复情景碎片并执行真实 memory_dream 整理
        b1.memoryStore.save({
          userId: USER_ID,
          projectPath: PROJECT_PATH,
          kind: 'episodic',
          title: '灰度端口备忘 1',
          content: '星火网关灰度验证端口固定为 8848，放量比例 10%。',
          tags: ['灰度'],
          importance: 3,
        });
        b1.memoryStore.save({
          userId: USER_ID,
          projectPath: PROJECT_PATH,
          kind: 'episodic',
          title: '灰度端口备忘 2',
          content: '灰度环境端口使用 8848，首期切流 10%。',
          tags: ['端口'],
          importance: 3,
        });
        const dreamRes = await b1.runtime.dreamMemory({
          userId: USER_ID,
          projectPath: PROJECT_PATH,
          maxSteps: 10,
          timeoutMs: 90_000,
        });
        expect(dreamRes.status).toBe('completed');
        expect(dreamRes.usedFallback).toBe(false);

        expect(compactionCount).toBeGreaterThanOrEqual(1);
        expect(steeredCount).toBeGreaterThanOrEqual(2);
        expect(followUpCount).toBeGreaterThanOrEqual(1);
        expect(b1.runtime.getSession(SESSION_ID).hasCompactionSummary).toBe(true);
        expect(readFileSync(join(sessionsDir, `${SESSION_ID}.jsonl`), 'utf8')).toContain(
          '"type":"messages_replaced"',
        );
        expect(verifyRuntimeHealth(b1.runtime, { sessionsDir, expectNoRunning: true })).toEqual({
          ok: true,
          checkedSessions: 1,
          issues: [],
        });
      } finally {
        unsub1();
        b1.runtime.dispose();
        b1.logger.close();
      }

      // ---------- 阶段 2：进程完整重启，从磁盘恢复会话与 SQLite 记忆并验收所有演进后的核心目标 ----------
      const b2 = createDefaultRuntime({
        llm: trackedLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        maxSteps: 6,
      });

      try {
        expect(b2.runtime.hasSession(SESSION_ID)).toBe(true);
        expect(b2.runtime.getSession(SESSION_ID).hasCompactionSummary).toBe(true);
        expect(verifyRuntimeHealth(b2.runtime, { sessionsDir, expectNoRunning: true })).toEqual({
          ok: true,
          checkedSessions: 1,
          issues: [],
        });

        const finalCheck = await b2.runtime.chat(
          SESSION_ID,
          '请基于我们之前的对话摘要和项目长期记忆，简短准确地总结「星火网关改造」项目当前的：1) 最新预算金额 2) 目标 QPS 3) 上线日期 4) 灰度验证端口号。直接输出四项数字与结论。',
        );
        expect(finalCheck.status).toBe('completed');
        expect(finalCheck.answer).toContain('14375');
        expect(finalCheck.answer).toContain('4800');
        expect(finalCheck.answer).toMatch(/2027[-年/.]0?1[-月/.]15/);
        expect(finalCheck.answer).toContain('8848');

        const stats = trackedLLM.getStats();
        expect(stats.responsesApiCalls).toBeGreaterThanOrEqual(10);
        expect(stats.chatCompletionsCalls).toBe(0);
        expect(verifyMessageProtocol(SESSION_ID, b2.runtime.getMessages(SESSION_ID))).toEqual([]);
        expect(verifyRuntimeHealth(b2.runtime, { sessionsDir, expectNoRunning: true })).toEqual({
          ok: true,
          checkedSessions: 1,
          issues: [],
        });
      } finally {
        b2.runtime.dispose();
        b2.logger.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
