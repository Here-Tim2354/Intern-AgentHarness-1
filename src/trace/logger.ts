import type { TraceEvent, TraceEventType } from '../types.js';

export type TraceSink = (event: TraceEvent) => void;

export class TraceLogger {
  private readonly events: TraceEvent[] = [];
  private readonly sink?: TraceSink;

  constructor(sink?: TraceSink) {
    this.sink = sink;
  }

  record(
    sessionId: string,
    step: number,
    type: TraceEventType,
    payload: Record<string, unknown>,
    durationMs?: number,
  ): TraceEvent {
    const event: TraceEvent = {
      timestamp: new Date().toISOString(),
      sessionId,
      step,
      type,
      durationMs,
      payload,
    };
    this.events.push(event);
    this.sink?.(event);
    return event;
  }

  getEvents(): TraceEvent[] {
    return [...this.events];
  }

  clear(): void {
    this.events.length = 0;
  }
}
