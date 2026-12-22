/**
 * 消息总线注册中心共享类型（「消息总线」页数据源）。
 *
 * 回答唯一问题：消息从谁流向谁——哪些节点订阅了什么 topic、谁在发布。
 * 数据全部内存驻留（AgentBus 自省 + 轻量环形时间戳，不落库、旁路纪律）；
 * admin-server 经 GET /api/v1/bus/registry 暴露快照。
 */

/** 某 topic 上的一个发布方（name 来自调用点显式 publisher 或消息 source 约定）。 */
export interface BusPublisherInfo {
  name: string;
  /** 累计发布条数（进程生命周期内）。 */
  count: number;
  /** 最近一次发布时刻（ms）。 */
  lastAt: number;
  /** 最近一条消息摘要（IM 红点式一句话）。 */
  lastSummary: string;
}

/** 某 topic 上的一个订阅方（subscribe 第三参具名注册）。 */
export interface BusSubscriberInfo {
  name: string;
  /** 订阅注册时刻（ms）。 */
  subscribedAt: number;
  /** 优先级门槛（低于该值的消息不投递给它）。 */
  minPriority: number;
  /** true = 经 '*' 通配订阅间接覆盖本 topic（观测/审计类订阅者）。 */
  wildcard?: boolean;
}

/** 单 topic 注册表条目。 */
export interface BusTopicRegistryEntry {
  topic: string;
  publishers: BusPublisherInfo[];
  subscribers: BusSubscriberInfo[];
  /** 最近 60s 发布条数（环形时间戳窗口计算）。 */
  ratePerMin: number;
  /** 进程生命周期累计发布条数。 */
  totalCount: number;
}

export interface BusRegistrySnapshot {
  generatedAt: number;
  /** 按 topic 字典序；含 '*' 通配条目（其 subscribers 即全量订阅者）。 */
  topics: BusTopicRegistryEntry[];
}

/** 总线台账查询参数（bus_messages 表；createApp 的 'bus-audit' 通配订阅全量落库）。 */
export interface BusMessagesQuery {
  /** 只取该会话的消息（bus_messages.session_id）。 */
  sessionId?: string;
  /** 只取该 topic。 */
  topic?: string;
  /** 返回条数（新→旧）。 */
  limit?: number;
}

/** 台账行视图（BusMessage 字段的 REST 形态；不含 hop/max_hop 等路由内务字段）。 */
export interface BusMessageView {
  id: string;
  topic: string;
  priority: number;
  summary: string;
  bodyRef?: string;
  source: string;
  sessionId?: string;
  createdAt: number;
}

/** admin-server 面向总线注册中心的网关（由 @cpmo/core AgentBus 实现并注入）。 */
export interface BusRegistryGateway {
  /** 当前全量快照（GET /api/v1/bus/registry）。 */
  snapshot(): BusRegistrySnapshot;
  /** 台账查询（GET /api/v1/bus/messages；读 bus_messages 表，新→旧）。 */
  messages(query?: BusMessagesQuery): BusMessageView[];
}
