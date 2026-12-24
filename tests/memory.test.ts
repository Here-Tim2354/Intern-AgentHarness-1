import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MEMORY_DREAM_LOOP_NAME, runMemoryDreamLoop } from '../src/loops/index.js';
import { SqliteMemoryStore } from '../src/memory/index.js';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import type { TraceEvent } from '../src/types/index.js';
import { ScriptedLLMClient } from './fake-llm.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('SqliteMemoryStore 存储、作用域隔离与确定性遗忘规则', () => {
  it('支持本地 SQLite 文件持久化，重启实例后记忆与 dirty 状态完整保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-mem-'));
    const dbPath = join(dir, 'memory.sqlite');

    try {
      const store1 = new SqliteMemoryStore({ dbPath });
      const saved = store1.save({
        userId: 'tim',
        projectPath: 'E:\\Learning\\Programming\\Intern-AgentHarness-1\\',
        kind: 'semantic',
        title: '包管理器偏好',
        content: '在 TypeScript 项目中统一使用 pnpm 和 vitest。',
        tags: ['pnpm', 'typescript'],
        importance: 4,
      });
      expect(saved.projectPath).toBe('E:/Learning/Programming/Intern-AgentHarness-1');
      expect(
        store1.getDreamState('tim', 'E:/Learning/Programming/Intern-AgentHarness-1').dirty,
      ).toBe(true);
      store1.close();

      // 重开新实例验证持久化
      const store2 = new SqliteMemoryStore({ dbPath });
      const loaded = store2.get('tim', saved.id);
      expect(loaded).toMatchObject({
        id: saved.id,
        title: '包管理器偏好',
        projectPath: 'E:/Learning/Programming/Intern-AgentHarness-1',
        tags: ['pnpm', 'typescript'],
      });
      expect(store2.listDirtyScopes()).toEqual([
        { userId: 'tim', projectPath: 'E:/Learning/Programming/Intern-AgentHarness-1' },
      ]);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('按 userId 与 projectPath 双级隔离，支持全局共享与项目独立检索', () => {
    const store = new SqliteMemoryStore();
    try {
      store.save({
        userId: 'alice',
        kind: 'semantic',
        title: '全局回复风格',
        content: '回答保持简短直接，不要使用比喻。',
        tags: ['风格'],
      });
      store.save({
        userId: 'alice',
        projectPath: '/repo/alpha',
        kind: 'semantic',
        title: 'Alpha 项目端口',
        content: 'Alpha 后端服务默认监听 8787 端口。',
        tags: ['端口'],
      });
      store.save({
        userId: 'alice',
        projectPath: '/repo/beta',
        kind: 'semantic',
        title: 'Beta 项目端口',
        content: 'Beta 服务默认监听 9090 端口。',
        tags: ['端口'],
      });
      store.save({
        userId: 'bob',
        kind: 'semantic',
        title: 'Bob 的全局偏好',
        content: 'Bob 监听 8787 端口偏好。',
      });

      // Alice 在 Alpha 项目查“端口”：能看到 Alpha 和全局，看不到 Beta 和 Bob
      const alphaList = store.list({ userId: 'alice', projectPath: '/repo/alpha', scope: 'all' });
      expect(alphaList.map((e) => e.title).sort()).toEqual(['Alpha 项目端口', '全局回复风格']);

      const alphaHits = store.search({
        userId: 'alice',
        projectPath: '/repo/alpha',
        scope: 'all',
        query: '端口 8787 9090',
      });
      expect(alphaHits.map((h) => h.entry.title)).toEqual(['Alpha 项目端口']);

      // 无关查询低于阈值被过滤
      const noiseHits = store.search({
        userId: 'alice',
        projectPath: '/repo/alpha',
        query: '量子纠缠超导材料',
      });
      expect(noiseHits).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('实现分类 TTL 到期归档、访问续期、置顶豁免与容量上限低分驱逐', () => {
    const base = new Date('2026-12-01T00:00:00.000Z');
    const store = new SqliteMemoryStore({
      defaultEpisodicTtlMs: 10 * DAY_MS,
      accessRenewalTtlMs: 7 * DAY_MS,
      maxActivePerScope: 3,
    });

    try {
      const semantic = store.save({
        userId: 'u1',
        kind: 'semantic',
        title: '常驻城市',
        content: '用户常驻广州。',
        importance: 5,
        pinned: true,
        now: base,
      });
      const epShort = store.save({
        userId: 'u1',
        kind: 'episodic',
        title: '一次临时报错',
        content: '排查过一次本地代理超时问题。',
        importance: 1,
        now: base,
      });
      const epHot = store.save({
        userId: 'u1',
        kind: 'episodic',
        title: '上线回归安排',
        content: '本周上线前需要重点验证支付回调超时逻辑。',
        importance: 3,
        now: base,
      });

      // 第 8 天检索命中 epHot -> 刷新访问次数并续期到第 15 天
      const day8 = new Date(base.getTime() + 8 * DAY_MS);
      const hits = store.search({ userId: 'u1', query: '支付回调上线', now: day8 });
      expect(hits[0]?.entry.id).toBe(epHot.id);
      expect(hits[0]?.entry.accessCount).toBe(1);

      // 第 12 天：epShort（未续期）过期归档，epHot（已续期）与 semantic 仍 active
      const day12 = new Date(base.getTime() + 12 * DAY_MS);
      const expired = store.sweepExpired('u1', undefined, day12);
      expect(expired).toEqual([epShort.id]);
      expect(store.get('u1', epShort.id)?.status).toBe('archived');
      expect(store.get('u1', epHot.id)?.status).toBe('active');
      expect(store.get('u1', semantic.id)?.status).toBe('active');

      // 继续写入触发容量上限（maxActivePerScope = 3）：最低重要度非置顶项被驱逐，置顶项免疫
      const lowItem = store.save({
        userId: 'u1',
        kind: 'semantic',
        title: '低重要度记录',
        content: '某次随手记下的测试备注。',
        importance: 1,
        now: day12,
      });
      store.save({
        userId: 'u1',
        kind: 'semantic',
        title: '高重要度新偏好',
        content: '代码必须通过严格 TypeScript 检查。',
        importance: 5,
        now: new Date(day12.getTime() + 1000),
      });

      const activeIds = store.list({ userId: 'u1', status: 'active', now: day12 }).map((e) => e.id);
      expect(activeIds).toHaveLength(3);
      expect(activeIds).toContain(semantic.id);
      expect(activeIds).not.toContain(lowItem.id);
      expect(store.get('u1', lowItem.id)?.status).toBe('archived');
    } finally {
      store.close();
    }
  });

  it('冲突替代（supersede）保留链路，默认检索只返回最新事实', () => {
    const store = new SqliteMemoryStore();
    try {
      const oldFact = store.save({
        userId: 'u1',
        kind: 'semantic',
        title: '居住城市',
        content: '用户目前常驻北京。',
        tags: ['城市'],
      });

      const { oldEntry, newEntry } = store.supersede('u1', oldFact.id, {
        kind: 'semantic',
        title: '居住城市',
        content: '用户已搬到广州常驻。',
        tags: ['城市'],
      });

      expect(oldEntry.status).toBe('superseded');
      expect(oldEntry.supersededBy).toBe(newEntry.id);
      expect(newEntry.status).toBe('active');

      const hits = store.search({ userId: 'u1', query: '常驻城市 北京 广州' });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.entry.id).toBe(newEntry.id);
      expect(hits[0]?.entry.content).toContain('广州');
    } finally {
      store.close();
    }
  });
});

describe('memory 工具与 AgentRuntime 跨会话召回及权限拦截', () => {
  it('同一用户跨会话通过 memory 工具完成保存、检索与读取，并拦截跨项目与参数伪造', async () => {
    const llm = new ScriptedLLMClient([
      // 窗口 1（项目 Alpha）：保存全局偏好 + 项目事实
      {
        content: null,
        toolCalls: [
          {
            id: 'm1',
            name: 'memory',
            arguments: JSON.stringify({
              action: 'save',
              scope: 'global',
              kind: 'semantic',
              title: '技术栈偏好',
              content: '日常开发优先使用 TypeScript 与 pnpm，避免重量级框架。',
              tags: ['TypeScript', 'pnpm'],
              importance: 4,
            }),
          },
          {
            id: 'm2',
            name: 'memory',
            arguments: JSON.stringify({
              action: 'save',
              kind: 'semantic',
              title: 'Alpha 构建命令',
              content: 'Alpha 仓库发布前必须运行 pnpm typecheck 和 pnpm test。',
              tags: ['Alpha', '构建'],
            }),
          },
        ],
      },
      { content: '已为你记录全局技术栈偏好和 Alpha 项目构建规范。', toolCalls: [] },

      // 窗口 2（同一用户、项目 Beta）：按需搜索并读取全局偏好；尝试伪造 userId 参数被拦截
      {
        content: null,
        toolCalls: [
          {
            id: 'm3',
            name: 'memory',
            arguments: '{"action":"search","query":"TypeScript pnpm 偏好"}',
          },
          {
            id: 'm_hack',
            name: 'memory',
            arguments: '{"action":"list","userId":"other-user"}',
          },
        ],
      },
      {
        content: null,
        toolCalls: [
          {
            id: 'm4',
            name: 'memory',
            arguments: '{"action":"read","id":"mem-1"}',
          },
          // 尝试跨项目读取 Alpha 的项目记忆 mem-2，应被硬代码拦截
          {
            id: 'm5',
            name: 'memory',
            arguments: '{"action":"read","id":"mem-2"}',
          },
        ],
      },
      { content: '查到你的长期偏好是使用 TypeScript 与 pnpm。', toolCalls: [] },
    ]);

    const { runtime } = createDefaultRuntime({
      llm,
      weatherProvider: new MockWeatherProvider(),
      maxSteps: 6,
    });

    try {
      runtime.createSession({ id: 'win-1', userId: 'tim', projectPath: '/work/alpha' });
      runtime.createSession({ id: 'win-2', userId: 'tim', projectPath: '/work/beta' });

      const r1 = await runtime.chat(
        'win-1',
        '记住我常用 TypeScript 和 pnpm，Alpha 发布前要跑 typecheck',
      );
      expect(r1.status).toBe('completed');

      const r2 = await runtime.chat('win-2', '我平时习惯用什么技术栈？');
      expect(r2.status).toBe('completed');
      expect(r2.answer).toContain('TypeScript');

      const toolResults = r2.traces.filter((t) => t.type === 'tool_result');
      // m3 search 成功命中 mem-1
      expect(toolResults[0]?.payload.ok).toBe(true);
      expect(String(toolResults[0]?.payload.outputPreview)).toContain('mem-1');
      // m_hack 参数伪造被 Schema 拒绝
      expect(toolResults[1]?.payload.ok).toBe(false);
      expect(String(toolResults[1]?.payload.error)).toContain('未定义参数 "userId"');
      // m4 read 全局记忆 mem-1 成功
      expect(toolResults[2]?.payload.ok).toBe(true);
      // m5 read 跨项目记忆 mem-2 被硬拦截
      expect(toolResults[3]?.payload.ok).toBe(false);
      expect(String(toolResults[3]?.payload.error)).toContain('禁止跨项目访问');
    } finally {
      runtime.dispose();
    }
  });

  it('createDefaultRuntime 默认启用简要记忆 Hook，随系统提示词注入、不污染历史且严格不超过 4000 字', async () => {
    const llm = new ScriptedLLMClient([
      { content: '收到，直接按简短风格回答。', toolCalls: [] },
      { content: '超量记忆测试通过。', toolCalls: [] },
    ]);
    const { runtime, memoryStore } = createDefaultRuntime({
      llm,
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      memoryStore.save({
        userId: 'tim',
        kind: 'semantic',
        title: '回答偏好',
        content: '回答保持简短直接，不使用比喻和多余客套。',
        tags: ['风格'],
      });

      runtime.createSession({ id: 'idx-1', userId: 'tim' });
      const res1 = await runtime.chat('idx-1', '你好');
      expect(res1.status).toBe('completed');

      const req1Messages = llm.requests[0]!.messages;
      // 静态 system 消息保持原样，紧随其后的独立 system 块注入简要记忆
      expect(req1Messages[0]?.role).toBe('system');
      expect(req1Messages[0]?.content).not.toContain('[简要长期记忆]');
      expect(req1Messages[1]?.role).toBe('system');
      expect(req1Messages[1]?.content).toContain('[简要长期记忆]');
      expect(req1Messages[1]?.content).toContain('回答偏好');
      expect(req1Messages[1]!.content!.length).toBeLessThanOrEqual(4000);
      // 持久化历史未被注入文本污染
      expect(runtime.getMessages('idx-1').some((m) => m.content?.includes('[简要长期记忆]'))).toBe(
        false,
      );

      // 写入大量记忆验证 4000 字硬上限
      for (let i = 0; i < 60; i += 1) {
        memoryStore.save({
          userId: 'tim',
          kind: 'semantic',
          title: `长期规范条目编号_${i}`,
          content: `这是第 ${i} 条很长的项目工程规范和背景说明，`.repeat(8),
          tags: ['规范', `tag${i}`],
        });
      }

      const res2 = await runtime.chat('idx-1', '再测试一次上限');
      expect(res2.status).toBe('completed');
      const briefMsg = llm.requests[1]!.messages[1]!;
      expect(briefMsg.role).toBe('system');
      expect(briefMsg.content).toContain('[简要长期记忆]');
      expect(briefMsg.content).toContain('部分记忆因长度上限省略');
      expect(briefMsg.content!.length).toBeLessThanOrEqual(4000);
    } finally {
      runtime.dispose();
    }
  });
});

describe('独立记忆整理循环 runMemoryDreamLoop（全 CRUD 权限、隔离与定时调度）', () => {
  it('Dream Agent 拥有当前作用域完整增删查改权限，且与外部业务工具严格隔离', async () => {
    const store = new SqliteMemoryStore();
    try {
      const m1 = store.save({
        userId: 'tim',
        projectPath: '/repo/harness',
        kind: 'episodic',
        title: '测试命令记录 1',
        content: '每次改代码后都用 pnpm test 跑 vitest。',
        tags: ['test'],
      });
      const m2 = store.save({
        userId: 'tim',
        projectPath: '/repo/harness',
        kind: 'episodic',
        title: '测试命令记录 2',
        content: '改完源码记得跑 pnpm test 验证全部用例。',
        tags: ['vitest'],
      });
      const mOldCity = store.save({
        userId: 'tim',
        projectPath: '/repo/harness',
        kind: 'semantic',
        title: '仓库目标节点版本',
        content: '项目要求 Node 20。',
      });
      const mGarbage = store.save({
        userId: 'tim',
        projectPath: '/repo/harness',
        kind: 'episodic',
        title: '无效测试涂鸦',
        content: 'asdfghjkl 临时测试乱码。',
      });
      // 另一个项目的记忆，不应被本次整理看见或修改
      const mOtherProject = store.save({
        userId: 'tim',
        projectPath: '/repo/other',
        kind: 'semantic',
        title: '其他项目配置',
        content: '不要动这条记录。',
      });

      const dreamLlm = new ScriptedLLMClient([
        // 第 1 步：自主 list 索引
        {
          content: null,
          toolCalls: [{ id: 'd1', name: 'memory_dream', arguments: '{"action":"list"}' }],
        },
        // 第 2 步：自主执行合并、冲突替代、硬删除，并验证跨项目删除被拒绝
        {
          content: null,
          toolCalls: [
            {
              id: 'd2',
              name: 'memory_dream',
              arguments: JSON.stringify({
                action: 'merge',
                sourceIds: [m1.id, m2.id],
                kind: 'semantic',
                title: '项目测试约定',
                content: '每次修改源码后使用 pnpm test 运行 vitest 回归测试。',
                tags: ['test', 'vitest'],
                importance: 4,
              }),
            },
            {
              id: 'd3',
              name: 'memory_dream',
              arguments: JSON.stringify({
                action: 'supersede',
                id: mOldCity.id,
                kind: 'semantic',
                title: '仓库目标 Node 版本',
                content: '项目需要 Node >= 22.5 以使用内置 node:sqlite。',
              }),
            },
            {
              id: 'd4',
              name: 'memory_dream',
              arguments: JSON.stringify({ action: 'delete', id: mGarbage.id }),
            },
            {
              id: 'd5_cross',
              name: 'memory_dream',
              arguments: JSON.stringify({ action: 'delete', id: mOtherProject.id }),
            },
          ],
        },
        // 第 3 步：输出总结
        {
          content: '已完成整理：合并 2 条测试记录，更新 Node 版本事实，删除 1 条无效乱码。',
          toolCalls: [],
        },
      ]);

      const observed: TraceEvent[] = [];
      const res = await runMemoryDreamLoop({
        userId: 'tim',
        projectPath: '/repo/harness',
        store,
        llm: dreamLlm,
        onTrace: (e) => observed.push(e),
      });

      expect(res.status).toBe('completed');
      expect(res.loopName).toBe(MEMORY_DREAM_LOOP_NAME);
      expect(res.usedFallback).toBe(false);
      expect(res.mutations).toMatchObject({
        merged: 1,
        superseded: 1,
        deleted: 1,
      });

      // 验证工具隔离：模型只能看到 memory_dream，完全看不到 todo / weather / calculator
      expect(dreamLlm.requests[0]!.tools?.map((t) => t.name)).toEqual(['memory_dream']);

      // 验证增删查改结果
      expect(store.get('tim', m1.id)?.status).toBe('archived');
      expect(store.get('tim', m2.id)?.status).toBe('archived');
      expect(store.get('tim', mOldCity.id)?.status).toBe('superseded');
      expect(store.get('tim', mGarbage.id)).toBeUndefined();
      // 跨项目条目被硬隔离保护，未被删除
      expect(store.get('tim', mOtherProject.id)?.status).toBe('active');

      // dirty 状态归零，Trace 全部属于 memory_dream
      expect(store.getDreamState('tim', '/repo/harness').dirty).toBe(false);
      expect(observed.every((e) => e.loopName === MEMORY_DREAM_LOOP_NAME)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('整理模型报错时自动降级为确定性规则去重合并，保证定时任务稳定', async () => {
    const store = new SqliteMemoryStore();
    try {
      store.save({
        userId: 'tim',
        kind: 'semantic',
        title: '重复记录 A',
        content: '喜欢简短直接的中文技术文档。',
        tags: ['文档'],
      });
      store.save({
        userId: 'tim',
        kind: 'semantic',
        title: '重复记录 B',
        content: '喜欢简短直接的中文技术文档。',
        tags: ['风格'],
      });

      const failingLlm = new ScriptedLLMClient([new Error('上游整理模型暂时不可用')]);
      const res = await runMemoryDreamLoop({
        userId: 'tim',
        store,
        llm: failingLlm,
      });

      expect(res.status).toBe('completed');
      expect(res.usedFallback).toBe(true);
      expect(res.mutations.merged).toBe(1);
      const actives = store.list({ userId: 'tim', status: 'active' });
      expect(actives).toHaveLength(1);
      expect(actives[0]?.tags.sort()).toEqual(['文档', '风格']);
      expect(store.getDreamState('tim').dirty).toBe(false);
    } finally {
      store.close();
    }
  });

  it('AgentRuntime 支持 dirty 跳过、同作用域整理互斥锁与周期性自动整理调度', async () => {
    let releaseDream!: () => void;
    const dreamGate = new Promise<void>((resolve) => {
      releaseDream = resolve;
    });

    const dreamLlm = new ScriptedLLMClient([
      async () => {
        await dreamGate;
        return { content: '首次手动整理完成。', toolCalls: [] };
      },
      async () => ({ content: '定时任务自动整理完成。', toolCalls: [] }),
    ]);

    const { runtime, memoryStore } = createDefaultRuntime({
      llm: dreamLlm,
      weatherProvider: new MockWeatherProvider(),
    });

    try {
      memoryStore.save({
        userId: 'tim',
        kind: 'semantic',
        title: '常用系统',
        content: '主力开发环境为 Windows PowerShell 与 Omarchy Linux。',
      });

      // 同作用域并发触发两次 dreamMemory，应复用同一运行实例，只发起 1 次 LLM 调用
      const p1 = runtime.dreamMemory({ userId: 'tim' });
      const p2 = runtime.dreamMemory({ userId: 'tim' });
      releaseDream();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(r2);
      expect(r1.status).toBe('completed');
      expect(dreamLlm.requests).toHaveLength(1);

      // 无新变更时 onlyIfDirty 直接跳过，不白烧 Token
      const skipped = await runtime.dreamMemory({ userId: 'tim', onlyIfDirty: true });
      expect(skipped.status).toBe('skipped');
      expect(dreamLlm.requests).toHaveLength(1);

      // 再次写入新记忆标脏，测试周期调度器自动触发整理
      memoryStore.save({
        userId: 'tim',
        kind: 'episodic',
        title: '新增记录',
        content: '今天刚完成了 SQLite 记忆层实现。',
      });
      expect(memoryStore.getDreamState('tim').dirty).toBe(true);

      const started = runtime.startMemoryDreamScheduler({ intervalMs: 30 });
      expect(started).toBe(true);
      expect(runtime.isMemoryDreamSchedulerRunning()).toBe(true);

      // 等待定时调度跑完一次
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      runtime.stopMemoryDreamScheduler();
      expect(runtime.isMemoryDreamSchedulerRunning()).toBe(false);

      expect(memoryStore.getDreamState('tim').dirty).toBe(false);
      expect(dreamLlm.requests).toHaveLength(2);
    } finally {
      runtime.dispose();
    }
  });
});
