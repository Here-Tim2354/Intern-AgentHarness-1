import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { StructuredLogger } from '../logging/logger.js';
import { isValidLogLevel } from '../logging/sinks.js';
import type { AgentRuntime } from '../runtime/agent-runtime.js';
import {
  runSimulationSuite,
  type SimulationProgress,
  type SimulationReport,
} from '../simulation/runner.js';
import type { TodoStore } from '../tools/todo.js';
import type {
  LogEntry,
  LogLevel,
  MemoryStatus,
  MemoryStore,
  Message,
  SessionTranscriptStore,
} from '../types/index.js';

export type TuiTab = 'chat' | 'logs' | 'sessions' | 'memory' | 'sim';

const TABS: ReadonlyArray<{ id: TuiTab; label: string }> = [
  { id: 'chat', label: '1 对话' },
  { id: 'logs', label: '2 日志' },
  { id: 'sessions', label: '3 会话' },
  { id: 'memory', label: '4 记忆' },
  { id: 'sim', label: '5 压测' },
];

export interface TuiAppProps {
  runtime: AgentRuntime;
  todoStore: TodoStore;
  memoryStore: MemoryStore;
  sessionStore: SessionTranscriptStore;
  logger: StructuredLogger;
  initialSessionId: string;
  mode: 'live' | 'sim';
  dbPath: string;
  sessionsDir?: string;
  logFile?: string;
  projectPath?: string;
  dreamIntervalMin: number;
  onExit?: () => void;
}

function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60)
  ) {
    return 2;
  }
  return 1;
}

function clip(text: string, maxCols: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  let width = 0;
  let result = '';
  for (const ch of clean) {
    const w = charDisplayWidth(ch);
    if (width + w > Math.max(2, maxCols - 1)) {
      return `${result}…`;
    }
    result += ch;
    width += w;
  }
  return result;
}

function levelColor(level: LogLevel): 'gray' | 'cyan' | 'yellow' | 'red' {
  switch (level) {
    case 'debug':
      return 'gray';
    case 'info':
      return 'cyan';
    case 'warn':
      return 'yellow';
    case 'error':
      return 'red';
  }
}

function renderProgressBar(done: number, total: number, width = 24): string {
  const ratio = total > 0 ? Math.min(1, done / total) : 0;
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
}

function formatMessageRow(
  msg: Message,
  maxWidth: number,
): { roleLabel: string; text: string; muted: boolean } {
  if (msg.role === 'user') {
    return { roleLabel: '你', text: clip(msg.content, maxWidth), muted: false };
  }
  if (msg.role === 'assistant') {
    if (msg.toolCalls?.length) {
      const names = msg.toolCalls.map((c) => `${c.name}(${clip(c.rawArguments, 40)})`).join(', ');
      return { roleLabel: '调用', text: clip(names, maxWidth), muted: true };
    }
    const prefix = msg.steered ? '[转向] ' : '';
    return {
      roleLabel: 'Agent',
      text: clip(`${prefix}${msg.content ?? ''}`, maxWidth),
      muted: false,
    };
  }
  if (msg.role === 'tool') {
    const tag = msg.isError ? 'ERR' : 'OK';
    return {
      roleLabel: '工具',
      text: clip(`[${msg.toolName}:${tag}] ${msg.content}`, maxWidth),
      muted: true,
    };
  }
  return { roleLabel: '系统', text: clip(msg.content, maxWidth), muted: true };
}

