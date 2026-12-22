/**
 * AgentBus —— 机器人式消息总线（typed pub/sub + 优先级门槛 + max_hop 防回环）。
 *
 * 纪律（architecture.md §5）：小脑与大脑之间没有函数调用，只有消息。
 * topic 广播一拆多（F4），订阅者可设优先级门槛；hop >= max_hop 即丢弃（借鉴 MOSS）。
 *
 * 注册中心（自省）：subscribe 具名注册（第三参 {subscriber} 必填）、publish 侧记录
 * publisher（调用点显式传或按消息 source 约定映射）——回答「消息从谁流向谁」。
 * 内存驻留 + 轻量环形时间戳（不落库，旁路纪律 try/catch，绝不反噬收发主流程）。
 */
import { randomUUID } from 'node:crypto';
import { Context, Service } from 'cordis';
import {
  BUS_DEFAULT_MAX_HOP,
  busMessageSchema,
  type BusMessage,
  type BusMessageInput,
  type BusMessagesQuery,
  type BusMessageView,
  type BusPublisherInfo,
  type BusRegistryGateway,
  type BusRegistrySnapshot,
  type BusSubscriberInfo,
  type BusTopicRegistryEntry,
} from '@cpmo/protocol';

declare module 'cordis' {
  interface Context {
    bus: AgentBusService;
  }
}

export type BusHandler = (message: BusMessage) => void | Promise<void>;

export interface BusSubscribeOptions {
  /** 订阅方具名（注册中心「哪些节点订阅了什么」的数据源；必填）。 */
  subscriber: string;
  /** 优先级门槛：低于该值的消息不投递给本订阅者。 */
  minPriority?: number;
}

/** publish 第二参：发布方具名（缺省按消息 source 约定映射）。 */
export interface BusPublishOptions {
  publisher?: string;
}

export type PublishVerdict = 'delivered' | 'dropped_max_hop';

export interface PublishResult {
  verdict: PublishVerdict;
  message: BusMessage;
  /** 实际收到的订阅者名单。 */
  deliveredTo: string[];
}

interface Subscription {
  id: string;
  topic: string;
  subscriber: string;
  subscribedAt: number;
  minPriority: number;
  handler: BusHandler;
}

/** 发布方累计（topic 维度）。 */
interface PublisherStat {
  count: number;
  lastAt: number;
  lastSummary: string;
}

/** topic 注册表条目（内存驻留；订阅注销即清理）。 */
interface TopicRegistryState {
  publishers: Map<string, PublisherStat>;
  totalCount: number;
  /** 轻量环形：最近发布时间戳（算 ratePerMin 用，容量有界）。 */
  recentAt: number[];
}

/** 环形时间戳容量（60s 窗口内计速率足够，超出即覆盖最旧）。 */
const REGISTRY_RING_CAPACITY = 256;
const RATE_WINDOW_MS = 60_000;

/** 台账查询默认/上限条数（GET /api/v1/bus/messages）。 */
const BUS_MESSAGES_DEFAULT_LIMIT = 50;
const BUS_MESSAGES_MAX_LIMIT = 500;

/** 通配 topic：订阅全部消息（观测/落库审计用）。 */
export const BUS_TOPIC_ALL = '*';

export class AgentBusService extends Service {
  /** sqlite 可选：仅台账查询（listMessages）用，缺席（精简测试上下文）返回空数组。 */
  static inject = {
    sqlite: { required: false },
  };

  private subscriptions: Subscription[] = [];
  /** topic → 发布侧统计（订阅侧直接从 subscriptions 现算，单一事实源）。 */
  private topicStats = new Map<string, TopicRegistryState>();

  constructor(ctx: Context) {
    super(ctx, 'bus', true);
  }

  subscribe(topic: string, handler: BusHandler, options: BusSubscribeOptions): () => void {
    const sub: Subscription = {
      id: randomUUID(),
      topic,
      subscriber: options.subscriber,
      subscribedAt: Date.now(),
      minPriority: options.minPriority ?? 0,
      handler,
    };
    this.subscriptions.push(sub);
    return () => {
      this.subscriptions = this.subscriptions.filter((item) => item.id !== sub.id);
    };
  }

  /** 发布消息：zod 校验、补默认值、max_hop 检查、按 topic+优先级门槛分发。 */
  publish(
    input: Omit<BusMessageInput, 'id' | 'created_at'> & { id?: string; created_at?: number },
    options: BusPublishOptions = {},
  ): PublishResult {
    const message: BusMessage = busMessageSchema.parse({
      max_hop: BUS_DEFAULT_MAX_HOP,
      hop: 0,
      ...input,
      id: input.id ?? randomUUID(),
      created_at: input.created_at ?? Date.now(),
    });
    // 注册中心旁路：publisher = 调用点显式传 > 消息 source 约定（各插件 source 即节点名）
    try {
      this.recordPublish(message, options.publisher ?? message.source);
    } catch {
      // 旁路纪律：自省失败绝不反噬收发主流程
    }
    if (message.hop >= message.max_hop) {
      return { verdict: 'dropped_max_hop', message, deliveredTo: [] };
    }
    const deliveredTo: string[] = [];
    for (const sub of this.subscriptions) {
      if (sub.topic !== BUS_TOPIC_ALL && sub.topic !== message.topic) continue;
      if (message.priority < sub.minPriority) continue;
      deliveredTo.push(sub.id);
      // 订阅者异常不拖垮总线（同名事件原地改写，绝不重 dispatch —— 红线 §14.7）
      void Promise.resolve()
        .then(() => sub.handler(message))
        .catch((error) => {
          this.ctx.logger?.warn?.('bus handler error on topic %s: %s', message.topic, String(error));
        });
    }
    return { verdict: 'delivered', message, deliveredTo };
  }

