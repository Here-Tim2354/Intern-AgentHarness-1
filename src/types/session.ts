export type SessionStatus = 'idle' | 'running' | 'closed';

export type DeliveryMode = 'queue' | 'steer';

export type TodoSessionState = 'active' | 'closed';

export interface SessionMetadata {
  id: string;
  userId: string;
  title: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface SessionSnapshot {
  metadata: SessionMetadata;
  messageCount: number;
  todoCount: number;
  pendingTodoCount: number;
  queuedSteers: number;
  queuedFollowUps: number;
  hasCompactionSummary: boolean;
}

export interface SessionSubmitResult {
  disposition: 'started' | 'steered' | 'queued';
  runPromise?: Promise<import('./loop.js').AgentRunResult>;
}
