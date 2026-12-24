import {
  createAutoCompactionHook,
  createMemoryIndexHook,
  createToolOutputTruncationHook,
  type MemoryIndexHookOptions,
} from '../hooks/index.js';
import { OpenAIAdapter } from '../llm/client.js';
import { SqliteMemoryStore, type SqliteMemoryStoreOptions } from '../memory/index.js';
import {
  FileSessionTranscriptStore,
  InMemorySessionTranscriptStore,
} from '../session/transcript-store.js';
import {
  TodoStore,
  createDefaultTools,
  createTodoSessionResource,
  type WeatherProvider,
} from '../tools/index.js';
import type { TraceSink } from '../trace/logger.js';
import type {
  AgentHook,
  CompactionResult,
  LLMClient,
  MemoryStore,
  SessionResourceLifecycle,
  SessionTranscriptStore,
  Tool,
} from '../types/index.js';
import {
  AgentRuntime,
  type MemoryDreamSchedulerOptions,
} from './agent-runtime.js';

export interface DefaultAutoCompactionOptions {
  maxContextChars: number;
  keepRecentTurns?: number;
  llm?: LLMClient;
  timeoutMs?: number;
  onCompacted?: (sessionId: string, result: CompactionResult) => void;
}

export interface DefaultRuntimeOptions {
  llm?: LLMClient;
  weatherProvider?: WeatherProvider;
  todoStore?: TodoStore;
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
  extraTools?: readonly Tool[];
  extraHooks?: readonly AgentHook[];
  extraSessionResources?: readonly SessionResourceLifecycle[];
  /** 工具输出截断阈值，默认 4000 字符；传 0 关闭默认截断 */
  toolOutputMaxChars?: number;
  /** 可选开启自动上下文压缩 Hook，压缩 Trace 自动接入 Runtime TraceHub */
  autoCompaction?: DefaultAutoCompactionOptions;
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
}

/**
 * 组装默认开箱即用的 AgentRuntime 实例：
 * - 默认工具：todo、calculator、weather、memory（支持历史会话文件检索）
 * - 默认会话资源：TodoStore 1-to-1 生命周期绑定
 * - 默认会话记录存储：配置 sessionsDir 时写盘 JSONL，未配置时使用内存检索存储
 * - 默认记忆存储：基于 node:sqlite 的 SqliteMemoryStore
 * - 默认 Hook：工具输出截断 + 简要记忆注入（上限 4000 字，可选挂载自动上下文压缩）
 */
export function createDefaultRuntime(
  options: DefaultRuntimeOptions = {},
): DefaultRuntimeBundle {
  const llm = options.llm ?? new OpenAIAdapter();
  const todoStore = options.todoStore ?? new TodoStore();
  const memoryStore = options.memoryStore ?? new SqliteMemoryStore(options.memoryStoreOptions);
  const sessionStore =
    options.sessionTranscriptStore ??
    (options.sessionsDir
      ? new FileSessionTranscriptStore({ dir: options.sessionsDir })
      : new InMemorySessionTranscriptStore());
  const { tools } = createDefaultTools({
    todoStore,
    weatherProvider: options.weatherProvider,
    memoryStore,
    sessionStore,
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
    maxSteps: options.maxSteps,
    temperature: options.temperature,
    onTrace: options.onTrace,
  });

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

  return { runtime, todoStore, memoryStore, sessionStore };
}
