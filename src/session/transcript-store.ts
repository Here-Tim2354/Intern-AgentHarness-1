import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tokenizeText } from '../memory/scoring.js';
import type {
  Message,
  RestoredSessionRecord,
  SessionMetadata,
  SessionTranscriptListOptions,
  SessionTranscriptMatchedMessage,
  SessionTranscriptPage,
  SessionTranscriptRecord,
  SessionTranscriptSearchHit,
  SessionTranscriptSearchOptions,
  SessionTranscriptStore,
  SessionTranscriptSummary,
} from '../types/index.js';
import { normalizeProjectPath, validateSessionId, validateUserId } from './id.js';

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function extractMessageText(message: Message): string {
  if (message.role === 'assistant') {
    const parts: string[] = [];
    if (message.content) {
      parts.push(message.content);
    }
    if (message.toolCalls?.length) {
      parts.push(message.toolCalls.map((tc) => `${tc.name}(${tc.rawArguments})`).join(' '));
    }
    return parts.join('\n').trim();
  }
  return (message.content ?? '').trim();
}

function matchesScope(
  entryProjectPath: string | undefined,
  targetProjectPath: string | undefined,
  scope: 'all' | 'project' | 'global' = 'all',
): boolean {
  const normEntry = normalizeProjectPath(entryProjectPath);
  const normTarget = normalizeProjectPath(targetProjectPath);

  if (scope === 'global') {
    return normEntry === undefined;
  }
  if (scope === 'project') {
    return normEntry === normTarget;
  }
  if (normTarget !== undefined) {
    return normEntry === normTarget || normEntry === undefined;
  }
  return normEntry === undefined;
}

function buildSummary(record: RestoredSessionRecord, filePath?: string): SessionTranscriptSummary {
  const userMessages = record.messages.filter(
    (m) => m.role === 'user' && !m.content.startsWith('[Observation]'),
  );
  const firstUser = userMessages[0]?.content;
  const lastUser = userMessages.at(-1)?.content;

  return {
    sessionId: record.metadata.id,
    userId: record.metadata.userId,
    projectPath: record.metadata.projectPath,
    title: record.metadata.title,
    status: record.metadata.status,
    messageCount: record.messages.length,
    createdAt: record.metadata.createdAt,
    updatedAt: record.metadata.updatedAt,
    firstUserMessage: firstUser ? clipText(firstUser, 80) : undefined,
    lastUserMessage: lastUser ? clipText(lastUser, 80) : undefined,
    filePath,
  };
}

function scoreRecords(
  records: ReadonlyArray<{ record: RestoredSessionRecord; filePath?: string }>,
  options: SessionTranscriptSearchOptions,
): SessionTranscriptSearchHit[] {
  const userId = validateUserId(options.userId);
  const queryTerms = Array.from(new Set(tokenizeText(options.query)));
  if (queryTerms.length === 0) {
    return [];
  }

  const scoped = records.filter(({ record }) => {
    if (record.metadata.userId !== userId) {
      return false;
    }
    if (options.excludeSessionId && record.metadata.id === options.excludeSessionId) {
      return false;
    }
    return matchesScope(record.metadata.projectPath, options.projectPath, options.scope ?? 'all');
  });

  if (scoped.length === 0) {
    return [];
  }

  interface DocInfo {
    record: RestoredSessionRecord;
    filePath?: string;
    termFreq: Map<string, number>;
    length: number;
    matchedMessages: Array<{
      index: number;
      role: Message['role'];
      text: string;
      hitCount: number;
    }>;
  }

  const docs: DocInfo[] = scoped.map(({ record, filePath }) => {
    const termFreq = new Map<string, number>();
    const addTokens = (tokens: string[], weight: number) => {
      for (const token of tokens) {
        termFreq.set(token, (termFreq.get(token) ?? 0) + weight);
      }
    };

    addTokens(tokenizeText(record.metadata.title), 2);
    const matchedMessages: DocInfo['matchedMessages'] = [];

    for (let i = 0; i < record.messages.length; i += 1) {
      const msg = record.messages[i]!;
      // 跳过头部静态 system 提示词，避免通用指令污染历史对话检索
      if (msg.role === 'system' && i === 0) {
        continue;
      }
      const text = extractMessageText(msg);
      if (!text) {
        continue;
      }
      const msgTokens = tokenizeText(text);
      addTokens(msgTokens, 1);

      const tokenSet = new Set(msgTokens);
      let hitCount = 0;
      for (const q of queryTerms) {
        if (tokenSet.has(q)) {
          hitCount += 1;
        }
      }
      if (hitCount > 0) {
        matchedMessages.push({ index: i, role: msg.role, text, hitCount });
      }
    }

    let length = 0;
    for (const c of termFreq.values()) {
      length += c;
    }
    return { record, filePath, termFreq, length: Math.max(1, length), matchedMessages };
  });

  const N = docs.length;
  const avgDocLen = docs.reduce((sum, d) => sum + d.length, 0) / N;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.termFreq.has(term)) {
        count += 1;
      }
    }
    df.set(term, count);
  }

  const k1 = 1.2;
  const b = 0.75;
  const minScore = options.minScore ?? 0.15;
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const hits: SessionTranscriptSearchHit[] = [];

  for (const doc of docs) {
    let bm25 = 0;
    let matchedTerms = 0;
    for (const term of queryTerms) {
      const tf = doc.termFreq.get(term) ?? 0;
      if (tf <= 0) {
        continue;
      }
      matchedTerms += 1;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = tf + k1 * (1 - b + b * (doc.length / avgDocLen));
      bm25 += idf * ((tf * (k1 + 1)) / denom);
    }

    if (matchedTerms === 0) {
      continue;
    }

    const coverage = matchedTerms / queryTerms.length;
    const score = Number((bm25 * (0.6 + 0.4 * coverage)).toFixed(4));
    if (score < minScore) {
      continue;
    }

    const topMatches: SessionTranscriptMatchedMessage[] = doc.matchedMessages
      .sort((a, bItem) => bItem.hitCount - a.hitCount || bItem.index - a.index)
      .slice(0, 3)
      .sort((a, bItem) => a.index - bItem.index)
      .map((item) => ({
        index: item.index,
        role: item.role,
        snippet: clipText(item.text, 140),
      }));

    hits.push({
      sessionId: doc.record.metadata.id,
      title: doc.record.metadata.title,
      projectPath: doc.record.metadata.projectPath,
      status: doc.record.metadata.status,
      updatedAt: doc.record.metadata.updatedAt,
      score,
      filePath: doc.filePath,
      matches: topMatches,
    });
  }

  hits.sort((a, bItem) => {
    if (bItem.score !== a.score) {
      return bItem.score - a.score;
    }
    return bItem.updatedAt.localeCompare(a.updatedAt);
  });

  return hits.slice(0, limit);
}

