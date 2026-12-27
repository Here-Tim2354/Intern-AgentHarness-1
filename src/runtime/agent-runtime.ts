import { HookRegistry } from '../hooks/runner.js';
import {
  DEFAULT_SYSTEM_PROMPT,
  MEMORY_DREAM_LOOP_NAME,
  runCompactionLoop,
  runCoreLoop,
  runMemoryDreamLoop,
} from '../loops/index.js';
import { normalizeProjectPath, validateUserId } from '../session/id.js';
import { SessionManager } from '../session/manager.js';
import { ToolRegistry } from '../tools/registry.js';
import type { TraceSink } from '../trace/logger.js';
import type {
  AgentHook,
  AgentRunResult,
  AgentStreamEvent,
  AgentStreamSink,
  CompactionResult,
  CompactSessionOptions,
  CreateSessionOptions,
  DeliveryMode,
  LLMClient,
  MemoryDreamResult,
  MemoryStore,
  Message,
  RuntimeConsistencyReport,
  RuntimeSessionSnapshot,
  SessionMetadata,
  SessionResourceLifecycle,
  SessionSnapshot,
  SessionSubmitResult,
  SessionTranscriptStore,
  Tool,
  ToolDefinition,
  TraceUnsubscribe,
} from '../types/index.js';
import { TraceHub } from './trace-hub.js';

/** 默认记忆定时整理周期：30 分钟 */
export const DEFAULT_MEMORY_DREAM_INTERVAL_MS = 30 * 60 * 1000;

export interface AgentRuntimeOptions {
  llm: LLMClient;
  tools?: readonly Tool[];
  registry?: ToolRegistry;
  hooks?: HookRegistry;
  sessionResources?: readonly SessionResourceLifecycle[];
  /** 用户级跨会话记忆存储（不绑定单会话销毁周期） */
  memoryStore?: MemoryStore;
  /** 可选会话记录持久化与检索存储（启动时自动恢复已有会话并同步附属资源） */
  sessionTranscriptStore?: SessionTranscriptStore;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  onTrace?: TraceSink;
}

export interface DreamMemoryOptions {
  userId?: string;
  projectPath?: string;
  llm?: LLMClient;
  maxSteps?: number;
  maxMutations?: number;
  timeoutMs?: number;
  temperature?: number;
  /** 为 true 时仅当该作用域存在新增或变更记忆（dirty）才执行整理 */
  onlyIfDirty?: boolean;
  now?: Date;
  signal?: AbortSignal;
}

export interface MemoryDreamSchedulerOptions {
  /** 自动整理周期（毫秒），默认 30 分钟 */
  intervalMs?: number;
  llm?: LLMClient;
  maxSteps?: number;
  maxMutations?: number;
  timeoutMs?: number;
}

function buildDreamScopeKey(userId: string, projectPath?: string): string {
  return `${validateUserId(userId)}::${normalizeProjectPath(projectPath) ?? ''}`;
}

/**
 * AgentHarness 顶层宿主与对外主入口：
 * - 统一装配 LLM、ToolRegistry、HookRegistry、TraceHub、MemoryStore 与会话附属资源
 * - 驱动纯 SessionManager 状态机，并联动各 SessionResourceLifecycle
 * - 统一调度 runCoreLoop、runCompactionLoop 与 runMemoryDreamLoop，并自动注入 sessionId / userId / projectPath
 */
export class AgentRuntime {
  private readonly llm: LLMClient;
  private readonly registry: ToolRegistry;
  private readonly hooks: HookRegistry;
  private readonly sessions: SessionManager;
  private readonly resources = new Map<string, SessionResourceLifecycle>();
  private readonly traceHub = new TraceHub();
  private readonly streamSubscribers = new Set<AgentStreamSink>();
  private readonly memoryStore?: MemoryStore;
  private readonly sessionTranscriptStore?: SessionTranscriptStore;
  private readonly activeDreamRuns = new Map<string, Promise<MemoryDreamResult>>();
  private dreamTimer?: ReturnType<typeof setInterval>;
  private readonly systemPrompt: string;
  private readonly maxSteps?: number;
  private readonly temperature?: number;

  constructor(options: AgentRuntimeOptions) {
    this.llm = options.llm;
    this.registry = options.registry ?? new ToolRegistry();
    this.hooks = options.hooks ?? new HookRegistry();
    this.memoryStore = options.memoryStore;
    this.sessionTranscriptStore = options.sessionTranscriptStore;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxSteps = options.maxSteps;
    this.temperature = options.temperature;
    this.sessions = new SessionManager({
      systemPrompt: this.systemPrompt,
      transcriptStore: this.sessionTranscriptStore,
    });

    if (options.tools?.length) {
      this.registry.registerMany(options.tools);
    }
    if (options.sessionResources?.length) {
      for (const resource of options.sessionResources) {
        this.registerSessionResource(resource);
      }
    }
    if (options.onTrace) {
      this.traceHub.subscribe(options.onTrace);
    }
    if (this.sessionTranscriptStore) {
      this.restorePersistedSessions();
    }
  }

