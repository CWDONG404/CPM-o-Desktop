import type Database from 'better-sqlite3';

/** Title-only search index; vector blobs are ranked by sqlite-vec cosine distance within the memory namespace. */
export function migrateV32ForegroundRetrieval(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS foreground_memory_event_search (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    title TEXT NOT NULL,
    embedding BLOB,
    embedding_key TEXT,
    UNIQUE(session_id, event_id),
    FOREIGN KEY(session_id, event_id) REFERENCES foreground_memory_events(session_id, event_id) ON DELETE CASCADE
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS foreground_memory_event_fts USING fts5(title);
  CREATE TRIGGER IF NOT EXISTS foreground_memory_event_search_delete AFTER DELETE ON foreground_memory_event_search BEGIN
    DELETE FROM foreground_memory_event_fts WHERE rowid = old.id;
  END;`);
}

export function v32ForegroundRetrievalMissed(db: Database.Database): boolean {
  return ['foreground_memory_event_search', 'foreground_memory_event_fts', 'foreground_memory_event_search_delete']
    .some((name) => !db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name));
}
