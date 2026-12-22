/**
 * 非持有窗口「跟随」会话的纯函数层（单测 test/live-follow.test.ts）。
 *
 * 模型（桌宠 / 对话页同步的设计说明 §4）：服务端权威 + 帧序号。
 * - 服务端把持有连接的下行白名单帧经管理 WS 广播为 `interaction.frame {wireSessionId, sessionId?, seq, frame}`，
 *   seq = 台账 ordinal（台账关闭时连接内自增），会话内单调递增；`interaction.state` / GET /interaction/live 带出
 *   持有连接的 wireSessionId 与最近 seq。
 * - 跟随方本地记 FollowedLive{wireSessionId, seq}（store 里拆成两半：响应式的 FollowedSession + 闭包里的 seq 游标）：
 *   seq ≤ 本地的帧丢弃（重复 / 乱序旧帧）；
 *   挂载 / 可见 / 重连三个时机 resync——按 resyncPlan 决定什么都不做、按 seq 增量补帧（GET /wire/events?sinceOrdinal）
 *   还是整体重放快照（台账 down 帧按 ordinal 过同一个 reducer）。
 * 这里只有判定与解析；取数和落 store 在 store/interactionSession.ts 的 followLive / applyObservedFrame。
 */
import type { InteractionFrameMessage, InteractionLiveState, InteractionObserverFrame, WireEventRecord } from '@cpmo/protocol';
import { OBSERVER_FRAME_TYPES } from './serverFrame';

/** 管理 WS 帧型（与 @cpmo/protocol 常量同值；前端只做类型依赖，常量写死）。 */
export const WS_MSG_INTERACTION_STATE = 'interaction.state';
export const WS_MSG_INTERACTION_FRAME = 'interaction.frame';

/** 增量补帧的最大落后量（= 服务端 /wire/events 单页上限）：落后更多就整体重放快照。 */
export const FOLLOW_INCREMENTAL_MAX_GAP = 2_000;
/**
 * 快照重放窗口（ordinal 数）：从 live.seq 往前最多取这么多台账行重放（约 1.5–2 小时的会话：unit.tick +
 * 上下行媒体秒桶 + 转写 ≈ 3–4 行/秒）。更早的只补一条 session.state 当会话身份种子；时间轴 / 转写本来只留最近 60 拍 / 200 条。
 */
export const FOLLOW_REPLAY_ORDINALS = 24_000;
/** 快照重放分页上限（每页 2000 行；与 FOLLOW_REPLAY_ORDINALS 配套）。 */
export const FOLLOW_REPLAY_MAX_PAGES = 12;
/** 快照取数期间到达的推送帧缓冲上限（排空时 seq ≤ 快照的丢弃）。 */
export const FOLLOW_PENDING_MAX = 600;

/**
 * 本窗口正在跟随的会话（store.followed，组件可见的那一份）：只在换会话 / 补到 core 会话号 / 快照落地时变。
 * 不含帧序号——seq 每帧都变，放进响应式状态会让订阅方每帧重渲染（桌宠会话时主面板卡顿的根因），游标见 FollowedLive。
 */
export interface FollowedSession {
  /** 持有连接的台账会话号。 */
  wireSessionId: string;
  /** core 会话号（持有连接的 session.state 带了才有）。 */
  sessionId?: string;
  /** 快照已落地；false = 取数中 / 上次失败（下次 resync 重做快照，期间到的帧先缓冲）。 */
  synced: boolean;
}

/** 跟随游标 = 跟随的会话 + 本地已应用到的帧序号（store 闭包里的非响应式值拼出来，resyncPlan 的输入）。 */
export interface FollowedLive extends FollowedSession {
  /** 本地已应用到的帧序号（快照 = 重放行的最大 ordinal）。 */
  seq: number;
}

export const INACTIVE_LIVE: InteractionLiveState = { active: false };

/** 宽松解析会话归属（缺字段 / 类型不对的按缺省；不是对象 = inactive）。 */
export function parseLiveState(raw: unknown): InteractionLiveState {
  if (typeof raw !== 'object' || raw === null) return INACTIVE_LIVE;
  const value = raw as Record<string, unknown>;
  if (value.active !== true) return INACTIVE_LIVE;
  return {
    active: true,
    ...(typeof value.sessionId === 'string' && value.sessionId !== '' ? { sessionId: value.sessionId } : {}),
    ...(typeof value.title === 'string' && value.title !== '' ? { title: value.title } : {}),
    ...(typeof value.startedAt === 'number' && Number.isFinite(value.startedAt) ? { startedAt: value.startedAt } : {}),
    ...(typeof value.wireSessionId === 'string' && value.wireSessionId !== '' ? { wireSessionId: value.wireSessionId } : {}),
    ...(typeof value.seq === 'number' && Number.isFinite(value.seq) && value.seq >= 0 ? { seq: value.seq } : {}),
  };
}

function isObserverFrameShape(value: unknown): value is InteractionObserverFrame {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && (OBSERVER_FRAME_TYPES as readonly string[]).includes(type);
}

