import type { LLMClient } from './llm.js';
import type { SessionMetadata, SessionSnapshot } from './session.js';

/**
 * 绑定在会话生命周期上的资源契约（例如 TodoStore 1-to-1 分桶）。
 * AgentRuntime 在会话创建、运行前校验、关闭、删除和一致性检查时统一驱动。
 */
export interface SessionResourceLifecycle {
  readonly name: string;
  onSessionCreate(session: SessionMetadata): void;
  onSessionRestore?(session: SessionMetadata): void;
  onSessionClose(session: SessionMetadata): void;
  onSessionDelete(session: SessionMetadata): void;
  hasSession?(sessionId: string): boolean;
  assertSessionReady?(session: SessionMetadata): void;
  verifyConsistency?(sessions: readonly SessionMetadata[]): string[];
  getSessionSummary?(sessionId: string): Record<string, unknown> | undefined;
}

export interface RuntimeSessionSnapshot extends SessionSnapshot {
  resources: Record<string, Record<string, unknown>>;
}

export interface RuntimeConsistencyReport {
  ok: boolean;
  issues: string[];
}

export interface CreateSessionOptions {
  id?: string;
  userId?: string;
  projectPath?: string;
  title?: string;
}

export interface CompactSessionOptions {
  keepRecentTurns?: number;
  llm?: LLMClient;
  timeoutMs?: number;
}

export type TraceUnsubscribe = () => void;
