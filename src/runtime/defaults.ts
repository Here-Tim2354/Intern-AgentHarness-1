import {
  createAutoCompactionHook,
  createMemoryIndexHook,
  createToolOutputTruncationHook,
  type MemoryIndexHookOptions,
} from '../hooks/index.js';
import { OpenAIAdapter } from '../llm/client.js';
import { StructuredLogger } from '../logging/logger.js';
import { JsonlFileLogSink } from '../logging/sinks.js';
import { attachLoggerToRuntime } from '../logging/trace-bridge.js';
import { SqliteMemoryStore, type SqliteMemoryStoreOptions } from '../memory/index.js';
import {
  FileSessionTranscriptStore,
  InMemorySessionTranscriptStore,
} from '../session/transcript-store.js';
import {
  createDefaultTools,
  createTodoSessionResource,
  type PwshToolOptions,
  TodoStore,
  type WeatherProvider,
} from '../tools/index.js';
import type { TraceSink } from '../trace/logger.js';
import type {
  AgentHook,
  CompactionResult,
  LLMClient,
  LogLevel,
  MemoryStore,
  SessionResourceLifecycle,
  SessionTranscriptStore,
  Tool,
} from '../types/index.js';
import { AgentRuntime, type MemoryDreamSchedulerOptions } from './agent-runtime.js';
import { type AppDirPaths, ensureAppDir } from './app-dir.js';

export interface DefaultAutoCompactionOptions {
  maxContextChars: number;
  keepRecentTurns?: number;
  llm?: LLMClient;
  timeoutMs?: number;
  maxCachedSessions?: number;
  onCompacted?: (sessionId: string, result: CompactionResult) => void;
}

export interface DefaultRuntimeOptions {
  llm?: LLMClient;
  weatherProvider?: WeatherProvider;
  todoStore?: TodoStore;
  /** 可选应用配置与持久化目录（如 './app'），自动落盘 config.json、sessions/、memory.sqlite、todos.json 与 logs/app.jsonl */
  appDir?: string;
  /** 可选 Todo JSON 持久化文件路径（缺省时若配置 appDir 则使用 <appDir>/todos.json） */
  todosFile?: string;
  /** 可选外部注入 MemoryStore；缺省时自动创建 SqliteMemoryStore */
  memoryStore?: MemoryStore;
  /** 传给默认 SqliteMemoryStore 的配置（如 dbPath、maxActivePerScope） */
  memoryStoreOptions?: SqliteMemoryStoreOptions;
  /** 可选本地会话记录落盘目录（传路径时按 `<dir>/<sessionId>.jsonl` 持久化并启动自动恢复） */
  sessionsDir?: string;
  /** 可选外部注入会话记录存储；缺省时根据 sessionsDir 自动选用文件或内存实现 */
  sessionTranscriptStore?: SessionTranscriptStore;
  /** 简要记忆注入 Hook（默认开启，紧随系统提示词注入且上限 4000 字；传 false 关闭） */
  memoryIndexHook?: boolean | MemoryIndexHookOptions;
  /** 可选开启周期性记忆整理调度器（传 true 默认每 30 分钟，也可传自定义间隔） */
  memoryDreamSchedule?: boolean | MemoryDreamSchedulerOptions;
  /** PowerShell 7（pwsh）工具配置（默认开启并启用破坏性命令拦截；传 false 关闭） */
  pwsh?: boolean | PwshToolOptions;
  extraTools?: readonly Tool[];
  extraHooks?: readonly AgentHook[];
  extraSessionResources?: readonly SessionResourceLifecycle[];
  /** 工具输出截断阈值，默认 4000 字符；传 0 关闭默认截断 */
  toolOutputMaxChars?: number;
  /** 可选开启自动上下文压缩 Hook，压缩 Trace 自动接入 Runtime TraceHub */
  autoCompaction?: DefaultAutoCompactionOptions;
  /** 可选外部注入结构化日志器；缺省时自动创建并绑定到 Runtime TraceHub */
  logger?: StructuredLogger;
  /** 可选 JSONL 日志落盘路径 */
  logFile?: string;
  /** 日志最低输出级别，默认 info */
  logLevel?: LogLevel;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  onTrace?: TraceSink;
}

export interface DefaultRuntimeBundle {
  runtime: AgentRuntime;
  todoStore: TodoStore;
  memoryStore: MemoryStore;
  sessionStore: SessionTranscriptStore;
  logger: StructuredLogger;
  appPaths?: AppDirPaths;
}

