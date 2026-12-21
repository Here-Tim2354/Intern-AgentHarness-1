import { HookRegistry } from '../hooks/runner.js';
import {
  createInitialMessages,
  extractExistingSummary,
  runCompactionLoop,
  runCoreLoop,
} from '../loops/index.js';
import {
  TodoStore,
  validateSessionId,
  type TodoItem,
} from '../tools/todo.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceSink } from '../trace/logger.js';
import type {
  AgentRunResult,
  CompactionResult,
  DeliveryMode,
  LLMClient,
  Message,
  SessionMetadata,
  SessionSnapshot,
  SessionSubmitResult,
} from '../types/index.js';
import { SessionInputQueue } from './queue.js';

export interface SessionManagerOptions {
  llm: LLMClient;
  registry: ToolRegistry;
  todoStore: TodoStore;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  hooks?: HookRegistry;
  onTrace?: TraceSink;
}

export interface CreateSessionOptions {
  id?: string;
  userId?: string;
  title?: string;
}

export interface SessionConsistencyReport {
  ok: boolean;
  issues: string[];
}

export interface CompactSessionOptions {
  keepRecentTurns?: number;
  llm?: LLMClient;
  timeoutMs?: number;
}

interface ManagedSession {
  metadata: SessionMetadata;
  messages: Message[];
  queue: SessionInputQueue;
  activeAbort?: AbortController;
  activeRun?: Promise<AgentRunResult>;
}

export class SessionManager {
  private readonly llm: LLMClient;
  private readonly registry: ToolRegistry;
  private readonly todoStore: TodoStore;
  private readonly systemPrompt?: string;
  private readonly maxSteps?: number;
  private readonly temperature?: number;
  private readonly hooks?: HookRegistry;
  private readonly onTrace?: TraceSink;
  private readonly sessions = new Map<string, ManagedSession>();
  private sequence = 0;

  constructor(options: SessionManagerOptions) {
    this.llm = options.llm;
    this.registry = options.registry;
    this.todoStore = options.todoStore;
    this.systemPrompt = options.systemPrompt;
    this.maxSteps = options.maxSteps;
    this.temperature = options.temperature;
    this.hooks = options.hooks;
    this.onTrace = options.onTrace;
  }

  private allocateSessionId(): string {
    while (true) {
      this.sequence += 1;
      const candidate = `sess-${this.sequence}`;
      if (!this.sessions.has(candidate) && !this.todoStore.hasSession(candidate)) {
        return candidate;
      }
    }
  }

