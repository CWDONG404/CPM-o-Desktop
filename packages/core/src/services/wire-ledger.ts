/**
 * wire-events 台账 service（借鉴 Go 版服务端 ModelProtocolHistory + duplexTrace）。
 *
 * 职责：
 * - sanitizeWireEvent()：把 audio/pcm/pcm16/jpeg/*_b64/*_base64 等 base64 媒体字段（含 v4 init 音频引用
 *   `{source:'base64', data}` 的 data）替换为 {__media, kind, bytes, preview48} 摘要并累计字节量 —— 台账绝不落原始媒体；
 * - WireLedgerService：落 wire_events 表（(session_id, generation, ordinal) 索引），
 *   generation 每次模型 WS 重连 +1（beginGeneration），ordinal 会话内单调递增；
 *   媒体帧（audio.chunk/audio.out/video.frame）按秒分桶聚合成一条 media.summary
 *   （学 timelineLayout.ts 的分桶思想），避免 1 行/帧刷爆表；
 *   环形保留：**对话**数超过可配上限即删最旧对话的全部行——一段对话的浏览器侧 interaction-* 与
 *   模型侧 sess_* 台账合计一个名额（归属见 wire-conversations.ts），「保留」豁免两种 id 都认；
 * - createWireLedgerGateway：admin-server 网关（与 createMetricsGateway 同一模式）。
 *
 * 性能纪律：record() 同步 prepared INSERT、永不抛错 —— 台账是旁路，
 * DB 不可用只丢本条，绝不反噬小脑音频时钟（同 MetricsCenter.record 的教训）。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import type {
  WireDirection,
  WireEventFilter,
  WireEventRecord,
  WireLedgerGateway,
  WireMediaSummary,
  WireRecordInput,
  WireSanitizeResult,
  WireSanitizeRules,
  WireSanitizeStats,
  WireSessionStats,
  WireSessionSummary,
} from '@cpmo/protocol';
import {
  WIRE_EVENTS_DEFAULT_LIMIT,
  WIRE_EVENT_TYPE_MEDIA_SUMMARY,
  WIRE_INTERACTION_SESSION_PREFIX,
  WIRE_LEDGER_DEFAULT_MAX_SESSIONS,
  WIRE_LEDGER_MEDIA_BUCKET_MS,
  WIRE_MEDIA_FLUSH_INTERVAL_MS,
  WIRE_MEDIA_FRAME_EVENT_TYPES,
  WIRE_MEDIA_PREVIEW_CHARS,
  WIRE_SESSIONS_DEFAULT_LIMIT,
} from '../constants';
import { ConfigurablePlugin, defineConfigSpec } from './configurable';
import {
  deleteWireConversation,
  findLinkedWireSession,
  linkWireConversation,
  listWireConversations,
  registerWireSession,
} from './wire-conversations';

declare module 'cordis' {
  interface Context {
    wireLedger: WireLedgerService;
  }
}

// ─────────────────────────────────────────────────────────────
// sanitize：base64 媒体字段 → 摘要占位
// ─────────────────────────────────────────────────────────────

/** 内置媒体键（精确匹配）：交互端帧（pcm/pcm16/jpeg）+ O5 wire（audio/payload_b64）。 */
const DEFAULT_MEDIA_KEYS: readonly string[] = ['audio', 'pcm', 'pcm16', 'jpeg', 'payload_b64'];
/** 内置媒体键后缀（_base64：semantic-v4 的 input.audio_base64 与 fc=false 垫片 voice.ref_audio_base64 / tts_ref_audio_base64）。 */
const DEFAULT_MEDIA_KEY_SUFFIXES: readonly string[] = ['_b64', '_base64'];
/** video_frames 数组：逐帧摘要化（对齐 duplexTrace 的专门分支）。 */
const VIDEO_FRAMES_PATH_SUFFIX = 'video_frames';

/** base64 解码后字节数估算（减 padding）。 */
export function estimateBase64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function mediaKindOf(key: string): WireMediaSummary['kind'] {
  if (key === 'audio' || key === 'pcm' || key === 'pcm16' || key.endsWith('audio_base64')) return 'audio';
  if (key === 'jpeg') return 'image/jpeg';
  return 'base64';
}

