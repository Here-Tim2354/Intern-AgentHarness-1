export type SessionStatus = 'idle' | 'running' | 'closed';

export type DeliveryMode = 'queue' | 'steer';

export type TodoSessionState = 'active' | 'closed';

export interface SessionMetadata {
  id: string;
  userId: string;
  /** 预留的项目路径作用域，供多工作区与项目级记忆隔离使用 */
  projectPath?: string;
  title: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface SessionSnapshot {
  metadata: SessionMetadata;
  messageCount: number;
  queuedSteers: number;
  queuedFollowUps: number;
  hasCompactionSummary: boolean;
}

export interface SessionSubmitResult {
  disposition: 'started' | 'steered' | 'queued';
  runPromise?: Promise<import('./loop.js').AgentRunResult>;
}

export type SessionTranscriptRecord =
  | {
      type: 'session_meta';
      version: 1;
      timestamp: string;
      metadata: SessionMetadata;
    }
  | {
      type: 'message';
      timestamp: string;
      message: import('./message.js').Message;
    }
  | {
      type: 'messages_replaced';
      timestamp: string;
      reason: 'compaction' | 'sync';
      messages: import('./message.js').Message[];
    };

export interface SessionTranscriptSummary {
  sessionId: string;
  userId: string;
  projectPath?: string;
  title: string;
  status: SessionStatus;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  firstUserMessage?: string;
  lastUserMessage?: string;
  filePath?: string;
}

export interface SessionTranscriptListOptions {
  userId: string;
  projectPath?: string;
  scope?: 'all' | 'project' | 'global';
  limit?: number;
}

export interface SessionTranscriptSearchOptions {
  userId: string;
  projectPath?: string;
  scope?: 'all' | 'project' | 'global';
  query: string;
  excludeSessionId?: string;
  limit?: number;
  minScore?: number;
}

export interface SessionTranscriptMatchedMessage {
  index: number;
  role: import('./message.js').Message['role'];
  snippet: string;
}

export interface SessionTranscriptSearchHit {
  sessionId: string;
  title: string;
  projectPath?: string;
  status: SessionStatus;
  updatedAt: string;
  score: number;
  filePath?: string;
  matches: SessionTranscriptMatchedMessage[];
}

export interface SessionTranscriptPage {
  sessionId: string;
  title: string;
  projectPath?: string;
  status: SessionStatus;
  totalMessages: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  filePath?: string;
  messages: Array<{
    index: number;
    role: import('./message.js').Message['role'];
    content: string;
    toolName?: string;
    toolCallNames?: string[];
  }>;
}

export interface RestoredSessionRecord {
  metadata: SessionMetadata;
  messages: import('./message.js').Message[];
}

export interface SessionTranscriptStore {
  saveSessionCreated(
    metadata: SessionMetadata,
    initialMessages: readonly import('./message.js').Message[],
  ): void;
  appendMessages(sessionId: string, messages: readonly import('./message.js').Message[]): void;
  saveMessagesReplaced(
    sessionId: string,
    messages: readonly import('./message.js').Message[],
    reason?: 'compaction' | 'sync',
  ): void;
  saveSessionClosed(metadata: SessionMetadata): void;
  deleteSession(sessionId: string): void;
  loadAllSessions(): RestoredSessionRecord[];
  listTranscripts(options: SessionTranscriptListOptions): SessionTranscriptSummary[];
  searchTranscripts(options: SessionTranscriptSearchOptions): SessionTranscriptSearchHit[];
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
  ): SessionTranscriptPage;
  getSessionFilePath?(sessionId: string): string | undefined;
}
