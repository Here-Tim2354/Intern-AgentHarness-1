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
