/**
 * fork 插件 —— 五轨归一流的一拆多复制分发（F1）。
 *
 * 已实现：订阅者注册表 + 每订阅者独立有界背压队列（满则丢最旧帧），
 *         慢消费者只丢自己的帧，绝不拖累小脑时钟（红线 §14.1）。
 *
 * 开关（消融说明 §四②）：
 * - fork.enabled：模块级（危险项：关闭 = 小脑/大脑都收不到流，主水路断供）；
 * - fork.subscribers：订阅者级 {name: boolean}——键匹配完整订阅者名或
 *   冒号前缀（订阅者名形如 'interaction-o5:sess_xxx'，按 'interaction-o5' 配置）。
 *   缺省 {} = 全部放行；被关订阅者只是收不到复制份，注册表不动，改回即恢复。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import { METRIC_KIND } from '@cpmo/protocol';
import { FORK_DEFAULT_QUEUE_CAPACITY } from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';

declare module 'cordis' {
  interface Context {
    forkHub: ForkHub;
  }
}

export type ForkTrack = 'audio' | 'video' | 'image' | 'text' | 'event' | 'sensor';

export interface ForkFrame {
  track: ForkTrack;
  payload: unknown;
  ts: number;
}

export type ForkHandler = (frame: ForkFrame) => void | Promise<void>;

export interface ForkSubscribeOptions {
  /** 背压队列容量（默认 FORK_DEFAULT_QUEUE_CAPACITY）。 */
  queueCapacity?: number;
  /** 只订阅部分轨道（缺省全轨）。 */
  tracks?: readonly ForkTrack[];
}

export interface PublishStats {
  deliveredTo: string[];
  /** 各订阅者本次因队列满而丢弃的帧数。 */
  droppedBy: Record<string, number>;
  /** 被配置开关（fork.enabled / fork.subscribers）拦下的订阅者。 */
  skipped: string[];
}

interface Subscriber {
  name: string;
  handler: ForkHandler;
  tracks: readonly ForkTrack[] | null;
  capacity: number;
  queue: ForkFrame[];
  pumping: boolean;
}

/** 丢帧回调（监控插桩入口，不影响分发路径）。 */
export type ForkDropListener = (subscriber: string, dropped: number) => void;

/** 订阅者放行判定（配置开关注入口；缺省全放行）。 */
export type ForkSubscriberGate = (subscriber: string) => boolean;

export class ForkHub {
  private subscribers = new Map<string, Subscriber>();

  constructor(private readonly onDrop?: ForkDropListener, private readonly gate?: ForkSubscriberGate) {}

  /** 注册订阅者（copy#1 小脑 / copy#2 大脑 / copy#3 观测……）。返回退订函数。 */
  subscribe(name: string, handler: ForkHandler, options: ForkSubscribeOptions = {}): () => void {
    if (this.subscribers.has(name)) {
      throw new Error(`fork subscriber already exists: ${name}`);
    }
    this.subscribers.set(name, {
      name,
      handler,
      tracks: options.tracks ?? null,
      capacity: options.queueCapacity ?? FORK_DEFAULT_QUEUE_CAPACITY,
      queue: [],
      pumping: false,
    });
    return () => {
      this.subscribers.delete(name);
    };
  }

  /** 复制分发一帧：入各订阅者队列（满则丢最旧），异步顺序消费。 */
  publish(frame: ForkFrame): PublishStats {
    const stats: PublishStats = { deliveredTo: [], droppedBy: {}, skipped: [] };
    for (const sub of this.subscribers.values()) {
      if (sub.tracks && !sub.tracks.includes(frame.track)) continue;
      if (this.gate !== undefined && !this.gate(sub.name)) {
        stats.skipped.push(sub.name); // 配置开关拦下：不入队不计丢帧（改回配置即恢复）
        continue;
      }
      if (sub.queue.length >= sub.capacity) {
        sub.queue.shift();
        stats.droppedBy[sub.name] = (stats.droppedBy[sub.name] ?? 0) + 1;
        this.onDrop?.(sub.name, 1);
      }
      sub.queue.push(frame);
      stats.deliveredTo.push(sub.name);
      this.pump(sub);
    }
    return stats;
  }

