import type Database from 'better-sqlite3';

/** 会话文本压缩的快照与恢复游标；原文仍由 session_transcript 保管。 */
export function migrateV29ForegroundMemory(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS foreground_memory (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      namespace TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL DEFAULT '',
      cursor_id INTEGER NOT NULL DEFAULT 0,
      cursor_offset INTEGER NOT NULL DEFAULT 0,
      closed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      checked_at INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_foreground_memory_namespace ON foreground_memory(namespace, updated_at);
  `);
}

export function v29ForegroundMemoryMissed(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory'").get();
}
