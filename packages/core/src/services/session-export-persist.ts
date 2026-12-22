/**
 * 会话导出的持久化扩展段（v25）：transcript（会话转写）/ tasks（本会话后台任务）/ task_events（任务事件流）。
 * 全部是 harness 扩展（AgentBundle 读方可整体忽略），时间戳与既有段同口径：ISO 8601 + _harness.ts_ms。
 * 表缺失（迁移前的旧库被只读打开等）时各段为空数组——导出照常完成。
 */
import type DatabaseType from 'better-sqlite3';
import type { ExportTask, ExportTaskEvent, ExportTranscriptItem } from '@cpmo/protocol';

const iso = (ms: number): string => new Date(ms).toISOString();

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function safeAll<T>(db: DatabaseType.Database, sql: string, ...params: unknown[]): T[] {
  try {
    return db.prepare(sql).all(...params) as T[];
  } catch {
    return [];
  }
}

export interface PersistExportSections {
  transcript: ExportTranscriptItem[];
  tasks: ExportTask[];
  task_events: ExportTaskEvent[];
}

export function buildPersistExportSections(db: DatabaseType.Database, sessionId: string): PersistExportSections {
  const transcript = safeAll<{
    id: number;
    seq: number;
    ts: number;
    role: string;
    source: string;
    text: string;
    unit_index: number | null;
    turn_id: string | null;
    meta_json: string | null;
  }>(
    db,
    `SELECT id, seq, ts, role, source, text, unit_index, turn_id, meta_json
     FROM session_transcript WHERE session_id = ? ORDER BY id ASC`,
    sessionId,
  ).map((row) => ({
    id: row.id,
    session_id: sessionId,
    seq: row.seq,
    role: row.role,
    source: row.source,
    text: row.text,
    unit_index: row.unit_index,
    turn_id: row.turn_id,
    meta: parseObject(row.meta_json),
    created_at: iso(row.ts),
    _harness: { ts_ms: row.ts },
  }));

  const tasks = safeAll<{
    id: string;
    request: string;
    mode: string;
    status: string;
    rounds: number;
    result: string | null;
    error: string | null;
    created_at: number;
    updated_at: number;
  }>(
    db,
    `SELECT id, request, mode, status, rounds, result, error, created_at, updated_at
     FROM brain_tasks WHERE session_id = ? ORDER BY created_at ASC, id ASC`,
    sessionId,
  ).map((row) => ({
    task_id: row.id,
    session_id: sessionId,
    request: row.request,
    mode: row.mode,
    status: row.status,
    rounds: row.rounds,
    result: row.result,
    error: row.error,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  }));

  const taskEvents = safeAll<{
    id: number;
    task_id: string;
    seq: number;
    ts: number;
    iteration: number;
    role: string;
    kind: string;
    content: string;
    payload_json: string | null;
  }>(
    db,
    `SELECT id, task_id, seq, ts, iteration, role, kind, content, payload_json
     FROM brain_task_events WHERE session_id = ? ORDER BY id ASC`,
    sessionId,
  ).map((row) => ({
    id: row.id,
    session_id: sessionId,
    task_id: row.task_id,
    seq: row.seq,
    iteration: row.iteration,
    role: row.role,
    kind: row.kind,
    content: row.content,
    payload: parseObject(row.payload_json),
    created_at: iso(row.ts),
    _harness: { ts_ms: row.ts },
  }));

  return { transcript, tasks, task_events: taskEvents };
}

/** _compat 里描述这三段的条目（extensions / notes 追加）。 */
export const PERSIST_EXPORT_COMPAT = {
  extensions: [
    'transcript[]（session_transcript：按回合聚合的会话转写——键入/语音识别/模型口播/思考轨/系统提示，一回合一行）',
    'tasks[]（brain_tasks：本会话发起的后台任务，含请求与最终结论全文）',
    'task_events[]（brain_task_events：后台任务事件流——进度/工具调用/工具结果/模型文本/推理内容/追加指令，content ≤8KB）',
  ],
  notes: [
    'transcript 与 messages 的区别：messages 来自录音分段（有音频的段），transcript 还含键入文字、思考轨与系统提示，且按回合合并',
    'task_events 的 seq 与实时 delegation.message / GET /delegations/:id/messages 的 seq 一致；payload 为结构体（progress/card/tool）',
  ],
} as const;