function buildPage(
  record: RestoredSessionRecord,
  userId: string,
  options?: {
    projectPath?: string;
    exactScope?: boolean;
    offset?: number;
    limit?: number;
    maxMessageChars?: number;
  },
  filePath?: string,
): SessionTranscriptPage {
  const cleanUser = validateUserId(userId);
  if (record.metadata.userId !== cleanUser) {
    throw new Error(`会话 "${record.metadata.id}" 不属于当前用户，禁止越权读取`);
  }

  const normTarget = normalizeProjectPath(options?.projectPath);
  const normEntry = normalizeProjectPath(record.metadata.projectPath);
  if (options?.exactScope) {
    if (normEntry !== normTarget) {
      throw new Error(`会话 "${record.metadata.id}" 不在当前整理作用域内，禁止跨作用域读取`);
    }
  } else if (normEntry !== undefined && normEntry !== normTarget) {
    throw new Error(`会话 "${record.metadata.id}" 属于其他项目作用域，禁止跨项目读取`);
  }

  const totalMessages = record.messages.length;
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 20)));
  const maxMessageChars = Math.max(80, options?.maxMessageChars ?? 500);

  const slice = record.messages.slice(offset, offset + limit);
  const formatted = slice.map((msg, i) => {
    const text = extractMessageText(msg);
    return {
      index: offset + i,
      role: msg.role,
      content: clipText(text, maxMessageChars),
      ...(msg.role === 'tool' ? { toolName: msg.toolName } : {}),
      ...(msg.role === 'assistant' && msg.toolCalls?.length
        ? { toolCallNames: msg.toolCalls.map((tc) => tc.name) }
        : {}),
    };
  });

  return {
    sessionId: record.metadata.id,
    title: record.metadata.title,
    projectPath: record.metadata.projectPath,
    status: record.metadata.status,
    totalMessages,
    offset,
    limit,
    hasMore: offset + slice.length < totalMessages,
    filePath,
    messages: formatted,
  };
}

