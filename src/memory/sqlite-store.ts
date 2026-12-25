import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeProjectPath, validateUserId } from '../session/id.js';
import type {
  MemoryCreateInput,
  MemoryDreamState,
  MemoryEntry,
  MemoryKind,
  MemoryListOptions,
  MemorySearchHit,
  MemorySearchOptions,
  MemoryStatus,
  MemoryStore,
  MemorySweepReport,
  MemoryUpdateInput,
} from '../types/index.js';
import { computeRetentionScore, rankMemoryCandidates } from './scoring.js';

const DEFAULT_EPISODIC_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_ACCESS_RENEWAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_PER_SCOPE = 200;
const DEFAULT_MIN_SEARCH_SCORE = 0.15;

export interface SqliteMemoryStoreOptions {
  /** SQLite 文件路径，默认 ':memory:' */
  dbPath?: string;
  /** episodic 记忆默认有效期（毫秒），默认 30 天 */
  defaultEpisodicTtlMs?: number;
  /** episodic 记忆命中检索时的最低续期窗口（毫秒），默认 7 天 */
  accessRenewalTtlMs?: number;
  /** 单 (userId, projectPath) 作用域下最大 active 条目数，默认 200 */
  maxActivePerScope?: number;
  /** 检索最低相关性阈值，低于该值不返回，默认 0.15 */
  minSearchScore?: number;
}

interface RawMemoryRow {
  id: string;
  user_id: string;
  project_path: string;
  source_session_id: string | null;
  kind: string;
  title: string;
  content: string;
  tags_json: string;
  importance: number;
  pinned: number;
  status: string;
  created_at: string;
  updated_at: string;
  last_accessed_at: string;
  access_count: number;
  expires_at: string | null;
  superseded_by: string | null;
  superseded_at: string | null;
  merged_from_json: string | null;
}

interface RawDreamStateRow {
  user_id: string;
  project_path: string;
  dirty: number;
  last_dream_at: string | null;
  last_summary: string | null;
}

function toDbProjectPath(projectPath?: string | null): string {
  return normalizeProjectPath(projectPath) ?? '';
}

function fromDbProjectPath(value: string): string | undefined {
  return value ? value : undefined;
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags?.length) {
    return [];
  }
  return Array.from(new Set(tags.map((t) => t.trim()).filter(Boolean)));
}

function clampImportance(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 3;
  }
  return Math.max(1, Math.min(5, Math.round(value)));
}

function mapRowToEntry(row: RawMemoryRow): MemoryEntry {
  const mergedFrom = row.merged_from_json ? parseJsonStringArray(row.merged_from_json) : undefined;
  return {
    id: row.id,
    userId: row.user_id,
    projectPath: fromDbProjectPath(row.project_path),
    sourceSessionId: row.source_session_id ?? undefined,
    kind: row.kind as MemoryKind,
    title: row.title,
    content: row.content,
    tags: parseJsonStringArray(row.tags_json),
    importance: row.importance,
    pinned: row.pinned === 1,
    status: row.status as MemoryStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at,
    accessCount: row.access_count,
    expiresAt: row.expires_at ?? undefined,
    supersededBy: row.superseded_by ?? undefined,
    supersededAt: row.superseded_at ?? undefined,
    mergedFrom: mergedFrom && mergedFrom.length > 0 ? mergedFrom : undefined,
  };
}

/**
 * 基于 Node 内置 `node:sqlite` 的记忆存储实现：
 * - 零第三方原生编译依赖，同时支持 ':memory:' 与本地 .sqlite 文件持久化
 * - 支持 userId 与 projectPath 双级作用域隔离
 * - 内置分类 TTL 到期归档、访问强化续期、容量上限驱逐、冲突替代链与整理 dirty 状态持久化
 */
export class SqliteMemoryStore implements MemoryStore {
  private readonly db: DatabaseSync;
  private readonly isFileBacked: boolean;
  private readonly defaultEpisodicTtlMs: number;
  private readonly accessRenewalTtlMs: number;
  private readonly maxActivePerScope: number;
  private readonly minSearchScore: number;
  private sequence = 0;

