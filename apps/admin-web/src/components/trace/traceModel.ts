/**
 * Wire 追踪页数据模型（lane 定义 +
 * 事件→渲染条目 + 刻度选择；依赖零移植，全部按本项目 wire 台账形状重写）。
 *
 * lane = direction × eventType 分组（上行在上、下行在下），色义纪律：
 * - 类别色取 Okabe-Ito 子集且语义与全站对齐（工具=橙、口播=唯一强调色青、ACK=安静灰青）；
 * - 绿/红不入系列——红是状态保留色，只给「未 ACK」帧（且列表配文字标签，不只靠颜色）。
 */
import type { WireDirection, WireEventRecord } from '@cpmo/protocol';
import { ACCENT, STATUS_CRITICAL_FILL } from '../../theme/tokens';

/** 内存环上限（性能护栏：超过即丢最旧）。 */
export const TRACE_EVENTS_MAX = 5000;
/** 单次拉取上限（对齐后端 WIRE_EVENTS_MAX_LIMIT）。 */
export const FETCH_LIMIT = 2000;
/** 初始补齐最多翻页数（FETCH_LIMIT×页数 ≥ 内存环即可）。 */
export const CATCHUP_MAX_PAGES = 4;
/** 「跟随实时」轮询间隔。 */
export const FOLLOW_POLL_MS = 1000;
/** 超过该时长仍无 ACK 才算「未 ACK」（避免把在途 unit 误标红）。 */
export const UNACKED_GRACE_MS = 5000;

/** 台账行 + 解析缓存（payload 解析一次，避免每帧渲染重复 JSON.parse）。 */
export interface TraceEvent extends WireEventRecord {
  /** 全局唯一键：`${generation}:${ordinal}`。 */
  key: string;
  /** eventJson 解析结果（解析失败保留原始字符串）。 */
  payload: unknown;
  /** 媒体聚合行的时间跨度（media.summary 的 firstTs/lastTs），普通事件为点。 */
  spanStart: number;
  spanEnd: number;
}

export function toTraceEvent(record: WireEventRecord): TraceEvent {
  let payload: unknown = record.eventJson;
  try {
    payload = JSON.parse(record.eventJson);
  } catch {
    // 保留原始字符串
  }
  let spanStart = record.createdAt;
  let spanEnd = record.createdAt;
  if (payload !== null && typeof payload === 'object') {
    const root = payload as Record<string, unknown>;
    if (root.__mediaSummary === true && typeof root.firstTs === 'number' && typeof root.lastTs === 'number') {
      spanStart = root.firstTs;
      spanEnd = Math.max(root.lastTs, root.firstTs + 1);
    }
  }
  return { ...record, key: `${record.generation}:${record.ordinal}`, payload, spanStart, spanEnd };
}

/** 追加进内存环：按 (generation, ordinal) 去重 + 截尾。 */
export function appendToRing(ring: TraceEvent[], incoming: WireEventRecord[]): TraceEvent[] {
  if (incoming.length === 0) return ring;
  const seen = new Set(ring.map((event) => event.key));
  const fresh = incoming.map(toTraceEvent).filter((event) => !seen.has(event.key));
  if (fresh.length === 0) return ring;
  return [...ring, ...fresh].slice(-TRACE_EVENTS_MAX);
}

// ─── lane 定义（direction × eventType 分组） ──────────────────

export type TraceLaneId =
  | 'up-session'
  | 'up-unit'
  | 'up-tool'
  | 'up-media'
  | 'down-session'
  | 'down-ack'
  | 'down-spoken'
  | 'down-tool'
  | 'down-media';

export interface TraceLane {
  id: TraceLaneId;
  label: string;
  hint: string;
  color: string;
  /** 媒体聚合 lane 画淡色块。 */
  faded?: boolean;
}

