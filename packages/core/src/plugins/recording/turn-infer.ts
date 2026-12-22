/**
 * 老录音按 wire 台账推回合号（读时标注，不写库）。
 *
 * 老版本录音按 slot_eos 一拍一行，utterances.turn 为 NULL。O5 台账（wire_events，session_id = core 会话 id）里有每条
 * response.spoken.delta / response.spoken.end（含 reason），按交互桥同一口径就能推回每行属于第几个口播回合：
 * - 回合号：有口播增量到达而当时不在说 → 新回合（+1）；spoken.end 的 turn_eos 收束回合，listen 也收束（说着说着
 *   没有 turn_eos 就转 listen = 让位）；slot_eos 只是本 unit 的片段结束，不收。打断后被丢弃的残留口播
 *   （其后紧跟 bridge.residual_dropped）不算数——交互桥同样没算它，也没喂给录音。
 * - 行 → 回合：老代码每条 spoken.end（不论原因）都收一行，所以一行就是台账里两次 spoken.end 之间的一段口播
 *   （下称「段」，打断时提前收的那行是段的前缀）。行的 started_at 是段首增量落账后几毫秒内的墙钟（台账在交互桥处理
 *   之前同步落账）。按「段文字与行文字相等 > 段文字以行文字开头 > 其余」挑，同档取段首时刻最近的，差超过 MATCH_WINDOW_MS
 *   不认。不按 unit 对：行的 unit_from 是上行分帧序号，比台账里模型回包的 unit_index 超前 1–2 拍且不固定。
 * 推不出（台账已清理 / 残缺 / 脏行）就不标，前端退回「unit 连续」启发式；全程不抛错。
 *
 * 单测：packages/core/test/recording-turn-infer.test.ts
 */
import type Database from 'better-sqlite3';

/** 台账查询（单场一次；走 idx_wire_events_order(session_id, generation, ordinal)，按序取，不另排序）。 */
export const LEDGER_SPOKEN_SQL = `SELECT event_type, event_json, created_at FROM wire_events
  WHERE session_id = ? AND event_type IN ('response.spoken.delta', 'response.spoken.end', 'bridge.residual_dropped')
  ORDER BY generation ASC, ordinal ASC`;

/** 行起点与段首落账时刻最多差多少还算同一段（同进程两次 Date.now()，正常只差几毫秒）。 */
export const MATCH_WINDOW_MS = 1_000;

/** 台账一行（LEDGER_SPOKEN_SQL 的结果形状）。 */
export interface LedgerRow {
  event_type: string;
  event_json: string;
  created_at: number;
}

/** 两次 spoken.end 之间的一段口播（老录音的一行）。 */
export interface LedgerSegment {
  /** 段首增量落账时刻。 */
  at: number;
  /** 段内文字（拼接；被丢弃的残留不算）。 */
  text: string;
  turn: number;
}

/** 需要推回合号的录音行。 */
export interface TurnlessRow {
  id: string;
  startedAt: number;
  text: string;
}

interface ParsedEvent {
  kind: 'delta' | 'end' | 'residual';
  at: number;
  text: string;
  hasAudio: boolean;
  reason: string;
}

function parse(row: LedgerRow): ParsedEvent | undefined {
  const kind = row.event_type === 'response.spoken.delta' ? 'delta' : row.event_type === 'response.spoken.end' ? 'end' : row.event_type === 'bridge.residual_dropped' ? 'residual' : undefined;
  if (kind === undefined || typeof row.created_at !== 'number') return undefined;
  if (kind === 'residual') return { kind, at: row.created_at, text: '', hasAudio: false, reason: '' };
  try {
    const payload = JSON.parse(row.event_json) as { text?: unknown; audio?: unknown; reason?: unknown };
    return {
      kind,
      at: row.created_at,
      text: typeof payload.text === 'string' ? payload.text : '',
      hasAudio: payload.audio !== undefined && payload.audio !== null && payload.audio !== '',
      reason: typeof payload.reason === 'string' ? payload.reason : '',
    };
  } catch {
    return undefined; // 脏行跳过
  }
}

/** 台账 → 按交互桥口径编好回合号的段（时间升序）。 */
export function ledgerSegments(rows: readonly LedgerRow[]): LedgerSegment[] {
  const events = rows.map(parse).filter((event): event is ParsedEvent => event !== undefined);
  const segments: LedgerSegment[] = [];
  let speaking = false;
  let turn = 0;
  let open: (LedgerSegment & { content: boolean }) | undefined;
  const close = (): void => {
    if (open?.content === true) segments.push({ at: open.at, text: open.text, turn: open.turn });
    open = undefined;
  };
  events.forEach((event, index) => {
    if (event.kind === 'end') {
      close();
      if (event.reason === 'turn_eos' || event.reason === 'listen') speaking = false;
      return;
    }
    if (event.kind !== 'delta' || events[index + 1]?.kind === 'residual') return; // 残留：交互桥丢弃，不算
    if (!speaking) {
      turn += 1;
      speaking = true;
    }
    open ??= { at: event.at, text: '', turn, content: false };
    open.text += event.text;
    open.content = open.content || event.text !== '' || event.hasAudio;
  });
  close();
  return segments;
}

/** 行 → 回合号（推不出的行不在结果里）。 */
export function assignTurns(rows: readonly TurnlessRow[], segments: readonly LedgerSegment[]): Map<string, number> {
  const result = new Map<string, number>();
  const ordered = [...segments].sort((a, b) => a.at - b.at);
  const ats = ordered.map((segment) => segment.at);
  for (const row of rows) {
    // 二分找窗口起点，往后扫到窗口终点（窗口里通常只有一两段）
    let lo = 0;
    let hi = ats.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ats[mid]! < row.startedAt - MATCH_WINDOW_MS) lo = mid + 1;
      else hi = mid;
    }
    let best: { rank: number; distance: number; turn: number } | undefined;
    for (let i = lo; i < ordered.length && ats[i]! <= row.startedAt + MATCH_WINDOW_MS; i++) {
      const segment = ordered[i]!;
      const rank = segment.text === row.text ? 0 : row.text !== '' && segment.text.startsWith(row.text) ? 1 : 2;
      const distance = Math.abs(segment.at - row.startedAt);
      if (best === undefined || rank < best.rank || (rank === best.rank && distance < best.distance)) best = { rank, distance, turn: segment.turn };
    }
    if (best !== undefined) result.set(row.id, best.turn);
  }
  return result;
}

/** 单场一次查询台账并推回合号；表缺失 / 查询失败 / 台账为空都返回空表（调用方原样返回 NULL）。 */
export function inferTurnsFromLedger(db: Database.Database, sessionId: string, rows: readonly TurnlessRow[]): Map<string, number> {
  if (rows.length === 0) return new Map();
  try {
    const ledger = db.prepare(LEDGER_SPOKEN_SQL).all(sessionId) as LedgerRow[];
    if (ledger.length === 0) return new Map();
    return assignTurns(rows, ledgerSegments(ledger));
  } catch {
    return new Map();
  }
}