  constructor(options: SqliteMemoryStoreOptions = {}) {
    const dbPath = options.dbPath ?? ':memory:';
    this.isFileBacked = dbPath !== ':memory:';
    if (this.isFileBacked) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.defaultEpisodicTtlMs = options.defaultEpisodicTtlMs ?? DEFAULT_EPISODIC_TTL_MS;
    this.accessRenewalTtlMs = options.accessRenewalTtlMs ?? DEFAULT_ACCESS_RENEWAL_TTL_MS;
    this.maxActivePerScope = Math.max(1, options.maxActivePerScope ?? DEFAULT_MAX_ACTIVE_PER_SCOPE);
    this.minSearchScore = options.minSearchScore ?? DEFAULT_MIN_SEARCH_SCORE;

    if (this.isFileBacked) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
    this.initSequence();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        project_path TEXT NOT NULL DEFAULT '',
        source_session_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('semantic', 'episodic')),
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_accessed_at TEXT NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        superseded_by TEXT,
        superseded_at TEXT,
        merged_from_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memories_scope_status
        ON memories(user_id, project_path, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_memories_expires
        ON memories(user_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS memory_dream_state (
        user_id TEXT NOT NULL,
        project_path TEXT NOT NULL DEFAULT '',
        dirty INTEGER NOT NULL DEFAULT 0,
        last_dream_at TEXT,
        last_summary TEXT,
        PRIMARY KEY (user_id, project_path)
      );
    `);
  }

  private initSequence(): void {
    const rows = this.db.prepare('SELECT id FROM memories').all() as Array<{ id: string }>;
    let maxSeq = 0;
    for (const row of rows) {
      const m = /^mem-(\d+)$/.exec(row.id);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > maxSeq) {
          maxSeq = num;
        }
      }
    }
    this.sequence = maxSeq;
  }

  private allocateId(): string {
    this.sequence += 1;
    return `mem-${this.sequence}`;
  }

  private markScopeDirty(userId: string, dbProjectPath: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_dream_state (user_id, project_path, dirty)
         VALUES (?, ?, 1)
         ON CONFLICT(user_id, project_path) DO UPDATE SET dirty = 1`,
      )
      .run(userId, dbProjectPath);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private computeInitialExpiresAt(
    kind: MemoryKind,
    ttlMs: number | null | undefined,
    now: Date,
  ): string | null {
    if (ttlMs === null) {
      return null;
    }
    if (ttlMs !== undefined) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error('ttlMs 必须为正数或 null');
      }
      return new Date(now.getTime() + ttlMs).toISOString();
    }
    if (kind === 'episodic' && this.defaultEpisodicTtlMs > 0) {
      return new Date(now.getTime() + this.defaultEpisodicTtlMs).toISOString();
    }
    return null;
  }

  private requireOwnedRow(userId: string, id: string): RawMemoryRow {
    const cleanUser = validateUserId(userId);
    const cleanId = id.trim();
    if (!cleanId) {
      throw new Error('记忆 ID 不能为空');
    }
    const row = this.db
      .prepare('SELECT * FROM memories WHERE id = ? AND user_id = ?')
      .get(cleanId, cleanUser) as RawMemoryRow | undefined;
    if (!row) {
      throw new Error(`未找到属于当前用户的记忆 "${cleanId}"`);
    }
    return row;
  }

  private touchRowAccess(row: RawMemoryRow, now: Date): RawMemoryRow {
    const nowIso = now.toISOString();
    const nextCount = row.access_count + 1;
    let nextExpiresAt = row.expires_at;

    // 情景记忆被频繁命中时顺延最低过期窗口，防止活跃历史被误淘汰
    if (row.kind === 'episodic' && row.expires_at && this.accessRenewalTtlMs > 0) {
      const currentExpireMs = Date.parse(row.expires_at);
      const minRenewedMs = now.getTime() + this.accessRenewalTtlMs;
      if (!Number.isNaN(currentExpireMs) && currentExpireMs < minRenewedMs) {
        nextExpiresAt = new Date(minRenewedMs).toISOString();
      }
    }

    this.db
      .prepare(
        `UPDATE memories
         SET last_accessed_at = ?, access_count = ?, expires_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(nowIso, nextCount, nextExpiresAt, row.id, row.user_id);

    return {
      ...row,
      last_accessed_at: nowIso,
      access_count: nextCount,
      expires_at: nextExpiresAt,
    };
  }

  private insertEntry(input: MemoryCreateInput): MemoryEntry {
    const userId = validateUserId(input.userId);
    const dbProjectPath = toDbProjectPath(input.projectPath);
    const title = input.title.trim();
    const content = input.content.trim();
    if (!title) {
      throw new Error('记忆标题 title 不能为空');
    }
    if (!content) {
      throw new Error('记忆内容 content 不能为空');
    }

    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const id = this.allocateId();
    const tags = normalizeTags(input.tags);
    const importance = clampImportance(input.importance);
    const pinned = Boolean(input.pinned);
    const expiresAt = pinned ? null : this.computeInitialExpiresAt(input.kind, input.ttlMs, now);
    const mergedFrom = input.mergedFrom?.length ? Array.from(new Set(input.mergedFrom)) : null;

    this.db
      .prepare(
        `INSERT INTO memories (
          id, user_id, project_path, source_session_id, kind,
          title, content, tags_json, importance, pinned, status,
          created_at, updated_at, last_accessed_at, access_count,
          expires_at, superseded_by, superseded_at, merged_from_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        userId,
        dbProjectPath,
        input.sourceSessionId ?? null,
        input.kind,
        title,
        content,
        JSON.stringify(tags),
        importance,
        pinned ? 1 : 0,
        nowIso,
        nowIso,
        nowIso,
        expiresAt,
        mergedFrom ? JSON.stringify(mergedFrom) : null,
      );

    this.markScopeDirty(userId, dbProjectPath);
    const row = this.requireOwnedRow(userId, id);
    return mapRowToEntry(row);
  }

  save(input: MemoryCreateInput): MemoryEntry {
    const now = input.now ?? new Date();
    const userId = validateUserId(input.userId);
    const dbProjectPath = toDbProjectPath(input.projectPath);

    return this.runInTransaction(() => {
      const created = this.insertEntry(input);
      this.sweepExpired(userId, fromDbProjectPath(dbProjectPath), now);
      this.enforceCapacity(userId, fromDbProjectPath(dbProjectPath), now);
      return created;
    });
  }

  get(
    userId: string,
    id: string,
    options?: { touchAccess?: boolean; now?: Date },
  ): MemoryEntry | undefined {
    const cleanUser = validateUserId(userId);
    const cleanId = id.trim();
    if (!cleanId) {
      return undefined;
    }
    const row = this.db
      .prepare('SELECT * FROM memories WHERE id = ? AND user_id = ?')
      .get(cleanId, cleanUser) as RawMemoryRow | undefined;
    if (!row) {
      return undefined;
    }
    if (options?.touchAccess) {
      const updated = this.touchRowAccess(row, options.now ?? new Date());
      return mapRowToEntry(updated);
    }
    return mapRowToEntry(row);
  }

  private buildScopeClause(
    userId: string,
    projectPath: string | undefined,
    scope: 'all' | 'project' | 'global' = 'all',
  ): { where: string; params: string[] } {
    const cleanUser = validateUserId(userId);
    const dbProject = toDbProjectPath(projectPath);

    if (scope === 'global') {
      return { where: 'user_id = ? AND project_path = ?', params: [cleanUser, ''] };
    }
    if (scope === 'project') {
      return { where: 'user_id = ? AND project_path = ?', params: [cleanUser, dbProject] };
    }
    // scope === 'all'：若绑定了项目路径，联合返回当前项目 + 全局记忆；未绑定项目则查全局记忆
    if (dbProject) {
      return {
        where: 'user_id = ? AND (project_path = ? OR project_path = ?)',
        params: [cleanUser, dbProject, ''],
      };
    }
    return { where: 'user_id = ? AND project_path = ?', params: [cleanUser, ''] };
  }

  list(options: MemoryListOptions): MemoryEntry[] {
    const now = options.now ?? new Date();
    const status = options.status ?? 'active';
    if (status === 'active' || status === 'all') {
      this.sweepExpired(options.userId, options.projectPath, now);
      if (options.projectPath) {
        this.sweepExpired(options.userId, undefined, now);
      }
    }

    const scopeClause = this.buildScopeClause(
      options.userId,
      options.projectPath,
      options.scope ?? 'all',
    );
    const conditions = [scopeClause.where];
    const params: Array<string | number> = [...scopeClause.params];

    if (status !== 'all') {
      conditions.push('status = ?');
      params.push(status);
    }
    if (options.kind) {
      conditions.push('kind = ?');
      params.push(options.kind);
    }

    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const sql = `
      SELECT * FROM memories
      WHERE ${conditions.join(' AND ')}
      ORDER BY pinned DESC, importance DESC, updated_at DESC
      LIMIT ?
    `;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as unknown as RawMemoryRow[];
    return rows.map(mapRowToEntry);
  }

  search(options: MemorySearchOptions): MemorySearchHit[] {
    const now = options.now ?? new Date();
    const query = options.query.trim();
    if (!query) {
      return [];
    }

    const scope = options.scope ?? 'all';
    this.sweepExpired(options.userId, options.projectPath, now);
    if (scope === 'all' && options.projectPath) {
      this.sweepExpired(options.userId, undefined, now);
    }

    const scopeClause = this.buildScopeClause(options.userId, options.projectPath, scope);
    const conditions = [scopeClause.where, "status = 'active'"];
    const params: string[] = [...scopeClause.params];

    if (options.kind) {
      conditions.push('kind = ?');
      params.push(options.kind);
    }

    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE ${conditions.join(' AND ')}`)
      .all(...params) as unknown as RawMemoryRow[];

    const entries = rows.map(mapRowToEntry);
    const ranked = rankMemoryCandidates(query, entries, now);
    const minScore = options.minScore ?? this.minSearchScore;
    const limit = Math.max(1, Math.min(50, options.limit ?? 5));
    const hits = ranked.filter((item) => item.score >= minScore).slice(0, limit);

    if (options.touchAccess === false) {
      return hits;
    }

    const rowMap = new Map(rows.map((r) => [r.id, r]));
    return hits.map((hit) => {
      const rawRow = rowMap.get(hit.entry.id);
      if (!rawRow) {
        return hit;
      }
      const updated = this.touchRowAccess(rawRow, now);
      return {
        entry: mapRowToEntry(updated),
        score: hit.score,
      };
    });
  }

  update(userId: string, id: string, patch: MemoryUpdateInput): MemoryEntry {
    const existing = this.requireOwnedRow(userId, id);
    const now = patch.now ?? new Date();
    const nowIso = now.toISOString();

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content;
    if (!nextTitle) {
      throw new Error('记忆标题 title 不能为空');
    }
    if (!nextContent) {
      throw new Error('记忆内容 content 不能为空');
    }

    const nextKind = (patch.kind ?? existing.kind) as MemoryKind;
    const nextTags =
      patch.tags !== undefined
        ? normalizeTags(patch.tags)
        : parseJsonStringArray(existing.tags_json);
    const nextImportance =
      patch.importance !== undefined ? clampImportance(patch.importance) : existing.importance;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : existing.pinned === 1;
    const nextStatus = (patch.status ?? existing.status) as MemoryStatus;

    // 仅允许保留原 projectPath 或显式传 null 升级到全局作用域，禁止跨项目迁移
    let nextProjectPath = existing.project_path;
    if (patch.projectPath === null) {
      nextProjectPath = '';
    } else if (
      patch.projectPath !== undefined &&
      toDbProjectPath(patch.projectPath) !== existing.project_path
    ) {
      throw new Error('禁止将记忆直接迁移到其他项目作用域');
    }

    let nextExpiresAt = existing.expires_at;
    if (nextPinned) {
      nextExpiresAt = null;
    } else if (patch.ttlMs !== undefined) {
      nextExpiresAt = this.computeInitialExpiresAt(nextKind, patch.ttlMs, now);
    } else if (patch.kind === 'semantic' && existing.kind === 'episodic') {
      nextExpiresAt = null;
    } else if (patch.kind === 'episodic' && existing.kind === 'semantic' && !existing.expires_at) {
      nextExpiresAt = this.computeInitialExpiresAt('episodic', undefined, now);
    }

    this.db
      .prepare(
        `UPDATE memories
         SET project_path = ?, kind = ?, title = ?, content = ?, tags_json = ?,
             importance = ?, pinned = ?, status = ?, updated_at = ?, expires_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(
        nextProjectPath,
        nextKind,
        nextTitle,
        nextContent,
        JSON.stringify(nextTags),
        nextImportance,
        nextPinned ? 1 : 0,
        nextStatus,
        nowIso,
        nextExpiresAt,
        existing.id,
        existing.user_id,
      );

    this.markScopeDirty(existing.user_id, existing.project_path);
    if (nextProjectPath !== existing.project_path) {
      this.markScopeDirty(existing.user_id, nextProjectPath);
    }

    return mapRowToEntry(this.requireOwnedRow(userId, existing.id));
  }

  delete(userId: string, id: string): MemoryEntry {
    const existing = this.requireOwnedRow(userId, id);
    this.db
      .prepare('DELETE FROM memories WHERE id = ? AND user_id = ?')
      .run(existing.id, existing.user_id);
    this.markScopeDirty(existing.user_id, existing.project_path);
    return mapRowToEntry(existing);
  }

  archive(userId: string, id: string, now = new Date()): MemoryEntry {
    const existing = this.requireOwnedRow(userId, id);
    const nowIso = now.toISOString();
    this.db
      .prepare(
        `UPDATE memories
         SET status = 'archived', updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(nowIso, existing.id, existing.user_id);
    this.markScopeDirty(existing.user_id, existing.project_path);
    return mapRowToEntry(this.requireOwnedRow(userId, existing.id));
  }

  supersede(
    userId: string,
    oldId: string,
    replacement: Omit<MemoryCreateInput, 'userId' | 'projectPath'>,
  ): { oldEntry: MemoryEntry; newEntry: MemoryEntry } {
    const now = replacement.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const oldRow = this.requireOwnedRow(userId, oldId);
      const newEntry = this.insertEntry({
        ...replacement,
        userId: oldRow.user_id,
        projectPath: fromDbProjectPath(oldRow.project_path),
        now,
      });

      this.db
        .prepare(
          `UPDATE memories
           SET status = 'superseded', superseded_by = ?, superseded_at = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(newEntry.id, nowIso, nowIso, oldRow.id, oldRow.user_id);

      this.enforceCapacity(oldRow.user_id, fromDbProjectPath(oldRow.project_path), now);
      const oldEntry = mapRowToEntry(this.requireOwnedRow(userId, oldRow.id));
      return { oldEntry, newEntry };
    });
  }

  merge(
    userId: string,
    sourceIds: readonly string[],
    merged: Omit<MemoryCreateInput, 'userId' | 'projectPath' | 'mergedFrom'>,
  ): { archivedEntries: MemoryEntry[]; mergedEntry: MemoryEntry } {
    const uniqueIds = Array.from(new Set(sourceIds.map((s) => s.trim()).filter(Boolean)));
    if (uniqueIds.length < 2) {
      throw new Error('merge 至少需要两条不同的源记忆 ID');
    }

    const now = merged.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const rows = uniqueIds.map((id) => this.requireOwnedRow(userId, id));
      const scopeSet = new Set(rows.map((r) => r.project_path));
      if (scopeSet.size > 1) {
        throw new Error('禁止跨不同 projectPath 作用域合并记忆');
      }

      const dbProjectPath = rows[0]!.project_path;
      const mergedEntry = this.insertEntry({
        ...merged,
        userId: rows[0]!.user_id,
        projectPath: fromDbProjectPath(dbProjectPath),
        mergedFrom: uniqueIds,
        now,
      });

      const archiveStmt = this.db.prepare(
        `UPDATE memories
         SET status = 'archived', superseded_by = ?, superseded_at = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      );
      for (const row of rows) {
        archiveStmt.run(mergedEntry.id, nowIso, nowIso, row.id, row.user_id);
      }

      this.enforceCapacity(rows[0]!.user_id, fromDbProjectPath(dbProjectPath), now);
      const archivedEntries = rows.map((row) =>
        mapRowToEntry(this.requireOwnedRow(userId, row.id)),
      );
      return { archivedEntries, mergedEntry };
    });
  }

  promoteToSemantic(
    userId: string,
    id: string,
    patch?: {
      title?: string;
      content?: string;
      tags?: string[];
      importance?: number;
      toGlobal?: boolean;
    },
    now = new Date(),
  ): MemoryEntry {
    return this.update(userId, id, {
      kind: 'semantic',
      status: 'active',
      ttlMs: null,
      title: patch?.title,
      content: patch?.content,
      tags: patch?.tags,
      importance: patch?.importance,
      projectPath: patch?.toGlobal ? null : undefined,
      now,
    });
  }

  sweepExpired(userId: string, projectPath?: string, now = new Date()): string[] {
    const cleanUser = validateUserId(userId);
    const dbProjectPath = toDbProjectPath(projectPath);
    const nowIso = now.toISOString();

    const expiredRows = this.db
      .prepare(
        `SELECT id FROM memories
         WHERE user_id = ? AND project_path = ?
           AND status = 'active' AND pinned = 0
           AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(cleanUser, dbProjectPath, nowIso) as Array<{ id: string }>;

    if (expiredRows.length === 0) {
      return [];
    }

    const stmt = this.db.prepare(
      `UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ? AND user_id = ?`,
    );
    for (const row of expiredRows) {
      stmt.run(nowIso, row.id, cleanUser);
    }

    return expiredRows.map((r) => r.id);
  }

  enforceCapacity(userId: string, projectPath?: string, now = new Date()): string[] {
    const cleanUser = validateUserId(userId);
    const dbProjectPath = toDbProjectPath(projectPath);

    const activeRows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE user_id = ? AND project_path = ? AND status = 'active'`,
      )
      .all(cleanUser, dbProjectPath) as unknown as RawMemoryRow[];

    if (activeRows.length <= this.maxActivePerScope) {
      return [];
    }

    const overflow = activeRows.length - this.maxActivePerScope;
    const evictable = activeRows
      .map(mapRowToEntry)
      .filter((entry) => !entry.pinned)
      .sort((a, b) => {
        const diff = computeRetentionScore(a, now) - computeRetentionScore(b, now);
        if (diff !== 0) {
          return diff;
        }
        return a.lastAccessedAt.localeCompare(b.lastAccessedAt);
      });

    const targets = evictable.slice(0, overflow);
    if (targets.length === 0) {
      return [];
    }

    const nowIso = now.toISOString();
    const stmt = this.db.prepare(
      `UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ? AND user_id = ?`,
    );
    for (const entry of targets) {
      stmt.run(nowIso, entry.id, cleanUser);
    }

    return targets.map((e) => e.id);
  }

  sweepAndEnforce(userId: string, projectPath?: string, now = new Date()): MemorySweepReport {
    const expiredIds = this.sweepExpired(userId, projectPath, now);
    const evictedIds = this.enforceCapacity(userId, projectPath, now);
    return { expiredIds, evictedIds };
  }

  getDreamState(userId: string, projectPath?: string): MemoryDreamState {
    const cleanUser = validateUserId(userId);
    const dbProjectPath = toDbProjectPath(projectPath);
    const row = this.db
      .prepare('SELECT * FROM memory_dream_state WHERE user_id = ? AND project_path = ?')
      .get(cleanUser, dbProjectPath) as RawDreamStateRow | undefined;

    if (!row) {
      return {
        userId: cleanUser,
        projectPath: fromDbProjectPath(dbProjectPath),
        dirty: false,
      };
    }

    return {
      userId: row.user_id,
      projectPath: fromDbProjectPath(row.project_path),
      dirty: row.dirty === 1,
      lastDreamAt: row.last_dream_at ?? undefined,
      lastSummary: row.last_summary ?? undefined,
    };
  }

  listDirtyScopes(): Array<{ userId: string; projectPath?: string }> {
    const rows = this.db
      .prepare('SELECT user_id, project_path FROM memory_dream_state WHERE dirty = 1')
      .all() as Array<{ user_id: string; project_path: string }>;

    return rows.map((row) => ({
      userId: row.user_id,
      projectPath: fromDbProjectPath(row.project_path),
    }));
  }

  markDreamCompleted(
    userId: string,
    projectPath: string | undefined,
    summary: string,
    now = new Date(),
  ): void {
    const cleanUser = validateUserId(userId);
    const dbProjectPath = toDbProjectPath(projectPath);
    const nowIso = now.toISOString();

    this.db
      .prepare(
        `INSERT INTO memory_dream_state (user_id, project_path, dirty, last_dream_at, last_summary)
         VALUES (?, ?, 0, ?, ?)
         ON CONFLICT(user_id, project_path) DO UPDATE
           SET dirty = 0, last_dream_at = excluded.last_dream_at, last_summary = excluded.last_summary`,
      )
      .run(cleanUser, dbProjectPath, nowIso, summary);
  }

  /** 对文件型 SQLite 执行 WAL 检查点截断，避免长时浸泡运行期间 -wal 文件无限增长 */
  checkpoint(): void {
    if (!this.isFileBacked) {
      return;
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // 检查点失败不阻碍正常关闭
    }
  }

  close(): void {
    this.checkpoint();
    this.db.close();
  }
}
