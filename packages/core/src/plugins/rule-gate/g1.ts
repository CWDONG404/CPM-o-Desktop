/**
 * G1 入口硬闸 —— 同步纯算术，O(ms) 内，不含任何模型调用。
 *
 * 三条规则：优先级门槛、过期丢弃、队列满丢（高优独立队列不受普通队列挤占）。
 */
import {
  G1_DEFAULT_HIGH_PRIORITY_THRESHOLD,
  G1_DEFAULT_MAX_HIGH_QUEUE,
  G1_DEFAULT_MAX_QUEUE,
  G1_DEFAULT_MIN_PRIORITY,
  G1_DEFAULT_TTL_MS,
} from '../../constants';

export interface G1Item {
  id: string;
  priority: number;
  /** 产生时刻（epoch ms），用于过期判断。 */
  createdAt: number;
}

export type G1Verdict = 'pass' | 'drop_low_priority' | 'drop_expired' | 'drop_queue_full';

export interface G1Options {
  minPriority?: number;
  ttlMs?: number;
  maxQueue?: number;
  maxHighQueue?: number;
  /** priority >= 此值走高优独立队列。 */
  highPriorityThreshold?: number;
}

export class G1Gate {
  private readonly minPriority: number;
  private readonly ttlMs: number;
  private readonly maxQueue: number;
  private readonly maxHighQueue: number;
  private readonly highPriorityThreshold: number;
  private queue: G1Item[] = [];
  private highQueue: G1Item[] = [];

  constructor(options: G1Options = {}) {
    this.minPriority = options.minPriority ?? G1_DEFAULT_MIN_PRIORITY;
    this.ttlMs = options.ttlMs ?? G1_DEFAULT_TTL_MS;
    this.maxQueue = options.maxQueue ?? G1_DEFAULT_MAX_QUEUE;
    this.maxHighQueue = options.maxHighQueue ?? G1_DEFAULT_MAX_HIGH_QUEUE;
    this.highPriorityThreshold = options.highPriorityThreshold ?? G1_DEFAULT_HIGH_PRIORITY_THRESHOLD;
  }

  get depth(): { normal: number; high: number } {
    return { normal: this.queue.length, high: this.highQueue.length };
  }

  /** 入闸判定（纯算术）。 */
  admit(item: G1Item, now: number = Date.now()): G1Verdict {
    if (item.priority < this.minPriority) return 'drop_low_priority';
    if (now - item.createdAt > this.ttlMs) return 'drop_expired';
    const isHigh = item.priority >= this.highPriorityThreshold;
    const queue = isHigh ? this.highQueue : this.queue;
    const capacity = isHigh ? this.maxHighQueue : this.maxQueue;
    if (queue.length >= capacity) return 'drop_queue_full';
    queue.push(item);
    return 'pass';
  }

  /** 取出下一个待处理项：高优队列先出。 */
  take(): G1Item | undefined {
    return this.highQueue.shift() ?? this.queue.shift();
  }
}