export const TRACE_LANES: TraceLane[] = [
  { id: 'up-session', label: '上行 · 会话', hint: 'session.init / config', color: '#8a8a8a' },
  { id: 'up-unit', label: '上行 · unit', hint: 'input.unit（1 拍/秒）', color: '#0072b2' },
  { id: 'up-tool', label: '上行 · 回填', hint: 'input.tool_result', color: '#e69f00' },
  { id: 'up-media', label: '上行 · 媒体聚合', hint: 'media.summary（audio/video）', color: '#56b4e9', faded: true },
  { id: 'down-session', label: '下行 · 会话', hint: 'session.created / closed', color: '#8a8a8a' },
  { id: 'down-ack', label: '下行 · ACK', hint: 'response.unit.committed', color: '#b9cdd6' },
  { id: 'down-spoken', label: '下行 · 口播', hint: 'response.spoken.*', color: ACCENT },
  { id: 'down-tool', label: '下行 · 工具调用', hint: 'response.tool_call.*', color: '#e69f00' },
  { id: 'down-media', label: '下行 · 媒体聚合', hint: 'media.summary（TTS 音频）', color: '#56b4e9', faded: true },
];

const LANE_INDEX = new Map(TRACE_LANES.map((lane, index) => [lane.id, index]));

export function laneIndexOf(id: TraceLaneId): number {
  return LANE_INDEX.get(id) ?? 0;
}

export function classifyLane(direction: WireDirection, eventType: string): TraceLaneId {
  if (eventType === 'media.summary') return direction === 'up' ? 'up-media' : 'down-media';
  if (direction === 'up') {
    if (eventType === 'input.unit') return 'up-unit';
    if (eventType.startsWith('input.tool_result')) return 'up-tool';
    return 'up-session';
  }
  if (eventType === 'response.unit.committed') return 'down-ack';
  if (eventType.startsWith('response.spoken') || eventType.startsWith('response.output')) return 'down-spoken';
  if (eventType.startsWith('response.tool_call')) return 'down-tool';
  return 'down-session';
}

export function laneColorOf(event: TraceEvent): string {
  const lane = TRACE_LANES[laneIndexOf(classifyLane(event.direction, event.eventType))];
  return lane !== undefined ? lane.color : '#8a8a8a';
}

// ─── 未 ACK 判定（committed=false 标红） ──────────────────────

/**
 * 计算未 ACK 的 input.unit 帧键集合：同 generation 下无对应
 * response.unit.committed（unitIndex 匹配），且已过在途宽限期。
 */
export function computeUnackedKeys(events: TraceEvent[], now: number): Set<string> {
  const acked = new Set<string>();
  for (const event of events) {
    if (event.eventType === 'response.unit.committed' && event.unitIndex !== undefined) {
      acked.add(`${event.generation}:${event.unitIndex}`);
    }
  }
  const unacked = new Set<string>();
  for (const event of events) {
    if (event.eventType !== 'input.unit' || event.unitIndex === undefined) continue;
    if (acked.has(`${event.generation}:${event.unitIndex}`)) continue;
    if (now - event.createdAt < UNACKED_GRACE_MS) continue;
    unacked.add(event.key);
  }
  return unacked;
}

/** 未确认（无 ACK）事件在 canvas 时间轴上的填充色（实心块 = STATUS_CRITICAL_FILL；暗色方案亮一档）。 */
export const UNACKED_COLOR = STATUS_CRITICAL_FILL;

// ─── 时间轴刻度（学 timelineLayout.chooseTickMs） ─────────────

export function chooseTickMs(durationMs: number, width: number): number {
  const target = Math.max(1, durationMs / Math.max(2, width / 90));
  const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000, 300_000, 900_000];
  return steps.find((step) => step >= target) ?? 3_600_000;
}

export function formatRelativeMs(ms: number): string {
  if (Math.abs(ms) < 1000) return `${Math.round(ms)}ms`;
  if (Math.abs(ms) < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatClock(ts: number): string {
  const date = new Date(ts);
  const ms = String(ts % 1000).padStart(3, '0');
  return `${date.toLocaleTimeString('zh-CN', { hour12: false })}.${ms}`;
}
