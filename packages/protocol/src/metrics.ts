/**
 * 监控指标共享类型（architecture.md §12.5：监控是核心插件，不是附属功能）。
 *
 * core 侧 MetricsCenter 与 admin-server /metrics API、admin-web 监控页共用同一组
 * 类型 —— 与 ConfigGateway 同一模式：admin-server 只依赖本文件的 MetricsGateway，
 * 不直接依赖 core 实现。
 */

// ─────────────────────────────────────────────────────────────
// 指标 kind（常量集中，禁止散落字符串）
// ─────────────────────────────────────────────────────────────

export const METRIC_KIND = {
  /** 每 unit push → ACK（response.unit.committed）往返时延（ms）。 */
  UNIT_RTT: 'unit_rtt_ms',
  /** ACK 待发队列满被挤掉的最旧 unit（计数事件，value=1）。 */
  UNIT_DROPPED: 'unit_dropped',
  /** 一句话时延：首个 spoken token → spoken.end（ms），payload.reason 区分 slot/turn。 */
  SENTENCE: 'sentence_ms',
  /**
   * 首响时延（ms）：触发源 → 模型开口首个 spoken token。
   * payload.trigger: 'tool_result'（回填→开口）| 'user_speech'（真机 VAD 后补）。
   */
  FIRST_RESPONSE: 'first_response_ms',
  /** 委派全链路逐段（refId = delegation/task id）。 */
  DELEGATION_QUEUE: 'delegation_queue_ms',
  DELEGATION_LLM: 'delegation_llm_ms',
  DELEGATION_TOOL: 'delegation_tool_ms',
  DELEGATION_BACKFILL: 'delegation_backfill_ms',
  DELEGATION_SPEAK: 'delegation_speak_ms',
  /** 委派端到端总时长（payload.status: done|failed，payload.rounds）。 */
  DELEGATION_TOTAL: 'delegation_total_ms',
  /** 大脑 ReAct 轮数（value=轮数）。 */
  REACT_ROUNDS: 'react_rounds',
  /** 工具调用时延（payload.name / payload.status: ok|error）。 */
  TOOL_CALL: 'tool_call_ms',
  /** Fork 订阅者丢帧（refId=订阅者名，value=丢弃帧数）。 */
  FORK_DROP: 'fork_drop',
  /** 规则闸命中（refId=规则 id）。 */
  RULE_HIT: 'rule_hit',
  /** G1 入口硬闸丢弃（payload.verdict）。 */
  G1_DROP: 'g1_drop',
  /** Node event-loop lag 聚合样本（value=窗口内最大 lag ms，payload {p50,p99,avg,samples}）。 */
  EVENT_LOOP_LAG: 'event_loop_lag_ms',
  /** 模型侧自带 metrics 附着字段原样入库（schema.md §5.4：prefill_ms/generate_ms/kv_cache_length…）。 */
  MODEL_METRICS: 'model_metrics',
  /** 上行 unit 音频 RMS（value=dBFS，refId=input_id）——链路防盲调：全零上行一眼可见。 */
  UPLINK_RMS: 'uplink_rms',
  /**
   * video 模式每 unit 附的那一帧在切点时已到达多久（ms，refId=input_id，payload.source=camera|screen|screen_camera|black|image）：
   * 浏览器把抓帧锁在切点前，正常应在几十毫秒；持续接近 1000 说明锁相失效（老前端 / 定时器节流）。还没收到过帧（附黑帧占位）不记。
   */
  VIDEO_FRAME_AGE: 'video_frame_age_ms',
  /**
   * 回填被管道台账丢弃（计数事件 value=1，refId=tool_call_id；payload {name, kind, reason}）：
   * 已闭合 / 已被模型放弃 / 会话已结束 / 从未下发的调用不再回填——每个 tool_call_id 恰好闭合一次。
   */
  BRIDGE_BACKFILL_DROPPED: 'bridge_backfill_dropped',
  /**
   * 评测 / 运行档位屏蔽后台时，前台模型仍调用了不在本回路工具面的工具（含幻觉出来的 delegate_task）：
   * 已回填 {"status":"unavailable","reason":"backend_disabled"}（计数事件 value=1，refId=tool_call_id；payload {name, reason, sessionId}）。
   */
  FOREGROUND_TOOL_REJECTED: 'foreground_tool_rejected',
  /**
   * 后台经 input.standalone 独立通知前台模型（计数事件 value=1，sessionId=本会话；payload {origin, dedupeKey?, chars}）：
   * origin=notice 是无管道通知（任务无管道收尾 / 规则闸 speak / 开场回顾），prompt / progress 是提问口播与主动进度。
   * 只在 o5-adapter.standaloneEnabled 打开且方言支持时才会有样本——v3 / realtime-plain 部署永远是 0。
   */
  STANDALONE_NOTICE: 'standalone_notice',
} as const;

