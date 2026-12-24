import type { TraceSink } from '../trace/logger.js';
import type { TraceEvent, TraceUnsubscribe } from '../types/index.js';

/**
 * 轻量多订阅 Trace 事件分发中心。
 * 单个观察者抛错时自动隔离，不影响其他观察者与主循环运行。
 */
export class TraceHub {
  private readonly subscribers = new Set<TraceSink>();

  subscribe(sink: TraceSink): TraceUnsubscribe {
    this.subscribers.add(sink);
    return () => {
      this.subscribers.delete(sink);
    };
  }

  emit(event: TraceEvent): void {
    for (const sink of this.subscribers) {
      try {
        sink(event);
      } catch {
        // 观察者异常隔离，不干扰 Runtime 主流程
      }
    }
  }

  createSink(): TraceSink {
    return (event) => {
      this.emit(event);
    };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}
