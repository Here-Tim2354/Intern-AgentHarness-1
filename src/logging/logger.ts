import type { LogEntry, LogLevel, LogMeta, LogQueryOptions, LogSink } from '../types/index.js';
import { LOG_LEVEL_ORDER, MemoryLogSink } from './sinks.js';

export interface StructuredLoggerOptions {
  minLevel?: LogLevel;
  sinks?: readonly LogSink[];
  /** 是否内置环形 MemoryLogSink（默认 true，供 TUI 与测试查询） */
  enableMemorySink?: boolean;
  maxMemoryEntries?: number;
}

/**
 * 结构化多槽日志器：
 * - 支持 debug / info / warn / error 分级过滤
 * - 支持同时写入环形内存槽、JSONL 文件槽与标准输出槽
 * - 单个槽抛错自动隔离，不干扰主流程运行
 */
export class StructuredLogger {
  private minLevel: LogLevel;
  private readonly sinks = new Map<string, LogSink>();
  private readonly memorySink?: MemoryLogSink;
  private sequence = 0;

  constructor(options: StructuredLoggerOptions = {}) {
    this.minLevel = options.minLevel ?? 'info';

    if (options.enableMemorySink !== false) {
      const mem = new MemoryLogSink(options.maxMemoryEntries ?? 1000);
      this.memorySink = mem;
      this.sinks.set(mem.name, mem);
    }

    if (options.sinks?.length) {
      for (const sink of options.sinks) {
        this.addSink(sink);
      }
    }
  }

  getMinLevel(): LogLevel {
    return this.minLevel;
  }

  setMinLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  addSink(sink: LogSink): this {
    this.sinks.set(sink.name, sink);
    return this;
  }

  removeSink(name: string): boolean {
    return this.sinks.delete(name);
  }

  getMemorySink(): MemoryLogSink | undefined {
    return this.memorySink;
  }

  log(level: LogLevel, category: string, message: string, meta?: LogMeta): LogEntry | undefined {
    if (LOG_LEVEL_ORDER[level] < LOG_LEVEL_ORDER[this.minLevel]) {
      return undefined;
    }

    this.sequence += 1;
    const entry: LogEntry = {
      id: this.sequence,
      timestamp: new Date().toISOString(),
      level,
      category,
      message,
      ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
      ...(meta?.userId !== undefined ? { userId: meta.userId } : {}),
      ...(meta?.loopName !== undefined ? { loopName: meta.loopName } : {}),
      ...(meta?.step !== undefined ? { step: meta.step } : {}),
      ...(meta?.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
      ...(meta?.data !== undefined ? { data: meta.data } : {}),
    };

    for (const sink of this.sinks.values()) {
      try {
        sink.write(entry);
      } catch {
        // 日志槽异常隔离，不拖垮宿主
      }
    }

    return entry;
  }

  debug(category: string, message: string, meta?: LogMeta): LogEntry | undefined {
    return this.log('debug', category, message, meta);
  }

  info(category: string, message: string, meta?: LogMeta): LogEntry | undefined {
    return this.log('info', category, message, meta);
  }

  warn(category: string, message: string, meta?: LogMeta): LogEntry | undefined {
    return this.log('warn', category, message, meta);
  }

  error(category: string, message: string, meta?: LogMeta): LogEntry | undefined {
    return this.log('error', category, message, meta);
  }

  query(options?: LogQueryOptions): LogEntry[] {
    return this.memorySink ? this.memorySink.query(options) : [];
  }

  close(): void {
    for (const sink of this.sinks.values()) {
      try {
        sink.close?.();
      } catch {
        // ignore close error
      }
    }
  }
}
