import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultRuntime } from '../src/runtime/index.js';
import { FileSessionTranscriptStore } from '../src/session/transcript-store.js';
import { MockWeatherProvider } from '../src/tools/weather.js';
import { ScriptedLLMClient } from './fake-llm.js';

describe('会话记录 JSONL 落盘、重启恢复与 AI 历史会话检索', () => {
  it('将每个会话追加写入独立 JSONL 文件，重启后自动恢复历史与 TodoStore 一致性并支持删档', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-sessions-'));
    const sessionsDir = join(dir, 'sessions');

    try {
      // 进程 1：创建双会话、对话、压缩、关闭
      const llm1 = new ScriptedLLMClient([
        { content: '第一轮答复：报销需附电子发票。', toolCalls: [] },
        { content: '第二轮答复：周报在周五 18:00 前发群里。', toolCalls: [] },
        { content: '已记下你的设计评审会议。', toolCalls: [] },
      ]);
      const { runtime: rt1 } = createDefaultRuntime({
        llm: llm1,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
      });

      rt1.createSession({
        id: 'win-1',
        userId: 'tim',
        projectPath: '/repo/app',
        title: '报销与周报',
      });
      rt1.createSession({
        id: 'win-2',
        userId: 'tim',
        projectPath: '/repo/app',
        title: '归档会议',
      });

      await rt1.chat('win-1', '公司报销需要什么材料？');
      await rt1.chat('win-1', '周报什么时候提交？');
      await rt1.compactSession('win-1', {
        keepRecentTurns: 1,
        llm: new ScriptedLLMClient([{ content: '摘要：报销需附电子发票。', toolCalls: [] }]),
      });

      await rt1.chat('win-2', '记一下明天下午设计评审');
      rt1.closeSession('win-2');
      rt1.dispose();

      // 验证 JSONL 文件存在且按行写入
      const win1File = join(sessionsDir, 'win-1.jsonl');
      const win2File = join(sessionsDir, 'win-2.jsonl');
      expect(existsSync(win1File)).toBe(true);
      expect(existsSync(win2File)).toBe(true);
      const win1Lines = readFileSync(win1File, 'utf8').trim().split('\n');
      expect(win1Lines.length).toBeGreaterThanOrEqual(4);
      expect(JSON.parse(win1Lines[0]!).type).toBe('session_meta');

      // 进程 2：重启加载同一 sessionsDir
      const llm2 = new ScriptedLLMClient([
        { content: '根据上次压缩后的上下文，电子发票不能少。', toolCalls: [] },
      ]);
      const { runtime: rt2 } = createDefaultRuntime({
        llm: llm2,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
      });

      try {
        expect(rt2.hasSession('win-1')).toBe(true);
        expect(rt2.hasSession('win-2')).toBe(true);
        expect(rt2.getSession('win-1').metadata.status).toBe('idle');
        expect(rt2.getSession('win-1').hasCompactionSummary).toBe(true);
        expect(rt2.getSession('win-2').metadata.status).toBe('closed');
        // 附属资源（TodoStore）同步恢复，保持 1-to-1 一致
        expect(rt2.verifyConsistency()).toEqual({ ok: true, issues: [] });

        // 重启后可在 win-1 直接续聊
        const resumed = await rt2.chat('win-1', '报销发票还有补充吗？');
        expect(resumed.status).toBe('completed');
        expect(
          llm2.requests[0]!.messages.some((m) => m.content?.includes('报销需附电子发票')),
        ).toBe(true);

        // 删除 win-2 同步清除磁盘 JSONL
        rt2.deleteSession('win-2');
        expect(existsSync(win2File)).toBe(false);
        expect(rt2.verifyConsistency()).toEqual({ ok: true, issues: [] });
      } finally {
        rt2.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('崩溃留下残缺 JSONL 尾行时安全忽略坏行，已落盘前缀完整恢复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-crash-'));
    try {
      const store = new FileSessionTranscriptStore({ dir });
      const now = new Date().toISOString();
      store.saveSessionCreated(
        {
          id: 'crash-1',
          userId: 'tim',
          title: '崩溃恢复测试',
          status: 'idle',
          createdAt: now,
          updatedAt: now,
        },
        [{ role: 'system', content: '系统指令' }],
      );
      store.appendMessages('crash-1', [
        { role: 'user', content: '第一句已落盘' },
        { role: 'assistant', content: '答复已落盘' },
      ]);
      // 模拟断电截断半行 JSON
      appendFileSync(store.getSessionFilePath('crash-1'), '{"type":"message","broken_json', 'utf8');

      const loaded = store.loadAllSessions();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.messages).toHaveLength(3);
      expect(loaded[0]?.messages[2]?.content).toBe('答复已落盘');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('主对话 AI 通过 memory 工具检索并分页读取落盘会话文件，并拦截跨用户与跨项目越权', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-search-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    try {
      // 进程 1：写入 3 个不同作用域的会话记录
      const { runtime: rt1 } = createDefaultRuntime({
        llm: new ScriptedLLMClient([
          { content: '差旅报销需要在飞书审批单附上增值税电子发票与行程单。', toolCalls: [] },
          { content: 'Beta 项目部署在 9090 端口。', toolCalls: [] },
          { content: 'Bob 的私人报销记录。', toolCalls: [] },
        ]),
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
      });

      rt1.createSession({
        id: 'old-alpha',
        userId: 'tim',
        projectPath: '/work/alpha',
        title: '差旅报销咨询',
      });
      rt1.createSession({
        id: 'old-beta',
        userId: 'tim',
        projectPath: '/work/beta',
        title: 'Beta 运维记录',
      });
      rt1.createSession({
        id: 'bob-sess',
        userId: 'bob',
        projectPath: '/work/alpha',
        title: 'Bob 会话',
      });

      await rt1.chat('old-alpha', '差旅报销流程要交哪些单据？');
      await rt1.chat('old-beta', 'Beta 部署端口是多少？');
      await rt1.chat('bob-sess', '我的差旅报销单号是多少？');
      rt1.dispose();

      // 进程 2：Tim 在 Alpha 新窗口追问旧问题，AI 调用 search_sessions + read_session 查落盘文件
      const llm2 = new ScriptedLLMClient([
        {
          content: null,
          toolCalls: [
            {
              id: 's1',
              name: 'memory',
              arguments:
                '{"action":"search_sessions","query":"差旅报销 单据 发票","excludeCurrentSession":true}',
            },
          ],
        },
        {
          content: null,
          toolCalls: [
            {
              id: 's2',
              name: 'memory',
              arguments:
                '{"action":"read_session","targetSessionId":"old-alpha","offset":0,"limit":10}',
            },
            // 越权读其他项目会话 old-beta
            {
              id: 's3_cross_proj',
              name: 'memory',
              arguments: '{"action":"read_session","targetSessionId":"old-beta"}',
            },
            // 越权读其他用户会话 bob-sess
            {
              id: 's4_cross_user',
              name: 'memory',
              arguments: '{"action":"read_session","targetSessionId":"bob-sess"}',
            },
          ],
        },
        {
          content: '翻查你之前的会话记录，差旅报销需要在飞书审批单附上增值税电子发票与行程单。',
          toolCalls: [],
        },
      ]);

      const { runtime: rt2 } = createDefaultRuntime({
        llm: llm2,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
      });

      try {
        rt2.createSession({
          id: 'new-alpha',
          userId: 'tim',
          projectPath: '/work/alpha',
          title: '新窗口追问',
        });
        const res = await rt2.chat('new-alpha', '我半个月前问过你差旅报销要交什么单据来着？');
        expect(res.status).toBe('completed');
        expect(res.answer).toContain('电子发票');

        const toolResults = res.traces.filter((t) => t.type === 'tool_result');
        // s1 检索只命中 old-alpha，不泄露 old-beta 与 bob-sess
        expect(toolResults[0]?.payload.ok).toBe(true);
        expect(String(toolResults[0]?.payload.outputPreview)).toContain('old-alpha');
        expect(String(toolResults[0]?.payload.outputPreview)).not.toContain('bob-sess');
        expect(String(toolResults[0]?.payload.outputPreview)).not.toContain('old-beta');
        // s2 正常读取 old-alpha
        expect(toolResults[1]?.payload.ok).toBe(true);
        // s3 跨项目越权被拦截
        expect(toolResults[2]?.payload.ok).toBe(false);
        expect(String(toolResults[2]?.payload.error)).toContain('禁止跨项目读取');
        // s4 跨用户越权被拦截
        expect(toolResults[3]?.payload.ok).toBe(false);
        expect(String(toolResults[3]?.payload.error)).toContain('禁止越权读取');
      } finally {
        rt2.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('记忆整理循环（memory_dream）可只读检索历史会话文件并补录遗漏的长期记忆', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-dream-sess-'));
    const sessionsDir = join(dir, 'sessions');

    try {
      const chatLlm = new ScriptedLLMClient([
        { content: '明白，以后代码评审我都优先看边界条件和类型安全。', toolCalls: [] },
      ]);
      const { runtime, memoryStore } = createDefaultRuntime({
        llm: chatLlm,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
      });

      try {
        runtime.createSession({
          id: 'chat-1',
          userId: 'tim',
          projectPath: '/repo/core',
          title: '评审习惯',
        });
        await runtime.chat('chat-1', '以后帮我做代码评审时，重点盯边界条件和类型安全，不用夸我。');

        // 此时记忆库还是空的，但会话文件已落盘
        expect(
          memoryStore.list({ userId: 'tim', projectPath: '/repo/core', scope: 'project' }),
        ).toHaveLength(0);

        const dreamLlm = new ScriptedLLMClient([
          {
            content: null,
            toolCalls: [
              { id: 'd1', name: 'memory_dream', arguments: '{"action":"list_sessions"}' },
            ],
          },
          {
            content: null,
            toolCalls: [
              {
                id: 'd2',
                name: 'memory_dream',
                arguments:
                  '{"action":"read_session","targetSessionId":"chat-1","offset":0,"limit":10}',
              },
            ],
          },
          {
            content: null,
            toolCalls: [
              {
                id: 'd3',
                name: 'memory_dream',
                arguments: JSON.stringify({
                  action: 'save',
                  kind: 'semantic',
                  title: '代码评审偏好',
                  content: '代码评审重点关注边界条件和类型安全，不需要客套夸奖。',
                  tags: ['评审', '偏好'],
                  importance: 4,
                }),
              },
            ],
          },
          { content: '已从历史会话 chat-1 补录 1 条代码评审偏好。', toolCalls: [] },
        ]);

        const dreamRes = await runtime.dreamMemory({
          userId: 'tim',
          projectPath: '/repo/core',
          llm: dreamLlm,
        });

        expect(dreamRes.status).toBe('completed');
        expect(dreamRes.mutations.saved).toBe(1);
        const saved = memoryStore.list({
          userId: 'tim',
          projectPath: '/repo/core',
          scope: 'project',
        });
        expect(saved).toHaveLength(1);
        expect(saved[0]?.title).toBe('代码评审偏好');
      } finally {
        runtime.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
