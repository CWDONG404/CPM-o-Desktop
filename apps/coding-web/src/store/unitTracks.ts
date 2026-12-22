/**
 * unit 五轨数据的纯函数层（无 IO、无 store 依赖——喂假数据可单测）：
 *
 * 五轨 = MiniCPM-o 5.5 unit 的真实结构（user_video / user_audio / input_event / ai_spoken /
 * ai_non_spoken）。协议 unit.tick 只带 lane，本层负责把散落在同会话其他事件里的
 * 轨道事实就地推导并挂到 unit 上（不改协议）：
 * - videoSource：实时=store 本地采集源（camera/screen）；回灌=wire media.summary
 *   秒桶（video.frame 桶只知有帧不知来源 → 'unknown'）；
 * - rmsDb：实时=麦克风 VU 电平换算 dBFS；回灌=wire media.summary（audio.chunk 桶
 *   的 rmsDb，与 core wire-ledger rmsDbOf 同口径，全零 -120）；
 * - toolEvents：delegation.update 状态迁移推导——queued/running 首见=tool_started
 *   握手，done/failed/cancelled 首见=tool_result 回填落点，挂到事件后的第一拍。
 *
 * 单测：apps/admin-web/test/unit-tracks.test.ts
 */
import type {
  DelegationUpdateMessage,
  DelegationUpdateStatus,
  UnitTickMessage,
  VideoSource,
  WireEventRecord,
} from '@cpmo/protocol';

/** user_video 轨来源（'unknown'=回灌桶只知有帧不知 camera/screen）。 */
export type UnitVideoSource = VideoSource | 'unknown';

/** input_event 轨脉冲标记（hover 见工具名/request 摘要）。 */
export interface UnitToolEvent {
  /** tool_started=委派握手（后台开工）；tool_result=回填落点（结果进上下文）。 */
  kind: 'tool_started' | 'tool_result';
  delegationId: string;
  /** hover 文案（delegation.update 的 summary，即 request 摘要/进度文案）。 */
  label: string;
}

/** 工作台 unit（协议 unit.tick + 前端就地推导的五轨扩展字段，全部可选——缺就静息）。 */
export interface WorkspaceUnit extends UnitTickMessage {
  videoSource?: UnitVideoSource;
  /** 该秒上行音频响度（dBFS；-120=全零/静音）。 */
  rmsDb?: number;
  toolEvents?: UnitToolEvent[];
}

// ─── user_audio 三档 ─────────────────────────────────────────

export type AudioTier = 'voiced' | 'soft' | 'silent';
/** ≥ -35dBFS 视为有声（正常说话典型 -30~-15）。 */
export const AUDIO_TIER_VOICED_DB = -35;
/** -55~-35 弱声（气声/远场）；< -55 归静音。 */
export const AUDIO_TIER_SOFT_DB = -55;

export function audioTierOf(rmsDb: number | undefined): AudioTier | undefined {
  if (rmsDb === undefined) return undefined;
  if (rmsDb >= AUDIO_TIER_VOICED_DB) return 'voiced';
  if (rmsDb >= AUDIO_TIER_SOFT_DB) return 'soft';
  return 'silent';
}

/** VU 电平（0..1 线性 RMS）→ dBFS（与 wire-ledger rmsDbOf 同口径：下限 -120，保留 1 位）。 */
export function micLevelToRmsDb(level: number): number {
  if (level <= 0) return -120;
  return Math.max(-120, Math.round(20 * Math.log10(level) * 10) / 10);
}

// ─── input_event：delegation.update 状态迁移 → 脉冲标记 ──────

const TERMINAL_STATUSES: readonly DelegationUpdateStatus[] = ['done', 'failed', 'cancelled'];

/**
 * 从 delegation.update 状态迁移推导工具事件（无迁移 → undefined）：
 * - 此前未见（prevStatus=undefined）且 queued/running → tool_started 握手；
 * - 此前非终态、现入终态 → tool_result 回填落点。
 * 重复推送同状态/终态后再推 → 不再出标记（幂等）。
 */
export function deriveToolEvent(
  prevStatus: DelegationUpdateStatus | undefined,
  update: DelegationUpdateMessage,
): UnitToolEvent | undefined {
  const terminal = TERMINAL_STATUSES.includes(update.status);
  if (prevStatus === undefined && !terminal) {
    return { kind: 'tool_started', delegationId: update.delegationId, label: update.summary };
  }
  if (terminal && (prevStatus === undefined || !TERMINAL_STATUSES.includes(prevStatus))) {
    return { kind: 'tool_result', delegationId: update.delegationId, label: update.summary };
  }
  return undefined;
}

// ─── 回灌：wire media.summary 秒桶 → 轨道事实 ────────────────

