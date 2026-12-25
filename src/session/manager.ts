import {
  type AgentRunResult,
  COMPACTION_SUMMARY_MARKER,
  type CreateSessionOptions,
  type Message,
  type SessionMetadata,
  type SessionSnapshot,
  type SessionTranscriptStore,
} from '../types/index.js';
import { normalizeProjectPath, validateSessionId, validateUserId } from './id.js';
import { SessionInputQueue } from './queue.js';

export interface SessionManagerOptions {
  /** 新建会话时的初始系统提示词；未提供时以空消息列表启动 */
  systemPrompt?: string;
  /** 可选会话记录持久化存储（如 JSONL 文件落盘或内存检索存储） */
  transcriptStore?: SessionTranscriptStore;
}

export interface ActiveSessionRunContext {
  metadata: SessionMetadata;
  messages: Message[];
  queue: SessionInputQueue;
  abortController: AbortController;
}

interface SessionRecord {
  metadata: SessionMetadata;
  messages: Message[];
  queue: SessionInputQueue;
  activeAbort?: AbortController;
  activeRun?: Promise<AgentRunResult>;
}

function hasSummaryMessage(messages: readonly Message[]): boolean {
  return messages.some(
    (msg) => msg.role === 'system' && msg.content.startsWith(COMPACTION_SUMMARY_MARKER),
  );
}

/**
 * 纯会话状态容器与生命周期状态机（idle / running / closed）。
 * 不依赖 LLMClient、ToolRegistry、HookRegistry 或任何具体工具存储；
 * 循环调度与资源联动统一由 AgentRuntime 负责。
 */
export class SessionManager {
  private readonly systemPrompt?: string;
  private readonly transcriptStore?: SessionTranscriptStore;
  private readonly sessions = new Map<string, SessionRecord>();
  private sequence = 0;

  constructor(options: SessionManagerOptions = {}) {
    this.systemPrompt = options.systemPrompt;
    this.transcriptStore = options.transcriptStore;
  }

