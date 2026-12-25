export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  timestamp: string;
  level: LogLevel;
  category: string;
  message: string;
  sessionId?: string;
  userId?: string;
  loopName?: string;
  step?: number;
  durationMs?: number;
  data?: Record<string, unknown>;
}

export interface LogMeta {
  sessionId?: string;
  userId?: string;
  loopName?: string;
  step?: number;
  durationMs?: number;
  data?: Record<string, unknown>;
}

export interface LogQueryOptions {
  level?: LogLevel;
  minLevel?: LogLevel;
  category?: string;
  sessionId?: string;
  loopName?: string;
  search?: string;
  limit?: number;
}

export interface LogSink {
  readonly name: string;
  write(entry: LogEntry): void;
  close?(): void;
}
