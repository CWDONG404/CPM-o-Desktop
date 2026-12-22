import type Database from 'better-sqlite3';

/**
 * v36 记忆事件合表：前台对话事件（foreground_memory_events）并入 memory_events。
 * - memory_events 加 session_id（由哪次语音会话的对话压缩出；后台任务 / 工具写入的为 NULL）与 position（会话内顺序）；
 * - 旧前台事件逐条转成统一结构：原文区间 → transcript 来源（带 sessionId），kind=legacy → episode + legacySource；
 *   每会话一条的 legacy-summary 改名 fme_legacy_<sessionId>（命名空间内 id 唯一），压缩历史里的引用同步改名；
 * - 删会话（foreground_memory 行被级联删除）时触发器删掉该会话压缩出的事件（FTS / 向量随 memory_events 的删除触发器清理）；
 * - FTS / 向量不在迁移里算：memory / foreground-memory 插件启动时补 FTS，向量由巡检按当前向量模型补；
 * - 旧 foreground_memory_events / _event_search / _event_fts 保留不删（只读，回滚兜底），不再写入。
 */
export function migrateV36UnifiedEvents(db: Database.Database): void {
  const columns = new Set((db.prepare('PRAGMA table_info(memory_events)').all() as Array<{ name: string }>).map((row) => row.name));
  if (!columns.has('session_id')) db.exec('ALTER TABLE memory_events ADD COLUMN session_id TEXT');
  if (!columns.has('position')) db.exec('ALTER TABLE memory_events ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_events_session ON memory_events(session_id, updated_at)');
  // 删会话（sessions → foreground_memory 级联）时一并删掉它压缩出的事件，与合表前的级联口径一致
  const hasForegroundMemory = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory'").get();
  if (hasForegroundMemory) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS foreground_memory_events_cascade AFTER DELETE ON foreground_memory BEGIN
      DELETE FROM memory_events WHERE session_id = old.session_id;
    END`);
  }
  const hasForeground = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory_events'").get();
  if (!hasForeground) return;
  const rows = db.prepare(`SELECT e.session_id, e.event_id, e.position, e.event_json, e.updated_at, m.namespace
    FROM foreground_memory_events e JOIN foreground_memory m ON m.session_id = e.session_id
    ORDER BY e.session_id, e.position, e.event_id`).all() as Array<{
      session_id: string; event_id: string; position: number; event_json: string; updated_at: number; namespace: string;
    }>;
  const exists = db.prepare('SELECT 1 FROM memory_events WHERE namespace = ? AND event_id = ?');
  const insert = db.prepare(`INSERT INTO memory_events
    (namespace, event_id, kind, status, title, event_json, created_at, updated_at, session_id, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const rename = db.prepare(`UPDATE foreground_memory_summaries SET event_ids_json = replace(event_ids_json, '"legacy-summary"', json_quote(?))
    WHERE session_id = ?`);
  const hasSummaries = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory_summaries'").get();
  for (const row of rows) {
    let old: Record<string, unknown>;
    try { old = JSON.parse(row.event_json) as Record<string, unknown>; } catch { continue; }
    const id = row.event_id === 'legacy-summary' ? `fme_legacy_${row.session_id}` : row.event_id;
    if (exists.get(row.namespace, id)) continue;
    const legacy = old.kind === 'legacy' || old.legacySource === true;
    const kind = old.kind === 'legacy' || typeof old.kind !== 'string' ? 'episode' : old.kind;
    const title = String(old.title ?? '').trim().slice(0, 120) || '对话记忆';
    const summary = String(old.summary ?? '').trim().slice(0, 8000) || title;
    const sources = (Array.isArray(old.sources) ? old.sources as Array<{ recordId: number; start: number; end: number }> : [])
      .slice(0, 256).map((source) => ({ type: 'transcript', sessionId: row.session_id, recordId: source.recordId, start: source.start, end: source.end }));
    const participants = Array.isArray(old.participants) ? old.participants : [];
    const media = Array.isArray(old.media) ? old.media : [];
    const event = {
      id, kind, title, summary, status: typeof old.status === 'string' ? old.status : 'unknown',
      time: typeof old.time === 'string' && old.time.trim() ? old.time : null, sources,
      ...(participants.length > 0 ? { participants } : {}),
      ...(media.length > 0 ? { media } : {}),
      ...(legacy ? { legacySource: true } : {}),
    };
    insert.run(row.namespace, id, kind, event.status, title, JSON.stringify(event), row.updated_at, row.updated_at, row.session_id, row.position);
    if (id !== row.event_id && hasSummaries) rename.run(id, row.session_id);
  }
}

/** 只跑过别的开发线（库版本已 ≥36 却没有 session_id 列）时补跑。 */
export function v36UnifiedEventsMissed(db: Database.Database): boolean {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_events'").get();
  if (!hasTable) return false;
  const columns = new Set((db.prepare('PRAGMA table_info(memory_events)').all() as Array<{ name: string }>).map((row) => row.name));
  return !columns.has('session_id') || !columns.has('position') ||
    (Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreground_memory'").get()) &&
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'foreground_memory_events_cascade'").get());
}
