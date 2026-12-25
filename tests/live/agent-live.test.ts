import 'dotenv/config';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createDefaultRuntime,
  MEMORY_DREAM_LOOP_NAME,
  OpenAIAdapter,
  type TraceEvent,
} from '../../src/index.js';

const hasLiveKey = Boolean(process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY);
const describeLive = hasLiveKey ? describe : describe.skip;

function createLiveLLM(): OpenAIAdapter {
  return new OpenAIAdapter({
    timeoutMs: 90_000,
    maxRetries: 2,
  });
}

describeLive('真实模型全链路集成测试（DeepSeek High / OpenAI Compatible）', () => {
  it('1. 多步链式工具调用：真实 Open-Meteo 天气 + Todo 写入 + DeepSeek reasoning_content 回传', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-1-'));
    const logFile = join(dir, 'live-1.jsonl');
    const llm = createLiveLLM();
    const { runtime, todoStore, logger } = createDefaultRuntime({
      llm,
      maxSteps: 6,
      logFile,
      logLevel: 'debug',
    });

    try {
      runtime.createSession({ id: 'live-weather', userId: 'tim-live', title: '真实天气与待办' });
      const res = await runtime.chat(
        'live-weather',
        '请先调用 weather 工具查询广州当前实时天气，再调用 todo 工具添加一条与当前天气对应的出门待办，最后用两句话总结天气和已记待办。',
      );

      expect(res.status).toBe('completed');
      expect(llm.getModelInfo().activeApi).toBe('responses');
      const llmResponses = res.traces.filter((t) => t.type === 'llm_response');
      expect(llmResponses.length).toBeGreaterThanOrEqual(2);
      expect(llmResponses.every((t) => t.payload.api === 'responses')).toBe(true);
      const calledTools = res.traces
        .filter((t) => t.type === 'tool_call')
        .map((t) => String(t.payload.toolName));
      expect(calledTools).toContain('weather');
      expect(calledTools).toContain('todo');

      const weatherResult = res.traces.find(
        (t) => t.type === 'tool_result' && t.payload.toolName === 'weather',
      );
      expect(weatherResult?.payload.ok).toBe(true);
      expect(String(weatherResult?.payload.outputPreview)).toContain('广州');

      const todos = todoStore.list('live-weather');
      expect(todos.length).toBeGreaterThanOrEqual(1);
      expect(res.answer).toMatch(/广州|°C|℃/);

      // 验证 DeepSeek high 模式下提取到了思考过程且多步调用未触发协议错误
      const assistantWithThought = res.newMessages.some(
        (m) => m.role === 'assistant' && Boolean(m.thought),
      );
      if (llm.getModelInfo().isDeepSeek && llm.getModelInfo().reasoningEffort === 'high') {
        expect(assistantWithThought).toBe(true);
      }

      expect(existsSync(logFile)).toBe(true);
      expect(readFileSync(logFile, 'utf8').trim().split('\n').length).toBeGreaterThan(5);
    } finally {
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. 同用户双窗口严格隔离与切换续聊（带工具追问 + 纯对话追问）', async () => {
    const llm = createLiveLLM();
    const { runtime, todoStore, logger } = createDefaultRuntime({
      llm,
      maxSteps: 6,
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'user-a', title: '买菜与天气' });
      runtime.createSession({ id: 'win-2', userId: 'user-a', title: '周报窗口' });

      // 窗口 1：记待办
      const r1 = await runtime.chat(
        'win-1',
        '请调用 todo 工具新增一条待办，标题严格写为「出门带折叠伞」，完成后简短回复。',
      );
      expect(r1.status).toBe('completed');
      expect(todoStore.list('win-1').some((t) => t.title.includes('伞'))).toBe(true);

      // 窗口 2：记另一条完全无关的待办
      const r2 = await runtime.chat(
        'win-2',
        '请调用 todo 工具新增一条待办，标题严格写为「周五18点前提交周报」，完成后简短回复。',
      );
      expect(r2.status).toBe('completed');
      expect(todoStore.list('win-2').some((t) => t.title.includes('周报'))).toBe(true);

      // 切回窗口 1：带工具追问，勾掉待办
      const r3 = await runtime.chat(
        'win-1',
        '请调用 todo 工具把当前窗口里编号为 1 的待办标记完成。',
      );
      expect(r3.status).toBe('completed');
      expect(todoStore.list('win-1')[0]?.done).toBe(true);

      // 切回窗口 2：纯对话/查待办追问，确认不串扰窗口 1
      const r4 = await runtime.chat(
        'win-2',
        '请调用 todo 工具查看当前窗口的待办列表并告诉我还有什么未完成，不要提及本窗口之外的内容。',
      );
      expect(r4.status).toBe('completed');
      expect(r4.answer).toContain('周报');
      expect(r4.answer).not.toContain('折叠伞');
      expect(todoStore.list('win-2')[0]?.done).toBe(false);
      expect(runtime.verifyConsistency()).toEqual({ ok: true, issues: [] });
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('3. 精确计算器工具求值与结构化日志采集', async () => {
    const llm = createLiveLLM();
    const { runtime, logger } = createDefaultRuntime({
      llm,
      maxSteps: 5,
    });

    try {
      runtime.createSession({ id: 'calc-live', userId: 'tim-live' });
      const res = await runtime.chat(
        'calc-live',
        '请务必调用 calculator 工具计算 (137 * 29 - 418) / 3，并直接告诉我精确数字结果。',
      );

      expect(res.status).toBe('completed');
      expect(
        res.traces.some((t) => t.type === 'tool_call' && t.payload.toolName === 'calculator'),
      ).toBe(true);
      expect(res.answer).toContain('1185');
      expect(logger.query({ sessionId: 'calc-live', loopName: 'core' }).length).toBeGreaterThan(0);
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('4. SQLite 长期记忆跨会话保存、4000 字简要 Hook 自动注入与 supersede 冲突替代', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-mem-'));
    const dbPath = join(dir, 'live-mem.sqlite');
    const llm = createLiveLLM();
    const { runtime, memoryStore, logger } = createDefaultRuntime({
      llm,
      memoryStoreOptions: { dbPath },
      maxSteps: 6,
    });

    try {
      runtime.createSession({
        id: 'mem-s1',
        userId: 'tim-mem',
        projectPath: '/live/proj-a',
      });
      const saveRes = await runtime.chat(
        'mem-s1',
        '请调用 memory 工具（action="save", scope="global", kind="semantic"）保存我的长期偏好：标题写「常驻城市与技术栈」，内容写「常驻广州，日常开发首选 TypeScript 和 pnpm」。保存后简短确认。',
      );
      expect(saveRes.status).toBe('completed');
      const savedList = memoryStore.list({ userId: 'tim-mem', scope: 'global', status: 'active' });
      expect(savedList.length).toBeGreaterThanOrEqual(1);
      const originalId = savedList[0]!.id;

      // 全新会话 mem-s2：依靠默认开启的 4000 字简要记忆 Hook 跨会话直接召回
      runtime.createSession({
        id: 'mem-s2',
        userId: 'tim-mem',
        projectPath: '/live/proj-a',
      });
      const recallRes = await runtime.chat(
        'mem-s2',
        '请问我目前常驻哪个城市？开发首选哪两个工具或语言？请简短回答。',
      );
      expect(recallRes.status).toBe('completed');
      expect(recallRes.answer).toContain('广州');
      expect(recallRes.answer).toMatch(/TypeScript/i);
      expect(recallRes.answer).toMatch(/pnpm/i);

      // 全新会话 mem-s3：执行 supersede 冲突替代
      runtime.createSession({
        id: 'mem-s3',
        userId: 'tim-mem',
        projectPath: '/live/proj-a',
      });
      const updateRes = await runtime.chat(
        'mem-s3',
        `我现在已经搬到上海常驻了（技术栈仍是 TypeScript 和 pnpm）。请调用 memory 工具的 supersede 操作替代掉旧记忆 ${originalId}，新内容明确写常驻上海。`,
      );
      expect(updateRes.status).toBe('completed');

      const oldEntry = memoryStore.get('tim-mem', originalId);
      expect(oldEntry?.status).toBe('superseded');
      expect(oldEntry?.supersededBy).toBeTruthy();

      const activeAfter = memoryStore.list({
        userId: 'tim-mem',
        scope: 'global',
        status: 'active',
      });
      expect(activeAfter.some((e) => e.content.includes('上海'))).toBe(true);
    } finally {
      runtime.dispose();
      logger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. JSONL 会话落盘、进程重启恢复与跨重启 AI 检索历史会话文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-sess-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'mem.sqlite');

    try {
      // 进程 1：记录独特历史对话并退出
      const rt1Bundle = createDefaultRuntime({
        llm: createLiveLLM(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        memoryIndexHook: false,
        maxSteps: 5,
      });
      rt1Bundle.runtime.createSession({
        id: 'hist-old',
        userId: 'tim-hist',
        projectPath: '/live/corp',
        title: '差旅报销记录',
      });
      const r1 = await rt1Bundle.runtime.chat(
        'hist-old',
        '我刚在飞书提交了一笔差旅报销，单号是 TRV-2026-9527，总金额 1860 元。不用调用任何工具，直接复述单号和金额确认收到即可。',
      );
      expect(r1.status).toBe('completed');
      rt1Bundle.runtime.dispose();
      rt1Bundle.logger.close();

      expect(existsSync(join(sessionsDir, 'hist-old.jsonl'))).toBe(true);

      // 进程 2：重启加载同一目录，确认历史会话恢复且一致性通过，在新会话里让 AI 查落盘会话文件
      const rt2Bundle = createDefaultRuntime({
        llm: createLiveLLM(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        maxSteps: 6,
      });
      try {
        expect(rt2Bundle.runtime.hasSession('hist-old')).toBe(true);
        expect(rt2Bundle.runtime.verifyConsistency()).toEqual({ ok: true, issues: [] });

        rt2Bundle.runtime.createSession({
          id: 'hist-new',
          userId: 'tim-hist',
          projectPath: '/live/corp',
          title: '新窗口查历史',
        });
        const r2 = await rt2Bundle.runtime.chat(
          'hist-new',
          '请使用 memory 工具的 search_sessions（并按需配合 read_session）检索我之前在历史会话里提过的差旅报销单号和金额，然后准确告诉我单号和金额。',
        );
        expect(r2.status).toBe('completed');
        expect(
          r2.traces.some(
            (t) =>
              t.type === 'tool_call' &&
              t.payload.toolName === 'memory' &&
              (t.payload.arguments as Record<string, unknown>)?.action === 'search_sessions',
          ),
        ).toBe(true);
        expect(r2.answer).toContain('TRV-2026-9527');
        expect(r2.answer).toContain('1860');
      } finally {
        rt2Bundle.runtime.dispose();
        rt2Bundle.logger.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('6. 独立上下文压缩循环（runCompactionLoop）真实生成滚动摘要并支持压缩后追问', async () => {
    const llm = createLiveLLM();
    const { runtime, logger } = createDefaultRuntime({
      llm,
      maxSteps: 5,
    });

    try {
      runtime.createSession({ id: 'comp-live', userId: 'tim-comp' });
      await runtime.chat(
        'comp-live',
        '准备启动新版发布计划：总预算上限 8500 元，最终上线截止日期是 12 月 30 日。请直接简短确认，不要调用工具。',
      );
      await runtime.chat(
        'comp-live',
        '补充一条部署环境说明：测试服务器端口固定为 8787。请直接简短确认，不要调用工具。',
      );

      const compacted = await runtime.compactSession('comp-live', {
        keepRecentTurns: 1,
        timeoutMs: 90_000,
      });
      expect(compacted.compacted).toBe(true);
      expect(compacted.usedFallback).toBe(false);
      expect(compacted.compactedTurnCount).toBe(1);
      expect(runtime.getSession('comp-live').hasCompactionSummary).toBe(true);

      const followUp = await runtime.chat(
        'comp-live',
        '请问我最早定的总预算上限和上线截止日期分别是多少？请简短作答，不要调用工具。',
      );
      expect(followUp.status).toBe('completed');
      expect(followUp.answer).toContain('8500');
      expect(followUp.answer).toMatch(/12\s*月\s*30/);
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('7. 独立记忆整理循环（runMemoryDreamLoop）真实模型自主去重整理与跨项目权限隔离', async () => {
    const llm = createLiveLLM();
    const { runtime, memoryStore, logger } = createDefaultRuntime({
      llm,
      maxSteps: 6,
    });

    try {
      // 目标作用域写入 2 条语义重复记忆 + 1 条无意义乱码
      memoryStore.save({
        userId: 'tim-dream',
        projectPath: '/live/target',
        kind: 'episodic',
        title: '包管理器习惯 1',
        content: '在所有 Node TypeScript 仓库中优先使用 pnpm 而不是 npm。',
        tags: ['pnpm'],
        importance: 3,
      });
      memoryStore.save({
        userId: 'tim-dream',
        projectPath: '/live/target',
        kind: 'episodic',
        title: '包管理器习惯 2',
        content: '开发 TypeScript 项目时依赖管理一律选择 pnpm。',
        tags: ['typescript'],
        importance: 3,
      });
      memoryStore.save({
        userId: 'tim-dream',
        projectPath: '/live/target',
        kind: 'episodic',
        title: '误触测试乱码',
        content: 'asdfqwer123456 测试乱打的无效字符，无任何保留价值。',
        importance: 1,
      });

      // 另一项目的受保护记忆，绝不能被本次整理改动
      const otherProjectMem = memoryStore.save({
        userId: 'tim-dream',
        projectPath: '/live/other',
        kind: 'semantic',
        title: '其他项目配置',
        content: 'Other 项目运行在 9090 端口。',
        importance: 4,
      });

      const dreamRes = await runtime.dreamMemory({
        userId: 'tim-dream',
        projectPath: '/live/target',
        maxSteps: 8,
        timeoutMs: 120_000,
      });

      expect(dreamRes.status).toBe('completed');
      expect(dreamRes.loopName).toBe(MEMORY_DREAM_LOOP_NAME);
      expect(dreamRes.usedFallback).toBe(false);
      expect(dreamRes.steps).toBeGreaterThanOrEqual(2);

      // 确认真实模型执行了至少一项整理变更（合并/删除/归档/升级/替代）
      const totalChanges =
        dreamRes.mutations.merged +
        dreamRes.mutations.deleted +
        dreamRes.mutations.archived +
        dreamRes.mutations.superseded +
        dreamRes.mutations.promoted +
        dreamRes.mutations.updated;
      expect(totalChanges).toBeGreaterThanOrEqual(1);

      // 整理后 dirty 归零，活跃记忆被精简
      expect(memoryStore.getDreamState('tim-dream', '/live/target').dirty).toBe(false);
      const remainingActive = memoryStore.list({
        userId: 'tim-dream',
        projectPath: '/live/target',
        scope: 'project',
        status: 'active',
      });
      expect(remainingActive.length).toBeLessThan(3);

      // 其他项目记忆完好无损
      expect(memoryStore.get('tim-dream', otherProjectMem.id)?.status).toBe('active');
    } finally {
      runtime.dispose();
      logger.close();
    }
  });

  it('8. 真实在途请求 CST-Pilot 强打断 Steering 与 Follow-up 排队衔接', async () => {
    const llm = createLiveLLM();
    const { runtime, logger } = createDefaultRuntime({
      llm,
      maxSteps: 6,
    });

    try {
      runtime.createSession({ id: 'steer-live', userId: 'tim-steer' });

      let onFirstRequestStarted!: () => void;
      const firstRequestGate = new Promise<void>((resolve) => {
        onFirstRequestStarted = resolve;
      });
      const events: TraceEvent[] = [];
      const unsub = runtime.subscribeTrace((e) => {
        events.push(e);
        if (e.sessionId === 'steer-live' && e.type === 'llm_request' && e.step === 1) {
          onFirstRequestStarted();
        }
      });

      const started = runtime.submit(
        'steer-live',
        '请详细写一篇超过 1500 字的分布式共识算法（Paxos、Raft、PBFT）发展史与形式化证明综述，不要调用工具。',
        'queue',
      );
      expect(started.disposition).toBe('started');

      await firstRequestGate;
      await new Promise<void>((r) => setTimeout(r, 150));

      // 在真实 LLM 推理进行中发出强打断 Steering
      const steered = runtime.steer(
        'steer-live',
        '立刻停止写综述！直接告诉我 9 乘以 9 等于多少，只回复阿拉伯数字。',
      );
      expect(steered.disposition).toBe('steered');

      // 再追加一条排队 Follow-up，等 Steering 任务结束后顺序衔接执行
      const queued = runtime.enqueue(
        'steer-live',
        '再把你刚才回答的数字加 10，只回复最终阿拉伯数字。',
      );
      expect(queued.disposition).toBe('queued');

      const finalRes = await started.runPromise!;
      unsub();

      expect(finalRes.status).toBe('completed');
      expect(events.some((e) => e.type === 'steered' && e.payload.phase === 'llm_request')).toBe(
        true,
      );
      expect(events.some((e) => e.type === 'follow_up_dequeued')).toBe(true);
      expect(finalRes.answer).toContain('91');

      // 校验持久化历史包含干净的 steered 标记
      const persisted = runtime.getMessages('steer-live');
      expect(persisted.some((m) => m.role === 'assistant' && m.steered === true)).toBe(true);
    } finally {
      runtime.dispose();
      logger.close();
    }
  });
});
