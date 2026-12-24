export type TraceEventType =
  | 'run_start'
  | 'turn_start'
  | 'llm_request'
  | 'llm_response'
  | 'tool_call'
  | 'tool_result'
  | 'turn_end'
  | 'steered'
  | 'follow_up_dequeued'
  | 'compaction_start'
  | 'compaction_end'
  | 'memory_dream_start'
  | 'memory_dream_end'
  | 'memory_dream_skipped'
  | 'hook_error'
  | 'max_steps_reached'
  | 'error'
  | 'run_complete';

export interface TraceEvent {
  timestamp: string;
  sessionId: string;
  loopName: string;
  step: number;
  type: TraceEventType;
  durationMs?: number;
  payload: Record<string, unknown>;
}
