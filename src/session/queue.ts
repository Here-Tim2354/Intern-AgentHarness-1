import type {
  LoopQueueBridge,
  SteeringPreemptHandle,
  UserMessage,
} from '../types/index.js';

export interface QueuePendingCounts {
  steers: number;
  followUps: number;
}

/**
 * 单会话输入队列与 Steering 强打断信号（对照 CST-Pilot SteeringPreemptSignal + 双队列）：
 * - enqueueSteer：入 steering 队列、递增 epoch 并立即唤醒正在运行中的 LLM/工具抢占等待者
 * - enqueueFollowUp：入 follow-up 队列，待当前轮彻底结束后顺序消费
 */
export class SessionInputQueue implements LoopQueueBridge {
  private readonly steeringQueue: UserMessage[] = [];
  private readonly followUpQueue: UserMessage[] = [];
  private steeringEpoch = 0;
  private readonly preemptWaiters = new Set<() => void>();

  public readonly steeringPreempt: SteeringPreemptHandle = {
    currentEpoch: () => this.steeringEpoch,
    hasNewSince: (baseline: number) =>
      this.steeringEpoch > baseline && this.steeringQueue.length > 0,
    waitForNewSince: (baseline: number, signal?: AbortSignal) => {
      if (this.steeringEpoch > baseline && this.steeringQueue.length > 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const wake = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          this.preemptWaiters.delete(wake);
          signal?.removeEventListener('abort', onAbort);
        };
        this.preemptWaiters.add(wake);
        if (signal) {
          if (signal.aborted) {
            wake();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    },
  };

  enqueueSteer(content: string): void {
    const clean = content.trim();
    if (!clean) {
      throw new Error('转向消息内容不能为空');
    }
    this.steeringQueue.push({ role: 'user', content: clean });
    this.steeringEpoch += 1;
    for (const wake of [...this.preemptWaiters]) {
      wake();
    }
  }

  enqueueFollowUp(content: string): void {
    const clean = content.trim();
    if (!clean) {
      throw new Error('排队消息内容不能为空');
    }
    this.followUpQueue.push({ role: 'user', content: clean });
  }

  drainSteering = async (): Promise<UserMessage[]> => {
    if (this.steeringQueue.length === 0) {
      return [];
    }
    return this.steeringQueue.splice(0, this.steeringQueue.length);
  };

  drainFollowUp = async (): Promise<UserMessage[]> => {
    if (this.followUpQueue.length === 0) {
      return [];
    }
    // 每次消费一条排队消息，保持按序推进
    const next = this.followUpQueue.shift();
    return next ? [next] : [];
  };

  pendingCounts(): QueuePendingCounts {
    return {
      steers: this.steeringQueue.length,
      followUps: this.followUpQueue.length,
    };
  }

  clear(): void {
    this.steeringQueue.length = 0;
    this.followUpQueue.length = 0;
  }
}
