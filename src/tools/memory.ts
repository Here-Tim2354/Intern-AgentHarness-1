import { toMemorySummary } from '../memory/scoring.js';
import { normalizeProjectPath } from '../session/id.js';
import type {
  MemoryDreamMutationCounts,
  MemoryEntry,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
  MemoryStore,
  SessionTranscriptStore,
  Tool,
} from '../types/index.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseTagsArg(raw: unknown): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('tags 必须为字符串数组');
  }
  return raw.map((item) => String(item).trim()).filter(Boolean);
}

function parseTtlMsArg(raw: unknown): number | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error('ttlDays 必须为数字');
  }
  if (raw <= 0) {
    return null;
  }
  return Math.round(raw * MS_PER_DAY);
}

function assertAccessibleInSession(entry: MemoryEntry, sessionProjectPath?: string): void {
  const normSession = normalizeProjectPath(sessionProjectPath);
  // 全局记忆（projectPath 为空）或当前项目记忆均可访问，跨其他项目一律拒绝
  if (entry.projectPath !== undefined && entry.projectPath !== normSession) {
    throw new Error(`记忆 "${entry.id}" 属于其他项目作用域，禁止跨项目访问`);
  }
}

function assertExactScope(entry: MemoryEntry, targetProjectPath?: string): void {
  const normTarget = normalizeProjectPath(targetProjectPath);
  if (entry.projectPath !== normTarget) {
    throw new Error(`记忆 "${entry.id}" 不在当前整理作用域内，禁止跨作用域修改`);
  }
}

/**
 * 主对话循环使用的 `memory` 工具：
 * - 强制从 ToolExecutionContext 读取 userId 与 projectPath，Schema 禁止模型自填身份或项目路径
 * - list / search 返回精简摘要（L0/L1），read 按需读取完整正文（L2）
 */
export interface MemoryToolOptions {
  now?: () => Date;
  /** 可选会话记录存储，提供 list_sessions / search_sessions / read_session 历史会话检索 */
  sessionStore?: SessionTranscriptStore;
}