interface SanitizeContext {
  keys: ReadonlySet<string>;
  suffixes: readonly string[];
  previewChars: number;
  stats: WireSanitizeStats;
}

function isMediaKey(key: string, sctx: SanitizeContext): boolean {
  return sctx.keys.has(key) || sctx.suffixes.some((suffix) => key.endsWith(suffix));
}

function summarizeBase64(
  key: string,
  value: string,
  sctx: SanitizeContext,
  path: string,
  kindOverride?: WireMediaSummary['kind'],
): WireMediaSummary {
  const kind = kindOverride ?? mediaKindOf(key);
  const bytes = estimateBase64Bytes(value);
  sctx.stats.mediaBytes += bytes;
  sctx.stats.base64Fields.push(path);
  if (kind === 'audio') sctx.stats.audioBytes += bytes;
  if (kind === 'image/jpeg') sctx.stats.videoBytes += bytes;
  return { __media: true, kind, bytes, preview48: value.slice(0, sctx.previewChars) };
}

function sanitizeValue(value: unknown, sctx: SanitizeContext, path: string): unknown {
  if (Array.isArray(value)) {
    if (path.endsWith(VIDEO_FRAMES_PATH_SUFFIX)) {
      const frames: WireMediaSummary[] = [];
      for (const [index, frame] of value.entries()) {
        if (typeof frame !== 'string' || frame.length === 0) continue;
        const bytes = estimateBase64Bytes(frame);
        sctx.stats.mediaBytes += bytes;
        sctx.stats.videoBytes += bytes;
        sctx.stats.videoFrameCount += 1;
        frames.push({ __media: true, kind: 'image/jpeg', index, bytes, preview48: frame.slice(0, sctx.previewChars) });
      }
      sctx.stats.base64Fields.push(path);
      return frames;
    }
    return value.map((item, index) => sanitizeValue(item, sctx, `${path}[${index}]`));
  }
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    const childPath = path === '' ? key : `${path}.${key}`;
    if (record.type === 'client.location.result' && (key === 'latitude' || key === 'longitude')) {
      out[key] = '[redacted]';
    } else if (record.source === 'base64' && key === 'data' && typeof child === 'string' && child.length > 0) {
      // semantic-v4 init 音频引用 {source:'base64', format:'wav', data}（system audio 段 / tts_prompt_audio，各 ~260KB）
      out[key] = summarizeBase64(key, child, sctx, childPath, record.format === 'wav' ? 'audio' : 'base64');
    } else if (record.type === 'image.input' && key === 'data' && typeof child === 'string' && child.length > 0) {
      out[key] = summarizeBase64(
        key,
        child,
        sctx,
        childPath,
        record.mimeType === 'image/jpeg' ? 'image/jpeg' : 'base64',
      );
    } else if (typeof child === 'string' && child.length > 0 && isMediaKey(key, sctx)) {
      out[key] = summarizeBase64(key, child, sctx, childPath);
    } else {
      out[key] = sanitizeValue(child, sctx, childPath);
    }
  }
  return out;
}

/**
 * 摘要化一条 wire 事件：媒体 base64 → {__media, kind, bytes, preview48}，
 * 返回摘要化对象与媒体字节统计。原对象不被修改。
 */
export function sanitizeWireEvent(payload: unknown, rules: WireSanitizeRules = {}): WireSanitizeResult {
  const sctx: SanitizeContext = {
    keys: new Set(rules.mediaKeys ?? DEFAULT_MEDIA_KEYS),
    suffixes: rules.mediaKeySuffixes ?? DEFAULT_MEDIA_KEY_SUFFIXES,
    previewChars: rules.previewChars ?? WIRE_MEDIA_PREVIEW_CHARS,
    stats: { mediaBytes: 0, audioBytes: 0, videoBytes: 0, videoFrameCount: 0, base64Fields: [] },
  };
  return { sanitized: sanitizeValue(payload, sctx, ''), stats: sctx.stats };
}

// ─────────────────────────────────────────────────────────────
// 配置面
// ─────────────────────────────────────────────────────────────

