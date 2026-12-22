import type Database from 'better-sqlite3';

export function migrateV31MemoryWindows(db: Database.Database): void {
  const columns = new Set((db.prepare('PRAGMA table_info(foreground_memory)').all() as Array<{ name: string }>).map((row) => row.name));
  if (!columns.has('pending_until_id')) db.exec('ALTER TABLE foreground_memory ADD COLUMN pending_until_id INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('next_compact_at')) db.exec('ALTER TABLE foreground_memory ADD COLUMN next_compact_at INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS foreground_memory_summaries (
    session_id TEXT NOT NULL REFERENCES foreground_memory(session_id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    summary TEXT NOT NULL,
    event_ids_json TEXT NOT NULL DEFAULT '[]',
    from_id INTEGER NOT NULL,
    from_offset INTEGER NOT NULL,
    through_id INTEGER NOT NULL,
    through_offset INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(session_id, version)
  )`);
}

export function v31MemoryWindowsMissed(db: Database.Database): boolean {
  const columns = new Set((db.prepare('PRAGMA table_info(foreground_memory)').all() as Array<{ name: string }>).map((row) => row.name));
  return !columns.has('pending_until_id') || !columns.has('next_compact_at') ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='foreground_memory_summaries'").get();
}