  private requireSession(sessionId: string): ManagedSession {
    const id = validateSessionId(sessionId);
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new Error(`会话 "${id}" 不存在或已被删除`);
    }
    return managed;
  }

  private toSnapshot(managed: ManagedSession): SessionSnapshot {
    const todos = this.todoStore.list(managed.metadata.id);
    const pendingTodoCount = todos.filter((item) => !item.done).length;
    const pending = managed.queue.pendingCounts();
    return {
      metadata: { ...managed.metadata },
      messageCount: managed.messages.length,
      todoCount: todos.length,
      pendingTodoCount,
      queuedSteers: pending.steers,
      queuedFollowUps: pending.followUps,
      hasCompactionSummary: Boolean(extractExistingSummary(managed.messages)),
    };
  }

  createSession(options: CreateSessionOptions = {}): SessionMetadata {
    const id = options.id ? validateSessionId(options.id) : this.allocateSessionId();
    if (this.sessions.has(id)) {
      throw new Error(`会话 "${id}" 已存在，禁止重复创建`);
    }

    const userId = (options.userId ?? 'default').trim();
    if (!userId) {
      throw new Error('userId 不能为空');
    }

    const title = (options.title ?? id).trim() || id;
    const now = new Date().toISOString();

    this.todoStore.createForSession(id);
    try {
      const metadata: SessionMetadata = {
        id,
        userId,
        title,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };

      this.sessions.set(id, {
        metadata,
        messages: createInitialMessages(this.systemPrompt),
        queue: new SessionInputQueue(),
      });
      return { ...metadata };
    } catch (err) {
      if (this.todoStore.hasSession(id)) {
        this.todoStore.destroyForSession(id);
      }
      throw err;
    }
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getSession(sessionId: string): SessionSnapshot {
    return this.toSnapshot(this.requireSession(sessionId));
  }

  listSessions(userId?: string): SessionSnapshot[] {
    const all = Array.from(this.sessions.values());
    const filtered = userId ? all.filter((s) => s.metadata.userId === userId) : all;
    return filtered.map((s) => this.toSnapshot(s));
  }

  getMessages(sessionId: string): Message[] {
    return this.requireSession(sessionId).messages.map((m) => ({ ...m }));
  }

  getTodos(sessionId: string, status: 'all' | 'pending' | 'done' = 'all'): TodoItem[] {
    const managed = this.requireSession(sessionId);
    return this.todoStore.list(managed.metadata.id, status);
  }

  private assertCanRun(managed: ManagedSession): void {
    const { metadata } = managed;
    if (metadata.status === 'closed') {
      throw new Error(`会话 "${metadata.id}" 已关闭，无法继续对话`);
    }
    const todoState = this.todoStore.getSessionState(metadata.id);
    if (todoState !== 'active') {
      throw new Error(
        `会话 "${metadata.id}" 与待办列表绑定状态异常（todoState=${String(todoState)}）`,
      );
    }
  }

  private startRun(managed: ManagedSession, userInput: string): Promise<AgentRunResult> {
    const { metadata } = managed;
    const abortController = new AbortController();
    metadata.status = 'running';
    metadata.updatedAt = new Date().toISOString();
    managed.activeAbort = abortController;

    const runPromise = runCoreLoop({
      sessionId: metadata.id,
      messages: managed.messages,
      userInput,
      llm: this.llm,
      registry: this.registry,
      systemPrompt: this.systemPrompt,
      maxSteps: this.maxSteps,
      temperature: this.temperature,
      signal: abortController.signal,
      hooks: this.hooks,
      queues: managed.queue,
      onTrace: this.onTrace,
    })
      .then((result) => {
        managed.messages = result.messages;
        return result;
      })
      .finally(() => {
        metadata.status = 'idle';
        metadata.updatedAt = new Date().toISOString();
        managed.activeAbort = undefined;
        managed.activeRun = undefined;
      });

    managed.activeRun = runPromise;
    return runPromise;
  }

  /** 直接发起一轮对话（仅允许在 idle 状态调用，running 时请改用 submit / steer / enqueue） */
  async chat(sessionId: string, userInput: string): Promise<AgentRunResult> {
    const managed = this.requireSession(sessionId);
    this.assertCanRun(managed);

    if (managed.metadata.status === 'running') {
      throw new Error(`会话 "${managed.metadata.id}" 正在处理上一条消息，禁止同会话并发重入`);
    }

    return this.startRun(managed, userInput);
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
    const managed = this.requireSession(sessionId);
    this.assertCanRun(managed);

    if (managed.metadata.status === 'idle') {
      return {
        disposition: 'started',
        runPromise: this.startRun(managed, userInput),
      };
    }

    if (delivery === 'steer') {
      managed.queue.enqueueSteer(userInput);
      return {
        disposition: 'steered',
        runPromise: managed.activeRun,
      };
    }

    managed.queue.enqueueFollowUp(userInput);
    return {
      disposition: 'queued',
      runPromise: managed.activeRun,
    };
  }

  /** 向运行中的会话发送强打断 Steering 指令 */
  steer(sessionId: string, userInput: string): SessionSubmitResult {
    return this.submit(sessionId, userInput, 'steer');
  }

  /** 向会话投递排队消息（空闲立即执行，忙碌则入 Follow-up 队列） */
  enqueue(sessionId: string, userInput: string): SessionSubmitResult {
    return this.submit(sessionId, userInput, 'queue');
  }

  /** 主动取消当前正在运行的会话循环 */
  abortSession(sessionId: string): boolean {
    const managed = this.requireSession(sessionId);
    if (managed.metadata.status !== 'running' || !managed.activeAbort) {
      return false;
    }
    managed.queue.clear();
    managed.activeAbort.abort();
    return true;
  }

  /** 独立调度压缩循环（runCompactionLoop），用压缩结果替换当前会话历史 */
  async compactSession(
    sessionId: string,
    options: CompactSessionOptions = {},
  ): Promise<CompactionResult> {
    const managed = this.requireSession(sessionId);
    if (managed.metadata.status === 'running') {
      throw new Error(`会话 "${managed.metadata.id}" 正在执行中，无法手动压缩`);
    }
    if (managed.metadata.status === 'closed') {
      throw new Error(`会话 "${managed.metadata.id}" 已关闭，无法压缩`);
    }

    const result = await runCompactionLoop({
      sessionId: managed.metadata.id,
      messages: managed.messages,
      keepRecentTurns: options.keepRecentTurns ?? 2,
      llm: options.llm ?? this.llm,
      timeoutMs: options.timeoutMs,
      onTrace: this.onTrace,
    });

    if (result.compacted) {
      managed.messages = result.messages;
      managed.metadata.updatedAt = new Date().toISOString();
    }
    return result;
  }

  closeSession(sessionId: string): SessionMetadata {
    const managed = this.requireSession(sessionId);
    const { metadata } = managed;

    if (metadata.status === 'running') {
      throw new Error(`会话 "${metadata.id}" 正在执行中，无法关闭`);
    }
    if (metadata.status === 'closed') {
      throw new Error(`会话 "${metadata.id}" 已处于关闭状态`);
    }

    const now = new Date().toISOString();
    managed.queue.clear();
    this.todoStore.closeForSession(metadata.id);
    metadata.status = 'closed';
    metadata.closedAt = now;
    metadata.updatedAt = now;

    return { ...metadata };
  }

  deleteSession(sessionId: string): void {
    const managed = this.requireSession(sessionId);
    if (managed.metadata.status === 'running') {
      throw new Error(`会话 "${managed.metadata.id}" 正在执行中，无法删除`);
    }

    managed.queue.clear();
    this.sessions.delete(managed.metadata.id);
    if (this.todoStore.hasSession(managed.metadata.id)) {
      this.todoStore.destroyForSession(managed.metadata.id);
    }
  }

  verifyConsistency(): SessionConsistencyReport {
    const issues: string[] = [];
    const sessionIds = new Set(this.sessions.keys());
    const todoSessionIds = new Set(this.todoStore.listSessionIds());

    for (const [id, managed] of this.sessions.entries()) {
      const todoState = this.todoStore.getSessionState(id);
      if (!todoState) {
        issues.push(`会话 "${id}" 缺少对应的待办列表`);
        continue;
      }
      const expectedTodoState = managed.metadata.status === 'closed' ? 'closed' : 'active';
      if (todoState !== expectedTodoState) {
        issues.push(
          `会话 "${id}" 状态 (${managed.metadata.status}) 与待办状态 (${todoState}) 不一致`,
        );
      }
    }

    for (const todoId of todoSessionIds) {
      if (!sessionIds.has(todoId)) {
        issues.push(`待办列表 "${todoId}" 缺少对应的会话（孤儿数据）`);
      }
    }

    return {
      ok: issues.length === 0,
      issues,
    };
  }
}