/** 宽松解析 interaction.frame 的 data（形状不对 → undefined；帧本体只验 type 在白名单，字段信任服务端）。 */
export function parseInteractionFrame(raw: unknown): InteractionFrameMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.wireSessionId !== 'string' || value.wireSessionId === '') return undefined;
  if (typeof value.seq !== 'number' || !Number.isFinite(value.seq) || value.seq < 0) return undefined;
  if (!isObserverFrameShape(value.frame)) return undefined;
  return {
    wireSessionId: value.wireSessionId,
    ...(typeof value.sessionId === 'string' && value.sessionId !== '' ? { sessionId: value.sessionId } : {}),
    seq: value.seq,
    frame: value.frame,
  };
}

/** 管理 WS 一帧里与跟随有关的两种：会话归属 / 旁观帧（其它交给别的订阅者）。 */
export type LiveFrame = { kind: 'live'; state: InteractionLiveState } | { kind: 'frame'; data: InteractionFrameMessage } | { kind: 'other' };

export function classifyLiveFrame(raw: unknown): LiveFrame {
  let frame: unknown = raw;
  if (typeof raw === 'string') {
    try {
      frame = JSON.parse(raw);
    } catch {
      return { kind: 'other' };
    }
  }
  if (typeof frame !== 'object' || frame === null) return { kind: 'other' };
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type === WS_MSG_INTERACTION_STATE) return { kind: 'live', state: parseLiveState(data) };
  if (type === WS_MSG_INTERACTION_FRAME) {
    const parsed = parseInteractionFrame(data);
    return parsed !== undefined ? { kind: 'frame', data: parsed } : { kind: 'other' };
  }
  return { kind: 'other' };
}

export type ResyncPlan = 'none' | 'incremental' | 'snapshot';

export interface ResyncInput {
  /** 服务端此刻的会话归属（GET /interaction/live 或 interaction.state 推送）。 */
  live: InteractionLiveState;
  /** 本地跟随态（null = 没在跟随）。 */
  local: FollowedLive | null;
  /** 本窗口自己持有会话（status ≠ idle / 有交互 WS）：持有者不跟随。 */
  holding: boolean;
  /** 增量补帧的最大落后量（测试注入；缺省 FOLLOW_INCREMENTAL_MAX_GAP）。 */
  maxGap?: number;
}

/**
 * resync 判定：
 * - 本窗口持有 / 没有会话在进行 / 老服务端不带 wireSessionId → none（结束跟随由调用方按 active 处理）；
 * - 没在跟随、跟的不是这一个、上次快照没落地 → snapshot；
 * - 同一会话：服务端没给 seq 或没落后 → none；落后在一页内 → incremental；落后更多 → snapshot。
 */
export function resyncPlan({ live, local, holding, maxGap = FOLLOW_INCREMENTAL_MAX_GAP }: ResyncInput): ResyncPlan {
  if (holding || !live.active || live.wireSessionId === undefined) return 'none';
  if (local === null || local.wireSessionId !== live.wireSessionId || !local.synced) return 'snapshot';
  if (live.seq === undefined || live.seq <= local.seq) return 'none';
  return live.seq - local.seq > maxGap ? 'snapshot' : 'incremental';
}

/** 推送帧是否该应用：只吃比本地新的（重复 / 乱序旧帧丢弃）。 */
export function shouldApply(seq: number, localSeq: number): boolean {
  return seq > localSeq;
}

/** 台账行 → 白名单帧（只认 down 方向、type 在白名单、JSON 正常的行；其余 undefined）。 */
export function frameFromWireRecord(record: Pick<WireEventRecord, 'direction' | 'eventType' | 'eventJson'>): InteractionObserverFrame | undefined {
  if (record.direction !== 'down' || !(OBSERVER_FRAME_TYPES as readonly string[]).includes(record.eventType)) return undefined;
  try {
    const payload = JSON.parse(record.eventJson) as unknown;
    return isObserverFrameShape(payload) && payload.type === record.eventType ? payload : undefined;
  } catch {
    return undefined;
  }
}

/** 一批台账行的最大 ordinal（空批次回 fallback）。 */
export function maxOrdinal(records: readonly Pick<WireEventRecord, 'ordinal'>[], fallback: number): number {
  let max = fallback;
  for (const record of records) if (record.ordinal > max) max = record.ordinal;
  return max;
}

/** 快照重放的起点（sinceOrdinal 语义：取 ordinal > 起点的行；0 = 从头）。 */
export function replayWindowStart(liveSeq: number | undefined, window: number = FOLLOW_REPLAY_ORDINALS): number {
  if (liveSeq === undefined) return 0;
  return Math.max(0, liveSeq - window);
}

/**
 * 服务端宣告的会话是不是本窗口自己刚结束的那个（core 会话号相同、且没在跟随别人）：
 * 自己断开后服务端要过一拍才把归属收掉，这一拍里别把自己的会话当别人的去跟。
 */
export function isOwnSession(live: InteractionLiveState, ownSessionId: string | undefined, local: FollowedSession | null): boolean {
  return local === null && live.sessionId !== undefined && ownSessionId !== undefined && live.sessionId === ownSessionId;
}
