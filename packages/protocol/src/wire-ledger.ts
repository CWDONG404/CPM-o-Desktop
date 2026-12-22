/**
 * wire-events 台账共享类型（借鉴 Go 版服务端 ModelProtocolHistory：有序 wire 账本，
 * 可审计/重建 committed 边界；媒体载荷摘要化借鉴其 duplexTrace 的 base64 归纳）。
 *
 * core 侧 WireLedgerService 与 admin-server /wire API 共用本文件 ——
 * 与 MetricsGateway 同一模式：admin-server 只依赖 WireLedgerGateway，不依赖 core 实现。
 *
 * 红线：台账绝不落原始媒体（base64 音频/JPEG），一律先经 sanitize 摘要化。
 */

export type WireDirection = 'up' | 'down';

// ─────────────────────────────────────────────────────────────
// sanitize 规则与产物
// ─────────────────────────────────────────────────────────────

/**
 * base64 媒体字段被替换后的摘要占位（原始内容绝不落库）。
 * kind：audio（PCM 类字段）| image/jpeg（视频帧/截图）| base64（其他未识别 b64）。
 */
export interface WireMediaSummary {
  __media: true;
  kind: 'audio' | 'image/jpeg' | 'base64';
  /** base64 解码后的字节数估算。 */
  bytes: number;
  /** 原始 base64 前 48 字符（对账/排错用，不足以还原媒体）。 */
  preview48: string;
  /** video_frames 数组内的帧序号（仅数组元素带）。 */
  index?: number;
}

/** sanitize 规则（缺省即内置规则；类型留给配置面/测试注入覆盖）。 */
export interface WireSanitizeRules {
  /** 命中即摘要化的精确键名（内置：audio/pcm/pcm16/jpeg/payload_b64）。 */
  mediaKeys?: readonly string[];
  /** 命中即摘要化的键名后缀（内置：_b64）。 */
  mediaKeySuffixes?: readonly string[];
  /** 摘要 preview 截取字符数（内置 48）。 */
  previewChars?: number;
}

/** sanitize 过程累计的统计（写入台账行 sizeBytes 与媒体分类计量）。 */
export interface WireSanitizeStats {
  /** 被摘要化的媒体字节总量（base64 解码后估算）。 */
  mediaBytes: number;
  audioBytes: number;
  videoBytes: number;
  videoFrameCount: number;
  /** 被摘要化的字段路径列表。 */
  base64Fields: string[];
}

export interface WireSanitizeResult {
  /** 摘要化后的事件对象（可安全 JSON.stringify 落库）。 */
  sanitized: unknown;
  stats: WireSanitizeStats;
}

// ─────────────────────────────────────────────────────────────
// 台账行与查询模型
// ─────────────────────────────────────────────────────────────

/** wire_events 表行。排序键 (sessionId, generation, ordinal)。 */
export interface WireEventRecord {
  id?: number;
  sessionId: string;
  /** 每次模型 WS 重连 +1（同 ModelProtocolHistory.Generation：重连不与旧行冲突）。 */
  generation: number;
  /** 会话内单调递增序（跨 generation 连续，append-only）。 */
  ordinal: number;
  direction: WireDirection;
  eventType: string;
  /** 已摘要化的事件 JSON（媒体字段为 WireMediaSummary 占位）。 */
  eventJson: string;
  unitIndex?: number;
  /** response.unit.committed 边界标记（审计/重建 committed 序列用）。 */
  committed?: boolean;
  /** 原始事件（摘要化前）的序列化字节数；媒体聚合行为桶内累计值。 */
  sizeBytes: number;
  /** epoch ms。 */
  createdAt: number;
}

/** record() 入参（generation/ordinal/createdAt 由 service 分配）。 */
export interface WireRecordInput {
  sessionId: string;
  direction: WireDirection;
  /** 原始事件对象（service 内部 sanitize 后落库，调用方无需预处理）。 */
  payload: unknown;
  /** 缺省从 payload.type 推导。 */
  eventType?: string;
  unitIndex?: number;
  committed?: boolean;
  /** epoch ms，缺省取当前时刻。 */
  ts?: number;
}

export interface WireEventFilter {
  sessionId: string;
  generation?: number;
  direction?: WireDirection;
  eventType?: string;
  /** 只取 ordinal > sinceOrdinal 的行（增量拉取）。 */
  sinceOrdinal?: number;
  limit?: number;
}

/** 会话列表条目（新→旧）。 */
export interface WireSessionSummary {
  sessionId: string;
  /** 当前最大 generation（= 重连次数 + 1）。 */
  generations: number;
  eventCount: number;
  upCount: number;
  downCount: number;
  totalBytes: number;
  firstAt: number;
  lastAt: number;
  /** 发起会话的界面（台账里 session.state 帧带过 surface 才有）：'coding' = coding 前台；原管理界面 / 桌宠 / 老台账缺省。 */
  surface?: 'coding';
}

/** 单会话统计。 */
export interface WireSessionStats {
  sessionId: string;
  eventCount: number;
  upCount: number;
  downCount: number;
  totalBytes: number;
  /** eventType → 行数。 */
  byEventType: Record<string, number>;
  /** generation → 行数（数组下标无意义，按 generation 升序）。 */
  byGeneration: Array<{ generation: number; eventCount: number }>;
  firstAt: number;
  lastAt: number;
}

// ─────────────────────────────────────────────────────────────
// admin-server 网关接口（core 实现并注入）
// ─────────────────────────────────────────────────────────────

export interface WireLedgerGateway {
  /**
   * 落账一条 wire 事件（service 内部 sanitize + 媒体聚合）。返回落下的行（ordinal 即帧序号，session bridge 拿它做
   * 旁观广播的 seq）；媒体帧按秒聚合、开关关闭、DB 异常时返回 undefined。
   */
  record(input: WireRecordInput): WireEventRecord | undefined;
  /** surface='coding'：只要 coding 前台发起的会话（台账里 session.state 带过 surface='coding'）。 */
  listSessions(limit?: number, surface?: 'coding'): WireSessionSummary[];
  /** 按 core 会话 id 反查交互台账会话（session.state.sessionId 落账行）；无则 undefined。 */
  findSessionByCoreId(coreSessionId: string): WireSessionSummary | undefined;
  listEvents(filter: WireEventFilter): WireEventRecord[];
  stats(sessionId: string): WireSessionStats;
}
