#!/usr/bin/env node
import 'dotenv/config';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import {
  createDefaultRuntime,
  DEFAULT_MEMORY_DREAM_INTERVAL_MS,
  type MemoryStatus,
  type TraceEvent,
} from './index.js';

function printTrace(event: TraceEvent): void {
  if (event.type === 'tool_call') {
    console.log(
      `  [${event.sessionId}][${event.loopName}#${event.step}][ToolCall] ${String(event.payload.toolName)} ${JSON.stringify(event.payload.arguments)}`,
    );
  } else if (event.type === 'tool_result') {
    const status = event.payload.ok ? 'OK' : 'ERR';
    console.log(
      `  [${event.sessionId}][${event.loopName}#${event.step}][ToolResult:${status}] (${event.durationMs ?? 0}ms) ${String(event.payload.outputPreview)}`,
    );
  } else if (event.type === 'compaction_end') {
    console.log(
      `  [${event.sessionId}][compaction] 压缩 ${String(event.payload.compactedTurnCount)} 轮 (${String(event.payload.beforeChars)} -> ${String(event.payload.afterChars)} chars)`,
    );
  } else if (event.type === 'memory_dream_end') {
    console.log(
      `  [${event.sessionId}][memory_dream] 整理完成 (降级=${String(event.payload.usedFallback)}) ${JSON.stringify(event.payload.mutations)}`,
    );
  }
}

function printHelp(): void {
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
      '  /close [id]                 关闭会话（冻结为只读归档）',
      '  /delete <id>                删除会话并同步销毁待办',
      '  /help                       查看指令帮助',
      '  /exit                       退出程序',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const maxSteps = process.env.AGENT_MAX_STEPS ? Number(process.env.AGENT_MAX_STEPS) : 8;
  const dbPath = process.env.AGENT_MEMORY_DB?.trim() || ':memory:';
  const sessionsDir = process.env.AGENT_SESSIONS_DIR?.trim() || undefined;
  const projectPath = process.env.AGENT_PROJECT_PATH?.trim() || undefined;
  const dreamIntervalMinRaw = process.env.AGENT_MEMORY_DREAM_INTERVAL_MIN;
  const dreamIntervalMs =
    dreamIntervalMinRaw !== undefined && Number.isFinite(Number(dreamIntervalMinRaw))
      ? Math.max(0, Number(dreamIntervalMinRaw)) * 60 * 1000
      : DEFAULT_MEMORY_DREAM_INTERVAL_MS;

  const { runtime, todoStore, memoryStore } = createDefaultRuntime({
    maxSteps: Number.isFinite(maxSteps) ? maxSteps : 8,
    memoryStoreOptions: { dbPath },
    sessionsDir,
    memoryDreamSchedule: dreamIntervalMs > 0 ? { intervalMs: dreamIntervalMs } : false,
    onTrace: printTrace,
  });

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
      title: '窗口1',
      projectPath,
    });
    activeSessionId = initial.id;
  }

  const rl = readline.createInterface({ input, output });
  const dreamInfo =
    dreamIntervalMs > 0
      ? `自动整理：每 ${Math.round(dreamIntervalMs / 60_000)} 分钟`
      : '自动整理：已关闭';
  const sessionStorageInfo = sessionsDir ? `会话目录：${sessionsDir}` : '会话存储：内存';
  const resumeHint =
    restoredSessions.length > 0 ? `，已恢复 ${restoredSessions.length} 个历史会话` : '';
  console.log(
    `Agent Runtime CLI 已启动，当前会话：${activeSessionId}（记忆库：${dbPath}，${sessionStorageInfo}，${dreamInfo}${resumeHint}）。输入 /help 查看指令。`,
  );

  try {
    while (true) {
      const line = (await rl.question(`\n[${activeSessionId}] 你> `)).trim();
      if (!line) {
        continue;
      }
      if (line === '/exit' || line === '/quit') {
        break;
      }
      if (line === '/help') {
        printHelp();
        continue;
      }

      if (line === '/sessions') {
        for (const s of runtime.listSessions()) {
          const mark = s.metadata.id === activeSessionId ? '*' : ' ';
          const todoInfo = s.resources.todo as
            | { count?: number; pendingCount?: number }
            | undefined;
          const totalTodos = todoInfo?.count ?? 0;
          const pendingTodos = todoInfo?.pendingCount ?? 0;
          console.log(
            `${mark} ${s.metadata.id} | ${s.metadata.title} | ${s.metadata.status} | 消息:${s.messageCount} | 待办:${pendingTodos}/${totalTodos} | 摘要:${s.hasCompactionSummary ? '有' : '无'}`,
          );
        }
        continue;
      }

      if (line.startsWith('/new')) {
        const title = line.slice('/new'.length).trim() || undefined;
        const created = runtime.createSession({ title, projectPath });
        activeSessionId = created.id;
        console.log(`已创建并切换到新会话：${created.id}（${created.title}）`);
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
          console.log(`已切换到会话：${snap.metadata.id}（状态：${snap.metadata.status}）`);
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
          console.log(`用户 ${snap.metadata.userId} 在状态 ${status} 下暂无记忆。`);
        } else {
          for (const item of items) {
            const pinMark = item.pinned ? '[置顶]' : '';
            const scopeMark = item.projectPath ? 'project' : 'global';
            const tagText = item.tags.length > 0 ? ` [${item.tags.join(', ')}]` : '';
            console.log(
              `  ${item.id} | ${item.kind}/${scopeMark} | ${item.status}${pinMark} | 重要:${item.importance} | 命中:${item.accessCount} | ${item.title}${tagText}`,
            );
          }
        }
        continue;
      }

      if (line === '/dream') {
        try {
          const snap = runtime.getSession(activeSessionId);
          const result = await runtime.dreamMemory({
            userId: snap.metadata.userId,
            projectPath: snap.metadata.projectPath,
          });
          console.log(
            `记忆整理完成（${result.status}，${result.steps} 步，降级=${result.usedFallback}）：${result.summary}`,
          );
          console.log(`  变更统计：${JSON.stringify(result.mutations)}`);
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line === '/compact') {
        try {
          const compacted = await runtime.compactSession(activeSessionId);
          if (!compacted.compacted) {
            console.log('当前历史较短，无需压缩。');
          } else {
            console.log(
              `压缩完成：已折叠 ${compacted.compactedTurnCount} 轮（降级=${compacted.usedFallback}）。`,
            );
          }
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line.startsWith('/close')) {
        const targetId = line.slice('/close'.length).trim() || activeSessionId;
        try {
          const closed = runtime.closeSession(targetId);
          console.log(`会话 ${closed.id} 已关闭（只读归档，待办已冻结）。`);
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
          console.log(`会话 ${targetId} 及其待办已删除。`);
          if (targetId === activeSessionId) {
            const remaining = runtime.listSessions();
            if (remaining[0]) {
              activeSessionId = remaining[0].metadata.id;
              console.log(`已自动切换至会话：${activeSessionId}`);
            } else {
              const created = runtime.createSession({ title: '默认窗口', projectPath });
              activeSessionId = created.id;
              console.log(`无剩余会话，已新建默认会话：${activeSessionId}`);
            }
          }
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      try {
        const result = await runtime.chat(activeSessionId, line);
        console.log(`\nAgent (${result.status}, ${result.steps} step)> ${result.answer}`);
      } catch (err) {
        console.log(`\n无法发送：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    runtime.dispose();
    rl.close();
  }
}

main().catch((err) => {
  console.error('启动失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