  /** 转发（跨 agent 中继）：hop+1 后重新发布，达到 max_hop 自动丢弃。 */
  forward(message: BusMessage): PublishResult {
    return this.publish({ ...message, id: randomUUID(), hop: message.hop + 1 });
  }

  // ─── 注册中心（自省快照；「消息总线」页数据源） ─────────────

  /** 注册中心快照：topic → 发布者/订阅者/速率/累计（'*' 通配订阅者摊到各具体 topic 并打 wildcard 标）。 */
  registrySnapshot(): BusRegistrySnapshot {
    const topics = new Set<string>([...this.topicStats.keys(), ...this.subscriptions.map((sub) => sub.topic)]);
    const wildcardSubs = this.subscriptions.filter((sub) => sub.topic === BUS_TOPIC_ALL);
    const entries: BusTopicRegistryEntry[] = [...topics].sort().map((topic) => {
      const stats = this.topicStats.get(topic);
      const publishers: BusPublisherInfo[] = stats
        ? [...stats.publishers.entries()]
            .map(([name, stat]) => ({ name, count: stat.count, lastAt: stat.lastAt, lastSummary: stat.lastSummary }))
            .sort((a, b) => b.count - a.count)
        : [];
      const direct: BusSubscriberInfo[] = this.subscriptions
        .filter((sub) => sub.topic === topic)
        .map((sub) => ({ name: sub.subscriber, subscribedAt: sub.subscribedAt, minPriority: sub.minPriority }));
      // '*' 条目本身列直接订阅者；具体 topic 追加通配订阅者（它们确实会收到该 topic 消息）
      const subscribers: BusSubscriberInfo[] =
        topic === BUS_TOPIC_ALL
          ? direct
          : [
              ...direct,
              ...wildcardSubs.map((sub) => ({
                name: sub.subscriber,
                subscribedAt: sub.subscribedAt,
                minPriority: sub.minPriority,
                wildcard: true,
              })),
            ];
      const now = Date.now();
      const ratePerMin = stats ? stats.recentAt.filter((at) => now - at <= RATE_WINDOW_MS).length : 0;
      return { topic, publishers, subscribers, ratePerMin, totalCount: stats?.totalCount ?? 0 };
    });
    // 纯空条目（无订阅无发布史，如订阅已全部注销且从未发布）不进快照
    return {
      generatedAt: Date.now(),
      topics: entries.filter((entry) => entry.publishers.length > 0 || entry.subscribers.length > 0 || entry.totalCount > 0),
    };
  }

  /**
   * 台账查询（bus_messages 表，新→旧）：数据由 createApp 的 'bus-audit' 通配订阅
   * 全量落库；sqlite 缺席（精简测试上下文）返回空数组（旁路纪律，不抛错）。
   */
  listMessages(query: BusMessagesQuery = {}): BusMessageView[] {
    const db = this.ctx.sqlite?.db;
    if (!db) return [];
    const limit = Math.max(1, Math.min(query.limit ?? BUS_MESSAGES_DEFAULT_LIMIT, BUS_MESSAGES_MAX_LIMIT));
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (query.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(query.sessionId);
    }
    if (query.topic !== undefined) {
      conditions.push('topic = ?');
      params.push(query.topic);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    try {
      const rows = db
        .prepare(
          `SELECT id, topic, priority, summary, body_ref, source, session_id, created_at
           FROM bus_messages ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...params, limit) as Array<{
        id: string;
        topic: string;
        priority: number;
        summary: string;
        body_ref: string | null;
        source: string;
        session_id: string | null;
        created_at: number;
      }>;
      return rows.map((row) => ({
        id: row.id,
        topic: row.topic,
        priority: row.priority,
        summary: row.summary,
        ...(row.body_ref !== null ? { bodyRef: row.body_ref } : {}),
        source: row.source,
        ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
        createdAt: row.created_at,
      }));
    } catch {
      return [];
    }
  }

  private recordPublish(message: BusMessage, publisher: string): void {
    let state = this.topicStats.get(message.topic);
    if (!state) {
      state = { publishers: new Map(), totalCount: 0, recentAt: [] };
      this.topicStats.set(message.topic, state);
    }
    state.totalCount += 1;
    const stat = state.publishers.get(publisher) ?? { count: 0, lastAt: 0, lastSummary: '' };
    stat.count += 1;
    stat.lastAt = message.created_at;
    stat.lastSummary = message.summary;
    state.publishers.set(publisher, stat);
    state.recentAt.push(message.created_at);
    if (state.recentAt.length > REGISTRY_RING_CAPACITY) {
      state.recentAt.splice(0, state.recentAt.length - REGISTRY_RING_CAPACITY);
    }
  }
}

/** admin-server 注入用网关（GET /api/v1/bus/registry + /bus/messages 数据源）。 */
export function createBusRegistryGateway(bus: AgentBusService): BusRegistryGateway {
  return {
    snapshot: () => bus.registrySnapshot(),
    messages: (query) => bus.listMessages(query),
  };
}

export default AgentBusService;