export type MetricKind = (typeof METRIC_KIND)[keyof typeof METRIC_KIND];

/** 委派逐段 kind 全集（时间轴/泳道渲染顺序即此顺序）。 */
export const DELEGATION_SEGMENT_KINDS = [
  METRIC_KIND.DELEGATION_QUEUE,
  METRIC_KIND.DELEGATION_LLM,
  METRIC_KIND.DELEGATION_TOOL,
  METRIC_KIND.DELEGATION_BACKFILL,
  METRIC_KIND.DELEGATION_SPEAK,
] as const;

// ─────────────────────────────────────────────────────────────
// 事件与统计模型
// ─────────────────────────────────────────────────────────────

/** metrics_events 表行 / WS 实时推送载荷。 */
export interface MetricEvent {
  id?: number;
  /** epoch ms。 */
  ts: number;
  kind: string;
  sessionId?: string;
  /** 关联 id：delegation_id / tool_call_id / fork 订阅者名 / 规则 id…… */
  refId?: string;
  /** 数值（时延 ms 或计数）。 */
  value?: number;
  /** JSON 附加信息（模型侧 metrics 原样入库等）。 */
  payload?: Record<string, unknown>;
}

/** 记录入参（ts 缺省取当前时刻）。 */
export type MetricRecordInput = Omit<MetricEvent, 'id' | 'ts'> & { ts?: number };

/** 数值分布统计（时延分布优先 P50/P95 标注，不看平均值——UI 规范 §6.7）。 */
export interface MetricStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}

export const EMPTY_METRIC_STATS: MetricStats = { count: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };

/** 实时仪表盘一次拉取的全量摘要。 */
export interface MetricsSummary {
  generatedAt: number;
  windowMs: number;
  /** unit ACK 往返。 */
  unitRtt: MetricStats;
  /** 一句话时延。 */
  sentence: MetricStats;
  /** 首响时延。 */
  firstResponse: MetricStats;
  /** 委派端到端与逐段。 */
  delegationTotal: MetricStats;
  delegationQueue: MetricStats;
  delegationLlm: MetricStats;
  delegationTool: MetricStats;
  delegationBackfill: MetricStats;
  /** event-loop lag（内存实时环，音频时钟哨兵）。 */
  eventLoopLag: MetricStats;
  /** ReAct 轮数分布。 */
  reactRounds: MetricStats;
  /** 工具调用。 */
  toolCalls: number;
  toolFailures: number;
  toolLatency: MetricStats;
  /** 计数器（窗口内）。 */
  unitDropped: number;
  forkDropped: number;
  ruleHits: number;
  g1Drops: number;
  delegationFailed: number;
  /** AgentBus 消息速率（条/分钟，取自 bus_messages 表）。 */
  busPerMinute: number;
  /** 实时 gauge（由各插件上报：delegation_running 等）。 */
  gauges: Record<string, number>;
}

// ─────────────────────────────────────────────────────────────
// 告警（阈值走配置中心，可改）
// ─────────────────────────────────────────────────────────────

export type MetricAlertSeverity = 'warning' | 'critical';

export interface MetricAlert {
  id: string;
  severity: MetricAlertSeverity;
  /** 关联的指标 kind。 */
  metric: string;
  /** 人话描述（错误态指路不抒情）。 */
  message: string;
  value: number;
  threshold: number;
  firedAt: number;
}

// ─────────────────────────────────────────────────────────────
// 委派全链路 trace（时间轴回放数据源）
// ─────────────────────────────────────────────────────────────

export interface DelegationSegment {
  kind: string;
  /** 段时长 ms。 */
  value: number;
  /** 段记录时刻。 */
  ts: number;
  payload?: Record<string, unknown>;
}

export interface DelegationTrace {
  delegationId: string;
  sessionId?: string;
  startedAt: number;
  segments: DelegationSegment[];
  /** 端到端总时长（未完成为 undefined）。 */
  totalMs?: number;
  status?: string;
  rounds?: number;
}

// ─────────────────────────────────────────────────────────────
// admin-server 网关接口（core 实现并注入）
// ─────────────────────────────────────────────────────────────

export interface MetricsRecentQuery {
  kind?: string;
  sessionId?: string;
  limit?: number;
}

export interface MetricsGateway {
  summary(windowMs?: number): MetricsSummary;
  alerts(): MetricAlert[];
  /** 最近 N 条委派全链路 trace（新→旧）。 */
  delegations(limit?: number): DelegationTrace[];
  /** 会话时间轴回放：该会话全部指标事件（旧→新）。 */
  timeline(sessionId: string): MetricEvent[];
  /** 原始事件查询（新→旧）。 */
  recent(query?: MetricsRecentQuery): MetricEvent[];
  /** 实时推送订阅（admin-server WS 用）。返回退订函数。 */
  subscribe(listener: (event: MetricEvent) => void): () => void;
}