  queueDepth(name: string): number {
    return this.subscribers.get(name)?.queue.length ?? 0;
  }

  /** 当前订阅者名单（拓扑/管理页展示）。 */
  subscriberNames(): string[] {
    return [...this.subscribers.keys()];
  }

  /** 每订阅者独立顺序消费（handler 异常/慢速只影响自身队列）。 */
  private pump(sub: Subscriber): void {
    if (sub.pumping) return;
    sub.pumping = true;
    void (async () => {
      try {
        for (let frame = sub.queue.shift(); frame !== undefined; frame = sub.queue.shift()) {
          try {
            await sub.handler(frame);
          } catch {
            // 订阅者错误吞掉：不允许影响其他订阅者与时钟
          }
        }
      } finally {
        sub.pumping = false;
        if (sub.queue.length > 0) this.pump(sub);
      }
    })();
  }
}

// ─── 配置面（namespace 'fork'） ──────────────────────────────

export const forkConfigSpec = defineConfigSpec({
  namespace: 'fork',
  label: '数据分发',
  description: '数据分发（内部名 fork）：归一后的音视频流一拆多复制给各下游；订阅者级开关按名（或冒号前缀）关闭复制份。',
  schema: z.object({
    // 显式声明 enabled 以携带危险项警示（基类对已声明的不再自动补）
    enabled: z.boolean(),
    subscribers: z.record(z.boolean()),
  }),
  defaults: {
    enabled: true,
    subscribers: {},
  },
  uiHints: {
    enabled: {
      label: '启用（危险）',
      help: '⚠️ 主链路开关：关闭后所有订阅者（含语音模型 copy#1）都收不到流——听说能力随之断供。仅消融演练用，二次确认后再关。',
      tier: 'common',
    },
    subscribers: {
      label: '订阅者开关',
      help: '{订阅者名: false} 关闭该复制份；键可用完整名（interaction-o5:sess_x）或冒号前缀（interaction-o5 / interaction-brain）。缺省全部开启。',
      tier: 'advanced',
    },
  },
});

/** 配置面挂载体（ForkHub 本体保持纯净可单测；gate 经此读配置中心）。 */
export class ForkSettings extends ConfigurablePlugin<typeof forkConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, forkConfigSpec);
  }

  /** 订阅者是否放行：模块 enabled → 完整名 → 冒号前缀 → 默认 true。 */
  subscriberEnabled(name: string): boolean {
    if (!this.enabled) return false;
    const map = this.config.subscribers;
    if (name in map) return map[name] !== false;
    const prefix = name.split(':')[0] ?? name;
    if (prefix in map) return map[prefix] !== false;
    return true;
  }

  /** 被显式关闭的订阅者键清单（拓扑 detail 展示）。 */
  disabledSubscriberKeys(): string[] {
    return Object.entries(this.config.subscribers)
      .filter(([, value]) => value === false)
      .map(([key]) => key);
  }
}

declare module 'cordis' {
  interface Context {
    forkSettings: ForkSettings;
  }
}

export const name = 'fork';
/** metrics 为可选依赖：缺席时丢帧插桩静默跳过。配置中心必备（订阅者级开关）。 */
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  metrics: { required: false },
};

export function apply(ctx: Context): void {
  const settings = new ForkSettings(ctx);
  ctx.provide('forkSettings', settings);
  ctx.provide(
    'forkHub',
    new ForkHub(
      (subscriber, dropped) => {
        ctx.metrics?.record({ kind: METRIC_KIND.FORK_DROP, refId: subscriber, value: dropped });
      },
      (subscriber) => settings.subscriberEnabled(subscriber),
    ),
  );
}
