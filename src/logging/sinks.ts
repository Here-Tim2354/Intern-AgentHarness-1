import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogEntry, LogLevel, LogQueryOptions, LogSink } from '../types/index.js';

export const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function isValidLogLevel(value: string): value is LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error';
}

export function formatLogLine(entry: LogEntry): string {
  const time = entry.timestamp.slice(11, 23);
  const lvl = entry.level.toUpperCase().padEnd(5, ' ');
  const scopeParts: string[] = [entry.category];
  if (entry.sessionId) {
    scopeParts.push(
      entry.step !== undefined ? `${entry.sessionId}#${entry.step}` : entry.sessionId,
    );
  }
  const dur = entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : '';
  return `${time} ${lvl} [${scopeParts.join('][')}] ${entry.message}${dur}`;
}

export type LogListener = (entry: LogEntry) => void;

/**
 * 环形内存日志槽：保存最近 N 条结构化日志，供 TUI 实时刷新、条件过滤与导出。
 */
export class MemoryLogSink implements LogSink {
  readonly name = 'memory';
  private readonly maxEntries: number;
  private readonly entries: LogEntry[] = [];
  private readonly listeners = new Set<LogListener>();

  constructor(maxEntries = 1000) {
    this.maxEntries = Math.max(20, maxEntries);
  }

  write(entry: LogEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // 监听异常隔离
      }
    }
  }

  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): LogEntry[] {
    return [...this.entries];
  }

  query(options: LogQueryOptions = {}): LogEntry[] {
    const keyword = options.search?.trim().toLowerCase();
    const minOrder = options.minLevel ? LOG_LEVEL_ORDER[options.minLevel] : undefined;

    let filtered = this.entries.filter((entry) => {
      if (options.level && entry.level !== options.level) {
        return false;
      }
      if (minOrder !== undefined && LOG_LEVEL_ORDER[entry.level] < minOrder) {
        return false;
      }
      if (options.category && !entry.category.startsWith(options.category)) {
        return false;
      }
      if (options.sessionId && entry.sessionId !== options.sessionId) {
        return false;
      }
      if (options.loopName && entry.loopName !== options.loopName) {
        return false;
      }
      if (keyword) {
        const hay = `${entry.category} ${entry.sessionId ?? ''} ${entry.message} ${
          entry.data ? JSON.stringify(entry.data) : ''
        }`.toLowerCase();
        if (!hay.includes(keyword)) {
          return false;
        }
      }
      return true;
    });

    if (options.limit && options.limit > 0 && filtered.length > options.limit) {
      filtered = filtered.slice(filtered.length - options.limit);
    }
    return filtered;
  }

  countByLevel(): Record<LogLevel, number> {
    const counts: Record<LogLevel, number> = { debug: 0, info: 0, warn: 0, error: 0 };
    for (const entry of this.entries) {
      counts[entry.level] += 1;
    }
    return counts;
  }

  exportJsonl(filePath: string): number {
    mkdirSync(dirname(filePath), { recursive: true });
    const content = this.entries.map((e) => JSON.stringify(e)).join('\n');
    writeFileSync(filePath, content ? `${content}\n` : '', 'utf8');
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

/**
 * JSONL 追加写文件日志槽：每行一条结构化 JSON，不污染终端界面输出。
 */
export class JsonlFileLogSink implements LogSink {
  readonly name: string;
  private readonly filePath: string;

  constructor(filePath: string, name = 'jsonl-file') {
    const clean = filePath.trim();
    if (!clean) {
      throw new Error('日志文件路径不能为空');
    }
    this.name = name;
    this.filePath = clean;
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  getFilePath(): string {
    return this.filePath;
  }

  write(entry: LogEntry): void {
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

/**
 * 标准文本输出日志槽：供非 TUI 批量模拟或脚本模式使用。
 */
export class ConsoleLogSink implements LogSink {
  readonly name = 'console';
  private readonly writer: (line: string) => void;

  constructor(writer: (line: string) => void = (line) => process.stderr.write(`${line}\n`)) {
    this.writer = writer;
  }

  write(entry: LogEntry): void {
    this.writer(formatLogLine(entry));
  }
}