  /** 从持久化存储恢复已有会话记录（进程重启续聊用） */
  restoreFromStore(): SessionMetadata[] {
    if (!this.transcriptStore) {
      return [];
    }
    const restored: SessionMetadata[] = [];
    for (const item of this.transcriptStore.loadAllSessions()) {
      const id = item.metadata.id;
      if (this.sessions.has(id)) {
        continue;
      }
      const m = /^sess-(\d+)$/.exec(id);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > this.sequence) {
          this.sequence = num;
        }
      }
      const metadata: SessionMetadata = {
        ...item.metadata,
        projectPath: normalizeProjectPath(item.metadata.projectPath),
        status: item.metadata.status === 'closed' ? 'closed' : 'idle',
      };
      this.sessions.set(id, {
        metadata,
        messages: item.messages.map((msg) => ({ ...msg })),
        queue: new SessionInputQueue(),
      });
      restored.push({ ...metadata });
    }
    return restored;
  }

  private allocateSessionId(isIdAvailable?: (id: string) => boolean): string {
    while (true) {
      this.sequence += 1;
      const candidate = `sess-${this.sequence}`;
      if (!this.sessions.has(candidate) && (!isIdAvailable || isIdAvailable(candidate))) {
        return candidate;
      }
    }
  }

  private requireRecord(sessionId: string): SessionRecord {
    const id = validateSessionId(sessionId);
    const record = this.sessions.get(id);
    if (!record) {
      throw new Error(`会话 "${id}" 不存在或已被删除`);
    }
    return record;
  }

  private createInitialMessages(): Message[] {
    if (this.systemPrompt === undefined) {
      return [];
    }
    return [{ role: 'system', content: this.systemPrompt }];
  }

  private toSnapshot(record: SessionRecord): SessionSnapshot {
    const pending = record.queue.pendingCounts();
    return {
      metadata: { ...record.metadata },
      messageCount: record.messages.length,
      queuedSteers: pending.steers,
      queuedFollowUps: pending.followUps,
      hasCompactionSummary: hasSummaryMessage(record.messages),
    };
  }

  create(
    options: CreateSessionOptions = {},
    isIdAvailable?: (id: string) => boolean,
  ): SessionMetadata {
    const id = options.id ? validateSessionId(options.id) : this.allocateSessionId(isIdAvailable);
    if (this.sessions.has(id)) {
      throw new Error(`会话 "${id}" 已存在，禁止重复创建`);
    }

    const userId = validateUserId(options.userId ?? 'default');
    const projectPath = normalizeProjectPath(options.projectPath);
    const title = (options.title ?? id).trim() || id;
    const now = new Date().toISOString();

    const metadata: SessionMetadata = {
      id,
      userId,
      projectPath,
      title,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    };

    const initialMessages = this.createInitialMessages();
    this.sessions.set(id, {
      metadata,
      messages: initialMessages,
      queue: new SessionInputQueue(),
    });
    this.transcriptStore?.saveSessionCreated({ ...metadata }, initialMessages);

    return { ...metadata };
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getMetadata(sessionId: string): SessionMetadata {
    return { ...this.requireRecord(sessionId).metadata };
  }

  getSnapshot(sessionId: string): SessionSnapshot {
    return this.toSnapshot(this.requireRecord(sessionId));
  }

  listSnapshots(userId?: string): SessionSnapshot[] {
    const all = Array.from(this.sessions.values());
    const filtered = userId ? all.filter((item) => item.metadata.userId === userId) : all;
    return filtered.map((item) => this.toSnapshot(item));
  }

  listMetadata(userId?: string): SessionMetadata[] {
    const all = Array.from(this.sessions.values());
    const filtered = userId ? all.filter((item) => item.metadata.userId === userId) : all;
    return filtered.map((item) => ({ ...item.metadata }));
  }

  getMessages(sessionId: string): Message[] {
    return this.requireRecord(sessionId).messages.map((msg) => ({ ...msg }));
  }

  replaceMessages(
    sessionId: string,
    messages: readonly Message[],
    reason: 'compaction' | 'sync' = 'compaction',
  ): void {
    const record = this.requireRecord(sessionId);
    record.messages = messages.map((msg) => ({ ...msg }));
    record.metadata.updatedAt = new Date().toISOString();
    this.transcriptStore?.saveMessagesReplaced(record.metadata.id, record.messages, reason);
  }

  getQueue(sessionId: string): SessionInputQueue {
    return this.requireRecord(sessionId).queue;
  }

  assertNotClosed(sessionId: string): SessionMetadata {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status === 'closed') {
      throw new Error(`会话 "${record.metadata.id}" 已关闭，无法继续对话`);
    }
    return { ...record.metadata };
  }

  assertIdle(sessionId: string, actionDescription: string): SessionMetadata {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status === 'running') {
      throw new Error(`会话 "${record.metadata.id}" 正在执行中，无法${actionDescription}`);
    }
    if (record.metadata.status === 'closed') {
      throw new Error(`会话 "${record.metadata.id}" 已关闭，无法${actionDescription}`);
    }
    return { ...record.metadata };
  }

  beginRun(sessionId: string): ActiveSessionRunContext {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status === 'closed') {
      throw new Error(`会话 "${record.metadata.id}" 已关闭，无法继续对话`);
    }
    if (record.metadata.status === 'running') {
      throw new Error(`会话 "${record.metadata.id}" 正在处理上一条消息，禁止同会话并发重入`);
    }

    const abortController = new AbortController();
    record.metadata.status = 'running';
    record.metadata.updatedAt = new Date().toISOString();
    record.activeAbort = abortController;

    return {
      metadata: { ...record.metadata },
      messages: record.messages.map((msg) => ({ ...msg })),
      queue: record.queue,
      abortController,
    };
  }

  attachRunPromise(sessionId: string, runPromise: Promise<AgentRunResult>): void {
    const record = this.requireRecord(sessionId);
    record.activeRun = runPromise;
  }

  getActiveRun(sessionId: string): Promise<AgentRunResult> | undefined {
    return this.requireRecord(sessionId).activeRun;
  }

  finishRun(
    sessionId: string,
    committedMessages?: readonly Message[],
    appendedMessages?: readonly Message[],
    historyReplaced = false,
  ): void {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return;
    }
    const prevLength = record.messages.length;
    if (committedMessages) {
      record.messages = committedMessages.map((msg) => ({ ...msg }));
    }
    record.metadata.status = 'idle';
    record.metadata.updatedAt = new Date().toISOString();
    record.activeAbort = undefined;
    record.activeRun = undefined;

    if (this.transcriptStore && committedMessages) {
      if (historyReplaced || committedMessages.length < prevLength) {
        this.transcriptStore.saveMessagesReplaced(
          record.metadata.id,
          record.messages,
          'compaction',
        );
      } else if (appendedMessages && appendedMessages.length > 0) {
        this.transcriptStore.appendMessages(record.metadata.id, appendedMessages);
      } else if (committedMessages.length > prevLength) {
        this.transcriptStore.appendMessages(
          record.metadata.id,
          committedMessages.slice(prevLength),
        );
      }
    }
  }

  abort(sessionId: string): boolean {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status !== 'running' || !record.activeAbort) {
      return false;
    }
    record.queue.clear();
    record.activeAbort.abort();
    return true;
  }

  close(sessionId: string): SessionMetadata {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status === 'running') {
      throw new Error(`会话 "${record.metadata.id}" 正在执行中，无法关闭`);
    }
    if (record.metadata.status === 'closed') {
      throw new Error(`会话 "${record.metadata.id}" 已处于关闭状态`);
    }

    const now = new Date().toISOString();
    record.queue.clear();
    record.metadata.status = 'closed';
    record.metadata.closedAt = now;
    record.metadata.updatedAt = now;
    this.transcriptStore?.saveSessionClosed({ ...record.metadata });

    return { ...record.metadata };
  }

  delete(sessionId: string): SessionMetadata {
    const record = this.requireRecord(sessionId);
    if (record.metadata.status === 'running') {
      throw new Error(`会话 "${record.metadata.id}" 正在执行中，无法删除`);
    }

    const deleted = { ...record.metadata };
    record.queue.clear();
    this.sessions.delete(record.metadata.id);
    this.transcriptStore?.deleteSession(record.metadata.id);
    return deleted;
  }
}
