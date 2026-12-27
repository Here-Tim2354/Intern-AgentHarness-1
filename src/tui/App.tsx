import type { ScrollBoxRenderable } from '@opentui/core';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StructuredLogger } from '../logging/logger.js';
import { isValidLogLevel } from '../logging/sinks.js';
import type { AgentRuntime } from '../runtime/agent-runtime.js';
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
import { ChatView, LogsView, MemoryView, SessionsView } from './components/Views.js';
import { buildChatBlocks, clip } from './text-utils.js';
import { SPINNER_FRAMES, sessionStatusColor, THEME } from './theme.js';

export type { TuiTab } from './commands.js';

export interface TuiAppProps {
  runtime: AgentRuntime;
  todoStore: TodoStore;
  memoryStore: MemoryStore;
  sessionStore: SessionTranscriptStore;
  logger: StructuredLogger;
  initialSessionId: string;
  mode: 'live' | 'sim';
  appDir?: string;
  dbPath: string;
  sessionsDir?: string;
  logFile?: string;
  projectPath?: string;
  dreamIntervalMin: number;
  initialTab?: TuiTab;
  initialPaletteOpen?: boolean;
  initialDetailsExpanded?: boolean;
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
    appDir,
    dbPath,
    sessionsDir,
    logFile,
    projectPath,
    dreamIntervalMin,
    initialTab = 'chat',
    initialPaletteOpen = false,
    initialDetailsExpanded = false,
    onExit,
  } = props;

  const dims = useTerminalDimensions();
  const termWidth = Math.max(68, dims.width || 100);
  const termHeight = Math.max(20, dims.height || 30);

  const chatScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const logsScrollRef = useRef<ScrollBoxRenderable | null>(null);

  const [activeTab, setActiveTab] = useState<TuiTab>(initialTab);
  const [activeSessionId, setActiveSessionId] = useState<string>(initialSessionId);
  const [selectedSessionIndex, setSelectedSessionIndex] = useState<number>(() => {
    const idx = runtime.listSessions().findIndex((s) => s.metadata.id === initialSessionId);
    return Math.max(idx, 0);
  });
  const [inputValue, setInputValue] = useState<string>('');
  const [inputKey, setInputKey] = useState<number>(0);
  const [history, setHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [notice, setNotice] = useState<string>('');
  const [logFilter, setLogFilter] = useState<LogLevel | 'all'>('all');
  const [memFilter, setMemFilter] = useState<MemoryStatus | 'all'>('active');
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [showDetails, setShowDetails] = useState<boolean>(initialDetailsExpanded);
  const [blockOverrides, setBlockOverrides] = useState<Record<string, boolean>>({});
  const [paletteOpen, setPaletteOpen] = useState<boolean>(initialPaletteOpen);
  const [paletteQuery, setPaletteQuery] = useState<string>('');
  const [paletteIndex, setPaletteIndex] = useState<number>(0);
  const [slashIndex, setSlashIndex] = useState<number>(0);
  const [spinnerIdx, setSpinnerIdx] = useState<number>(0);
  const [streamingText, setStreamingText] = useState<string>('');
  const [streamingReasoning, setStreamingReasoning] = useState<string>('');
  const streamTextRef = useRef<string>('');
  const streamReasoningRef = useRef<string>('');
  const streamFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tick, setTick] = useState<number>(0);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  const allSessions = useMemo(() => {
    void tick;
    return runtime.listSessions();
  }, [runtime, tick]);

  const clampedSessionIndex =
    allSessions.length === 0 ? 0 : Math.min(selectedSessionIndex, allSessions.length - 1);

  const switchToTab = useCallback(
    (nextTab: TuiTab) => {
      if (nextTab === 'sessions') {
        const idx = allSessions.findIndex((s) => s.metadata.id === activeSessionId);
        setSelectedSessionIndex(Math.max(idx, 0));
      }
      setActiveTab(nextTab);
    },
    [activeSessionId, allSessions],
  );

  const enterSession = useCallback(
    (sessionId: string) => {
      try {
        const snap = runtime.getSession(sessionId);
        setActiveSessionId(snap.metadata.id);
        setActiveTab('chat');
        setNotice(`已进入会话 ${snap.metadata.id}（${snap.metadata.title}）`);
        refresh();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [refresh, runtime],
  );

  const toggleAllDetails = useCallback((next?: boolean) => {
    setShowDetails((prev) => {
      const target = next ?? !prev;
      setNotice(
        target ? '已展开全部思考过程与工具结果' : '已收起过程详情（Ctrl+O 或点击条目可展开）',
      );
      return target;
    });
    setBlockOverrides({});
  }, []);

  const isBlockExpanded = useCallback(
    (key: string) => blockOverrides[key] ?? showDetails,
    [blockOverrides, showDetails],
  );

  const toggleBlock = useCallback(
    (key: string) => {
      setBlockOverrides((prev) => {
        const current = prev[key] ?? showDetails;
        return { ...prev, [key]: !current };
      });
    },
    [showDetails],
  );

  const resetInput = useCallback((nextValue = '') => {
    setInputValue(nextValue);
    setInputKey((k) => k + 1);
    setSlashIndex(0);
  }, []);

  useEffect(() => {
    const sink = logger.getMemorySink();
    if (!sink) return undefined;
    return sink.subscribe(() => {
      setTick((n) => n + 1);
    });
  }, [logger]);

  useEffect(() => {
    const flushNow = () => {
      if (streamFlushTimerRef.current) {
        clearTimeout(streamFlushTimerRef.current);
        streamFlushTimerRef.current = null;
      }
      setStreamingText(streamTextRef.current);
      setStreamingReasoning(streamReasoningRef.current);
    };

    const scheduleFlush = () => {
      if (streamFlushTimerRef.current) return;
      streamFlushTimerRef.current = setTimeout(() => {
        streamFlushTimerRef.current = null;
        setStreamingText(streamTextRef.current);
        setStreamingReasoning(streamReasoningRef.current);
      }, 32);
    };

    const unsubscribe = runtime.subscribeStream((event) => {
      if (event.sessionId !== activeSessionId) return;
      if (event.type === 'start' || event.type === 'reset') {
        streamTextRef.current = '';
        streamReasoningRef.current = '';
        flushNow();
        return;
      }
      if (event.type === 'text_delta') {
        streamTextRef.current += event.delta;
        scheduleFlush();
        return;
      }
      if (event.type === 'reasoning_delta') {
        streamReasoningRef.current += event.delta;
        scheduleFlush();
        return;
      }
      if (event.type === 'end') {
        streamTextRef.current = '';
        streamReasoningRef.current = '';
        flushNow();
      }
    });

    streamTextRef.current = '';
    streamReasoningRef.current = '';
    flushNow();

    return () => {
      unsubscribe();
      if (streamFlushTimerRef.current) {
        clearTimeout(streamFlushTimerRef.current);
        streamFlushTimerRef.current = null;
      }
    };
  }, [activeSessionId, runtime]);

  const handleExit = useCallback(() => {
    onExit?.();
  }, [onExit]);

  const handleSubmit = useCallback(
    async (raw: string) => {
      const line = raw.trim();
      if (!line) return;

      setHistory((prev) => [...prev.slice(-49), line]);
      setHistoryCursor(-1);
      resetInput('');

      if (line === '/exit' || line === '/quit') {
        handleExit();
        return;
      }

      if (line === '/sidebar') {
        setSidebarOpen((v) => !v);
        setNotice('已切换右侧状态栏');
        return;
      }

      if (
        line === '/details' ||
        line.startsWith('/details ') ||
        line === '/expand' ||
        line.startsWith('/expand ')
      ) {
        const arg = line.split(/\s+/)[1]?.toLowerCase();
        if (arg === 'on' || arg === 'show' || arg === 'open') {
          toggleAllDetails(true);
        } else if (arg === 'off' || arg === 'hide' || arg === 'close') {
          toggleAllDetails(false);
        } else {
          toggleAllDetails();
        }
        return;
      }

      if (line === '/help') {
        setNotice(
          'Ctrl+P 命令面板 · Ctrl+O 详情 · Ctrl+B 侧栏 · Tab 切页 · !内容 改向 · /abort 停止',
        );
        return;
      }

      if (line.startsWith('/tab')) {
        const arg = line.slice('/tab'.length).trim();
        const byNum = Number(arg);
        if (byNum >= 1 && byNum <= TABS.length) {
          switchToTab(TABS[byNum - 1]!.id);
          return;
        }
        const matched = TABS.find((t) => t.id === arg);
        if (matched) {
          switchToTab(matched.id);
        }
        return;
      }

      if (line === '/sessions' || line === '/todos') {
        switchToTab('sessions');
        setNotice('已切至会话与待办');
        refresh();
        return;
      }

      if (line.startsWith('/memories')) {
        const arg = line.slice('/memories'.length).trim();
        if (arg === 'all' || arg === 'active' || arg === 'archived' || arg === 'superseded') {
          setMemFilter(arg);
        }
        switchToTab('memory');
        setNotice('已切至记忆页');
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
        switchToTab('logs');
        setNotice(`日志筛选：${arg || logFilter}`);
        refresh();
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
          setNotice(`已切换至 ${snap.metadata.id}（${snap.metadata.status}）`);
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        refresh();
        return;
      }

      if (line === '/abort') {
        const ok = runtime.abortSession(activeSessionId);
        setNotice(ok ? `已停止会话 ${activeSessionId} 的当前回复` : '当前对话未在运行');
        refresh();
        return;
      }

      if (line === '/compact') {
        try {
          const res = await runtime.compactSession(activeSessionId);
          setNotice(
            res.compacted
              ? `已压缩较早的 ${res.compactedTurnCount} 轮对话`
              : '当前对话较短，无需压缩',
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
          setNotice('正在整理记忆…');
          const res = await runtime.dreamMemory({
            userId: snap.metadata.userId,
            projectPath: snap.metadata.projectPath,
          });
          setNotice(`记忆整理完成：${clip(res.summary, 48)}`);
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
          setNotice(`会话 ${closed.id} 已归档`);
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
        if (submitted.disposition === 'steered') {
          setNotice(`已改向处理：${clip(text, 36)}`);
        } else if (submitted.disposition === 'queued') {
          setNotice(`已加入排队：${clip(text, 36)}`);
        } else {
          setNotice('正在思考…');
        }
        refresh();

        if (submitted.disposition === 'started' && submitted.runPromise) {
          submitted.runPromise
            .then((result) => {
              setNotice(result.status === 'aborted' ? '已停止回复' : '回复完成');
              refresh();
            })
            .catch((err) => {
              setNotice(`回复失败：${err instanceof Error ? err.message : String(err)}`);
              refresh();
            });
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
        refresh();
      }
    },
    [
      activeSessionId,
      handleExit,
      logFilter,
      logger,
      projectPath,
      refresh,
      resetInput,
      runtime,
      switchToTab,
      toggleAllDetails,
    ],
  );

  const runCommandItem = useCallback(
    (item: CommandItem) => {
      setPaletteOpen(false);
      setPaletteQuery('');
      setPaletteIndex(0);
      if (item.mode === 'insert') {
        resetInput(item.slash);
        return;
      }
      void handleSubmit(item.slash);
    },
    [handleSubmit, resetInput],
  );

  const paletteItems = useMemo(() => filterCommands(paletteQuery), [paletteQuery]);
  const slashMatches = useMemo(() => {
    if (paletteOpen || !inputValue.startsWith('/') || inputValue.includes(' ')) {
      return [];
    }
    return filterCommands(inputValue);
  }, [inputValue, paletteOpen]);

  const handleComposerSubmit = useCallback(
    (val: string) => {
      const candidate = val || inputValue;
      if (
        !candidate.trim() &&
        activeTab === 'sessions' &&
        !paletteOpen &&
        slashMatches.length === 0
      ) {
        const picked = allSessions[clampedSessionIndex];
        if (picked) {
          enterSession(picked.metadata.id);
        }
        return;
      }
      if (slashMatches.length > 0) {
        const exact = slashMatches.find((c) => c.slash.trim() === candidate.trim());
        if (!exact) {
          const picked = slashMatches[slashIndex];
          if (picked) {
            runCommandItem(picked);
            return;
          }
        }
      }
      void handleSubmit(candidate);
    },
    [
      activeTab,
      allSessions,
      clampedSessionIndex,
      enterSession,
      handleSubmit,
      inputValue,
      paletteOpen,
      runCommandItem,
      slashIndex,
      slashMatches,
    ],
  );

  useKeyboard((key) => {
    if (key.ctrl && key.name === 'c') {
      key.preventDefault();
      handleExit();
      return;
    }

    if (key.ctrl && key.name === 'p') {
      key.preventDefault();
      setPaletteOpen((open) => {
        if (!open) {
          setPaletteQuery('');
          setPaletteIndex(0);
        }
        return !open;
      });
      return;
    }

    if (key.ctrl && key.name === 'b') {
      key.preventDefault();
      setSidebarOpen((v) => !v);
      return;
    }

    if (key.ctrl && key.name === 'o') {
      key.preventDefault();
      toggleAllDetails();
      return;
    }

    if (paletteOpen) {
      if (key.name === 'escape') {
        key.preventDefault();
        setPaletteOpen(false);
        return;
      }
      if (key.name === 'up') {
        key.preventDefault();
        setPaletteIndex((i) =>
          paletteItems.length === 0 ? 0 : (i - 1 + paletteItems.length) % paletteItems.length,
        );
        return;
      }
      if (key.name === 'down') {
        key.preventDefault();
        setPaletteIndex((i) => (paletteItems.length === 0 ? 0 : (i + 1) % paletteItems.length));
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        key.preventDefault();
        const picked = paletteItems[paletteIndex];
        if (picked) runCommandItem(picked);
        return;
      }
      if (key.name === 'backspace') {
        key.preventDefault();
        setPaletteQuery((prev) => prev.slice(0, -1));
        setPaletteIndex(0);
        return;
      }
      if (!key.ctrl && !key.meta && key.sequence && key.sequence.length >= 1) {
        if (key.name !== 'tab' && key.name !== 'left' && key.name !== 'right') {
          setPaletteQuery((prev) => prev + key.sequence);
          setPaletteIndex(0);
        }
      }
      return;
    }

    if (key.name === 'escape') {
      if (inputValue) {
        key.preventDefault();
        resetInput('');
      }
      return;
    }

    if (key.name === 'pageup' || (key.ctrl && key.name === 'u')) {
      key.preventDefault();
      const target = activeTab === 'logs' ? logsScrollRef.current : chatScrollRef.current;
      target?.scrollBy(-6);
      return;
    }
    if (key.name === 'pagedown' || (key.ctrl && key.name === 'd')) {
      key.preventDefault();
      const target = activeTab === 'logs' ? logsScrollRef.current : chatScrollRef.current;
      target?.scrollBy(6);
      return;
    }

    if (key.name === 'tab') {
      key.preventDefault();
      if (slashMatches.length > 0 && !key.shift) {
        const picked = slashMatches[slashIndex] ?? slashMatches[0];
        if (picked) {
          resetInput(picked.slash);
        }
        return;
      }
      const idx = TABS.findIndex((t) => t.id === activeTab);
      const delta = key.shift ? -1 : 1;
      switchToTab(TABS[(idx + delta + TABS.length) % TABS.length]!.id);
      return;
    }

    if (
      activeTab === 'sessions' &&
      slashMatches.length === 0 &&
      !inputValue &&
      (key.name === 'return' || key.name === 'enter')
    ) {
      const picked = allSessions[clampedSessionIndex];
      if (picked) {
        key.preventDefault();
        enterSession(picked.metadata.id);
      }
      return;
    }

    if (key.name === 'up') {
      if (slashMatches.length > 0) {
        key.preventDefault();
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (activeTab === 'sessions' && !inputValue) {
        if (allSessions.length === 0) return;
        key.preventDefault();
        setSelectedSessionIndex(
          (i) =>
            (Math.min(i, allSessions.length - 1) - 1 + allSessions.length) % allSessions.length,
        );
        return;
      }
      if (history.length === 0) return;
      key.preventDefault();
      const nextCursor = historyCursor === -1 ? history.length - 1 : Math.max(0, historyCursor - 1);
      setHistoryCursor(nextCursor);
      resetInput(history[nextCursor] ?? '');
      return;
    }

    if (key.name === 'down') {
      if (slashMatches.length > 0) {
        key.preventDefault();
        setSlashIndex((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (activeTab === 'sessions' && !inputValue) {
        if (allSessions.length === 0) return;
        key.preventDefault();
        setSelectedSessionIndex(
          (i) => (Math.min(i, allSessions.length - 1) + 1) % allSessions.length,
        );
        return;
      }
      if (historyCursor === -1) return;
      key.preventDefault();
      const nextCursor = historyCursor + 1;
      if (nextCursor >= history.length) {
        setHistoryCursor(-1);
        resetInput('');
      } else {
        setHistoryCursor(nextCursor);
        resetInput(history[nextCursor] ?? '');
      }
    }
  });

  // 实时派生视图状态
  const snapshot = useMemo(() => {
    void tick;
    return runtime.getSession(activeSessionId);
  }, [activeSessionId, runtime, tick]);

  const isBusy = snapshot.metadata.status === 'running';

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

  const chatBlocks = useMemo(() => {
    void tick;
    return buildChatBlocks(
      runtime.getMessages(activeSessionId),
      activeSessionId,
      Math.max(32, mainWidth - 6),
    );
  }, [activeSessionId, mainWidth, runtime, tick]);

  const todos = useMemo(() => {
    void tick;
    return todoStore.list(activeSessionId);
  }, [activeSessionId, tick, todoStore]);

  const selectedSessionId = allSessions[clampedSessionIndex]?.metadata.id ?? activeSessionId;
  const selectedTodos = useMemo(() => {
    void tick;
    return todoStore.list(selectedSessionId);
  }, [selectedSessionId, tick, todoStore]);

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
      limit: 80,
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
    ? '改向'
    : snapshot.metadata.status === 'running'
      ? '排队'
      : '就绪';
  const composerModeColor = isTypingSteer
    ? THEME.error
    : snapshot.metadata.status === 'running'
      ? THEME.warn
      : THEME.textMuted;

  const storageLabel = appDir
    ? `存储 ${clip(appDir, 22)}`
    : dbPath === ':memory:'
      ? '临时内存'
      : `存储 ${clip(dbPath, 22)}`;
  const footerMeta = notice
    ? notice
    : `${snapshot.metadata.id}${
        snapshot.metadata.userId !== 'default' ? ` · ${snapshot.metadata.userId}` : ''
      }${
        snapshot.metadata.projectPath ? ` · ${clip(snapshot.metadata.projectPath, 20)}` : ''
      } · ${storageLabel}`;

  return (
    <box
      width={termWidth}
      height={termHeight}
      flexDirection="column"
      backgroundColor={THEME.bg}
      position="relative"
    >
      {/* 顶栏 */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        backgroundColor={THEME.panel}
        border={['bottom']}
        borderStyle="single"
        borderColor={THEME.border}
        paddingX={1}
        height={2}
        flexShrink={0}
        width="100%"
      >
        <box flexDirection="row" gap={1} alignItems="center">
          <text fg={THEME.text}>
            <b>AgentHarness</b>
          </text>
          {mode === 'sim' ? <text fg={THEME.warn}>[离线模式]</text> : null}
          <text fg={sessionStatusColor(snapshot.metadata.status)}>
            {isBusy ? spinnerFrame : '●'}
          </text>
          <text fg={THEME.textSecondary}>{clip(snapshot.metadata.id, 18)}</text>
        </box>
        <box flexDirection="row" gap={1} alignItems="center">
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <box
                key={tab.id}
                backgroundColor={active ? THEME.panelRaised : undefined}
                paddingX={1}
                height={1}
              >
                <text fg={active ? THEME.accent : THEME.textMuted}>
                  {active ? <b>{tab.label}</b> : tab.label}
                </text>
              </box>
            );
          })}
        </box>
      </box>

      {/* 主体分栏 */}
      <box flexGrow={1} flexDirection="row" width="100%">
        <box flexGrow={1} width={mainWidth} flexDirection="column">
          {activeTab === 'chat' && (
            <ChatView
              blocks={chatBlocks}
              width={mainWidth}
              scrollRef={chatScrollRef}
              isBusy={snapshot.metadata.status === 'running'}
              streamingText={streamingText}
              streamingReasoning={streamingReasoning}
              spinnerFrame={spinnerFrame}
              showSidebar={showSidebar}
              showDetails={showDetails}
              isBlockExpanded={isBlockExpanded}
              onToggleBlock={toggleBlock}
              onToggleAllDetails={() => toggleAllDetails()}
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
              scrollRef={logsScrollRef}
            />
          )}
          {activeTab === 'sessions' && (
            <SessionsView
              sessions={allSessions}
              activeSessionId={activeSessionId}
              selectedIndex={clampedSessionIndex}
              selectedSessionId={selectedSessionId}
              todos={selectedTodos}
              sessionsDir={sessionsDir}
              width={mainWidth}
              onSelectSession={setSelectedSessionIndex}
              onEnterSession={enterSession}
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
            />
          )}
        </box>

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
      </box>

      {/* 斜杠指令联想菜单 */}
      {slashMatches.length > 0 && (
        <SlashMenu items={slashMatches} selectedIndex={slashIndex} width={termWidth} />
      )}

      {/* 底部输入区（OpenTUI 原生 Input） */}
      <box
        flexDirection="row"
        backgroundColor={THEME.panel}
        border={['left']}
        borderStyle="heavy"
        borderColor={composerRailColor}
        paddingX={1}
        height={1}
        justifyContent="space-between"
        alignItems="center"
        flexShrink={0}
        width="100%"
      >
        <box flexDirection="row" flexGrow={1} alignItems="center" gap={1} height={1}>
          <text fg={composerRailColor}>
            <b>›</b>
          </text>
          <input
            key={inputKey}
            focused={!paletteOpen}
            value={inputValue}
            placeholder={
              snapshot.metadata.status === 'running'
                ? '补充要求会自动排队，!内容 可中途改向，/abort 停止'
                : activeTab === 'sessions'
                  ? '↑↓ 选择会话 · Enter 进入 · 或直接输入消息/指令'
                  : '输入消息或 / 指令，按 Ctrl+P 打开命令面板'
            }
            backgroundColor={THEME.panel}
            focusedBackgroundColor={THEME.panel}
            textColor={THEME.text}
            focusedTextColor={THEME.text}
            placeholderColor={THEME.textMuted}
            cursorColor={THEME.accent}
            flexGrow={1}
            onInput={setInputValue}
            onSubmit={handleComposerSubmit}
          />
        </box>
        <text fg={composerModeColor}>
          <b>{composerModeLabel}</b>
        </text>
      </box>

      {/* 底部状态栏 */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        paddingX={1}
        height={1}
        flexShrink={0}
        width="100%"
      >
        <text fg={notice ? THEME.textSecondary : THEME.textMuted} truncate>
          {clip(footerMeta, Math.max(20, termWidth - (termWidth >= 108 ? 60 : 42)))}
        </text>
        <text fg={THEME.textMuted}>
          {termWidth >= 108
            ? 'Ctrl+P 命令 · Ctrl+O 详情 · Ctrl+B 侧栏 · Tab 切页 · Ctrl+C 退出'
            : 'Ctrl+P 命令 · Ctrl+O 详情 · Tab 切页 · Ctrl+C 退出'}
        </text>
      </box>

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
    </box>
  );
}