export const wireLedgerConfigSpec = defineConfigSpec({
  namespace: 'wire-ledger',
  label: 'wire 台账',
  description: '前台模型 wire 事件的有序台账（媒体已摘要化，绝不落原始音视频）。',
  schema: z.object({
    enabled: z.boolean(),
    maxSessions: z.number().int().min(1),
  }),
  defaults: {
    enabled: true,
    maxSessions: WIRE_LEDGER_DEFAULT_MAX_SESSIONS,
  },
  uiHints: {
    enabled: { label: '台账开关', help: '关闭后不再落账（已有台账保留可查）。', tier: 'common' },
    maxSessions: {
      label: '保留对话数',
      help:
        '环形保留：超过即删最旧对话的全部台账行。一段对话的浏览器侧与模型侧台账合计算一个名额；' +
        '在会话页「保留」的对话不占名额、也不会被删。',
      tier: 'common',
    },
  },
});

// ─────────────────────────────────────────────────────────────
// service
// ─────────────────────────────────────────────────────────────

interface WireEventRow {
  id: number;
  session_id: string;
  generation: number;
  ordinal: number;
  direction: string;
  event_type: string;
  event_json: string;
  unit_index: number | null;
  committed: number | null;
  size_bytes: number;
  created_at: number;
}

/** 每会话在内存中的账本游标。 */
interface SessionCursor {
  generation: number;
  nextOrdinal: number;
}

/** 媒体聚合桶（按 (direction, eventType, 秒) 一桶）。 */
interface MediaBucket {
  sessionId: string;
  direction: WireDirection;
  /** 帧的原始事件类型（audio.chunk / audio.out / video.frame）。 */
  source: string;
  bucketStart: number;
  count: number;
  /** 桶内媒体字节（base64 解码后估算）累计。 */
  mediaBytes: number;
  /** 桶内原始事件序列化字节累计（写入 size_bytes）。 */
  sizeBytes: number;
  firstTs: number;
  lastTs: number;
  /** 桶内 PCM16 样本平方和/样本数（媒体摘要 rmsDb 用；非 s16 帧不计）。 */
  rmsSumSquares: number;
  rmsSampleCount: number;
}

/** 从媒体帧 payload 提取 base64 PCM16（audio.chunk 的 pcm16 / audio.out 的 pcm），
 * 累计平方和与样本数（RMS 观测——防盲调）。提取失败按无样本处理，绝不抛错。 */
function accumulatePcm16Rms(payload: unknown): { sumSquares: number; sampleCount: number } {
  try {
    if (payload === null || typeof payload !== 'object') return { sumSquares: 0, sampleCount: 0 };
    const root = payload as Record<string, unknown>;
    const encoded = typeof root.pcm16 === 'string' ? root.pcm16 : typeof root.pcm === 'string' ? root.pcm : undefined;
    if (encoded === undefined || encoded === '') return { sumSquares: 0, sampleCount: 0 };
    const raw = Buffer.from(encoded, 'base64');
    let sum = 0;
    const count = Math.floor(raw.length / 2);
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const sample = raw.readInt16LE(i) / 32768;
      sum += sample * sample;
    }
    return { sumSquares: sum, sampleCount: count };
  } catch {
    return { sumSquares: 0, sampleCount: 0 };
  }
}

/** 平方和 → dBFS（全零/无样本 → -120 下限，与 o5-adapter pcm.ts 口径一致）。 */
function rmsDbOf(sumSquares: number, sampleCount: number): number {
  if (sampleCount <= 0) return -120;
  const rms = Math.sqrt(sumSquares / sampleCount);
  if (rms <= 0) return -120;
  return Math.max(-120, Math.round(20 * Math.log10(rms) * 10) / 10);
}