  private restorePersistedSessions(): SessionMetadata[] {
    const restored = this.sessions.restoreFromStore();
    for (const meta of restored) {
      for (const resource of this.resources.values()) {
        if (resource.onSessionRestore) {
          resource.onSessionRestore(meta);
        } else if (!resource.hasSession?.(meta.id)) {
          resource.onSessionCreate(meta);
          if (meta.status === 'closed') {
            resource.onSessionClose(meta);
          }
        }
      }
    }
    return restored;
  }

  // -------------------- 扩展装配与观测 --------------------

  registerTool(tool: Tool): this {
    this.registry.register(tool);
    return this;
  }

  registerTools(tools: readonly Tool[]): this {
    this.registry.registerMany(tools);
    return this;
  }

  getToolDefinitions(): ToolDefinition[] {
    return this.registry.getDefinitions();
  }

  registerHook(hook: AgentHook): this {
    this.hooks.register(hook);
    return this;
  }

  unregisterHook(name: string): boolean {
    return this.hooks.unregister(name);
  }

  listHooks(): AgentHook[] {
    return this.hooks.list();
  }

  registerSessionResource(resource: SessionResourceLifecycle): this {
    const name = resource.name.trim();
    if (!name) {
      throw new Error('会话资源名称不能为空');
    }
    if (this.resources.has(name)) {
      throw new Error(`会话资源 "${name}" 已注册，禁止重复注册`);
    }
    if (this.sessions.listMetadata().length > 0) {
      throw new Error(`当前已存在会话，禁止运行期动态注册会话级资源 "${name}"`);
    }
    this.resources.set(name, resource);
    return this;
  }

  listSessionResources(): string[] {
    return Array.from(this.resources.keys());
  }

  getMemoryStore(): MemoryStore | undefined {
    return this.memoryStore;
  }

  getSessionTranscriptStore(): SessionTranscriptStore | undefined {
    return this.sessionTranscriptStore;
  }

  subscribeTrace(sink: TraceSink): TraceUnsubscribe {
    return this.traceHub.subscribe(sink);
  }

  createTraceSink(): TraceSink {
    return this.traceHub.createSink();
  }

  subscribeStream(sink: AgentStreamSink): TraceUnsubscribe {
    this.streamSubscribers.add(sink);
    return () => {
      this.streamSubscribers.delete(sink);
    };
  }

  private emitStreamEvent(event: AgentStreamEvent): void {
    for (const sink of this.streamSubscribers) {
      try {
        sink(event);
      } catch {
        // 隔离单个流式订阅者异常，不影响主循环
      }
    }
  }

  // -------------------- 会话与资源生命周期 --------------------

  private isSessionIdAvailable(sessionId: string): boolean {
    for (const resource of this.resources.values()) {
      if (resource.hasSession?.(sessionId)) {
        return false;
      }
    }
    return true;
  }

  private enrichSnapshot(snapshot: SessionSnapshot): RuntimeSessionSnapshot {
    const resourceSummaries: Record<string, Record<string, unknown>> = {};
    for (const [name, resource] of this.resources.entries()) {
      const summary = resource.getSessionSummary?.(snapshot.metadata.id);
      if (summary) {
        resourceSummaries[name] = summary;
      }
    }
    return {
      ...snapshot,
      resources: resourceSummaries,
    };
  }

  private assertResourcesReady(metadata: SessionMetadata): void {
    for (const resource of this.resources.values()) {
      resource.assertSessionReady?.(metadata);
    }
  }

