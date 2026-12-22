/**
 * session-transcript 插件 —— 会话转写落库（session_transcript，v25；任务过程全持久化的会话侧）。
 *
 * 接入点：interaction-bridge 的下行发射口（CoreInteractionDuplex.emit：发往浏览器的交互帧的唯一出口，
 * session bridge 同一批帧落 wire）把每一帧交给 observe(sessionId, frame)；会话收尾时 endSession 收束残段。
 * 会话 id 用 core 会话 id（sess_*，即 /sessions/:id 与回放页用的那个；浏览器侧 interaction-* 台账是同一段对话）。
 * 语音识别帧（transcript.delta user/asr）不带说话时刻：按会话 + 识别文本找回对应的录音段（recording 插件回填识别结果时
 * 已把文本写进 utterances，且先写库后发帧），把录音段起点作为 startedAt 交给聚合器——用户行排在它真正说出口的位置。
 * 聚合规则见 aggregator.ts；本文件只管会话 → 聚合器的映射、seq 与写库（同步小 INSERT，一回合一行，永不抛错——
 * 旁路纪律，绝不反噬下行链路与音频时钟）。
 */
import type Database from 'better-sqlite3';
import { Context } from 'cordis';
import {
  SESSION_REPLAY_DEFAULT_LIMIT,
  SESSION_REPLAY_MAX_LIMIT,
  type SessionTranscriptItem,
  type SessionTranscriptRole,
  type SessionTranscriptSource,
} from '@cpmo/protocol';
import { TRANSCRIPT_FRAME_TYPES, TranscriptAggregator, type TranscriptFrame, type TranscriptRowDraft } from './aggregator';
// 类型侧引入以激活 Context 模块增强（ctx.turnTrace 可选：回合 id；ctx.sessionRotation 可选：写行时的代次）
import type {} from '../turn-trace';
import type {} from '../session-rotation';

export { TranscriptAggregator, type TranscriptFrame, type TranscriptRowDraft } from './aggregator';

declare module 'cordis' {
  interface Context {
    sessionTranscript: SessionTranscriptCenter;
  }
}

interface TranscriptRow {
  id: number;
  seq: number;
  ts: number;
  role: string;
  source: string;
  text: string;
  unit_index: number | null;
  turn_id: string | null;
  meta_json: string | null;
}