function replayJsonlTranscript(content: string): RestoredSessionRecord | undefined {
  let metadata: SessionMetadata | undefined;
  let messages: Message[] = [];

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: SessionTranscriptRecord;
    try {
      parsed = JSON.parse(line) as SessionTranscriptRecord;
    } catch {
      // 忽略异常崩溃可能留下的残缺尾行，保证已落盘前缀可恢复
      continue;
    }

    if (parsed.type === 'session_meta' && parsed.metadata) {
      metadata = {
        ...parsed.metadata,
        projectPath: normalizeProjectPath(parsed.metadata.projectPath),
        // 进程异常退出遗留 running 时，恢复后重置为 idle 允许续聊
        status: parsed.metadata.status === 'closed' ? 'closed' : 'idle',
      };
    } else if (parsed.type === 'message' && parsed.message) {
      messages.push({ ...parsed.message });
      if (metadata && parsed.timestamp) {
        metadata.updatedAt = parsed.timestamp;
      }
    } else if (parsed.type === 'messages_replaced' && Array.isArray(parsed.messages)) {
      messages = parsed.messages.map((m) => ({ ...m }));
      if (metadata && parsed.timestamp) {
        metadata.updatedAt = parsed.timestamp;
      }
    }
  }

  if (!metadata) {
    return undefined;
  }

  return { metadata, messages };
}

/**
 * 内存版会话记录存储：用于默认单测或无磁盘运行场景，
 * 提供与落盘版完全一致的会话列表、关键词检索与分页读取能力。
 */
export class InMemorySessionTranscriptStore implements SessionTranscriptStore {
  private readonly records = new Map<string, RestoredSessionRecord>();

  saveSessionCreated(metadata: SessionMetadata, initialMessages: readonly Message[]): void {
    this.records.set(metadata.id, {
      metadata: { ...metadata },
      messages: initialMessages.map((m) => ({ ...m })),
    });
  }

  appendMessages(sessionId: string, messages: readonly Message[]): void {
    const rec = this.records.get(sessionId);
    if (!rec || messages.length === 0) {
      return;
    }
    for (const msg of messages) {
      rec.messages.push({ ...msg });
    }
    rec.metadata.updatedAt = new Date().toISOString();
  }

  saveMessagesReplaced(
    sessionId: string,
    messages: readonly Message[],
    _reason?: 'compaction' | 'sync',
  ): void {
    const rec = this.records.get(sessionId);
    if (!rec) {
      return;
    }
    rec.messages = messages.map((m) => ({ ...m }));
    rec.metadata.updatedAt = new Date().toISOString();
  }

  saveSessionClosed(metadata: SessionMetadata): void {
    const rec = this.records.get(metadata.id);
    if (!rec) {
      return;
    }
    rec.metadata = { ...metadata };
  }

  deleteSession(sessionId: string): void {
    this.records.delete(sessionId);
  }

  loadAllSessions(): RestoredSessionRecord[] {
    return Array.from(this.records.values()).map((rec) => ({
      metadata: { ...rec.metadata },
      messages: rec.messages.map((m) => ({ ...m })),
    }));
  }

  listTranscripts(options: SessionTranscriptListOptions): SessionTranscriptSummary[] {
    const userId = validateUserId(options.userId);
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));

    return Array.from(this.records.values())
      .filter(
        (rec) =>
          rec.metadata.userId === userId &&
          matchesScope(rec.metadata.projectPath, options.projectPath, options.scope ?? 'all'),
      )
      .sort((a, b) => b.metadata.updatedAt.localeCompare(a.metadata.updatedAt))
      .slice(0, limit)
      .map((rec) => buildSummary(rec));
  }

  searchTranscripts(options: SessionTranscriptSearchOptions): SessionTranscriptSearchHit[] {
    const all = Array.from(this.records.values()).map((record) => ({ record }));
    return scoreRecords(all, options);
  }

  readTranscript(
    userId: string,
    sessionId: string,
    options?: {
      projectPath?: string;
      exactScope?: boolean;
      offset?: number;
      limit?: number;
      maxMessageChars?: number;
    },
  ): SessionTranscriptPage {
    const cleanId = validateSessionId(sessionId);
    const rec = this.records.get(cleanId);
    if (!rec) {
      throw new Error(`未找到会话记录 "${cleanId}"`);
    }
    return buildPage(rec, userId, options);
  }
}

export interface FileSessionTranscriptStoreOptions {
  /** 会话 JSONL 文件存放目录，每个会话对应 `<dir>/<sessionId>.jsonl` */
  dir: string;
}

/**
 * 基于追加写 JSONL 的本地会话记录持久化存储：
 * - 每个会话落盘为 `<dir>/<sessionId>.jsonl`，按行追加消息，崩溃安全且可直接检索
 * - 启动时自动重放目录内全部 JSONL 恢复会话，并支持按 userId / projectPath 隔离检索与分页读取
 */
export class FileSessionTranscriptStore implements SessionTranscriptStore {
  private readonly dir: string;

  constructor(options: FileSessionTranscriptStoreOptions) {
    const cleanDir = options.dir.trim();
    if (!cleanDir) {
      throw new Error('sessionsDir 不能为空');
    }
    this.dir = cleanDir;
    mkdirSync(this.dir, { recursive: true });
  }

