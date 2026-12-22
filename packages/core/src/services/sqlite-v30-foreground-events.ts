import type Database from 'better-sqlite3';

/** 每个事件一行，旧自由文本只转换为显式 legacy 事件，不编造结构或原文引用。 */
export function migrateV30ForegroundEvents(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS foreground_memory_events (
    session_id TEXT NOT NULL REFERENCES foreground_memory(session_id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    event_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, event_id)
  );`);
  const rows = db.prepare("SELECT session_id, text, updated_at FROM foreground_memory WHERE trim(text) <> ''")
    .all() as Array<{ session_id: string; text: string; updated_at: number }>;
  const insert = db.prepare(`INSERT OR IGNORE INTO foreground_memory_events
    (session_id, event_id, position, kind, status, event_json, updated_at) VALUES (?, 'legacy-summary', -1, 'legacy', 'unknown', ?, ?)`);
  for (const row of rows) {
    insert.run(row.session_id, JSON.stringify({ id: 'legacy-summary', kind: 'legacy', title: '旧版摘要',
      summary: row.text, status: 'unknown', time: null, participants: [], sources: [], legacySource: true }), row.updated_at);
  }
  db.prepare("UPDATE foreground_memory SET text = '' WHERE trim(text) <> ''").run();
}

export function v30ForegroundEventsMissed(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory_events'").get();
}
