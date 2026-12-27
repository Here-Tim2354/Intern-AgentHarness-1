import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { validateSessionId } from '../session/id.js';
import type { SessionResourceLifecycle, TodoSessionState, Tool } from '../types/index.js';

export { validateSessionId };

export interface TodoItem {
  id: number;
  title: string;
  done: boolean;
  createdAt: string;
}

export interface TodoStoreOptions {
  /** 可选 JSON 落盘文件路径，传值后每次变更原子写盘并在启动时自动恢复 */
  filePath?: string;
}

interface TodoBucket {
  sessionId: string;
  state: TodoSessionState;
  items: TodoItem[];
  nextId: number;
  createdAt: string;
  closedAt?: string;
}

interface PersistedTodoPayload {
  version: 1;
  buckets: TodoBucket[];
}

export class TodoStore {
  private readonly buckets = new Map<string, TodoBucket>();
  private readonly filePath?: string;

  constructor(options: TodoStoreOptions = {}) {
    const cleanPath = options.filePath?.trim();
    if (cleanPath) {
      this.filePath = cleanPath;
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) {
      return;
    }
    const raw = readFileSync(this.filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `待办文件 "${this.filePath}" 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const list =
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as PersistedTodoPayload).buckets)
        ? (parsed as PersistedTodoPayload).buckets
        : undefined;
    if (!list) {
      return;
    }
    for (const rawBucket of list) {
      if (!rawBucket || typeof rawBucket !== 'object' || typeof rawBucket.sessionId !== 'string') {
        continue;
      }
      const id = validateSessionId(rawBucket.sessionId);
      const items = Array.isArray(rawBucket.items)
        ? rawBucket.items
            .filter(
              (item): item is TodoItem =>
                Boolean(item) &&
                typeof item === 'object' &&
                typeof item.id === 'number' &&
                typeof item.title === 'string',
            )
            .map((item) => ({
              id: item.id,
              title: item.title,
              done: Boolean(item.done),
              createdAt:
                typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
            }))
        : [];
      const maxItemId = items.reduce((max, item) => Math.max(item.id, max), 0);
      this.buckets.set(id, {
        sessionId: id,
        state: rawBucket.state === 'closed' ? 'closed' : 'active',
        items,
        nextId:
          typeof rawBucket.nextId === 'number' && rawBucket.nextId >= maxItemId
            ? Math.floor(rawBucket.nextId)
            : maxItemId,
        createdAt:
          typeof rawBucket.createdAt === 'string' ? rawBucket.createdAt : new Date().toISOString(),
        ...(typeof rawBucket.closedAt === 'string' ? { closedAt: rawBucket.closedAt } : {}),
      });
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) {
      return;
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: PersistedTodoPayload = {
      version: 1,
      buckets: Array.from(this.buckets.values()),
    };
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.filePath);
  }

  createForSession(sessionId: string): void {
    const id = validateSessionId(sessionId);
    if (this.buckets.has(id)) {
      throw new Error(`会话 "${id}" 已绑定待办列表，禁止重复创建`);
    }
    this.buckets.set(id, {
      sessionId: id,
      state: 'active',
      items: [],
      nextId: 0,
      createdAt: new Date().toISOString(),
    });
    this.persistToDisk();
  }

  closeForSession(sessionId: string): void {
    const bucket = this.requireExistingBucket(sessionId);
    if (bucket.state === 'closed') {
      throw new Error(`会话 "${bucket.sessionId}" 的待办列表已关闭`);
    }
    bucket.state = 'closed';
    bucket.closedAt = new Date().toISOString();
    this.persistToDisk();
  }

  destroyForSession(sessionId: string): void {
    const id = validateSessionId(sessionId);
    if (!this.buckets.has(id)) {
      throw new Error(`会话 "${id}" 未绑定待办列表，无法销毁`);
    }
    this.buckets.delete(id);
    this.persistToDisk();
  }

  hasSession(sessionId: string): boolean {
    return this.buckets.has(sessionId);
  }

  getSessionState(sessionId: string): TodoSessionState | undefined {
    return this.buckets.get(sessionId)?.state;
  }

  listSessionIds(): string[] {
    return Array.from(this.buckets.keys());
  }

  private requireExistingBucket(sessionId: string): TodoBucket {
    const id = validateSessionId(sessionId);
    const bucket = this.buckets.get(id);
    if (!bucket) {
      throw new Error(`会话 "${id}" 未绑定待办列表或已被销毁`);
    }
    return bucket;
  }

  private requireWritableBucket(sessionId: string): TodoBucket {
    const bucket = this.requireExistingBucket(sessionId);
    if (bucket.state === 'closed') {
      throw new Error(`会话 "${bucket.sessionId}" 已关闭，待办列表处于只读状态`);
    }
    return bucket;
  }

  add(sessionId: string, title: string): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new Error('待办内容 title 不能为空');
    }
    bucket.nextId += 1;

    const item: TodoItem = {
      id: bucket.nextId,
      title: cleanTitle,
      done: false,
      createdAt: new Date().toISOString(),
    };
    bucket.items.push(item);
    this.persistToDisk();
    return { ...item };
  }

  list(sessionId: string, status: 'all' | 'pending' | 'done' = 'all'): TodoItem[] {
    const bucket = this.requireExistingBucket(sessionId);
    const items =
      status === 'pending'
        ? bucket.items.filter((item) => !item.done)
        : status === 'done'
          ? bucket.items.filter((item) => item.done)
          : bucket.items;
    return items.map((item) => ({ ...item }));
  }

  complete(sessionId: string, id: number): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const item = bucket.items.find((entry) => entry.id === id);
    if (!item) {
      throw new Error(`当前会话中未找到编号为 ${id} 的待办`);
    }
    item.done = true;
    this.persistToDisk();
    return { ...item };
  }

  remove(sessionId: string, id: number): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const index = bucket.items.findIndex((entry) => entry.id === id);
    if (index === -1) {
      throw new Error(`当前会话中未找到编号为 ${id} 的待办`);
    }
    const [removed] = bucket.items.splice(index, 1);
    this.persistToDisk();
    return { ...removed! };
  }
}

export function createTodoTool(store: TodoStore): Tool {
  return {
    name: 'todo',
    description:
      '管理当前会话内的待办列表，支持新增(add)、查看(list)、标记完成(complete)和删除(delete)。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '要执行的操作类型',
          enum: ['add', 'list', 'complete', 'delete'],
        },
        title: {
          type: 'string',
          description: '待办内容（action 为 add 时必填）',
        },
        id: {
          type: 'integer',
          description: '待办编号（action 为 complete 或 delete 时必填）',
          minimum: 1,
        },
        status: {
          type: 'string',
          description: '列表筛选状态（action 为 list 时可选）',
          enum: ['all', 'pending', 'done'],
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const action = String(args.action);
      switch (action) {
        case 'add': {
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 add 时必须提供非空的 title');
          }
          const item = store.add(context.sessionId, args.title);
          return { action, sessionId: context.sessionId, item };
        }
        case 'list': {
          const status = (args.status as 'all' | 'pending' | 'done' | undefined) ?? 'all';
          const items = store.list(context.sessionId, status);
          return { action, sessionId: context.sessionId, count: items.length, items };
        }
        case 'complete': {
          if (typeof args.id !== 'number') {
            throw new Error('执行 complete 时必须提供整数 id');
          }
          const item = store.complete(context.sessionId, args.id);
          return { action, sessionId: context.sessionId, item };
        }
        case 'delete': {
          if (typeof args.id !== 'number') {
            throw new Error('执行 delete 时必须提供整数 id');
          }
          const item = store.remove(context.sessionId, args.id);
          return { action, sessionId: context.sessionId, deleted: item };
        }
        default:
          throw new Error(`不支持的 todo action: ${action}`);
      }
    },
  };
}

/**
 * 将 TodoStore 适配为标准的 SessionResourceLifecycle，
 * 交给 AgentRuntime 在会话创建、校验、关闭、删除和一致性核查时统一驱动。
 */
export function createTodoSessionResource(store: TodoStore): SessionResourceLifecycle {
  return {
    name: 'todo',
    onSessionCreate(session) {
      store.createForSession(session.id);
    },
    onSessionRestore(session) {
      if (!store.hasSession(session.id)) {
        store.createForSession(session.id);
        if (session.status === 'closed') {
          store.closeForSession(session.id);
        }
      }
    },
    onSessionClose(session) {
      store.closeForSession(session.id);
    },
    onSessionDelete(session) {
      if (store.hasSession(session.id)) {
        store.destroyForSession(session.id);
      }
    },
    hasSession(sessionId) {
      return store.hasSession(sessionId);
    },
    assertSessionReady(session) {
      const state = store.getSessionState(session.id);
      if (state !== 'active') {
        throw new Error(
          `会话 "${session.id}" 与待办列表绑定状态异常（todoState=${String(state)}）`,
        );
      }
    },
    verifyConsistency(sessions) {
      const issues: string[] = [];
      const sessionIds = new Set(sessions.map((s) => s.id));

      for (const session of sessions) {
        const state = store.getSessionState(session.id);
        if (!state) {
          issues.push(`会话 "${session.id}" 缺少对应的待办列表`);
          continue;
        }
        const expected = session.status === 'closed' ? 'closed' : 'active';
        if (state !== expected) {
          issues.push(`会话 "${session.id}" 状态 (${session.status}) 与待办状态 (${state}) 不一致`);
        }
      }

      for (const todoId of store.listSessionIds()) {
        if (!sessionIds.has(todoId)) {
          issues.push(`待办列表 "${todoId}" 缺少对应的会话（孤儿数据）`);
        }
      }

      return issues;
    },
    getSessionSummary(sessionId) {
      if (!store.hasSession(sessionId)) {
        return undefined;
      }
      const items = store.list(sessionId);
      const pendingCount = items.filter((item) => !item.done).length;
      return {
        count: items.length,
        pendingCount,
      };
    },
  };
}
