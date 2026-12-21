import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  HookRegistry,
  OpenAIAdapter,
  SessionManager,
  ToolRegistry,
  createDefaultTools,
  createToolOutputTruncationHook,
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
  }
}

function printHelp(): void {
  console.log(
    [
      '可用指令：',
      '  /new [标题]      创建新会话并切换过去',
      '  /sessions        列出所有会话及待办统计',
      '  /switch <id>     切换到指定会话继续聊',
      '  /todos           查看当前会话的专属待办',
      '  /compact         对当前会话执行上下文压缩',
      '  /close [id]      关闭会话（冻结为只读归档）',
      '  /delete <id>     删除会话并同步销毁待办',
      '  /help            查看指令帮助',
      '  /exit            退出程序',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const maxSteps = process.env.AGENT_MAX_STEPS ? Number(process.env.AGENT_MAX_STEPS) : 8;
  const llm = new OpenAIAdapter();
  const { tools, todoStore } = createDefaultTools();
  const registry = new ToolRegistry().registerMany(tools);
  const hooks = new HookRegistry().register(createToolOutputTruncationHook(4000));

  const manager = new SessionManager({
    llm,
    registry,
    todoStore,
    hooks,
    maxSteps: Number.isFinite(maxSteps) ? maxSteps : 8,
    onTrace: printTrace,
  });

  const initial = manager.createSession({ id: 'win-1', title: '窗口1' });
  let activeSessionId = initial.id;

  const rl = readline.createInterface({ input, output });
  console.log(`ReAct Agent CLI 已启动，当前会话：${activeSessionId}。输入 /help 查看多会话指令。`);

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
        for (const s of manager.listSessions()) {
          const mark = s.metadata.id === activeSessionId ? '*' : ' ';
          console.log(
            `${mark} ${s.metadata.id} | ${s.metadata.title} | ${s.metadata.status} | 消息:${s.messageCount} | 待办:${s.pendingTodoCount}/${s.todoCount} | 摘要:${s.hasCompactionSummary ? '有' : '无'}`,
          );
        }
        continue;
      }

      if (line.startsWith('/new')) {
        const title = line.slice('/new'.length).trim() || undefined;
        const created = manager.createSession({ title });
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
          const snap = manager.getSession(targetId);
          activeSessionId = snap.metadata.id;
          console.log(`已切换到会话：${snap.metadata.id}（状态：${snap.metadata.status}）`);
        } catch (err) {
          console.log(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (line === '/todos') {
        const todos = manager.getTodos(activeSessionId);
        if (todos.length === 0) {
          console.log(`会话 ${activeSessionId} 暂无待办。`);
        } else {
          for (const item of todos) {
            console.log(`  [${item.done ? 'x' : ' '}] #${item.id} ${item.title}`);
          }
        }
        continue;
      }

      if (line === '/compact') {
        try {
          const compacted = await manager.compactSession(activeSessionId);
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
          const closed = manager.closeSession(targetId);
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
          manager.deleteSession(targetId);
          console.log(`会话 ${targetId} 及其待办已删除。`);
          if (targetId === activeSessionId) {
            const remaining = manager.listSessions();
            if (remaining[0]) {
              activeSessionId = remaining[0].metadata.id;
              console.log(`已自动切换至会话：${activeSessionId}`);
            } else {
              const created = manager.createSession({ title: '默认窗口' });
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
        const result = await manager.chat(activeSessionId, line);
        console.log(`\nAgent (${result.status}, ${result.steps} step)> ${result.answer}`);
      } catch (err) {
        console.log(`\n无法发送：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('启动失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