function parseMeta(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 读会话转写（行 id > after 升序；limit 缺省 500、上限 1000）。回放网关与测试共用。 */
export function listSessionTranscript(
  db: Database.Database,
  sessionId: string,
  after = 0,
  limit: number = SESSION_REPLAY_DEFAULT_LIMIT,
): SessionTranscriptItem[] {
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, SESSION_REPLAY_MAX_LIMIT) : SESSION_REPLAY_DEFAULT_LIMIT;
  const rows = db
    .prepare(
      `SELECT id, seq, ts, role, source, text, unit_index, turn_id, meta_json FROM session_transcript
       WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
    )
    .all(sessionId, after, bounded) as TranscriptRow[];
  return rows.map(toItem);
}

/**
 * 按时刻范围读会话转写（闭区间 [fromTs, toTs]，按 ts、id 升序；limit 上限 1000）。
 * 会话切换的压缩输入按切点取窗口用；回放翻页仍用 listSessionTranscript（行 id 游标）。
 */
export function listSessionTranscriptByTs(
  db: Database.Database,
  sessionId: string,
  fromTs: number,
  toTs: number,
  limit: number = SESSION_REPLAY_MAX_LIMIT,
): SessionTranscriptItem[] {
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, SESSION_REPLAY_MAX_LIMIT) : SESSION_REPLAY_MAX_LIMIT;
  const rows = db
    .prepare(
      `SELECT id, seq, ts, role, source, text, unit_index, turn_id, meta_json FROM session_transcript
       WHERE session_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC, id ASC LIMIT ?`,
    )
    .all(sessionId, fromTs, toTs, bounded) as TranscriptRow[];
  return rows.map(toItem);
}

function toItem(row: TranscriptRow): SessionTranscriptItem {
  const meta = parseMeta(row.meta_json);
  return {
    id: row.id,
    seq: row.seq,
    ts: row.ts,
    role: row.role as SessionTranscriptRole,
    source: row.source as SessionTranscriptSource,
    text: row.text,
    ...(row.unit_index !== null ? { unitIndex: row.unit_index } : {}),
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

/** 已收尾会话的记忆上限（收尾后迟到的帧不再新建聚合器；FIFO 淘汰）。 */
const CLOSED_SESSIONS_MEMORY = 64;
/** 按识别文本找录音段时最多看最近几段同文本的（同一句话说了好几遍时，跳过已认领的）。 */
const UTTERANCE_LOOKUP_CANDIDATES = 8;
/** 每个会话记住多少个已认领的录音段（防同一段被两条识别结果重复认领；FIFO 淘汰）。 */
const CLAIMED_UTTERANCES_MEMORY = 256;

export class SessionTranscriptCenter {
  /** 会话 → 聚合器（会话收尾即删）。 */
  private readonly aggregators = new Map<string, TranscriptAggregator>();
  /** 已收尾的会话（迟到帧忽略，免得收尾后又冒出一个永不收束的聚合器）。 */
  private readonly closedSessions = new Set<string>();
  /** 会话 → 已落最大 seq（首次落库时从库内续起）。 */
  private readonly seqs = new Map<string, number>();
  /** 会话 → 已被识别结果认领的录音段 id（会话收尾即删）。 */
  private readonly claimedUtterances = new Map<string, Set<string>>();
  private insertStmt: Database.Statement | undefined;
  private utteranceStmt: Database.Statement | undefined;

  constructor(private readonly ctx: Context) {
    ctx.on('dispose', () => {
      for (const sessionId of [...this.aggregators.keys()]) this.endSession(sessionId);
    });
  }

  /** 下行帧旁路（sessionId 未定——会话还没建立——直接忽略）。永不抛错。 */
  observe(sessionId: string | undefined, frame: TranscriptFrame): void {
    if (sessionId === undefined || sessionId === '' || !TRANSCRIPT_FRAME_TYPES.has(frame.type)) return;
    if (this.closedSessions.has(sessionId)) return;
    try {
      let aggregator = this.aggregators.get(sessionId);
      if (aggregator === undefined) {
        aggregator = new TranscriptAggregator({
          sink: (row) => this.write(sessionId, row),
          turnId: () => this.ctx.turnTrace?.activeTurnId(sessionId),
        });
        this.aggregators.set(sessionId, aggregator);
      }
      aggregator.observe(this.withSpokenAt(sessionId, frame));
    } catch {
      // 旁路纪律：转写失败绝不反噬下行链路
    }
  }

  /**
   * 语音识别帧补上说话时刻：按会话 + 识别文本找最近一段还没被认领的用户录音段，取它的起点（与所在拍）。
   * 帧本身已带 startedAt、键入文字、找不到（ASR 回填没写进录音段 / 表缺失）时原样返回——聚合器退回到达时间。
   */
  private withSpokenAt(sessionId: string, frame: TranscriptFrame): TranscriptFrame {
    if (frame.type !== 'transcript.delta' || frame.role !== 'user' || frame.source === 'typed') return frame;
    if (typeof frame.startedAt === 'number') return frame;
    const text = typeof frame.text === 'string' ? frame.text : '';
    if (text === '') return frame;
    try {
      this.utteranceStmt ??= this.ctx.sqlite.db.prepare(
        `SELECT id, started_at, unit_from FROM utterances
         WHERE session_id = ? AND role = 'user' AND text = ? ORDER BY started_at DESC LIMIT ${UTTERANCE_LOOKUP_CANDIDATES}`,
      );
      const rows = this.utteranceStmt.all(sessionId, text) as Array<{ id: string; started_at: number; unit_from: number | null }>;
      let claimed = this.claimedUtterances.get(sessionId);
      const row = rows.find((candidate) => claimed?.has(candidate.id) !== true);
      if (row === undefined) return frame;
      if (claimed === undefined) {
        claimed = new Set();
        this.claimedUtterances.set(sessionId, claimed);
      }
      claimed.add(row.id);
      if (claimed.size > CLAIMED_UTTERANCES_MEMORY) claimed.delete(claimed.values().next().value as string);
      return {
        ...frame,
        startedAt: row.started_at,
        // 录音段 id 进转写行 meta.utteranceIds：前台记忆事件据此关联原始语音
        utteranceId: row.id,
        ...(frame.unitIndex === undefined && row.unit_from !== null ? { unitIndex: row.unit_from } : {}),
      };
    } catch {
      return frame; // 没有录音表（残缺库）等：用到达时间
    }
  }

  /** 模型 session 切换：落下当前残段，保留逻辑会话聚合器与序号。 */
  flushSession(sessionId: string): void {
    this.flush(sessionId);
  }

  /**
   * 把该会话未收束的段落落库但**不关门**（会话切换前收齐最近原文用；之后的帧照常聚合）。
   * 与 endSession 的区别：不进 closedSessions、不删聚合器与 seq / 认领状态。永不抛错。
   */
  flush(sessionId: string | undefined): void {
    if (sessionId === undefined) return;
    try {
      this.aggregators.get(sessionId)?.flushAll();
    } catch {
      // 旁路纪律
    }
  }

  /** 会话收尾：收束残段并释放聚合器。永不抛错。 */
  endSession(sessionId: string | undefined): void {
    if (sessionId === undefined) return;
    const aggregator = this.aggregators.get(sessionId);
    this.aggregators.delete(sessionId);
    this.closedSessions.add(sessionId);
    if (this.closedSessions.size > CLOSED_SESSIONS_MEMORY) {
      this.closedSessions.delete(this.closedSessions.values().next().value as string);
    }
    try {
      aggregator?.flushAll();
    } catch {
      // 旁路纪律
    }
    this.seqs.delete(sessionId);
    this.claimedUtterances.delete(sessionId);
  }

  /**
   * 照片描述行（source=vision，role=system）：不经聚合器，直接落一行。会话已收尾也照写——
   * 描述是异步生成的，晚于会话结束到达时仍应进入该会话的记忆。永不抛错。
   */
  appendVision(sessionId: string, entry: { ts: number; text: string; meta: Record<string, unknown> }): void {
    if (sessionId === '' || entry.text.trim() === '') return;
    try {
      // 描述期间会话被删：不留孤儿行
      if (!this.ctx.sqlite.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) return;
    } catch {
      return;
    }
    this.write(sessionId, { ts: entry.ts, role: 'system', source: 'vision', text: entry.text, meta: entry.meta });
  }

  list(sessionId: string, after = 0, limit?: number): SessionTranscriptItem[] {
    return listSessionTranscript(this.ctx.sqlite.db, sessionId, after, limit);
  }

  /** 按时刻范围读（闭区间；会话切换的压缩输入用）。 */
  listByTs(sessionId: string, fromTs: number, toTs: number, limit?: number): SessionTranscriptItem[] {
    return listSessionTranscriptByTs(this.ctx.sqlite.db, sessionId, fromTs, toTs, limit);
  }

  private write(sessionId: string, row: TranscriptRowDraft): void {
    try {
      const db = this.ctx.sqlite.db;
      let seq = this.seqs.get(sessionId);
      if (seq === undefined) {
        const max = db.prepare('SELECT MAX(seq) AS seq FROM session_transcript WHERE session_id = ?').get(sessionId) as {
          seq: number | null;
        };
        seq = max.seq ?? 0;
      }
      seq += 1;
      this.insertStmt ??= db.prepare(
        `INSERT INTO session_transcript (session_id, seq, ts, role, source, text, unit_index, turn_id, meta_json, generation)
         VALUES (@sessionId, @seq, @ts, @role, @source, @text, @unitIndex, @turnId, @meta, @generation)`,
      );
      this.insertStmt.run({
        sessionId,
        seq,
        ts: row.ts,
        role: row.role,
        source: row.source,
        text: row.text,
        unitIndex: row.unitIndex ?? null,
        turnId: row.turnId ?? null,
        meta: row.meta !== undefined ? JSON.stringify(row.meta) : null,
        // 会话切换线：该行属于哪一代 O5 连接（插件缺席 / 未切换过 = 首代 1）
        generation: this.ctx.sessionRotation?.generationOf(sessionId) ?? 1,
      });
      this.seqs.set(sessionId, seq);
    } catch {
      // 旁路纪律：落库失败只丢本行
    }
  }
}

export const name = 'session-transcript';
/**
 * turnTrace 为可选注入（目录序在本插件之后、provide 不广播：运行期会话建立时已就位；缺席时转写行不带回合 id）。
 * sessionRotation 同为可选（目录序在前，但测试里常缺席；缺席时每行 generation=1）。
 */
export const inject = {
  sqlite: { required: true },
  turnTrace: { required: false },
  sessionRotation: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('sessionTranscript', new SessionTranscriptCenter(ctx));
}
