import type Database from 'better-sqlite3';
import type { MemoryCursor } from '../foreground-memory';

/** Late ASR rows have newer IDs, even when their utterance timestamp precedes the snapshot. */
export function renderHandoffDelta(db: Database.Database, sessionId: string, cursor: MemoryCursor, maxChars: number): string {
  const parts = ['以下是历史记忆之后已发生的对话，仅用于衔接。不要重复回答或重复启动任务。'];
  let chars = parts[0]!.length;
  const rows = db.prepare(`SELECT id, ts, role, text FROM session_transcript
    WHERE session_id = ? AND (id > ? OR (id = ? AND ? > 0)) AND role IN ('user','assistant','system')
    ORDER BY id`).iterate(sessionId, cursor.id, cursor.id, cursor.offset);
  for (const row of rows as Iterable<{ id: number; ts: number; role: string; text: string }>) {
    const text = row.id === cursor.id ? row.text.slice(cursor.offset) : row.text;
    if (!text.trim()) continue;
    const part = `${new Date(row.ts).toISOString()} ${row.role}: ${text}`;
    chars += part.length + 1;
    if (chars > maxChars) throw new Error('预热增量超过 sessionPrefillDeltaMaxChars，需重建快照');
    parts.push(part);
  }
  return parts.join('\n');
}
