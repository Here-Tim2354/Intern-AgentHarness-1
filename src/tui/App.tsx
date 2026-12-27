import { Box, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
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
  SessionTranscriptStore,
} from '../types/index.js';
import { type CommandItem, filterCommands, TABS, type TuiTab } from './commands.js';
import { CommandPalette } from './components/CommandPalette.js';
import { Sidebar } from './components/Sidebar.js';
import { SlashMenu } from './components/SlashMenu.js';
import { ChatView, LogsView, MemoryView, SessionsView, SimView } from './components/Views.js';
import { buildChatBlocks, clip, displayWidth } from './text-utils.js';
import { RAIL_BORDER, SPINNER_FRAMES, sessionStatusColor, THEME } from './theme.js';

export type { TuiTab } from './commands.js';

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
  initialPaletteOpen?: boolean;
  onExit?: () => void;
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
    initialPaletteOpen = false,
    onExit,
  } = props;

  const { exit } = useApp();
  const windowSize = useWindowSize();
  const termWidth = Math.max(68, windowSize.columns || 100);
  const termHeight = Math.max(20, windowSize.rows || 30);

  const [activeTab, setActiveTab] = useState<TuiTab>('chat');
  const [activeSessionId, setActiveSessionId] = useState<string>(initialSessionId);
  const [inputValue, setInputValue] = useState<string>('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [notice, setNotice] = useState<string>('');
  const [logFilter, setLogFilter] = useState<LogLevel | 'all'>('all');
  const [memFilter, setMemFilter] = useState<MemoryStatus | 'all'>('active');
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(initialPaletteOpen);
  const [paletteQuery, setPaletteQuery] = useState<string>('');
  const [paletteIndex, setPaletteIndex] = useState<number>(0);
  const [slashIndex, setSlashIndex] = useState<number>(0);
  const [scrollOffset, setScrollOffset] = useState<number>(0);
  const [spinnerIdx, setSpinnerIdx] = useState<number>(0);
  const [tick, setTick] = useState<number>(0);

  const [simRunning, setSimRunning] = useState<boolean>(false);
  const [simProgress, setSimProgress] = useState<SimulationProgress | undefined>(undefined);
  const [simReport, setSimReport] = useState<SimulationReport | undefined>(undefined);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const sink = logger.getMemorySink();
    if (!sink) return undefined;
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
          `压测完成：${report.completedTurns}/${report.totalTurns} 轮，耗时 ${report.durationMs}ms，一致性 ${report.consistencyOk ? 'OK' : 'FAIL'}`,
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
      if (!line) return;

      setHistory((prev) => [...prev.slice(-49), line]);
      setHistoryCursor(-1);
      setInputValue('');
      setSlashIndex(0);

      if (line === '/exit' || line === '/quit') {
        handleExit();
        return;
      }

      if (line === '/sidebar') {
        setSidebarOpen((v) => !v);
        setNotice('已切换右侧状态栏');
        return;
      }

      if (line === '/help') {
        setNotice(
          'Ctrl+P 命令面板 · Ctrl+B 侧栏 · Tab 切页 · PgUp/PgDn 滚动 · !文本 强打断 · /abort 取消',
        );
        return;
      }

      if (line.startsWith('/tab')) {
        const arg = line.slice('/tab'.length).trim();
        const byNum = Number(arg);
        if (byNum >= 1 && byNum <= TABS.length) {
          setActiveTab(TABS[byNum - 1]!.id);
          setScrollOffset(0);
          return;
        }
        const matched = TABS.find((t) => t.id === arg);
        if (matched) {
          setActiveTab(matched.id);
          setScrollOffset(0);
        }
        return;
      }

      if (line === '/sessions' || line === '/todos') {
        setActiveTab('sessions');
        setScrollOffset(0);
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
        setScrollOffset(0);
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
          if (arg === 'debug') {
            logger.setMinLevel('debug');
          }
        }
        setActiveTab('logs');
        setScrollOffset(0);
        setNotice(`日志筛选：${arg || logFilter}`);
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
          setScrollOffset(0);
          logger.info('tui', `创建并切换至新会话 ${created.id}`, { sessionId: created.id });
          setNotice(`已创建会话 ${created.id}（${created.title}）`);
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
          setScrollOffset(0);
          setNotice(`已切换至 ${snap.metadata.id}（${snap.metadata.status}）`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line === '/abort') {
        const ok = runtime.abortSession(activeSessionId);
        setNotice(ok ? `已取消会话 ${activeSessionId} 当前任务` : '当前会话空闲');
        refresh();
        return;
      }

      if (line === '/compact') {
        try {
          const res = await runtime.compactSession(activeSessionId);
          setNotice(
            res.compacted
              ? `压缩完成：折叠 ${res.compactedTurnCount} 轮（降级 ${res.usedFallback ? '是' : '否'}）`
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
          setNotice(`整理完成（${res.status}，${res.steps} 步）：${clip(res.summary, 48)}`);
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
          if (targetId === activeSessionId) {
            const remaining = runtime.listSessions();
            const nextActive = remaining[0]
              ? remaining[0].metadata.id
              : runtime.createSession({ title: '默认窗口', projectPath }).id;
            setActiveSessionId(nextActive);
            setScrollOffset(0);
          }
          setNotice(`已删除会话 ${targetId}`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      // 支持 !前缀 或 /steer 强打断 Steering，运行中普通输入排队 Follow-up
      let text = line;
      let delivery: 'queue' | 'steer' = 'queue';
      if (line.startsWith('/steer ')) {
        text = line.slice('/steer '.length).trim();
        delivery = 'steer';
      } else if (line.startsWith('!') && line.length > 1) {
        text = line.slice(1).trim();
        delivery = 'steer';
      }

      if (!text) return;

      try {
        const submitted = runtime.submit(activeSessionId, text, delivery);
        setActiveTab('chat');
        setScrollOffset(0);
        if (submitted.disposition === 'steered') {
          setNotice(`已发送强打断 Steering：${clip(text, 36)}`);
        } else if (submitted.disposition === 'queued') {
          setNotice(`已入队等待当前轮结束：${clip(text, 36)}`);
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

  const runCommandItem = useCallback(
    (item: CommandItem) => {
      setPaletteOpen(false);
      setPaletteQuery('');
      setPaletteIndex(0);
      if (item.mode === 'insert') {
        setInputValue(item.slash);
        setSlashIndex(0);
        return;
      }
      void handleSubmit(item.slash);
    },
    [handleSubmit],
  );

  const paletteItems = useMemo(() => filterCommands(paletteQuery), [paletteQuery]);
  const slashMatches = useMemo(() => {
    if (paletteOpen || !inputValue.startsWith('/') || inputValue.includes(' ')) {
      return [];
    }
    return filterCommands(inputValue);
  }, [inputValue, paletteOpen]);

  usePaste((text) => {
    const cleaned = text.replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
    if (paletteOpen) {
      setPaletteQuery((prev) => prev + cleaned);
      setPaletteIndex(0);
    } else {
      setInputValue((prev) => prev + cleaned);
    }
  });

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      handleExit();
      return;
    }

    if (key.ctrl && input === 'p') {
      setPaletteOpen((open) => {
        if (!open) {
          setPaletteQuery('');
          setPaletteIndex(0);
        }
        return !open;
      });
      return;
    }

    if (key.ctrl && input === 'b') {
      setSidebarOpen((v) => !v);
      return;
    }

    if (paletteOpen) {
      if (key.escape) {
        setPaletteOpen(false);
        return;
      }
      if (key.upArrow) {
        setPaletteIndex((i) =>
          paletteItems.length === 0 ? 0 : (i - 1 + paletteItems.length) % paletteItems.length,
        );
        return;
      }
      if (key.downArrow) {
        setPaletteIndex((i) => (paletteItems.length === 0 ? 0 : (i + 1) % paletteItems.length));
        return;
      }
      if (key.return) {
        const picked = paletteItems[paletteIndex];
        if (picked) runCommandItem(picked);
        return;
      }
      if (key.backspace || key.delete) {
        setPaletteQuery((prev) => prev.slice(0, -1));
        setPaletteIndex(0);
        return;
      }
      if (!key.ctrl && !key.meta && input) {
        setPaletteQuery((prev) => prev + input);
        setPaletteIndex(0);
      }
      return;
    }

    if (key.escape) {
      if (inputValue) {
        setInputValue('');
        setSlashIndex(0);
      }
      return;
    }

    if (key.pageUp || (key.ctrl && input === 'u')) {
      setScrollOffset((prev) => prev + 3);
      return;
    }
    if (key.pageDown || (key.ctrl && input === 'd')) {
      setScrollOffset((prev) => Math.max(0, prev - 3));
      return;
    }

    if (key.tab) {
      if (slashMatches.length > 0 && !key.shift) {
        const picked = slashMatches[slashIndex] ?? slashMatches[0];
        if (picked) {
          setInputValue(picked.slash);
          setSlashIndex(0);
        }
        return;
      }
      const idx = TABS.findIndex((t) => t.id === activeTab);
      const delta = key.shift ? -1 : 1;
      setActiveTab(TABS[(idx + delta + TABS.length) % TABS.length]!.id);
      setScrollOffset(0);
      return;
    }

    if (key.return) {
      if (slashMatches.length > 0 && inputValue !== slashMatches[slashIndex]?.slash.trim()) {
        const exact = slashMatches.find((c) => c.slash.trim() === inputValue.trim());
        if (!exact) {
          const picked = slashMatches[slashIndex];
          if (picked) {
            runCommandItem(picked);
            return;
          }
        }
      }
      void handleSubmit(inputValue);
      return;
    }

    if (key.backspace || key.delete) {
      setInputValue((prev) => prev.slice(0, -1));
      setSlashIndex(0);
      return;
    }

    if (key.upArrow) {
      if (slashMatches.length > 0) {
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (history.length === 0) return;
      const nextCursor = historyCursor === -1 ? history.length - 1 : Math.max(0, historyCursor - 1);
      setHistoryCursor(nextCursor);
      setInputValue(history[nextCursor] ?? '');
      return;
    }

    if (key.downArrow) {
      if (slashMatches.length > 0) {
        setSlashIndex((i) => (i + 1) % slashMatches.length);
        return;
      }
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

    if (!key.ctrl && !key.meta && input) {
      setInputValue((prev) => prev + input);
      setSlashIndex(0);
    }
  });

  // 实时派生视图状态
  const snapshot = useMemo(() => {
    void tick;
    return runtime.getSession(activeSessionId);
  }, [activeSessionId, runtime, tick]);

  const allSessions = useMemo(() => {
    void tick;
    return runtime.listSessions();
  }, [runtime, tick]);

  const isBusy = snapshot.metadata.status === 'running' || simRunning;

  useEffect(() => {
    if (!isBusy) return undefined;
    const timer = setInterval(() => {
      setSpinnerIdx((n) => (n + 1) % SPINNER_FRAMES.length);
    }, 90);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [isBusy]);

  const spinnerFrame = SPINNER_FRAMES[spinnerIdx] ?? '⠋';

  const canShowSidebar = termWidth >= 96;
  const showSidebar = canShowSidebar && sidebarOpen;
  const sidebarWidth = showSidebar ? 30 : 0;
  const mainWidth = Math.max(40, termWidth - sidebarWidth);
  const slashMenuRows = slashMatches.length > 0 ? Math.min(6, slashMatches.length) : 0;
  const bodyHeight = Math.max(8, termHeight - 6 - slashMenuRows);

  const chatBlocks = useMemo(() => {
    void tick;
    return buildChatBlocks(
      runtime.getMessages(activeSessionId),
      activeSessionId,
      Math.max(32, mainWidth - 4),
    );
  }, [activeSessionId, mainWidth, runtime, tick]);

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
      limit: 20,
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
      limit: 40,
    });
  }, [logFilter, logger, tick]);

  const recentLogs: LogEntry[] = useMemo(() => {
    void tick;
    return logger.query({ limit: 5 });
  }, [logger, tick]);

  const logCounts = useMemo(() => {
    void tick;
    return logger.getMemorySink()?.countByLevel() ?? { debug: 0, info: 0, warn: 0, error: 0 };
  }, [logger, tick]);

  const isTypingSteer = inputValue.startsWith('!') || inputValue.startsWith('/steer ');
  const composerRailColor = isTypingSteer
    ? THEME.error
    : snapshot.metadata.status === 'running'
      ? THEME.warn
      : THEME.accent;
  const composerModeLabel = isTypingSteer
    ? 'STEER'
    : snapshot.metadata.status === 'running'
      ? 'QUEUE'
      : 'IDLE';
  const composerModeColor = isTypingSteer
    ? THEME.error
    : snapshot.metadata.status === 'running'
      ? THEME.warn
      : THEME.textMuted;

  const footerMeta = notice
    ? notice
    : `${snapshot.metadata.id} · user ${snapshot.metadata.userId}${
        snapshot.metadata.projectPath ? ` · ${clip(snapshot.metadata.projectPath, 20)}` : ''
      } · db ${clip(dbPath, 18)}`;

  const maxInputVisible = Math.max(20, termWidth - 18);
  const shownInput =
    displayWidth(inputValue) > maxInputVisible
      ? inputValue.slice(inputValue.length - Math.floor(maxInputVisible * 0.6))
      : inputValue;

  return (
    <Box
      width={termWidth}
      height={termHeight}
      flexDirection="column"
      backgroundColor={THEME.bg}
      position="relative"
    >
      {/* 顶栏 */}
      <Box
        justifyContent="space-between"
        backgroundColor={THEME.panel}
        borderStyle="single"
        borderBottom
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderColor={THEME.border}
        paddingX={1}
        flexShrink={0}
      >
        <Box gap={1}>
          <Text bold color={THEME.text}>
            AgentHarness
          </Text>
          <Text color={mode === 'sim' ? THEME.warn : THEME.ok}>[{mode.toUpperCase()}]</Text>
          <Text color={sessionStatusColor(snapshot.metadata.status)}>
            {isBusy ? spinnerFrame : '●'}
          </Text>
          <Text color={THEME.textSecondary}>{clip(snapshot.metadata.id, 18)}</Text>
        </Box>
        <Box gap={1}>
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <Box
                key={tab.id}
                backgroundColor={active ? THEME.panelRaised : undefined}
                paddingX={1}
              >
                <Text bold={active} color={active ? THEME.accent : THEME.textMuted}>
                  {tab.label}
                </Text>
              </Box>
            );
          })}
        </Box>
      </Box>

      {/* 主体分栏 */}
      <Box flexGrow={1} flexDirection="row">
        <Box flexGrow={1} width={mainWidth} flexDirection="column">
          {activeTab === 'chat' && (
            <ChatView
              blocks={chatBlocks}
              width={mainWidth}
              bodyHeight={bodyHeight}
              scrollOffset={scrollOffset}
              isBusy={snapshot.metadata.status === 'running'}
              spinnerFrame={spinnerFrame}
              showSidebar={showSidebar}
              recentLogs={recentLogs}
              logCounts={logCounts}
            />
          )}
          {activeTab === 'logs' && (
            <LogsView
              entries={logEntries}
              logFilter={logFilter}
              logCounts={logCounts}
              logFile={logFile}
              width={mainWidth}
              bodyHeight={bodyHeight}
              scrollOffset={scrollOffset}
            />
          )}
          {activeTab === 'sessions' && (
            <SessionsView
              sessions={allSessions}
              activeSessionId={activeSessionId}
              todos={todos}
              sessionsDir={sessionsDir}
              width={mainWidth}
            />
          )}
          {activeTab === 'memory' && (
            <MemoryView
              memories={memories}
              memFilter={memFilter}
              dreamState={dreamState}
              transcripts={transcripts}
              dbPath={dbPath}
              width={mainWidth}
              bodyHeight={bodyHeight}
            />
          )}
          {activeTab === 'sim' && (
            <SimView
              simRunning={simRunning}
              simProgress={simProgress}
              simReport={simReport}
              spinnerFrame={spinnerFrame}
              width={mainWidth}
            />
          )}
        </Box>

        {showSidebar && (
          <Sidebar
            width={sidebarWidth}
            sessions={allSessions}
            activeSessionId={activeSessionId}
            todos={todos}
            memories={memories}
            dreamState={dreamState}
            recentLogs={recentLogs}
            logCounts={logCounts}
            dreamIntervalMin={dreamIntervalMin}
          />
        )}
      </Box>

      {/* 斜杠指令联想菜单 */}
      {slashMatches.length > 0 && (
        <SlashMenu items={slashMatches} selectedIndex={slashIndex} width={termWidth} />
      )}

      {/* 底部输入区 */}
      <Box
        backgroundColor={THEME.panel}
        borderStyle={RAIL_BORDER}
        borderLeft
        borderTop={false}
        borderRight={false}
        borderBottom={false}
        borderColor={composerRailColor}
        paddingX={1}
        justifyContent="space-between"
        flexShrink={0}
      >
        <Box flexGrow={1}>
          <Text color={composerRailColor} bold>
            ›{' '}
          </Text>
          {shownInput ? (
            <Text color={THEME.text}>{shownInput}</Text>
          ) : (
            <Text color={THEME.textMuted}>
              {snapshot.metadata.status === 'running'
                ? '输入补充排队，!文本 强打断，/abort 取消'
                : '输入消息或 / 指令，按 Ctrl+P 打开命令面板'}
            </Text>
          )}
          <Text color={THEME.accent}>▏</Text>
        </Box>
        <Text color={composerModeColor} bold>
          {composerModeLabel}
        </Text>
      </Box>

      {/* 底部状态栏 */}
      <Box justifyContent="space-between" paddingX={1} flexShrink={0}>
        <Text color={notice ? THEME.textSecondary : THEME.textMuted}>
          {clip(footerMeta, Math.max(20, termWidth - (termWidth >= 100 ? 48 : 30)))}
        </Text>
        <Text color={THEME.textMuted}>
          {termWidth >= 100
            ? 'Ctrl+P 命令 · Ctrl+B 侧栏 · Tab 切页 · Ctrl+C 退出'
            : 'Ctrl+P 命令 · Tab 切页 · Ctrl+C 退出'}
        </Text>
      </Box>

      {/* 悬浮命令面板 */}
      {paletteOpen && (
        <CommandPalette
          query={paletteQuery}
          items={paletteItems}
          selectedIndex={paletteIndex}
          termWidth={termWidth}
          termHeight={termHeight}
        />
      )}
    </Box>
  );
}
