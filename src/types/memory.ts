import type { LLMClient } from './llm.js';
import type { TraceEvent } from './trace.js';

export type MemoryKind = 'semantic' | 'episodic';

export type MemoryStatus = 'active' | 'superseded' | 'archived';

export type MemoryScope = 'all' | 'project' | 'global';

export interface MemoryEntry {
  id: string;
  userId: string;
  /** 预留的项目地址作用域；undefined 表示用户全局记忆 */
  projectPath?: string;
  sourceSessionId?: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  importance: number;
  pinned: boolean;
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
  accessCount: number;
  expiresAt?: string;
  supersededBy?: string;
  supersededAt?: string;
  mergedFrom?: string[];
}

export interface MemorySummary {
  id: string;
  kind: MemoryKind;
  title: string;
  preview: string;
  tags: string[];
  importance: number;
  pinned: boolean;
  status: MemoryStatus;
  projectPath?: string;
  updatedAt: string;
  expiresAt?: string;
  accessCount: number;
  score?: number;
}

export interface MemoryCreateInput {
  userId: string;
  projectPath?: string;
  sourceSessionId?: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  importance?: number;
  pinned?: boolean;
  /** 可选覆盖有效期（毫秒）；episodic 默认 30 天，semantic 默认不过期 */
  ttlMs?: number | null;
  mergedFrom?: string[];
  now?: Date;
}

export interface MemoryUpdateInput {
  title?: string;
  content?: string;
  kind?: MemoryKind;
  tags?: string[];
  importance?: number;
  pinned?: boolean;
  status?: MemoryStatus;
  /** 传入 null 表示清除过期时间 */
  ttlMs?: number | null;
  /** 仅允许在显式提升为全局记忆时传入 null */
  projectPath?: string | null;
  now?: Date;
}

export interface MemorySearchOptions {
  userId: string;
  projectPath?: string;
  scope?: MemoryScope;
  query: string;
  kind?: MemoryKind;
  limit?: number;
  minScore?: number;
  /** 是否在检索命中时刷新访问次数并续期，默认 true */
  touchAccess?: boolean;
  now?: Date;
}

export interface MemorySearchHit {
  entry: MemoryEntry;
  score: number;
}

export interface MemoryListOptions {
  userId: string;
  projectPath?: string;
  scope?: MemoryScope;
  status?: MemoryStatus | 'all';
  kind?: MemoryKind;
  limit?: number;
  now?: Date;
}

export interface MemorySweepReport {
  expiredIds: string[];
  evictedIds: string[];
}

export interface MemoryDreamState {
  userId: string;
  projectPath?: string;
  dirty: boolean;
  lastDreamAt?: string;
  lastSummary?: string;
}

export interface MemoryStore {
  save(input: MemoryCreateInput): MemoryEntry;
  get(
    userId: string,
    id: string,
    options?: { touchAccess?: boolean; now?: Date },
  ): MemoryEntry | undefined;
  list(options: MemoryListOptions): MemoryEntry[];
  search(options: MemorySearchOptions): MemorySearchHit[];
  update(userId: string, id: string, patch: MemoryUpdateInput): MemoryEntry;
  delete(userId: string, id: string): MemoryEntry;
  archive(userId: string, id: string, now?: Date): MemoryEntry;
  supersede(
    userId: string,
    oldId: string,
    replacement: Omit<MemoryCreateInput, 'userId' | 'projectPath'>,
  ): { oldEntry: MemoryEntry; newEntry: MemoryEntry };
  merge(
    userId: string,
    sourceIds: readonly string[],
    merged: Omit<MemoryCreateInput, 'userId' | 'projectPath' | 'mergedFrom'>,
  ): { archivedEntries: MemoryEntry[]; mergedEntry: MemoryEntry };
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
    now?: Date,
  ): MemoryEntry;
  sweepExpired(userId: string, projectPath?: string, now?: Date): string[];
  enforceCapacity(userId: string, projectPath?: string, now?: Date): string[];
  sweepAndEnforce(userId: string, projectPath?: string, now?: Date): MemorySweepReport;
  getDreamState(userId: string, projectPath?: string): MemoryDreamState;
  listDirtyScopes(): Array<{ userId: string; projectPath?: string }>;
  markDreamCompleted(
    userId: string,
    projectPath: string | undefined,
    summary: string,
    now?: Date,
  ): void;
  close(): void;
}

export interface MemoryDreamMutationCounts {
  saved: number;
  updated: number;
  deleted: number;
  merged: number;
  superseded: number;
  archived: number;
  promoted: number;
  expiredSwept: number;
  evicted: number;
}

export interface MemoryDreamLoopParams {
  userId: string;
  projectPath?: string;
  store: MemoryStore;
  /** 可选会话记录存储，供整理循环按需检索和查阅历史会话文件 */
  sessionStore?: import('./session.js').SessionTranscriptStore;
  llm?: LLMClient;
  maxSteps?: number;
  maxMutations?: number;
  timeoutMs?: number;
  temperature?: number;
  now?: Date;
  signal?: AbortSignal;
  onTrace?: (event: TraceEvent) => void;
}

export interface MemoryDreamResult {
  status: 'completed' | 'skipped' | 'max_steps_exceeded' | 'aborted' | 'error';
  userId: string;
  projectPath?: string;
  loopName: string;
  steps: number;
  summary: string;
  usedFallback: boolean;
  mutations: MemoryDreamMutationCounts;
  traces: TraceEvent[];
  error?: string;
}
