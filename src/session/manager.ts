import {
  createInitialMessages,
  runAgentLoop,
  type ContextTransformer,
} from '../core/react-loop.js';
import {
  TodoStore,
  validateSessionId,
  type TodoItem,
} from '../tools/todo.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceSink } from '../trace/logger.js';
import type {
  AgentRunResult,
  LLMClient,
  Message,
  SessionMetadata,
  SessionSnapshot,
} from '../types.js';

export interface SessionManagerOptions {
  llm: LLMClient;
  registry: ToolRegistry;
  todoStore: TodoStore;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  onTrace?: TraceSink;
  transformContext?: ContextTransformer;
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

interface ManagedSession {
  metadata: SessionMetadata;
  messages: Message[];
}

export class SessionManager {
  private readonly llm: LLMClient;
  private readonly registry: ToolRegistry;
  private readonly todoStore: TodoStore;
  private readonly systemPrompt?: string;
  private readonly maxSteps?: number;
  private readonly temperature?: number;
  private readonly onTrace?: TraceSink;
  private readonly transformContext?: ContextTransformer;
  private readonly sessions = new Map<string, ManagedSession>();
  private sequence = 0;

  constructor(options: SessionManagerOptions) {
    this.llm = options.llm;
    this.registry = options.registry;
    this.todoStore = options.todoStore;
    this.systemPrompt = options.systemPrompt;
    this.maxSteps = options.maxSteps;
    this.temperature = options.temperature;
    this.onTrace = options.onTrace;
    this.transformContext = options.transformContext;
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
    return {
      metadata: { ...managed.metadata },
      messageCount: managed.messages.length,
      todoCount: todos.length,
      pendingTodoCount,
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

    // 先创建 1-to-1 绑定的待办列表，再初始化会话纯数据状态；任一步失败则原子回滚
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

  async chat(sessionId: string, userInput: string): Promise<AgentRunResult> {
    const managed = this.requireSession(sessionId);
    const { metadata } = managed;

    if (metadata.status === 'closed') {
      throw new Error(`会话 "${metadata.id}" 已关闭，无法继续对话`);
    }
    if (metadata.status === 'running') {
      throw new Error(`会话 "${metadata.id}" 正在处理上一条消息，禁止同会话并发重入`);
    }

    const todoState = this.todoStore.getSessionState(metadata.id);
    if (todoState !== 'active') {
      throw new Error(
        `会话 "${metadata.id}" 与待办列表绑定状态异常（todoState=${String(todoState)}）`,
      );
    }

    metadata.status = 'running';
    metadata.updatedAt = new Date().toISOString();

    try {
      const result = await runAgentLoop({
        sessionId: metadata.id,
        messages: managed.messages,
        userInput,
        llm: this.llm,
        registry: this.registry,
        systemPrompt: this.systemPrompt,
        maxSteps: this.maxSteps,
        temperature: this.temperature,
        onTrace: this.onTrace,
        transformContext: this.transformContext,
      });

      // 正常结束或达步数上限时提交新消息序列；异常时 runAgentLoop 已返回未污染副本
      managed.messages = result.messages;
      return result;
    } finally {
      metadata.status = 'idle';
      metadata.updatedAt = new Date().toISOString();
    }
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