/** wire media.summary 桶（core wire-ledger insertMediaSummary 的 eventJson 形状）。 */
export interface MediaBucketInfo {
  /** 帧的原始事件类型：audio.chunk / audio.out / video.frame。 */
  source: string;
  direction: 'up' | 'down';
  firstTs: number;
  lastTs: number;
  /** 分桶宽度（ms；core 侧 1000）。 */
  bucketMs: number;
  count: number;
  rmsDb?: number;
}

/** media.summary wire 行 → 桶列表（脏行跳过不炸）。 */
export function parseMediaBuckets(events: readonly WireEventRecord[]): MediaBucketInfo[] {
  const buckets: MediaBucketInfo[] = [];
  for (const record of events) {
    if (record.eventType !== 'media.summary') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(record.eventJson);
    } catch {
      continue;
    }
    if (payload === null || typeof payload !== 'object') continue;
    const raw = payload as Record<string, unknown>;
    if (raw.__mediaSummary !== true) continue;
    const { source, count, firstTs, lastTs, bucketMs, rmsDb } = raw;
    if (typeof source !== 'string' || typeof count !== 'number' || typeof firstTs !== 'number') continue;
    buckets.push({
      source,
      direction: record.direction,
      firstTs,
      lastTs: typeof lastTs === 'number' ? lastTs : firstTs,
      bucketMs: typeof bucketMs === 'number' && bucketMs > 0 ? bucketMs : 1_000,
      count,
      ...(typeof rmsDb === 'number' ? { rmsDb } : {}),
    });
  }
  return buckets;
}

/** 桶的起点（按桶宽对齐 firstTs 所在桶）。 */
const bucketStart = (ts: number, bucketMs: number): number => Math.floor(ts / bucketMs) * bucketMs;

/**
 * 桶索引：unit 时刻 → 同一秒的桶（同起点有多个桶时取先出现的那个）。按桶宽分组建表，
 * 查询 O(桶宽种类)——回放页全量几千拍 × 几千桶时不再逐拍线性扫描。
 */
function bucketIndex(buckets: readonly MediaBucketInfo[]): (unitTs: number) => MediaBucketInfo | undefined {
  const byWidth = new Map<number, Map<number, MediaBucketInfo>>();
  for (const bucket of buckets) {
    const table = byWidth.get(bucket.bucketMs) ?? new Map<number, MediaBucketInfo>();
    const start = bucketStart(bucket.firstTs, bucket.bucketMs);
    if (!table.has(start)) table.set(start, bucket);
    byWidth.set(bucket.bucketMs, table);
  }
  return (unitTs) => {
    let hit: MediaBucketInfo | undefined;
    for (const [width, table] of byWidth) {
      const found = table.get(bucketStart(unitTs, width));
      // 多种桶宽同时命中时取数组里先出现的（与原先 find 的语义一致）
      if (found !== undefined && (hit === undefined || buckets.indexOf(found) < buckets.indexOf(hit))) hit = found;
    }
    return hit;
  };
}

/**
 * 回灌五轨重建：把 wire media.summary 桶（上行音频 rmsDb / 上行视频有帧）与
 * delegation.update 事件（工具握手/回填落点）挂回 unit 序列。
 * - 音频/视频按秒桶对齐（unit.ts 落在桶宽窗口内即命中）；
 * - 工具事件挂到事件时刻之后的第一拍（没有后拍则挂最后一拍——落点不丢）。
 */
export function attachTrackData(
  units: readonly UnitTickMessage[],
  buckets: readonly MediaBucketInfo[],
  delegationEvents: readonly DelegationUpdateMessage[],
): WorkspaceUnit[] {
  const audioUp = bucketIndex(buckets.filter((bucket) => bucket.direction === 'up' && bucket.source === 'audio.chunk'));
  const videoUp = bucketIndex(buckets.filter((bucket) => bucket.direction === 'up' && bucket.source === 'video.frame' && bucket.count > 0));
  const result: WorkspaceUnit[] = units.map((unit) => {
    const audio = audioUp(unit.ts);
    const video = videoUp(unit.ts);
    return {
      ...unit,
      ...(audio?.rmsDb !== undefined ? { rmsDb: audio.rmsDb } : {}),
      ...(video !== undefined ? { videoSource: 'unknown' as const } : {}),
    };
  });
  if (result.length === 0) return result;
  // 工具事件：按时间序推导状态迁移，挂到事件后的第一拍
  const statusById = new Map<string, DelegationUpdateStatus>();
  const ordered = [...delegationEvents].sort((a, b) => a.ts - b.ts);
  for (const update of ordered) {
    const event = deriveToolEvent(statusById.get(update.delegationId), update);
    statusById.set(update.delegationId, update.status);
    if (event === undefined) continue;
    const host = result.find((unit) => unit.ts >= update.ts) ?? result[result.length - 1];
    if (host === undefined) continue;
    host.toolEvents = [...(host.toolEvents ?? []), event];
  }
  return result;
}