export function createMemoryTool(store: MemoryStore, options?: MemoryToolOptions): Tool {
  const getNow = options?.now ?? (() => new Date());
  const sessionStore = options?.sessionStore;

  return {
    name: 'memory',
    description:
      '管理当前用户的跨会话长期记忆并支持检索历史会话文件（按项目路径隔离与全局共享）。支持记忆的 list / search / read / save / update / supersede / delete，以及历史会话的 list_sessions / search_sessions / read_session。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '要执行的记忆或历史会话检索操作',
          enum: [
            'list',
            'search',
            'read',
            'save',
            'update',
            'supersede',
            'delete',
            'list_sessions',
            'search_sessions',
            'read_session',
          ],
        },
        id: {
          type: 'string',
          description: '目标记忆 ID（read / update / supersede / delete 时必填）',
        },
        targetSessionId: {
          type: 'string',
          description: '目标历史会话 ID（read_session 时必填）',
        },
        query: {
          type: 'string',
          description: '检索关键词或问题（search / search_sessions 时必填）',
        },
        scope: {
          type: 'string',
          description:
            '作用域筛选或写入范围：all（当前项目+全局）、project（仅当前项目）、global（仅全局）',
          enum: ['all', 'project', 'global'],
        },
        kind: {
          type: 'string',
          description:
            '记忆类型：semantic（长期事实/偏好，默认不过期）或 episodic（具体事件，默认30天过期）',
          enum: ['semantic', 'episodic'],
        },
        status: {
          type: 'string',
          description: '状态筛选（list 时可选，默认 active）',
          enum: ['active', 'superseded', 'archived', 'all'],
        },
        title: {
          type: 'string',
          description: '一句话精简标题（save / supersede 必填，update 可选）',
        },
        content: {
          type: 'string',
          description: '完整记忆正文（save / supersede 必填，update 可选）',
        },
        tags: {
          type: 'array',
          description: '主题标签列表',
          items: { type: 'string' },
        },
        importance: {
          type: 'integer',
          description: '重要度 1-5（默认 3）',
          minimum: 1,
          maximum: 5,
        },
        pinned: {
          type: 'boolean',
          description: '是否置顶（置顶条目不参与自动过期与容量淘汰）',
        },
        ttlDays: {
          type: 'number',
          description: '自定义有效天数（<=0 表示清除过期时间）',
        },
        offset: {
          type: 'integer',
          description: 'read_session 起始消息下标（默认 0）',
          minimum: 0,
        },
        excludeCurrentSession: {
          type: 'boolean',
          description: 'search_sessions 时是否排除当前会话，默认 false',
        },
        limit: {
          type: 'integer',
          description: '返回条数上限',
          minimum: 1,
          maximum: 50,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const action = String(args.action);
      const now = getNow();
      const userId = context.userId;
      const sessionProjectPath = normalizeProjectPath(context.projectPath);

      switch (action) {
        case 'list': {
          const scope = (args.scope as MemoryScope | undefined) ?? 'all';
          const status = (args.status as MemoryStatus | 'all' | undefined) ?? 'active';
          const kind = args.kind as MemoryKind | undefined;
          const limit = typeof args.limit === 'number' ? args.limit : 20;

          const entries = store.list({
            userId,
            projectPath: sessionProjectPath,
            scope,
            status,
            kind,
            limit,
            now,
          });
          return {
            action,
            scope,
            count: entries.length,
            items: entries.map((e) => toMemorySummary(e)),
          };
        }

        case 'search': {
          if (typeof args.query !== 'string' || !args.query.trim()) {
            throw new Error('执行 search 时必须提供非空的 query');
          }
          const scope = (args.scope as MemoryScope | undefined) ?? 'all';
          const kind = args.kind as MemoryKind | undefined;
          const limit = typeof args.limit === 'number' ? args.limit : 5;

          const hits = store.search({
            userId,
            projectPath: sessionProjectPath,
            scope,
            query: args.query,
            kind,
            limit,
            touchAccess: true,
            now,
          });
          return {
            action,
            query: args.query.trim(),
            count: hits.length,
            items: hits.map((hit) => toMemorySummary(hit.entry, hit.score)),
          };
        }

        case 'read': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 read 时必须提供记忆 id');
          }
          const entry = store.get(userId, args.id, { touchAccess: false });
          if (!entry) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertAccessibleInSession(entry, sessionProjectPath);
          const touched = store.get(userId, entry.id, { touchAccess: true, now }) ?? entry;
          return { action, entry: touched };
        }

        case 'save': {
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 save 时必须提供非空的 title');
          }
          if (typeof args.content !== 'string' || !args.content.trim()) {
            throw new Error('执行 save 时必须提供非空的 content');
          }
          const kind = (args.kind as MemoryKind | undefined) ?? 'semantic';
          const requestedScope = args.scope as MemoryScope | undefined;
          const targetProjectPath = requestedScope === 'global' ? undefined : sessionProjectPath;

          const entry = store.save({
            userId,
            projectPath: targetProjectPath,
            sourceSessionId: context.sessionId,
            kind,
            title: args.title,
            content: args.content,
            tags: parseTagsArg(args.tags),
            importance: typeof args.importance === 'number' ? args.importance : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return { action, entry: toMemorySummary(entry) };
        }

        case 'update': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 update 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertAccessibleInSession(existing, sessionProjectPath);

          const updated = store.update(userId, existing.id, {
            title: typeof args.title === 'string' ? args.title : undefined,
            content: typeof args.content === 'string' ? args.content : undefined,
            kind: args.kind as MemoryKind | undefined,
            tags: parseTagsArg(args.tags),
            importance: typeof args.importance === 'number' ? args.importance : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return { action, entry: toMemorySummary(updated) };
        }

        case 'supersede': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 supersede 时必须提供被替代的旧记忆 id');
          }
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 supersede 时必须提供新记忆 title');
          }
          if (typeof args.content !== 'string' || !args.content.trim()) {
            throw new Error('执行 supersede 时必须提供新记忆 content');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertAccessibleInSession(existing, sessionProjectPath);

          const { oldEntry, newEntry } = store.supersede(userId, existing.id, {
            sourceSessionId: context.sessionId,
            kind: (args.kind as MemoryKind | undefined) ?? existing.kind,
            title: args.title,
            content: args.content,
            tags: parseTagsArg(args.tags) ?? existing.tags,
            importance: typeof args.importance === 'number' ? args.importance : existing.importance,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : existing.pinned,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return {
            action,
            supersededId: oldEntry.id,
            entry: toMemorySummary(newEntry),
          };
        }

        case 'delete': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 delete 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertAccessibleInSession(existing, sessionProjectPath);

          const deleted = store.delete(userId, existing.id);
          return { action, deletedId: deleted.id, title: deleted.title };
        }

        case 'list_sessions': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法列出历史会话');
          }
          const scope = (args.scope as MemoryScope | undefined) ?? 'all';
          const limit = typeof args.limit === 'number' ? args.limit : 20;
          const items = sessionStore.listTranscripts({
            userId,
            projectPath: sessionProjectPath,
            scope,
            limit,
          });
          return { action, scope, count: items.length, items };
        }

        case 'search_sessions': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法检索历史会话');
          }
          if (typeof args.query !== 'string' || !args.query.trim()) {
            throw new Error('执行 search_sessions 时必须提供非空的 query');
          }
          const scope = (args.scope as MemoryScope | undefined) ?? 'all';
          const limit = typeof args.limit === 'number' ? args.limit : 5;
          const excludeSessionId =
            args.excludeCurrentSession === true ? context.sessionId : undefined;
          const hits = sessionStore.searchTranscripts({
            userId,
            projectPath: sessionProjectPath,
            scope,
            query: args.query,
            excludeSessionId,
            limit,
          });
          return { action, query: args.query.trim(), count: hits.length, items: hits };
        }

        case 'read_session': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法读取历史会话');
          }
          if (typeof args.targetSessionId !== 'string' || !args.targetSessionId.trim()) {
            throw new Error('执行 read_session 时必须提供 targetSessionId');
          }
          const offset = typeof args.offset === 'number' ? args.offset : 0;
          const limit = typeof args.limit === 'number' ? args.limit : 20;
          const page = sessionStore.readTranscript(userId, args.targetSessionId, {
            projectPath: sessionProjectPath,
            offset,
            limit,
          });
          return { action, session: page };
        }

        default:
          throw new Error(`不支持的 memory action: ${action}`);
      }
    },
  };
}