export class WireLedgerService extends ConfigurablePlugin<typeof wireLedgerConfigSpec.schema> {
  private readonly insertStmt;
  private readonly cursors = new Map<string, SessionCursor>();
  private readonly mediaBuckets = new Map<string, MediaBucket>();
  /** 已归并到 core 会话 id 的浏览器侧台账会话（每段对话只归并一次）。 */
  private readonly linkedSessions = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(ctx: Context) {
    super(ctx, wireLedgerConfigSpec);
    this.insertStmt = ctx.sqlite.db.prepare(
      `INSERT INTO wire_events
       (session_id, generation, ordinal, direction, event_type, event_json, unit_index, committed, size_bytes, created_at)
       VALUES (@sessionId, @generation, @ordinal, @direction, @eventType, @eventJson, @unitIndex, @committed, @sizeBytes, @createdAt)`,
    );
    // 陈旧桶巡检：跨过分界的桶即使无新帧也落账（连接结束后最后一秒不丢）
    this.flushTimer = setInterval(() => this.flushStaleBuckets(), WIRE_MEDIA_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
    ctx.on('dispose', () => this.stop());
  }

  // ─── 写入 ────────────────────────────────────────────────

  /**
   * 模型 WS 重连时调用：该会话 generation +1（首次调用从库内最大值续起）。
   * 返回新 generation。
   */
  beginGeneration(sessionId: string): number {
    const cursor = this.cursor(sessionId);
    cursor.generation += 1;
    return cursor.generation;
  }

  /**
   * 落账一条 wire 事件（同步、永不抛错——台账是旁路，绝不反噬音频时钟）。
   * 媒体帧事件按秒聚合，返回 undefined（聚合行在冲刷时写入）；
   * 其余事件先冲刷本会话待落的媒体桶（保 ordinal 与时间序一致）再写入。
   */
  record(input: WireRecordInput): WireEventRecord | undefined {
    try {
      if (!this.config.enabled) return undefined;
      const ts = input.ts ?? Date.now();
      const eventType = input.eventType ?? deriveEventType(input.payload);
      if (WIRE_MEDIA_FRAME_EVENT_TYPES.includes(eventType)) {
        this.aggregateMediaFrame(input, eventType, ts);
        return undefined;
      }
      this.flushMedia(input.sessionId);
      const { sanitized } = sanitizeWireEvent(input.payload);
      const sizeBytes = safeByteLength(input.payload);
      const record = this.insertRow({
        sessionId: input.sessionId,
        direction: input.direction,
        eventType,
        eventJson: JSON.stringify(sanitized),
        unitIndex: input.unitIndex ?? deriveUnitIndex(input.payload),
        committed: input.committed ?? eventType === 'response.unit.committed',
        sizeBytes,
        createdAt: ts,
      });
      if (eventType === 'session.state') this.linkConversation(input.sessionId, input.payload, record);
      return record;
    } catch {
      return undefined; // DB 不可用/形状异常：丢本条，不抛错
    }
  }

  /**
   * 浏览器侧台账会话的 session.state 帧带了 core 会话 id：归并到它名下（同一段对话只占一个保留名额）。
   * 每段对话只写一次；失败吞掉（只影响保留口径）。
   */
  private linkConversation(sessionId: string, payload: unknown, record: WireEventRecord): void {
    if (this.linkedSessions.has(sessionId)) return;
    const coreSessionId = (payload as { sessionId?: unknown } | null)?.sessionId;
    if (typeof coreSessionId !== 'string' || coreSessionId === '' || coreSessionId === sessionId) return;
    try {
      linkWireConversation(this.ctx.sqlite.db, sessionId, coreSessionId, record.id ?? 0, record.createdAt);
      this.linkedSessions.add(sessionId);
    } catch {
      // 旁路纪律
    }
  }

  /** 冲刷媒体聚合桶（sessionId 缺省冲刷全部）。 */
  flushMedia(sessionId?: string): void {
    for (const [key, bucket] of [...this.mediaBuckets]) {
      if (sessionId !== undefined && bucket.sessionId !== sessionId) continue;
      this.mediaBuckets.delete(key);
      this.insertMediaSummary(bucket);
    }
  }

  /**
   * 会话被删除（DELETE /sessions/:id，行已由交互桥在事务里删掉）后忘掉这些台账会话的内存状态：游标、归并标记、
   * 未冲刷的媒体桶直接丢弃（不落账）——否则陈旧桶巡检会把它们写回 wire_events，让已删的会话「复活」。
   */
  forgetSessions(wireSessionIds: readonly string[]): void {
    const ids = new Set(wireSessionIds);
    for (const id of ids) {
      this.cursors.delete(id);
      this.linkedSessions.delete(id);
    }
    for (const [key, bucket] of [...this.mediaBuckets]) {
      if (ids.has(bucket.sessionId)) this.mediaBuckets.delete(key);
    }
  }

  // ─── 查询 ────────────────────────────────────────────────

  listSessions(limit: number = WIRE_SESSIONS_DEFAULT_LIMIT, surface?: 'coding'): WireSessionSummary[] {
    // 发起界面：coding 前台的 session.state 帧带 "surface":"coding"（交互桥写入；老台账 / 原管理界面没有）
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT session_id,
                MAX(CASE WHEN event_type = 'session.state' AND event_json LIKE '%"surface":"coding"%' THEN 1 ELSE 0 END) AS coding,
                MAX(generation) AS generations,
                COUNT(*) AS event_count,
                SUM(CASE WHEN direction = 'up' THEN 1 ELSE 0 END) AS up_count,
                SUM(CASE WHEN direction = 'down' THEN 1 ELSE 0 END) AS down_count,
                SUM(size_bytes) AS total_bytes,
                MIN(created_at) AS first_at,
                MAX(created_at) AS last_at
         FROM wire_events GROUP BY session_id ${surface === 'coding' ? 'HAVING coding = 1' : ''} ORDER BY last_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      session_id: string;
      coding: number;
      generations: number;
      event_count: number;
      up_count: number;
      down_count: number;
      total_bytes: number;
      first_at: number;
      last_at: number;
    }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      generations: row.generations,
      eventCount: row.event_count,
      upCount: row.up_count,
      downCount: row.down_count,
      totalBytes: row.total_bytes,
      firstAt: row.first_at,
      lastAt: row.last_at,
      ...(row.coding === 1 ? { surface: 'coding' as const } : {}),
    }));
  }

  /**
   * 按 core 会话 id 反查交互台账会话：先查对话归属（wire_conversations），
   * 查不到再回落扫 session.state 帧（LIKE 匹配 JSON 片段，命中即止）。
   */
  findSessionByCoreId(coreSessionId: string): WireSessionSummary | undefined {
    let wireSessionId: string | undefined;
    try {
      wireSessionId = findLinkedWireSession(this.ctx.sqlite.db, coreSessionId);
    } catch {
      wireSessionId = undefined;
    }
    if (wireSessionId === undefined) {
      const hit = this.ctx.sqlite.db
        .prepare(
          `SELECT session_id FROM wire_events
           WHERE event_type = 'session.state' AND event_json LIKE ? ORDER BY id DESC LIMIT 1`,
        )
        .get(`%"sessionId":${JSON.stringify(coreSessionId)}%`) as { session_id: string } | undefined;
      wireSessionId = hit?.session_id;
    }
    if (wireSessionId === undefined) return undefined;
    return this.summaryOf(wireSessionId);
  }

  private summaryOf(sessionId: string): WireSessionSummary | undefined {
    const row = this.ctx.sqlite.db
      .prepare(
        `SELECT MAX(generation) AS generations, COUNT(*) AS event_count,
                SUM(CASE WHEN direction = 'up' THEN 1 ELSE 0 END) AS up_count,
                SUM(CASE WHEN direction = 'down' THEN 1 ELSE 0 END) AS down_count,
                SUM(size_bytes) AS total_bytes, MIN(created_at) AS first_at, MAX(created_at) AS last_at
         FROM wire_events WHERE session_id = ?`,
      )
      .get(sessionId) as { generations: number | null; event_count: number; up_count: number; down_count: number; total_bytes: number; first_at: number; last_at: number };
    if (row.event_count === 0) return undefined;
    return { sessionId, generations: row.generations ?? 0, eventCount: row.event_count, upCount: row.up_count, downCount: row.down_count, totalBytes: row.total_bytes, firstAt: row.first_at, lastAt: row.last_at };
  }

  listEvents(filter: WireEventFilter): WireEventRecord[] {
    const conditions = ['session_id = ?'];
    const params: unknown[] = [filter.sessionId];
    if (filter.generation !== undefined) {
      conditions.push('generation = ?');
      params.push(filter.generation);
    }
    if (filter.direction !== undefined) {
      conditions.push('direction = ?');
      params.push(filter.direction);
    }
    if (filter.eventType !== undefined) {
      conditions.push('event_type = ?');
      params.push(filter.eventType);
    }
    if (filter.sinceOrdinal !== undefined) {
      conditions.push('ordinal > ?');
      params.push(filter.sinceOrdinal);
    }
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT * FROM wire_events WHERE ${conditions.join(' AND ')}
         ORDER BY generation ASC, ordinal ASC LIMIT ?`,
      )
      .all(...params, filter.limit ?? WIRE_EVENTS_DEFAULT_LIMIT) as WireEventRow[];
    return rows.map((row) => rowToRecord(row));
  }

  stats(sessionId: string): WireSessionStats {
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT direction, event_type, generation, COUNT(*) AS n, SUM(size_bytes) AS bytes,
                MIN(created_at) AS first_at, MAX(created_at) AS last_at
         FROM wire_events WHERE session_id = ? GROUP BY direction, event_type, generation`,
      )
      .all(sessionId) as Array<{
      direction: string;
      event_type: string;
      generation: number;
      n: number;
      bytes: number;
      first_at: number;
      last_at: number;
    }>;
    const stats: WireSessionStats = {
      sessionId,
      eventCount: 0,
      upCount: 0,
      downCount: 0,
      totalBytes: 0,
      byEventType: {},
      byGeneration: [],
      firstAt: 0,
      lastAt: 0,
    };
    const generations = new Map<number, number>();
    for (const row of rows) {
      stats.eventCount += row.n;
      stats.totalBytes += row.bytes;
      if (row.direction === 'up') stats.upCount += row.n;
      else stats.downCount += row.n;
      stats.byEventType[row.event_type] = (stats.byEventType[row.event_type] ?? 0) + row.n;
      generations.set(row.generation, (generations.get(row.generation) ?? 0) + row.n);
      stats.firstAt = stats.firstAt === 0 ? row.first_at : Math.min(stats.firstAt, row.first_at);
      stats.lastAt = Math.max(stats.lastAt, row.last_at);
    }
    stats.byGeneration = [...generations.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([generation, eventCount]) => ({ generation, eventCount }));
    return stats;
  }

  stop(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    try {
      this.flushMedia();
    } catch {
      // DB 可能已随壳子关闭：在途桶丢弃即可
    }
  }

  // ─── 内部 ────────────────────────────────────────────────

  private cursor(sessionId: string): SessionCursor {
    let cursor = this.cursors.get(sessionId);
    if (!cursor) {
      // 进程重启后从库内续起（append-only：绝不与旧行冲突）
      const row = this.ctx.sqlite.db
        .prepare('SELECT MAX(generation) AS generation, MAX(ordinal) AS ordinal FROM wire_events WHERE session_id = ?')
        .get(sessionId) as { generation: number | null; ordinal: number | null };
      cursor = { generation: row.generation ?? 1, nextOrdinal: (row.ordinal ?? 0) + 1 };
      this.cursors.set(sessionId, cursor);
    }
    return cursor;
  }

  private insertRow(row: {
    sessionId: string;
    direction: WireDirection;
    eventType: string;
    eventJson: string;
    unitIndex: number | undefined;
    committed: boolean;
    sizeBytes: number;
    createdAt: number;
  }): WireEventRecord {
    const isNewSession = !this.cursors.has(row.sessionId);
    const cursor = this.cursor(row.sessionId);
    const record: WireEventRecord = {
      sessionId: row.sessionId,
      generation: cursor.generation,
      ordinal: cursor.nextOrdinal,
      direction: row.direction,
      eventType: row.eventType,
      eventJson: row.eventJson,
      ...(row.unitIndex !== undefined ? { unitIndex: row.unitIndex } : {}),
      ...(row.committed ? { committed: true } : {}),
      sizeBytes: row.sizeBytes,
      createdAt: row.createdAt,
    };
    const info = this.insertStmt.run({
      sessionId: record.sessionId,
      generation: record.generation,
      ordinal: record.ordinal,
      direction: record.direction,
      eventType: record.eventType,
      eventJson: record.eventJson,
      unitIndex: record.unitIndex ?? null,
      committed: record.committed === true ? 1 : null,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
    });
    record.id = Number(info.lastInsertRowid);
    cursor.nextOrdinal += 1;
    if (isNewSession) {
      // 对话归属登记（首次落账；已登记的老会话 INSERT OR IGNORE 不动）→ 环形保留按对话计数
      registerWireSession(this.ctx.sqlite.db, record.sessionId, record.id, record.createdAt);
      this.enforceSessionRetention();
    }
    return record;
  }

  /** 媒体帧 → 秒桶聚合（同桶累计；跨桶先冲刷旧桶）。 */
  private aggregateMediaFrame(input: WireRecordInput, eventType: string, ts: number): void {
    const bucketStart = Math.floor(ts / WIRE_LEDGER_MEDIA_BUCKET_MS) * WIRE_LEDGER_MEDIA_BUCKET_MS;
    const key = `${input.sessionId}|${input.direction}|${eventType}`;
    const existing = this.mediaBuckets.get(key);
    if (existing !== undefined && existing.bucketStart !== bucketStart) {
      this.mediaBuckets.delete(key);
      this.insertMediaSummary(existing);
    }
    const { stats } = sanitizeWireEvent(input.payload);
    const sizeBytes = safeByteLength(input.payload);
    const rms = accumulatePcm16Rms(input.payload);
    const bucket = this.mediaBuckets.get(key);
    if (bucket === undefined) {
      this.mediaBuckets.set(key, {
        sessionId: input.sessionId,
        direction: input.direction,
        source: eventType,
        bucketStart,
        count: 1,
        mediaBytes: stats.mediaBytes,
        sizeBytes,
        firstTs: ts,
        lastTs: ts,
        rmsSumSquares: rms.sumSquares,
        rmsSampleCount: rms.sampleCount,
      });
    } else {
      bucket.count += 1;
      bucket.mediaBytes += stats.mediaBytes;
      bucket.sizeBytes += sizeBytes;
      bucket.lastTs = Math.max(bucket.lastTs, ts);
      bucket.rmsSumSquares += rms.sumSquares;
      bucket.rmsSampleCount += rms.sampleCount;
    }
  }

  private insertMediaSummary(bucket: MediaBucket): void {
    this.insertRow({
      sessionId: bucket.sessionId,
      direction: bucket.direction,
      eventType: WIRE_EVENT_TYPE_MEDIA_SUMMARY,
      eventJson: JSON.stringify({
        __mediaSummary: true,
        source: bucket.source,
        count: bucket.count,
        mediaBytes: bucket.mediaBytes,
        bucketMs: WIRE_LEDGER_MEDIA_BUCKET_MS,
        firstTs: bucket.firstTs,
        lastTs: bucket.lastTs,
        // 上行/下行音频桶的 RMS（dBFS）——全零 -120 一眼可见；非 s16 帧桶无此字段
        ...(bucket.rmsSampleCount > 0 ? { rmsDb: rmsDbOf(bucket.rmsSumSquares, bucket.rmsSampleCount) } : {}),
      }),
      unitIndex: undefined,
      committed: false,
      sizeBytes: bucket.sizeBytes,
      createdAt: bucket.lastTs,
    });
  }

  /** 跨过分界的桶落账（连接静默/关闭后最后一桶不悬空）。 */
  private flushStaleBuckets(now: number = Date.now()): void {
    const currentBucket = Math.floor(now / WIRE_LEDGER_MEDIA_BUCKET_MS) * WIRE_LEDGER_MEDIA_BUCKET_MS;
    for (const [key, bucket] of [...this.mediaBuckets]) {
      if (bucket.bucketStart >= currentBucket) continue;
      this.mediaBuckets.delete(key);
      try {
        this.insertMediaSummary(bucket);
      } catch {
        // 旁路纪律：落账失败丢本桶
      }
    }
  }

  /**
   * 环形保留：**对话**数超上限即删最旧对话（按对话内最早一行台账的 rowid 判老）。
   * 一段对话 = 浏览器侧 interaction-* + 模型侧 sess_* 台账（wire_conversations 归属），合计一个名额。
   * pinned 豁免（sessions.pinned=1，v13）：对话归属 id 或任一成员 id 被保留，整段对话既不被删、也不占清理名额
   * （名额只在未保留对话之间轮转，保留 N 段对话不会挤掉未保留对话的窗口）。
   * 建立中的对话：模型侧 sess_* 首帧早于浏览器侧收到带 sessionId 的 session.state（连上模型才下发），
   * 这段间隙里浏览器侧会话还没归并——最新一个未归并的浏览器侧会话先不占名额，免得一段对话被算两次、
   * 把一段旧对话多挤掉（同一时刻只有一个会话能占用模型通道，最多一个处于建立中）。
   * 只读小表（每段对话一两行），不扫 wire_events 全表。
   */
  private enforceSessionRetention(): void {
    const max = this.config.maxSessions;
    const pinned = this.pinnedSessionIds();
    const db = this.ctx.sqlite.db;
    const conversations = listWireConversations(db);
    const establishing = conversations
      .filter((conversation) => conversation.conversationId.startsWith(WIRE_INTERACTION_SESSION_PREFIX))
      .at(-1);
    const removable = conversations.filter(
      (conversation) =>
        conversation !== establishing &&
        !pinned.has(conversation.conversationId) &&
        !conversation.members.some((member) => pinned.has(member)),
    );
    if (removable.length <= max) return;
    for (const conversation of removable.slice(0, removable.length - max)) {
      deleteWireConversation(db, conversation);
      for (const member of conversation.members) {
        this.cursors.delete(member);
        this.linkedSessions.delete(member);
        for (const [key, bucket] of [...this.mediaBuckets]) {
          if (bucket.sessionId === member) this.mediaBuckets.delete(key);
        }
      }
    }
  }

  /** 保留会话 id 集（sessions 表 pinned=1；查询失败按空集处理——清理旁路不抛错）。 */
  private pinnedSessionIds(): Set<string> {
    try {
      const rows = this.ctx.sqlite.db.prepare('SELECT id FROM sessions WHERE pinned = 1').all() as Array<{ id: string }>;
      return new Set(rows.map((row) => row.id));
    } catch {
      return new Set();
    }
  }
}