  createSession(options: CreateSessionOptions = {}): SessionMetadata {
    const metadata = this.sessions.create(options, (id) => this.isSessionIdAvailable(id));
    const initialized: SessionResourceLifecycle[] = [];

    try {
      for (const resource of this.resources.values()) {
        resource.onSessionCreate(metadata);
        initialized.push(resource);
      }
      return metadata;
    } catch (err) {
      for (let i = initialized.length - 1; i >= 0; i -= 1) {
        try {
          initialized[i]!.onSessionDelete(metadata);
        } catch {
          // 回滚清理失败不掩盖原始错误
        }
      }
      if (this.sessions.has(metadata.id)) {
        this.sessions.delete(metadata.id);
      }
      throw err;
    }
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getSession(sessionId: string): RuntimeSessionSnapshot {
    return this.enrichSnapshot(this.sessions.getSnapshot(sessionId));
  }

  listSessions(userId?: string): RuntimeSessionSnapshot[] {
    return this.sessions.listSnapshots(userId).map((snap) => this.enrichSnapshot(snap));
  }

  getMessages(sessionId: string): Message[] {
    return this.sessions.getMessages(sessionId);
  }

  closeSession(sessionId: string): SessionMetadata {
    const metadata = this.sessions.getMetadata(sessionId);
    if (metadata.status === 'running') {
      throw new Error(`会话 "${metadata.id}" 正在执行中，无法关闭`);
    }
    if (metadata.status === 'closed') {
      throw new Error(`会话 "${metadata.id}" 已处于关闭状态`);
    }

    for (const resource of this.resources.values()) {
      resource.onSessionClose(metadata);
    }
    return this.sessions.close(metadata.id);
  }

  deleteSession(sessionId: string): void {
    const deleted = this.sessions.delete(sessionId);
    for (const resource of this.resources.values()) {
      resource.onSessionDelete(deleted);
    }
  }

  verifyConsistency(): RuntimeConsistencyReport {
    const allSessions = this.sessions.listMetadata();
    const issues: string[] = [];

    for (const resource of this.resources.values()) {
      if (resource.verifyConsistency) {
        issues.push(...resource.verifyConsistency(allSessions));
      }
    }

    return {
      ok: issues.length === 0,
      issues,
    };
  }

  // -------------------- 多循环统一调度 --------------------

  private startCoreRun(sessionId: string, userInput: string): Promise<AgentRunResult> {
    const runCtx = this.sessions.beginRun(sessionId);
    const { metadata, messages, queue, abortController } = runCtx;

    const runPromise = runCoreLoop({
      sessionId: metadata.id,
      userId: metadata.userId,
      projectPath: metadata.projectPath,
      messages,
      userInput,
      llm: this.llm,
      registry: this.registry,
      systemPrompt: this.systemPrompt,
      maxSteps: this.maxSteps,
      temperature: this.temperature,
      signal: abortController.signal,
      hooks: this.hooks,
      queues: queue,
      onTrace: this.traceHub.createSink(),
      onStream:
        this.streamSubscribers.size > 0 ? (event) => this.emitStreamEvent(event) : undefined,
    })
      .then((result) => {
        this.sessions.finishRun(
          metadata.id,
          result.messages,
          result.newMessages,
          Boolean(result.historyReplaced),
        );
        return result;
      })
      .catch((err) => {
        this.sessions.finishRun(metadata.id);
        throw err;
      });

    this.sessions.attachRunPromise(metadata.id, runPromise);
    return runPromise;
  }

  /** 直接发起一轮对话（仅允许在 idle 状态调用，running 时请改用 submit / steer / enqueue） */
  async chat(sessionId: string, userInput: string): Promise<AgentRunResult> {
    const metadata = this.sessions.assertNotClosed(sessionId);
    this.assertResourcesReady(metadata);

    if (metadata.status === 'running') {
      throw new Error(`会话 "${metadata.id}" 正在处理上一条消息，禁止同会话并发重入`);
    }

    return this.startCoreRun(metadata.id, userInput);
  }

  /**
   * 统一投递入口：
   * - idle 时立即启动主循环（started）
   * - running + steer 时立即触发强打断转向（steered）
   * - running + queue 时进入 Follow-up 排队，当前轮结束后顺序执行（queued）
   */
  submit(
    sessionId: string,
    userInput: string,
    delivery: DeliveryMode = 'queue',
  ): SessionSubmitResult {
    const metadata = this.sessions.assertNotClosed(sessionId);
    this.assertResourcesReady(metadata);

    if (metadata.status === 'idle') {
      return {
        disposition: 'started',
        runPromise: this.startCoreRun(metadata.id, userInput),
      };
    }

    const queue = this.sessions.getQueue(metadata.id);
    if (delivery === 'steer') {
      queue.enqueueSteer(userInput);
      return {
        disposition: 'steered',
        runPromise: this.sessions.getActiveRun(metadata.id),
      };
    }

    queue.enqueueFollowUp(userInput);
    return {
      disposition: 'queued',
      runPromise: this.sessions.getActiveRun(metadata.id),
    };
  }

  steer(sessionId: string, userInput: string): SessionSubmitResult {
    return this.submit(sessionId, userInput, 'steer');
  }

  enqueue(sessionId: string, userInput: string): SessionSubmitResult {
    return this.submit(sessionId, userInput, 'queue');
  }

  abortSession(sessionId: string): boolean {
    return this.sessions.abort(sessionId);
  }

  /** 独立调度压缩循环（runCompactionLoop），将压缩结果写回会话历史 */
  async compactSession(
    sessionId: string,
    options: CompactSessionOptions = {},
  ): Promise<CompactionResult> {
    const metadata = this.sessions.assertIdle(sessionId, '压缩');
    const currentMessages = this.sessions.getMessages(metadata.id);

    const result = await runCompactionLoop({
      sessionId: metadata.id,
      messages: currentMessages,
      keepRecentTurns: options.keepRecentTurns ?? 2,
      llm: options.llm ?? this.llm,
      timeoutMs: options.timeoutMs,
      onTrace: this.traceHub.createSink(),
    });

    if (result.compacted) {
      this.sessions.replaceMessages(metadata.id, result.messages);
    }
    return result;
  }

  // -------------------- 记忆整理循环调度与定时任务 --------------------

  /**
   * 独立调度记忆整理循环（runMemoryDreamLoop）。
   * - 同 (userId, projectPath) 作用域加互斥锁，避免定时任务与手动 /dream 并发冲突
   * - 与会话主循环解耦，不阻塞正常聊天
   */
  async dreamMemory(options: DreamMemoryOptions = {}): Promise<MemoryDreamResult> {
    if (!this.memoryStore) {
      throw new Error('当前 AgentRuntime 未配置 MemoryStore，无法执行记忆整理');
    }

    const userId = validateUserId(options.userId ?? 'default');
    const projectPath = normalizeProjectPath(options.projectPath);
    const scopeKey = buildDreamScopeKey(userId, projectPath);

    const existingRun = this.activeDreamRuns.get(scopeKey);
    if (existingRun) {
      return existingRun;
    }

    if (options.onlyIfDirty) {
      const state = this.memoryStore.getDreamState(userId, projectPath);
      if (!state.dirty) {
        return {
          status: 'skipped',
          userId,
          projectPath,
          loopName: MEMORY_DREAM_LOOP_NAME,
          steps: 0,
          summary: '距上次整理无记忆变更，已跳过本次自动整理。',
          usedFallback: false,
          mutations: {
            saved: 0,
            updated: 0,
            deleted: 0,
            merged: 0,
            superseded: 0,
            archived: 0,
            promoted: 0,
            expiredSwept: 0,
            evicted: 0,
          },
          traces: [],
        };
      }
    }

    const runPromise = runMemoryDreamLoop({
      userId,
      projectPath,
      store: this.memoryStore,
      sessionStore: this.sessionTranscriptStore,
      llm: options.llm ?? this.llm,
      maxSteps: options.maxSteps,
      maxMutations: options.maxMutations,
      timeoutMs: options.timeoutMs,
      temperature: options.temperature,
      now: options.now,
      signal: options.signal,
      onTrace: this.traceHub.createSink(),
    }).finally(() => {
      this.activeDreamRuns.delete(scopeKey);
    });

    this.activeDreamRuns.set(scopeKey, runPromise);
    return runPromise;
  }

  /** 扫描所有存在未整理变更（dirty）的 (userId, projectPath) 作用域并顺序执行整理 */
  async dreamAllDirtyMemories(
    options: Omit<DreamMemoryOptions, 'userId' | 'projectPath' | 'onlyIfDirty'> = {},
  ): Promise<MemoryDreamResult[]> {
    if (!this.memoryStore) {
      return [];
    }

    const dirtyScopes = this.memoryStore.listDirtyScopes();
    const results: MemoryDreamResult[] = [];
    for (const scope of dirtyScopes) {
      const res = await this.dreamMemory({
        ...options,
        userId: scope.userId,
        projectPath: scope.projectPath,
        onlyIfDirty: true,
      });
      results.push(res);
    }
    return results;
  }

  /** 启动周期性自动整理调度器（默认每 30 分钟扫描一次 dirty 作用域） */
  startMemoryDreamScheduler(options: MemoryDreamSchedulerOptions = {}): boolean {
    if (!this.memoryStore) {
      throw new Error('当前 AgentRuntime 未配置 MemoryStore，无法启动记忆定时整理');
    }
    if (this.dreamTimer) {
      return false;
    }

    const intervalMs = options.intervalMs ?? DEFAULT_MEMORY_DREAM_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('memoryDream intervalMs 必须为正数');
    }

    this.dreamTimer = setInterval(() => {
      void this.dreamAllDirtyMemories({
        llm: options.llm,
        maxSteps: options.maxSteps,
        maxMutations: options.maxMutations,
        timeoutMs: options.timeoutMs,
      }).catch(() => {
        // 定时整理异常隔离，避免未捕获拒绝影响主进程
      });
    }, intervalMs);
    this.dreamTimer.unref();
    return true;
  }

  stopMemoryDreamScheduler(): void {
    if (this.dreamTimer) {
      clearInterval(this.dreamTimer);
      this.dreamTimer = undefined;
    }
  }

  isMemoryDreamSchedulerRunning(): boolean {
    return Boolean(this.dreamTimer);
  }

  /** 停止后台定时器并释放持有的存储资源 */
  dispose(): void {
    this.stopMemoryDreamScheduler();
    this.memoryStore?.close();
  }
}