export interface MemoryDreamToolOptions {
  /** 单次整理允许的最大写操作次数，默认 30 */
  maxMutations?: number;
  now?: () => Date;
  onMutation?: (type: keyof MemoryDreamMutationCounts) => void;
  /** 可选会话记录存储，允许整理循环只读检索当前作用域的历史会话 */
  sessionStore?: SessionTranscriptStore;
}

/**
 * 专用记忆整理循环（memory_dream）的工具：
 * - 拥有当前 (userId, projectPath) 作用域内的完整增删查改与合并/替代/归档/升级权限
 * - 硬代码锁定单一 (userId, projectPath) 边界，且与业务工具完全隔离
 * - 内置单次整理写操作配额上限，防止异常批处理失控
 */
export function createMemoryDreamTool(
  store: MemoryStore,
  options: MemoryDreamToolOptions = {},
): Tool {
  const maxMutations = Math.max(1, options.maxMutations ?? 30);
  const getNow = options.now ?? (() => new Date());
  const sessionStore = options.sessionStore;
  let mutationCount = 0;

  const consumeMutationBudget = (type: keyof MemoryDreamMutationCounts): void => {
    if (mutationCount >= maxMutations) {
      throw new Error(`已达到单次记忆整理写操作上限（${maxMutations} 次），请汇总后结束本次整理`);
    }
    mutationCount += 1;
    options.onMutation?.(type);
  };

  return {
    name: 'memory_dream',
    description:
      '记忆整理专用工具，在当前用户与项目作用域内拥有完整记忆增删查改与整理权限（list / search / read / save / update / delete / merge / supersede / archive / promote），并支持只读查阅同作用域历史会话（list_sessions / search_sessions / read_session）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '要执行的记忆整理或历史会话只读操作',
          enum: [
            'list',
            'search',
            'read',
            'save',
            'update',
            'delete',
            'merge',
            'supersede',
            'archive',
            'promote',
            'list_sessions',
            'search_sessions',
            'read_session',
          ],
        },
        id: {
          type: 'string',
          description: '目标记忆 ID（read / update / delete / supersede / archive / promote 必填）',
        },
        targetSessionId: {
          type: 'string',
          description: '目标历史会话 ID（read_session 时必填）',
        },
        sourceIds: {
          type: 'array',
          description: '待合并的源记忆 ID 列表（merge 必填，至少 2 条）',
          items: { type: 'string' },
        },
        query: {
          type: 'string',
          description: '检索关键词（search / search_sessions 必填）',
        },
        status: {
          type: 'string',
          description: '状态筛选（list 可选）或更新目标状态（update 可选）',
          enum: ['active', 'superseded', 'archived', 'all'],
        },
        kind: {
          type: 'string',
          description: '记忆类型：semantic 或 episodic',
          enum: ['semantic', 'episodic'],
        },
        title: {
          type: 'string',
          description: '精简标题',
        },
        content: {
          type: 'string',
          description: '完整正文',
        },
        tags: {
          type: 'array',
          description: '主题标签列表',
          items: { type: 'string' },
        },
        importance: {
          type: 'integer',
          description: '重要度 1-5',
          minimum: 1,
          maximum: 5,
        },
        pinned: {
          type: 'boolean',
          description: '是否置顶',
        },
        ttlDays: {
          type: 'number',
          description: '自定义有效天数（<=0 表示清除过期时间）',
        },
        toGlobal: {
          type: 'boolean',
          description: '仅 promote 可用：是否同时提升为用户全局记忆',
        },
        offset: {
          type: 'integer',
          description: 'read_session 起始消息下标（默认 0）',
          minimum: 0,
        },
        limit: {
          type: 'integer',
          description: '返回条数上限',
          minimum: 1,
          maximum: 100,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const action = String(args.action);
      const now = getNow();
      const userId = context.userId;
      const targetProjectPath = normalizeProjectPath(context.projectPath);
      const exactScope: MemoryScope = targetProjectPath ? 'project' : 'global';

      switch (action) {
        case 'list': {
          const status = (args.status as MemoryStatus | 'all' | undefined) ?? 'active';
          const kind = args.kind as MemoryKind | undefined;
          const limit = typeof args.limit === 'number' ? args.limit : 50;
          const entries = store.list({
            userId,
            projectPath: targetProjectPath,
            scope: exactScope,
            status,
            kind,
            limit,
            now,
          });
          return {
            action,
            projectPath: targetProjectPath ?? '(global)',
            count: entries.length,
            items: entries.map((e) => toMemorySummary(e)),
          };
        }

        case 'search': {
          if (typeof args.query !== 'string' || !args.query.trim()) {
            throw new Error('执行 search 时必须提供非空的 query');
          }
          const kind = args.kind as MemoryKind | undefined;
          const limit = typeof args.limit === 'number' ? args.limit : 10;
          const hits = store.search({
            userId,
            projectPath: targetProjectPath,
            scope: exactScope,
            query: args.query,
            kind,
            limit,
            touchAccess: false,
            now,
          });
          return {
            action,
            query: args.query.trim(),
            count: hits.length,
            items: hits.map((hit) => toMemorySummary(hit.entry, hit.score)),
          };
        }

        case 'read': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 read 时必须提供记忆 id');
          }
          const entry = store.get(userId, args.id, { touchAccess: false });
          if (!entry) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(entry, targetProjectPath);
          return { action, entry };
        }

        case 'save': {
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 save 时必须提供非空的 title');
          }
          if (typeof args.content !== 'string' || !args.content.trim()) {
            throw new Error('执行 save 时必须提供非空的 content');
          }
          consumeMutationBudget('saved');
          const entry = store.save({
            userId,
            projectPath: targetProjectPath,
            kind: (args.kind as MemoryKind | undefined) ?? 'semantic',
            title: args.title,
            content: args.content,
            tags: parseTagsArg(args.tags),
            importance: typeof args.importance === 'number' ? args.importance : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return { action, entry: toMemorySummary(entry) };
        }

        case 'update': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 update 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(existing, targetProjectPath);
          const status =
            args.status && args.status !== 'all' ? (args.status as MemoryStatus) : undefined;
          consumeMutationBudget('updated');
          const updated = store.update(userId, existing.id, {
            title: typeof args.title === 'string' ? args.title : undefined,
            content: typeof args.content === 'string' ? args.content : undefined,
            kind: args.kind as MemoryKind | undefined,
            tags: parseTagsArg(args.tags),
            importance: typeof args.importance === 'number' ? args.importance : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            status,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return { action, entry: toMemorySummary(updated) };
        }

        case 'delete': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 delete 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(existing, targetProjectPath);
          consumeMutationBudget('deleted');
          const deleted = store.delete(userId, existing.id);
          return { action, deletedId: deleted.id, title: deleted.title };
        }

        case 'merge': {
          if (!Array.isArray(args.sourceIds) || args.sourceIds.length < 2) {
            throw new Error('执行 merge 时必须提供至少 2 个 sourceIds');
          }
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 merge 时必须提供合并后的 title');
          }
          if (typeof args.content !== 'string' || !args.content.trim()) {
            throw new Error('执行 merge 时必须提供合并后的 content');
          }
          const sourceIds = args.sourceIds.map((s) => String(s).trim()).filter(Boolean);
          for (const sid of sourceIds) {
            const entry = store.get(userId, sid);
            if (!entry) {
              throw new Error(`源记忆 "${sid}" 不存在`);
            }
            assertExactScope(entry, targetProjectPath);
          }

          consumeMutationBudget('merged');
          const { archivedEntries, mergedEntry } = store.merge(userId, sourceIds, {
            kind: (args.kind as MemoryKind | undefined) ?? 'semantic',
            title: args.title,
            content: args.content,
            tags: parseTagsArg(args.tags),
            importance: typeof args.importance === 'number' ? args.importance : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return {
            action,
            archivedIds: archivedEntries.map((e) => e.id),
            entry: toMemorySummary(mergedEntry),
          };
        }

        case 'supersede': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 supersede 时必须提供被替代的旧记忆 id');
          }
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 supersede 时必须提供新记忆 title');
          }
          if (typeof args.content !== 'string' || !args.content.trim()) {
            throw new Error('执行 supersede 时必须提供新记忆 content');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(existing, targetProjectPath);

          consumeMutationBudget('superseded');
          const { oldEntry, newEntry } = store.supersede(userId, existing.id, {
            kind: (args.kind as MemoryKind | undefined) ?? existing.kind,
            title: args.title,
            content: args.content,
            tags: parseTagsArg(args.tags) ?? existing.tags,
            importance: typeof args.importance === 'number' ? args.importance : existing.importance,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : existing.pinned,
            ttlMs: parseTtlMsArg(args.ttlDays),
            now,
          });
          return {
            action,
            supersededId: oldEntry.id,
            entry: toMemorySummary(newEntry),
          };
        }

        case 'archive': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 archive 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(existing, targetProjectPath);

          consumeMutationBudget('archived');
          const archived = store.archive(userId, existing.id, now);
          return { action, archivedId: archived.id, title: archived.title };
        }

        case 'promote': {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            throw new Error('执行 promote 时必须提供记忆 id');
          }
          const existing = store.get(userId, args.id);
          if (!existing) {
            throw new Error(`未找到记忆 "${args.id}"`);
          }
          assertExactScope(existing, targetProjectPath);

          consumeMutationBudget('promoted');
          const promoted = store.promoteToSemantic(
            userId,
            existing.id,
            {
              title: typeof args.title === 'string' ? args.title : undefined,
              content: typeof args.content === 'string' ? args.content : undefined,
              tags: parseTagsArg(args.tags),
              importance: typeof args.importance === 'number' ? args.importance : undefined,
              toGlobal: args.toGlobal === true,
            },
            now,
          );
          return { action, entry: toMemorySummary(promoted) };
        }

        case 'list_sessions': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法列出历史会话');
          }
          const limit = typeof args.limit === 'number' ? args.limit : 20;
          const items = sessionStore.listTranscripts({
            userId,
            projectPath: targetProjectPath,
            scope: exactScope,
            limit,
          });
          return {
            action,
            projectPath: targetProjectPath ?? '(global)',
            count: items.length,
            items,
          };
        }

        case 'search_sessions': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法检索历史会话');
          }
          if (typeof args.query !== 'string' || !args.query.trim()) {
            throw new Error('执行 search_sessions 时必须提供非空的 query');
          }
          const limit = typeof args.limit === 'number' ? args.limit : 5;
          const hits = sessionStore.searchTranscripts({
            userId,
            projectPath: targetProjectPath,
            scope: exactScope,
            query: args.query,
            limit,
          });
          return { action, query: args.query.trim(), count: hits.length, items: hits };
        }

        case 'read_session': {
          if (!sessionStore) {
            throw new Error('当前未启用会话记录存储，无法读取历史会话');
          }
          if (typeof args.targetSessionId !== 'string' || !args.targetSessionId.trim()) {
            throw new Error('执行 read_session 时必须提供 targetSessionId');
          }
          const offset = typeof args.offset === 'number' ? args.offset : 0;
          const limit = typeof args.limit === 'number' ? args.limit : 20;
          const page = sessionStore.readTranscript(userId, args.targetSessionId, {
            projectPath: targetProjectPath,
            exactScope: true,
            offset,
            limit,
          });
          return { action, session: page };
        }

        default:
          throw new Error(`不支持的 memory_dream action: ${action}`);
      }
    },
  };
}