/**
 * 组装默认开箱即用的 AgentRuntime 实例：
 * - 默认工具：todo、calculator、weather、memory（支持历史会话文件检索）、pwsh（带安全提示词与高风险命令拦截）
 * - 默认会话资源：TodoStore 1-to-1 生命周期绑定（配置 appDir 或 todosFile 时同步落盘）
 * - 默认会话记录存储：配置 sessionsDir 或 appDir 时写盘 JSONL，未配置时使用内存检索存储
 * - 默认记忆存储：基于 node:sqlite 的 SqliteMemoryStore
 * - 默认 Hook：工具输出截断 + 简要记忆注入（上限 4000 字，可选挂载自动上下文压缩）
 */
export function createDefaultRuntime(options: DefaultRuntimeOptions = {}): DefaultRuntimeBundle {
  const app = options.appDir ? ensureAppDir(options.appDir) : undefined;
  const sessionsDir = options.sessionsDir ?? app?.paths.sessionsDir;
  const todosFile = options.todosFile ?? app?.paths.todosFile;
  const logFile = options.logFile ?? app?.paths.logFile;
  const logLevel = options.logLevel ?? app?.config.logLevel ?? 'info';
  const maxSteps = options.maxSteps ?? app?.config.maxSteps;
  const pwsh = options.pwsh === false ? false : (options.pwsh ?? app?.config.pwsh ?? true);
  const memoryStoreOptions: SqliteMemoryStoreOptions | undefined = options.memoryStoreOptions
    ? {
        ...options.memoryStoreOptions,
        ...(options.memoryStoreOptions.dbPath === undefined && app
          ? { dbPath: app.paths.memoryDb }
          : {}),
      }
    : app
      ? { dbPath: app.paths.memoryDb }
      : undefined;

  const llm = options.llm ?? new OpenAIAdapter();
  const todoStore = options.todoStore ?? new TodoStore(todosFile ? { filePath: todosFile } : {});
  const memoryStore = options.memoryStore ?? new SqliteMemoryStore(memoryStoreOptions);
  const sessionStore =
    options.sessionTranscriptStore ??
    (sessionsDir
      ? new FileSessionTranscriptStore({ dir: sessionsDir })
      : new InMemorySessionTranscriptStore());
  const { tools } = createDefaultTools({
    todoStore,
    weatherProvider: options.weatherProvider,
    memoryStore,
    sessionStore,
    pwsh,
  });

  const runtime = new AgentRuntime({
    llm,
    tools: [...tools, ...(options.extraTools ?? [])],
    sessionResources: [
      createTodoSessionResource(todoStore),
      ...(options.extraSessionResources ?? []),
    ],
    memoryStore,
    sessionTranscriptStore: sessionStore,
    systemPrompt: options.systemPrompt,
    maxSteps,
    temperature: options.temperature,
    onTrace: options.onTrace,
  });

  const logger =
    options.logger ??
    new StructuredLogger({
      minLevel: logLevel,
    });
  if (logFile) {
    logger.addSink(new JsonlFileLogSink(logFile));
  }
  attachLoggerToRuntime(runtime, logger);

  const maxChars = options.toolOutputMaxChars ?? 4000;
  if (maxChars > 0) {
    runtime.registerHook(createToolOutputTruncationHook(maxChars));
  }

  if (options.memoryIndexHook !== false) {
    const indexOpts =
      typeof options.memoryIndexHook === 'object' ? options.memoryIndexHook : undefined;
    runtime.registerHook(createMemoryIndexHook(memoryStore, indexOpts));
  }

  if (options.autoCompaction) {
    runtime.registerHook(
      createAutoCompactionHook({
        maxContextChars: options.autoCompaction.maxContextChars,
        keepRecentTurns: options.autoCompaction.keepRecentTurns,
        llm: options.autoCompaction.llm ?? llm,
        timeoutMs: options.autoCompaction.timeoutMs,
        maxCachedSessions: options.autoCompaction.maxCachedSessions,
        onCompacted: options.autoCompaction.onCompacted,
        onTrace: runtime.createTraceSink(),
      }),
    );
  }

  if (options.extraHooks?.length) {
    for (const hook of options.extraHooks) {
      runtime.registerHook(hook);
    }
  }

  if (options.memoryDreamSchedule) {
    const scheduleOpts =
      typeof options.memoryDreamSchedule === 'object' ? options.memoryDreamSchedule : {};
    runtime.startMemoryDreamScheduler(scheduleOpts);
  }

  return { runtime, todoStore, memoryStore, sessionStore, logger, appPaths: app?.paths };
}
