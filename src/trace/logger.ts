import type { TraceEvent, TraceEventType } from '../types/index.js';

export type TraceSink = (event: TraceEvent) => void;

export class TraceLogger {
  private readonly events: TraceEvent[] = [];
  private readonly sink?: TraceSink;
  private readonly defaultLoopName: string;

  constructor(sink?: TraceSink, defaultLoopName = 'core') {
    this.sink = sink;
    this.defaultLoopName = defaultLoopName;
  }

  record(
    sessionId: string,
    step: number,
    type: TraceEventType,
    payload: Record<string, unknown>,
    durationMs?: number,
    loopName = this.defaultLoopName,
  ): TraceEvent {
    const event: TraceEvent = {
      timestamp: new Date().toISOString(),
      sessionId,
      loopName,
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