  getSessionFilePath(sessionId: string): string {
    const cleanId = validateSessionId(sessionId);
    return join(this.dir, `${cleanId}.jsonl`);
  }

  private appendRecords(sessionId: string, records: readonly SessionTranscriptRecord[]): void {
    if (records.length === 0) {
      return;
    }
    mkdirSync(this.dir, { recursive: true });
    const filePath = this.getSessionFilePath(sessionId);
    const payload = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
    appendFileSync(filePath, payload, 'utf8');
  }

  saveSessionCreated(metadata: SessionMetadata, initialMessages: readonly Message[]): void {
    mkdirSync(this.dir, { recursive: true });
    const filePath = this.getSessionFilePath(metadata.id);
    const now = metadata.createdAt || new Date().toISOString();
    const lines: SessionTranscriptRecord[] = [
      {
        type: 'session_meta',
        version: 1,
        timestamp: now,
        metadata: { ...metadata },
      },
      ...initialMessages.map(
        (message): SessionTranscriptRecord => ({
          type: 'message',
          timestamp: now,
          message: { ...message },
        }),
      ),
    ];
    writeFileSync(filePath, `${lines.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  }

  appendMessages(sessionId: string, messages: readonly Message[]): void {
    if (messages.length === 0) {
      return;
    }
    const now = new Date().toISOString();
    this.appendRecords(
      sessionId,
      messages.map((message) => ({
        type: 'message',
        timestamp: now,
        message: { ...message },
      })),
    );
  }

  saveMessagesReplaced(
    sessionId: string,
    messages: readonly Message[],
    reason: 'compaction' | 'sync' = 'sync',
  ): void {
    const now = new Date().toISOString();
    this.appendRecords(sessionId, [
      {
        type: 'messages_replaced',
        timestamp: now,
        reason,
        messages: messages.map((m) => ({ ...m })),
      },
    ]);
  }

  saveSessionClosed(metadata: SessionMetadata): void {
    const now = metadata.closedAt ?? new Date().toISOString();
    this.appendRecords(metadata.id, [
      {
        type: 'session_meta',
        version: 1,
        timestamp: now,
        metadata: { ...metadata },
      },
    ]);
  }

  deleteSession(sessionId: string): void {
    const filePath = this.getSessionFilePath(sessionId);
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true });
    }
  }

  private readAllFromDisk(): Array<{ record: RestoredSessionRecord; filePath: string }> {
    if (!existsSync(this.dir)) {
      return [];
    }
    const entries = readdirSync(this.dir).filter((name) => name.endsWith('.jsonl'));
    const loaded: Array<{ record: RestoredSessionRecord; filePath: string }> = [];

    for (const fileName of entries) {
      const filePath = join(this.dir, fileName);
      let raw: string;
      try {
        raw = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      const record = replayJsonlTranscript(raw);
      if (record) {
        loaded.push({ record, filePath });
      }
    }

    loaded.sort((a, b) => a.record.metadata.createdAt.localeCompare(b.record.metadata.createdAt));
    return loaded;
  }

  loadAllSessions(): RestoredSessionRecord[] {
    return this.readAllFromDisk().map((item) => item.record);
  }

  listTranscripts(options: SessionTranscriptListOptions): SessionTranscriptSummary[] {
    const userId = validateUserId(options.userId);
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));

    return this.readAllFromDisk()
      .filter(
        ({ record }) =>
          record.metadata.userId === userId &&
          matchesScope(record.metadata.projectPath, options.projectPath, options.scope ?? 'all'),
      )
      .sort((a, b) => b.record.metadata.updatedAt.localeCompare(a.record.metadata.updatedAt))
      .slice(0, limit)
      .map(({ record, filePath }) => buildSummary(record, filePath));
  }

  searchTranscripts(options: SessionTranscriptSearchOptions): SessionTranscriptSearchHit[] {
    return scoreRecords(this.readAllFromDisk(), options);
  }

  readTranscript(
    userId: string,
    sessionId: string,
    options?: {
      projectPath?: string;
      exactScope?: boolean;
      offset?: number;
      limit?: number;
      maxMessageChars?: number;
    },
  ): SessionTranscriptPage {
    const filePath = this.getSessionFilePath(sessionId);
    if (!existsSync(filePath)) {
      throw new Error(`未找到会话文件 "${sessionId}"`);
    }
    const raw = readFileSync(filePath, 'utf8');
    const record = replayJsonlTranscript(raw);
    if (!record) {
      throw new Error(`会话文件 "${sessionId}" 内容损坏或缺少元数据`);
    }
    return buildPage(record, userId, options, filePath);
  }
}