function deriveEventType(payload: unknown): string {
  if (payload !== null && typeof payload === 'object') {
    const type = (payload as Record<string, unknown>).type;
    if (typeof type === 'string' && type !== '') return type;
  }
  return 'unknown';
}

function deriveUnitIndex(payload: unknown): number | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const root = payload as Record<string, unknown>;
  if (typeof root.unit_index === 'number') return root.unit_index;
  if (typeof root.unitIndex === 'number') return root.unitIndex;
  const input = root.input;
  if (input !== null && typeof input === 'object' && typeof (input as Record<string, unknown>).unit_index === 'number') {
    return (input as Record<string, unknown>).unit_index as number;
  }
  return undefined;
}

/** 原始事件序列化字节数（序列化失败按 0 计，不抛错）。 */
function safeByteLength(payload: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8');
  } catch {
    return 0;
  }
}

function rowToRecord(row: WireEventRow): WireEventRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    generation: row.generation,
    ordinal: row.ordinal,
    direction: row.direction as WireDirection,
    eventType: row.event_type,
    eventJson: row.event_json,
    ...(row.unit_index !== null ? { unitIndex: row.unit_index } : {}),
    ...(row.committed === 1 ? { committed: true } : {}),
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

/** admin-server wire 台账网关（与 createMetricsGateway 同一模式）。 */
export function createWireLedgerGateway(service: WireLedgerService): WireLedgerGateway {
  return {
    // 落下的行透传给 admin-server：ordinal 即帧序号（session bridge 据此给旁观广播编 seq）
    record: (input) => service.record(input),
    listSessions: (limit, surface) => service.listSessions(limit, surface),
    findSessionByCoreId: (coreSessionId) => service.findSessionByCoreId(coreSessionId),
    listEvents: (filter) => service.listEvents(filter),
    stats: (sessionIdValue) => service.stats(sessionIdValue),
  };
}