export function TuiApp(props: TuiAppProps) {
  const {
    runtime,
    todoStore,
    memoryStore,
    sessionStore,
    logger,
    initialSessionId,
    mode,
    dbPath,
    sessionsDir,
    logFile,
    projectPath,
    dreamIntervalMin,
    onExit,
  } = props;

  const { exit } = useApp();
  const { stdout } = useStdout();
  const stdoutCols =
    stdout && 'columns' in stdout && typeof stdout.columns === 'number' ? stdout.columns : 100;
  const termWidth = Math.max(72, stdoutCols - 2);
  const divider = '─'.repeat(termWidth);

  const [activeTab, setActiveTab] = useState<TuiTab>('chat');
  const [activeSessionId, setActiveSessionId] = useState<string>(initialSessionId);
  const [inputValue, setInputValue] = useState<string>('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [notice, setNotice] = useState<string>('输入消息开始对话，Tab 切页，/help 查看指令');
  const [logFilter, setLogFilter] = useState<LogLevel | 'all'>('all');
  const [memFilter, setMemFilter] = useState<MemoryStatus | 'all'>('active');
  const [tick, setTick] = useState<number>(0);

  const [simRunning, setSimRunning] = useState<boolean>(false);
  const [simProgress, setSimProgress] = useState<SimulationProgress | undefined>(undefined);
  const [simReport, setSimReport] = useState<SimulationReport | undefined>(undefined);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const sink = logger.getMemorySink();
    if (!sink) {
      return undefined;
    }
    return sink.subscribe(() => {
      setTick((n) => n + 1);
    });
  }, [logger]);

  const handleExit = useCallback(() => {
    onExit?.();
    exit();
  }, [exit, onExit]);

  const runSimAction = useCallback(
    async (sessionsArg?: number, turnsArg?: number, concurrencyArg?: number) => {
      if (simRunning) {
        setNotice('模拟压测正在进行中');
        return;
      }
      const sessions = sessionsArg && sessionsArg > 0 ? sessionsArg : 6;
      const turnsPerSession = turnsArg && turnsArg > 0 ? turnsArg : 4;
      const concurrency = concurrencyArg && concurrencyArg > 0 ? concurrencyArg : 3;

      setActiveTab('sim');
      setSimRunning(true);
      setSimReport(undefined);
      setNotice(`开始压测：${sessions} 会话 × ${turnsPerSession} 轮（并发 ${concurrency}）`);

      try {
        const report = await runSimulationSuite({
          sessions,
          turnsPerSession,
          concurrency,
          latencyMs: 30,
          logger,
          onProgress: (p) => {
            setSimProgress(p);
          },
        });
        setSimReport(report);
        setNotice(
          `压测完成：${report.completedTurns}/${report.totalTurns} 轮，耗时 ${report.durationMs}ms，一致性=${report.consistencyOk ? 'OK' : 'FAIL'}`,
        );
      } catch (err) {
        setNotice(`压测失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSimRunning(false);
        refresh();
      }
    },
    [logger, refresh, simRunning],
  );

  const handleSubmit = useCallback(
    async (raw: string) => {
      const line = raw.trim();
      if (!line) {
        return;
      }

      setHistory((prev) => [...prev.slice(-49), line]);
      setHistoryCursor(-1);
      setInputValue('');

      if (line === '/exit' || line === '/quit') {
        handleExit();
        return;
      }

      if (line === '/help') {
        setNotice(
          '指令：/new /switch <id> /sessions /todos /memories [状态] /dream /compact /logs [级别] /sim [会话 轮次] /steer <词> /abort /close /delete <id> /exit',
        );
        return;
      }

      if (line.startsWith('/tab')) {
        const arg = line.slice('/tab'.length).trim();
        const byNum = Number(arg);
        if (byNum >= 1 && byNum <= TABS.length) {
          setActiveTab(TABS[byNum - 1]!.id);
          return;
        }
        const matched = TABS.find((t) => t.id === arg);
        if (matched) {
          setActiveTab(matched.id);
        }
        return;
      }

      if (line === '/sessions' || line === '/todos') {
        setActiveTab('sessions');
        setNotice('已切至会话与待办视图');
        refresh();
        return;
      }

      if (line.startsWith('/memories')) {
        const arg = line.slice('/memories'.length).trim();
        if (arg === 'all' || arg === 'active' || arg === 'archived' || arg === 'superseded') {
          setMemFilter(arg);
        }
        setActiveTab('memory');
        setNotice('已切至记忆视图');
        refresh();
        return;
      }

      if (line.startsWith('/logs')) {
        const arg = line.slice('/logs'.length).trim();
        if (arg === 'all') {
          setLogFilter('all');
        } else if (isValidLogLevel(arg)) {
          setLogFilter(arg);
          logger.setMinLevel(arg === 'debug' ? 'debug' : logger.getMinLevel());
        }
        setActiveTab('logs');
        setNotice(`已切至日志视图（筛选：${arg || logFilter}）`);
        refresh();
        return;
      }

      if (line.startsWith('/sim')) {
        const parts = line
          .slice('/sim'.length)
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((v) => Number(v));
        void runSimAction(parts[0], parts[1], parts[2]);
        return;
      }

      if (line.startsWith('/new')) {
        const title = line.slice('/new'.length).trim() || undefined;
        try {
          const snap = runtime.getSession(activeSessionId);
          const created = runtime.createSession({
            title,
            userId: snap.metadata.userId,
            projectPath: snap.metadata.projectPath ?? projectPath,
          });
          setActiveSessionId(created.id);
          setActiveTab('chat');
          logger.info('tui', `创建并切换至新会话 ${created.id}`, { sessionId: created.id });
          setNotice(`已创建并切换至 ${created.id}（${created.title}）`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line.startsWith('/switch')) {
        const targetId = line.slice('/switch'.length).trim();
        if (!targetId) {
          setNotice('用法：/switch <sessionId>');
          return;
        }
        try {
          const snap = runtime.getSession(targetId);
          setActiveSessionId(snap.metadata.id);
          setActiveTab('chat');
          setNotice(`已切换至会话 ${snap.metadata.id}（${snap.metadata.status}）`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line === '/abort') {
        const ok = runtime.abortSession(activeSessionId);
        setNotice(ok ? `已中止会话 ${activeSessionId} 当前任务` : '当前会话空闲，无需中止');
        refresh();
        return;
      }

      if (line === '/compact') {
        try {
          const res = await runtime.compactSession(activeSessionId);
          setNotice(
            res.compacted
              ? `压缩完成：折叠 ${res.compactedTurnCount} 轮（降级=${res.usedFallback}）`
              : '当前历史较短，无需压缩',
          );
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line === '/dream') {
        try {
          const snap = runtime.getSession(activeSessionId);
          setNotice('正在运行记忆整理循环…');
          const res = await runtime.dreamMemory({
            userId: snap.metadata.userId,
            projectPath: snap.metadata.projectPath,
          });
          setNotice(`整理完成（${res.status}，${res.steps} 步）：${clip(res.summary, 60)}`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line.startsWith('/close')) {
        const targetId = line.slice('/close'.length).trim() || activeSessionId;
        try {
          const closed = runtime.closeSession(targetId);
          setNotice(`会话 ${closed.id} 已冻结归档`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line.startsWith('/delete')) {
        const targetId = line.slice('/delete'.length).trim();
        if (!targetId) {
          setNotice('用法：/delete <sessionId>');
          return;
        }
        try {
          runtime.deleteSession(targetId);
          let nextActive = activeSessionId;
          if (targetId === activeSessionId) {
            const remaining = runtime.listSessions();
            if (remaining[0]) {
              nextActive = remaining[0].metadata.id;
            } else {
              const created = runtime.createSession({ title: '默认窗口', projectPath });
              nextActive = created.id;
            }
            setActiveSessionId(nextActive);
          }
          setNotice(`已删除会话 ${targetId}`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      // 对话提交：支持 !前缀 或 /steer 触发强打断 Steering，运行中普通文本自动排队 Follow-up
      let text = line;
      let delivery: 'queue' | 'steer' = 'queue';
      if (line.startsWith('/steer ')) {
        text = line.slice('/steer '.length).trim();
        delivery = 'steer';
      } else if (line.startsWith('!') && line.length > 1) {
        text = line.slice(1).trim();
        delivery = 'steer';
      }

      if (!text) {
        return;
      }

      try {
        const submitted = runtime.submit(activeSessionId, text, delivery);
        if (submitted.disposition === 'steered') {
          setNotice(`已发送强打断 Steering：${clip(text, 40)}`);
        } else if (submitted.disposition === 'queued') {
          setNotice(`已入队等待当前轮结束：${clip(text, 40)}`);
        } else {
          setNotice('正在处理…');
        }
        refresh();

        if (submitted.disposition === 'started' && submitted.runPromise) {
          submitted.runPromise
            .then((result) => {
              setNotice(`完成（${result.status}，${result.steps} 步）`);
              refresh();
            })
            .catch((err) => {
              setNotice(`执行失败：${err instanceof Error ? err.message : String(err)}`);
              refresh();
            });
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
        refresh();
      }
    },
    [activeSessionId, handleExit, logFilter, logger, projectPath, refresh, runSimAction, runtime],
  );

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      handleExit();
      return;
    }
    if (key.tab) {
      const idx = TABS.findIndex((t) => t.id === activeTab);
      const delta = key.shift ? -1 : 1;
      const next = TABS[(idx + delta + TABS.length) % TABS.length]!;
      setActiveTab(next.id);
      return;
    }
    if (key.return) {
      void handleSubmit(inputValue);
      return;
    }
    if (key.backspace || key.delete) {
      setInputValue((prev) => prev.slice(0, -1));
      return;
    }
    if (key.upArrow) {
      if (history.length === 0) return;
      const nextCursor = historyCursor === -1 ? history.length - 1 : Math.max(0, historyCursor - 1);
      setHistoryCursor(nextCursor);
      setInputValue(history[nextCursor] ?? '');
      return;
    }
    if (key.downArrow) {
      if (historyCursor === -1) return;
      const nextCursor = historyCursor + 1;
      if (nextCursor >= history.length) {
        setHistoryCursor(-1);
        setInputValue('');
      } else {
        setHistoryCursor(nextCursor);
        setInputValue(history[nextCursor] ?? '');
      }
      return;
    }
    if (!key.ctrl && !key.meta && !key.escape && input) {
      setInputValue((prev) => prev + input);
    }
  });

  // 实时派生视图数据（均取自真实 Runtime / Store / Logger 状态）
  const snapshot = useMemo(() => {
    void tick;
    return runtime.getSession(activeSessionId);
  }, [activeSessionId, runtime, tick]);

  const allSessions = useMemo(() => {
    void tick;
    return runtime.listSessions();
  }, [runtime, tick]);

  const chatMessages = useMemo(() => {
    void tick;
    return runtime
      .getMessages(activeSessionId)
      .map((msg, msgIndex) => ({ key: `${activeSessionId}-m${msgIndex}`, msg }))
      .filter((item, idx) => !(item.msg.role === 'system' && idx === 0));
  }, [activeSessionId, runtime, tick]);

  const todos = useMemo(() => {
    void tick;
    return todoStore.list(activeSessionId);
  }, [activeSessionId, tick, todoStore]);

  const memories = useMemo(() => {
    void tick;
    return memoryStore.list({
      userId: snapshot.metadata.userId,
      projectPath: snapshot.metadata.projectPath,
      scope: 'all',
      status: memFilter,
      limit: 16,
    });
  }, [memFilter, memoryStore, snapshot.metadata.projectPath, snapshot.metadata.userId, tick]);

  const dreamState = useMemo(() => {
    void tick;
    return memoryStore.getDreamState(snapshot.metadata.userId, snapshot.metadata.projectPath);
  }, [memoryStore, snapshot.metadata.projectPath, snapshot.metadata.userId, tick]);

  const transcripts = useMemo(() => {
    void tick;
    return sessionStore.listTranscripts({
      userId: snapshot.metadata.userId,
      projectPath: snapshot.metadata.projectPath,
      scope: 'all',
      limit: 8,
    });
  }, [sessionStore, snapshot.metadata.projectPath, snapshot.metadata.userId, tick]);

  const logEntries: LogEntry[] = useMemo(() => {
    void tick;
    return logger.query({
      ...(logFilter === 'all' ? {} : { level: logFilter }),
      limit: 16,
    });
  }, [logFilter, logger, tick]);

  const recentTraceLogs: LogEntry[] = useMemo(() => {
    void tick;
    return logger.query({ limit: 4 });
  }, [logger, tick]);

  const logCounts = useMemo(() => {
    void tick;
    return logger.getMemorySink()?.countByLevel() ?? { debug: 0, info: 0, warn: 0, error: 0 };
  }, [logger, tick]);

  const todoInfo = snapshot.resources.todo as { count?: number; pendingCount?: number } | undefined;
  const statusColor =
    snapshot.metadata.status === 'running'
      ? 'yellow'
      : snapshot.metadata.status === 'closed'
        ? 'gray'
        : 'green';

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* 顶栏状态 */}
      <Box justifyContent="space-between">
        <Box gap={1}>
          <Text bold color="cyan">
            AgentHarness
          </Text>
          <Text color={mode === 'sim' ? 'yellow' : 'green'}>[{mode.toUpperCase()}]</Text>
          <Text color={statusColor}>●</Text>
          <Text bold>{snapshot.metadata.id}</Text>
          <Text dimColor>{snapshot.metadata.status}</Text>
          <Text dimColor>
            user:{snapshot.metadata.userId}
            {snapshot.metadata.projectPath
              ? ` proj:${clip(snapshot.metadata.projectPath, 24)}`
              : ''}
          </Text>
        </Box>
        <Box gap={2}>
          <Text dimColor>消息 {snapshot.messageCount}</Text>
          <Text dimColor>
            待办 {todoInfo?.pendingCount ?? 0}/{todoInfo?.count ?? 0}
          </Text>
          <Text dimColor>记忆 {memories.length}</Text>
          <Text dimColor>整理 {dreamIntervalMin > 0 ? `${dreamIntervalMin}m` : '关'}</Text>
        </Box>
      </Box>

      {/* 标签栏 */}
      <Box justifyContent="space-between" marginTop={0}>
        <Box gap={2}>
          {TABS.map((tab) => (
            <Text
              key={tab.id}
              bold={activeTab === tab.id}
              color={activeTab === tab.id ? 'cyan' : undefined}
              dimColor={activeTab !== tab.id}
            >
              {activeTab === tab.id ? `▸ ${tab.label}` : `  ${tab.label}`}
            </Text>
          ))}
        </Box>
        <Text dimColor>Tab 切页 Ctrl+C 退出</Text>
      </Box>
      <Text dimColor>{divider}</Text>

      {/* 主视图区 */}
      {activeTab === 'chat' && (
        <Box flexDirection="column" minHeight={14}>
          {chatMessages.length === 0 ? (
            <Box flexDirection="column" paddingY={1}>
              <Text dimColor>当前会话尚无对话记录。</Text>
              <Text dimColor>
                示例：帮我查广州天气并记待办 / 记住我常用 pnpm / 算一下 (12+8)*3 / /sim 6 4
              </Text>
            </Box>
          ) : (
            chatMessages.slice(-10).map(({ key, msg }) => {
              const row = formatMessageRow(msg, Math.max(36, termWidth - 10));
              return (
                <Box key={key}>
                  <Box width={7} flexShrink={0}>
                    <Text
                      bold={!row.muted}
                      color={
                        msg.role === 'user' ? 'cyan' : msg.role === 'assistant' ? 'white' : 'gray'
                      }
                      dimColor={row.muted}
                    >
                      {row.roleLabel}
                    </Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text dimColor={row.muted}>{row.text}</Text>
                  </Box>
                </Box>
              );
            })
          )}

          <Box marginTop={1} flexDirection="column">
            <Text dimColor>{divider}</Text>
            <Box justifyContent="space-between">
              <Text dimColor>实时运行日志（/logs 查看全量）</Text>
              <Text dimColor>
                I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
              </Text>
            </Box>
            {recentTraceLogs.length === 0 ? (
              <Text dimColor> 暂无运行事件</Text>
            ) : (
              recentTraceLogs.map((entry) => (
                <Box key={entry.id} gap={1}>
                  <Box width={8} flexShrink={0}>
                    <Text dimColor>{entry.timestamp.slice(11, 19)}</Text>
                  </Box>
                  <Box width={5} flexShrink={0}>
                    <Text color={levelColor(entry.level)}>{entry.level.toUpperCase()}</Text>
                  </Box>
                  <Box width={16} flexShrink={0}>
                    <Text dimColor>{clip(entry.category, 16)}</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text>{clip(entry.message, Math.max(24, termWidth - 34))}</Text>
                  </Box>
                </Box>
              ))
            )}
          </Box>
        </Box>
      )}

      {activeTab === 'logs' && (
        <Box flexDirection="column" minHeight={14}>
          <Box justifyContent="space-between" marginBottom={1}>
            <Text>
              日志筛选：<Text color="cyan">{logFilter}</Text>（/logs all|debug|info|warn|error）
            </Text>
            <Text dimColor>
              D:{logCounts.debug} I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
              {logFile ? ` · 文件:${clip(logFile, 28)}` : ' · 内存'}
            </Text>
          </Box>
          {logEntries.length === 0 ? (
            <Text dimColor>当前筛选条件下暂无日志。</Text>
          ) : (
            logEntries.map((entry) => (
              <Box key={entry.id} gap={1}>
                <Box width={12} flexShrink={0}>
                  <Text dimColor>{entry.timestamp.slice(11, 23)}</Text>
                </Box>
                <Box width={5} flexShrink={0}>
                  <Text color={levelColor(entry.level)}>{entry.level.toUpperCase()}</Text>
                </Box>
                <Box width={16} flexShrink={0}>
                  <Text dimColor>{clip(entry.category, 16)}</Text>
                </Box>
                <Box width={12} flexShrink={0}>
                  <Text dimColor>{clip(entry.sessionId ?? '-', 12)}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <Text>
                    {clip(
                      entry.durationMs !== undefined
                        ? `${entry.message} (${entry.durationMs}ms)`
                        : entry.message,
                      Math.max(20, termWidth - 52),
                    )}
                  </Text>
                </Box>
              </Box>
            ))
          )}
        </Box>
      )}

      {activeTab === 'sessions' && (
        <Box flexDirection="column" minHeight={14}>
          <Box justifyContent="space-between" marginBottom={1}>
            <Text bold>会话列表（{allSessions.length}）</Text>
            <Text dimColor>落盘：{sessionsDir ?? '内存'}</Text>
          </Box>
          {allSessions.map((s) => {
            const isCur = s.metadata.id === activeSessionId;
            const td = s.resources.todo as { count?: number; pendingCount?: number } | undefined;
            return (
              <Box key={s.metadata.id} gap={1}>
                <Text color={isCur ? 'cyan' : undefined}>{isCur ? '▸' : ' '}</Text>
                <Box width={14}>
                  <Text bold={isCur}>{s.metadata.id}</Text>
                </Box>
                <Box width={16}>
                  <Text>{clip(s.metadata.title, 14)}</Text>
                </Box>
                <Box width={10}>
                  <Text dimColor>{s.metadata.status}</Text>
                </Box>
                <Text dimColor>
                  消息:{s.messageCount} 待办:{td?.pendingCount ?? 0}/{td?.count ?? 0} 排队:
                  {s.queuedFollowUps} 摘要:{s.hasCompactionSummary ? '有' : '无'}
                </Text>
              </Box>
            );
          })}

          <Box marginTop={1} flexDirection="column">
            <Text dimColor>{divider}</Text>
            <Text bold>当前会话待办（{activeSessionId}）</Text>
            {todos.length === 0 ? (
              <Text dimColor> 暂无待办</Text>
            ) : (
              todos.map((item) => (
                <Text key={item.id} dimColor={item.done}>
                  {'  '}[{item.done ? 'x' : ' '}] #{item.id} {item.title}
                </Text>
              ))
            )}
          </Box>
        </Box>
      )}

      {activeTab === 'memory' && (
        <Box flexDirection="column" minHeight={14}>
          <Box justifyContent="space-between" marginBottom={1}>
            <Text>
              记忆状态：<Text color="cyan">{memFilter}</Text>（/memories
              active|archived|superseded|all）
            </Text>
            <Text dimColor>
              库:{dbPath} · dirty:{dreamState.dirty ? '是' : '否'}
              {dreamState.lastDreamAt ? ` · 上次整理:${dreamState.lastDreamAt.slice(11, 19)}` : ''}
            </Text>
          </Box>
          {memories.length === 0 ? (
            <Text dimColor>当前筛选条件下暂无记忆条目。</Text>
          ) : (
            memories.slice(0, 10).map((m) => (
              <Box key={m.id} gap={1}>
                <Box width={8}>
                  <Text color="cyan">{m.id}</Text>
                </Box>
                <Box width={16}>
                  <Text dimColor>
                    {m.kind}/{m.projectPath ? 'proj' : 'global'}
                  </Text>
                </Box>
                <Box width={10}>
                  <Text dimColor>{m.status}</Text>
                </Box>
                <Text>
                  {m.pinned ? '[置顶] ' : ''}
                  {clip(m.title, Math.max(20, termWidth - 46))} (重要:{m.importance} 命中:
                  {m.accessCount})
                </Text>
              </Box>
            ))
          )}

          <Box marginTop={1} flexDirection="column">
            <Text dimColor>{divider}</Text>
            <Text bold>可检索历史会话（{transcripts.length}）</Text>
            {transcripts.length === 0 ? (
              <Text dimColor> 暂无历史会话</Text>
            ) : (
              transcripts.slice(0, 4).map((t) => (
                <Text key={t.sessionId} dimColor>
                  {'  '}
                  {t.sessionId.padEnd(12)} {clip(t.title, 18).padEnd(18)} 消息:{t.messageCount}
                  {t.lastUserMessage ? ` · ${clip(t.lastUserMessage, 32)}` : ''}
                </Text>
              ))
            )}
          </Box>
        </Box>
      )}

      {activeTab === 'sim' && (
        <Box flexDirection="column" minHeight={14}>
          <Box justifyContent="space-between" marginBottom={1}>
            <Text bold>大规模离线模拟压测</Text>
            <Text dimColor>触发命令：/sim [会话数] [每会话轮数] [并发数]</Text>
          </Box>

          {simRunning && simProgress && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="yellow">
                执行中（{simProgress.phase}）[
                {renderProgressBar(simProgress.completedTurns, simProgress.totalTurns)}]{' '}
                {simProgress.completedTurns}/{simProgress.totalTurns} 轮
              </Text>
              <Text dimColor>
                已完成会话 {simProgress.completedSessions}/{simProgress.totalSessions} · 工具调用{' '}
                {simProgress.toolCallCount} · Steering {simProgress.steeredCount}
              </Text>
            </Box>
          )}

          {!simRunning && !simReport && (
            <Box flexDirection="column" paddingY={1}>
              <Text dimColor>尚未运行压测。</Text>
              <Text dimColor>
                输入 /sim 8 4 4 可启动 8 会话 × 4
                轮并发压测（覆盖工具链、Steering、压缩与记忆整理）。
              </Text>
            </Box>
          )}

          {simReport && (
            <Box flexDirection="column">
              <Box gap={4}>
                <Box width={28}>
                  <Text>总耗时：{simReport.durationMs} ms</Text>
                </Box>
                <Text>
                  轮次完成：{simReport.completedTurns}/{simReport.totalTurns}（失败{' '}
                  {simReport.failedTurns}）
                </Text>
              </Box>
              <Box gap={4}>
                <Box width={28}>
                  <Text>
                    平均 / P95 延迟：{simReport.avgTurnLatencyMs} / {simReport.p95TurnLatencyMs} ms
                  </Text>
                </Box>
                <Text>吞吐：{simReport.throughputTurnsPerSec} turns/s</Text>
              </Box>
              <Box gap={4}>
                <Box width={28}>
                  <Text>
                    工具调用：{simReport.toolCallCount}（失败 {simReport.toolErrorCount}）
                  </Text>
                </Box>
                <Text>
                  强打断 Steering：{simReport.steeredCount} · 压缩：{simReport.compactionCount} ·
                  整理：{simReport.dreamCount}
                </Text>
              </Box>
              <Box gap={4}>
                <Box width={28}>
                  <Text>活跃记忆条目：{simReport.activeMemoryCount}</Text>
                </Box>
                <Text color={simReport.consistencyOk ? 'green' : 'red'}>
                  1-to-1 一致性：
                  {simReport.consistencyOk ? 'OK' : `FAIL (${simReport.consistencyIssues.length})`}
                </Text>
              </Box>
              <Text dimColor>
                日志统计：D:{simReport.logCountsByLevel.debug} I:{simReport.logCountsByLevel.info}{' '}
                W:{simReport.logCountsByLevel.warn} E:{simReport.logCountsByLevel.error}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {/* 底栏提示与输入 */}
      <Text dimColor>{divider}</Text>
      <Text dimColor>{clip(notice, termWidth)}</Text>
      <Box>
        <Text color="cyan" bold>
          [{activeSessionId}
          {snapshot.metadata.status === 'running' ? '·busy' : ''}] ▸{' '}
        </Text>
        <Text>{inputValue}</Text>
        <Text color="cyan">█</Text>
        {snapshot.metadata.status === 'running' && !inputValue && (
          <Text dimColor> （回车排队 / !指令强打断 / /abort 取消）</Text>
        )}
      </Box>
    </Box>
  );
}
