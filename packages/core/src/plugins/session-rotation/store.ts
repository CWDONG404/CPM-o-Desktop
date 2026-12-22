/**
 * session_rotations 读写（表由 services/sqlite.ts 启动时建；列名 = SessionRotationRecord 字段的 snake_case）。
 * 写入旁路纪律：落库失败只丢本行、不反噬切换流程（调用方 try/catch）。
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SessionRotationRecord } from '@cpmo/protocol';
import { ROTATION_ID_PREFIX } from './constants';

interface RotationRow {
  id: string;
  session_id: string;
  from_generation: number;
  to_generation: number;
  trigger: string;
  strategy: string;
  outcome: string;
  ratio_at_trigger: number;
  tokens_est_at_trigger: number;
  context_tokens: number;
  cut_ts: number;
  cut_unit_index: number;
  memory_text: string;
  delta_text: string;
  tasks_text: string;
  carryover_text: string;
  memory_chars: number;
  delta_chars: number;
  compress_ms: number;
  cutover_ms: number;
  model: string;
  transcript_missing: number;
  error: string | null;
  trace: string | null;
  created_at: number;
}

export type NewRotationRecord = Omit<SessionRotationRecord, 'id' | 'createdAt'>;

export class RotationStore {
  constructor(private readonly db: Database.Database) {}

  insert(record: NewRotationRecord, now = Date.now()): SessionRotationRecord {
    const full: SessionRotationRecord = { ...record, id: `${ROTATION_ID_PREFIX}${crypto.randomUUID()}`, createdAt: now };
    this.db
      .prepare(
        `INSERT INTO session_rotations (
           id, session_id, from_generation, to_generation, trigger, strategy, outcome,
           ratio_at_trigger, tokens_est_at_trigger, context_tokens, cut_ts, cut_unit_index,
           memory_text, delta_text, tasks_text, carryover_text, memory_chars, delta_chars,
           compress_ms, cutover_ms, model, transcript_missing, error, trace, created_at
         ) VALUES (
           @id, @sessionId, @fromGeneration, @toGeneration, @trigger, @strategy, @outcome,
           @ratioAtTrigger, @tokensEstAtTrigger, @contextTokens, @cutTs, @cutUnitIndex,
           @memoryText, @deltaText, @tasksText, @carryoverText, @memoryChars, @deltaChars,
           @compressMs, @cutoverMs, @model, @transcriptMissing, @error, @trace, @createdAt
         )`,
      )
      .run({
        ...full,
        transcriptMissing: full.transcriptMissing ? 1 : 0,
        error: full.error ?? null,
        trace: full.trace ?? null,
      });
    return full;
  }

  list(sessionId: string): SessionRotationRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM session_rotations WHERE session_id = ? ORDER BY created_at ASC, id ASC`)
      .all(sessionId) as RotationRow[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      fromGeneration: row.from_generation,
      toGeneration: row.to_generation,
      trigger: row.trigger as SessionRotationRecord['trigger'],
      strategy: row.strategy as SessionRotationRecord['strategy'],
      outcome: row.outcome as SessionRotationRecord['outcome'],
      ratioAtTrigger: row.ratio_at_trigger,
      tokensEstAtTrigger: row.tokens_est_at_trigger,
      contextTokens: row.context_tokens,
      cutTs: row.cut_ts,
      cutUnitIndex: row.cut_unit_index,
      memoryText: row.memory_text,
      deltaText: row.delta_text,
      tasksText: row.tasks_text,
      carryoverText: row.carryover_text,
      memoryChars: row.memory_chars,
      deltaChars: row.delta_chars,
      compressMs: row.compress_ms,
      cutoverMs: row.cutover_ms,
      model: row.model,
      transcriptMissing: row.transcript_missing === 1,
      ...(row.error !== null ? { error: row.error } : {}),
      ...(row.trace !== null ? { trace: row.trace } : {}),
      createdAt: row.created_at,
    }));
  }
}
