import type { LLMClient } from './llm.js';
import type { Message, UserMessage } from './message.js';
import type { TraceEvent } from './trace.js';

export const COMPACTION_SUMMARY_MARKER = '[历史对话摘要]';

export type AgentRunStatus = 'completed' | 'max_steps_exceeded' | 'aborted' | 'error';

export interface AgentRunResult {
  status: AgentRunStatus;
  answer: string;
  steps: number;
  sessionId: string;
  loopName: string;
  messages: Message[];
  newMessages: Message[];
  /** 若本轮运行期间自动压缩改写了工作历史，置为 true 以便持久化层写入替换快照 */
  historyReplaced?: boolean;
  traces: TraceEvent[];
  error?: string;
}

/** 对标 CST-Pilot SteeringPreemptSignal：新 steering 入队递增 epoch 并立即唤醒等待者 */
export interface SteeringPreemptHandle {
  currentEpoch(): number;
  hasNewSince(baseline: number): boolean;
  waitForNewSince(baseline: number, signal?: AbortSignal): Promise<void>;
}

/** AgentLoop 读取外部 Steering 与 Follow-up 队列的桥接接口 */
export interface LoopQueueBridge {
  steeringPreempt?: SteeringPreemptHandle;
  drainSteering?: () => Promise<UserMessage[]>;
  drainFollowUp?: () => Promise<UserMessage[]>;
}

export interface CompactionLoopParams {
  sessionId?: string;
  messages: readonly Message[];
  previousSummary?: string;
  keepRecentTurns?: number;
  maxToolOutputCharsInSummaryInput?: number;
  llm?: LLMClient;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTrace?: (event: TraceEvent) => void;
}

export interface CompactionResult {
  compacted: boolean;
  summary: string;
  compactedTurnCount: number;
  keptMessages: Message[];
  messages: Message[];
  usedFallback: boolean;
  traces: TraceEvent[];
}
