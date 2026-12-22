import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * v35 长期记忆事件（plugins/memory）：取代旧 L1 键值，按记忆命名空间跨会话共享。
 * - memory_events 每事件一行，event_json 为完整结构（@cpmo/protocol memoryEventSchema），kind / status / title 冗余成列便于筛选；
 * - memory_event_fts（title + summary，jieba 预分词）rowid 对齐 memory_events.id；迁移不分词，由 memory 插件启动时补齐；
 * - memory_event_vectors：标题 + 摘要的向量（embedding_key 记向量模型，content_hash 记向量化时的内容），由 memory 插件按需补齐；
 * - 旧 memory_l1 行原样迁成事件（user_profile / user_short_term → fact，last_session_brief → episode），memory_l1 表保留不删。
 */
export function migrateV35MemoryEvents(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_events (
    id INTEGER PRIMARY KEY,
    namespace TEXT NOT NULL,
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    event_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(namespace, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_events_namespace ON memory_events(namespace, updated_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_event_fts USING fts5(title, summary);
  CREATE TABLE IF NOT EXISTS memory_event_vectors (
    event_row_id INTEGER PRIMARY KEY,
    embedding BLOB NOT NULL,
    embedding_key TEXT NOT NULL,
    content_hash TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS memory_events_fts_delete AFTER DELETE ON memory_events BEGIN
    DELETE FROM memory_event_fts WHERE rowid = old.id;
    DELETE FROM memory_event_vectors WHERE event_row_id = old.id;
  END;`);
  const hasL1 = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_l1'").get();
  if (!hasL1) return;
  const rows = db.prepare('SELECT namespace, kind, key, value, updated_at FROM memory_l1 WHERE trim(value) <> \'\'')
    .all() as Array<{ namespace: string; kind: string; key: string; value: string; updated_at: number }>;
  const exists = db.prepare(`SELECT 1 FROM memory_events WHERE namespace = ?
    AND EXISTS (SELECT 1 FROM json_each(event_json, '$.sources') WHERE json_extract(value, '$.type') = 'legacy-l1'
      AND json_extract(value, '$.kind') = ? AND json_extract(value, '$.key') = ?)`);
  const insert = db.prepare(`INSERT INTO memory_events (namespace, event_id, kind, status, title, event_json, created_at, updated_at)
    VALUES (?, ?, ?, 'unknown', ?, ?, ?, ?)`);
  for (const row of rows) {
    if (exists.get(row.namespace, row.kind, row.key)) continue;
    const brief = row.kind === 'last_session_brief';
    const kind = brief ? 'episode' : 'fact';
    const title = (brief ? '上次会话摘要' : row.key).trim().slice(0, 120) || '旧版记忆';
    const event = {
      id: `mev_${randomUUID()}`, kind, title, summary: row.value.trim().slice(0, 2000), status: 'unknown', time: null,
      sources: [{ type: 'legacy-l1', kind: row.kind.slice(0, 40), key: row.key.slice(0, 200) || '-' }],
    };
    insert.run(row.namespace, event.id, kind, title, JSON.stringify(event), row.updated_at, row.updated_at);
  }
}

/** 只跑过别的开发线（库版本已 ≥35 却没有 memory_events 表）时补跑。 */
export function v35MemoryEventsMissed(db: Database.Database): boolean {
  return ['memory_events', 'memory_event_fts', 'memory_event_vectors', 'memory_events_fts_delete']
    .some((name) => !db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name));
}
