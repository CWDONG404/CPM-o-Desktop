/**
 * 端到端回合 trace 共享类型（一次交互回合一条 trace）。
 *
 * 回合边界：用户说完（VAD 收段/静音边界）→ unit 上行 → 模型 tool_call 检出 →
 * 委派各轮（复用 metrics 已有 delegation_* 逐段计时）→ 回填 → 首个 speak。
 * 音频到浏览器以服务端 audio.out 发射为界（浏览器 ack 不采集，span 属性注明）。
 *
 * core 侧 TurnTraceCenter 与 admin-server /traces API、admin-web 监控页
 * 「端到端回合」区块共用本文件 —— 与 MetricsGateway 同一模式。
 */

// ─────────────────────────────────────────────────────────────
// 回合闭合五态（对齐 Go 版服务端 agent_turns_total 的 closure 语义）
// ─────────────────────────────────────────────────────────────

export const TURN_CLOSURES = ['completed', 'interrupted', 'flushed', 'rejected', 'superseded'] as const;

/**
 * completed  = 模型正常开口并 turn_eos 收束；
 * interrupted = 用户打断；
 * flushed    = 会话关闭时回合仍未收束（冲掉）；
 * rejected   = 后端连接断开/会话被服务端关闭，回合无法完成；
 * superseded = 新回合开始时旧回合仍未收束（边界补偿，不计入成功率分母）。
 */
export type TurnClosure = (typeof TURN_CLOSURES)[number];

// ─────────────────────────────────────────────────────────────
// span 模型（轻量：traceId + span{name,startMs,durMs,attrs}）
// ─────────────────────────────────────────────────────────────

export interface TurnSpan {
  /** span 名（detect / tool:xxx / delegation_llm_ms / to_first_speak …）。 */
  name: string;
  /** epoch ms 起点。 */
  startMs: number;
  /** 时长 ms。 */
  durMs: number;
  attrs?: Record<string, unknown>;
}

export interface TurnTrace {
  /**
   * W3C 32 hex traceId（OTel 导出沿用同一 id，Tempo 可直查）。
   * 会话带 O5 WS 握手 traceparent 时 = 该连接的 traceId（一条连接一棵树：网关/worker/backend
   * 的 span 与本会话所有回合同 trace）；无 traceparent 时逐回合随机。
   */
  traceId: string;
  /** 回合根 span 的 16 hex spanId——回合唯一标识（同一连接下多个回合共用 traceId，以此区分）。 */
  spanId: string;
  /** 回合根 span 的父 spanId（= 握手 traceparent 的 spanId，即网关 model.gateway.session 的同一父节点）；无 traceparent 时缺省。 */
  parentSpanId?: string;
  sessionId?: string;
  /** 回合起点（用户说完时刻；无 VAD 信号时以首个 tool_call 检出为锚并在 attrs 注明）。 */
  startedAt: number;
  /** running=回合进行中（仅内存）；closed=已闭合落库。 */
  status: 'running' | 'closed';
  closure?: TurnClosure;
  /** 端到端总时长（closed 后有值）。 */
  totalMs?: number;
  /** 回合锚点来源：vad=用户说完（VAD 收段）；tool_call=无 VAD 信号的兜底锚。 */
  trigger?: string;
  /** 本会话 O5 WS 握手注入的 traceparent（网关透传时可在 Tempo 串起模型侧）。 */
  traceparent?: string;
  spans: TurnSpan[];
}

// ─────────────────────────────────────────────────────────────
// 成功率统计（公式对齐 Go 版服务端的双工监控面板）
// ─────────────────────────────────────────────────────────────

export interface TurnTraceStats {
  generatedAt: number;
  windowMs: number;
  /** closure → 数量（五态齐全，缺省 0）。 */
  counts: Record<TurnClosure, number>;
  /** completed / (completed+interrupted+flushed+rejected)；分母为 0 时 null。superseded 不计入。 */
  successRate: number | null;
}

// ─────────────────────────────────────────────────────────────
// OTel 导出信息（监控页「在 Grafana 打开」外链所需）
// ─────────────────────────────────────────────────────────────

export interface TurnTraceOtelInfo {
  enabled: boolean;
  serviceName: string;
  /** Grafana 根地址（空 = 不出外链）。 */
  grafanaBaseUrl: string;
  /** Grafana 内 Tempo 数据源 uid（Explore 外链用）。 */
  tempoDatasourceUid: string;
}

/** GET /traces 响应载荷。 */
export interface TurnTraceListPayload {
  generatedAt: number;
  otel: TurnTraceOtelInfo;
  turns: TurnTrace[];
}

// ─────────────────────────────────────────────────────────────
// admin-server 网关接口（core 实现并注入）
// ─────────────────────────────────────────────────────────────

export interface TurnTraceGateway {
  /** 最近 N 个回合（进行中的在前，其余新→旧）。 */
  list(limit?: number): TurnTrace[];
  /** 单条回合 span 树：按回合 spanId 查；兼容旧 traceId（逐回合唯一时代）查询。不存在回 undefined。 */
  get(id: string): TurnTrace | undefined;
  /** 窗口内 closure 计数与对话成功率。 */
  stats(windowMs?: number): TurnTraceStats;
  /** OTel 导出配置摘要（外链渲染用，不含敏感值）。 */
  otelInfo(): TurnTraceOtelInfo;
}
