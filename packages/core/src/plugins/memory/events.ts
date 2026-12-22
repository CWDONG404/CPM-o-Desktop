/**
 * 记忆事件存储（L1：memory_events + memory_event_fts + memory_event_vectors）：v35 取代旧 L1 键值，v36 起前台对话事件也并入这张表。
 *
 * - 一张表两类写入方：后台（任务收尾提炼 / memory_l1_update，applyEventChanges）与前台对话压缩（writeConversationEvents，带 session_id）；
 *   两边互相可见、可更新同一事件——后台按 id 或同标题更新对话事件时保留原文区间与素材引用，前台再次更新时保留后台加上的来源；
 *
 * - 写入：applyEventChanges —— 带 id 的变更只能更新本命名空间已有事件；id=null 时同标题（未被取代）的事件视为同一件事、就地更新，
 *   否则新建。来源合并去重（新→旧，最多 64 条）。事件与 FTS 行同一事务；
 * - 读取：列表、按 id 取、FTS 检索（标题 + 摘要，jieba 预分词，BM25）；配了向量模型时再加向量路（RRF 融合，见 memory 插件）；
 * - 注入：renderLongTermMemory 只取偏好 / 事实 / 约定与未完成事项，按更新时间新→旧放入，下一条放不下即停（不截断单条）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  foregroundMemoryEventSchema,
  memoryEventSchema,
  type ForegroundMemoryEvent,
  type MemoryEvent,
  type MemoryEventKind,
  type MemoryEventSource,
  type MemoryEventView,
} from '@cpmo/protocol';
import { buildFtsMatchQuery, segmentText } from '../../services/segmenter';

/** 一次变更（id=null 新建或按标题归并；有 id 则更新该事件）。 */
export interface MemoryEventChange {
  id: string | null;
  kind: MemoryEventKind;
  title: string;
  summary: string;
  status: MemoryEvent['status'];
  time: string | null;
}

export interface ApplyResult {
  written: MemoryEventView[];
  /** 被拒的变更数（引用了不存在 / 其他命名空间的 id，或字段不合法）。 */
  rejected: number;
}

/** 任务 / 工具 / 旧版来源的上限（对话原文区间另计，最多 256 条）。 */
const MAX_SOURCES = 64;
const MAX_TRANSCRIPT_SOURCES = 256;

interface EventRow { id: number; event_json: string; created_at: number; updated_at: number; session_id: string | null }

const ROW_COLUMNS = 'id, event_json, created_at, updated_at, session_id';

function toView(row: EventRow): MemoryEventView {
  return {
    ...memoryEventSchema.parse(JSON.parse(row.event_json)),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type TranscriptSource = Extract<MemoryEventSource, { type: 'transcript' }>;

function isTranscript(source: MemoryEventSource): source is TranscriptSource {
  return source.type === 'transcript';
}

/** 对话压缩器的事件形态 → 统一事件（原文区间带 sessionId；kind=legacy 记为 episode + legacySource）。 */
export function fromForegroundEvent(event: ForegroundMemoryEvent, sessionId: string): MemoryEvent {
  const legacy = event.kind === 'legacy' || event.legacySource;
  return memoryEventSchema.parse({
    id: event.id,
    kind: event.kind === 'legacy' ? 'episode' : event.kind,
    title: event.title,
    summary: event.summary.slice(0, 8000),
    status: event.status,
    time: event.time,
    sources: event.sources.slice(0, MAX_TRANSCRIPT_SOURCES).map((source) => ({ type: 'transcript', sessionId, ...source })),
    ...(event.participants.length > 0 ? { participants: event.participants } : {}),
    ...(event.media?.length ? { media: event.media } : {}),
    ...(legacy ? { legacySource: true } : {}),
  });
}

/** 统一事件 → 对话压缩器看到的形态（只留本会话的原文区间）。 */
export function toForegroundEvent(event: MemoryEvent, sessionId: string): ForegroundMemoryEvent {
  return foregroundMemoryEventSchema.parse({
    id: event.id,
    kind: event.kind,
    title: event.title,
    summary: event.summary,
    status: event.status,
    time: event.time,
    participants: event.participants ?? [],
    sources: event.sources.filter(isTranscript).filter((source) => source.sessionId === sessionId && source.end > source.start)
      .map(({ recordId, start, end }) => ({ recordId, start, end })),
    legacySource: event.legacySource ?? false,
    ...(event.media?.length ? { media: event.media } : {}),
  });
}

/** 某次语音会话压缩出的事件（会话内顺序），给对话压缩器与会话切换注入用。 */
export function readConversationEvents(db: Database.Database, sessionId: string): ForegroundMemoryEvent[] {
  return (db.prepare('SELECT event_json FROM memory_events WHERE session_id = ? ORDER BY position, event_id')
    .all(sessionId) as Array<{ event_json: string }>)
    .map((row) => toForegroundEvent(memoryEventSchema.parse(JSON.parse(row.event_json)), sessionId));
}

/**
 * 写入对话压缩结果（调用方事务内）：按 (namespace, event_id) 新建或更新，标 session_id / position，同步 FTS。
 * 更新时保留后台给这件事加上的任务 / 工具来源。返回写入的行 id。
 */
export function writeConversationEvents(
  db: Database.Database,
  namespace: string,
  sessionId: string,
  items: ReadonlyArray<{ event: ForegroundMemoryEvent; position: number }>,
  now: number,
): number[] {
  const byId = db.prepare('SELECT id, event_json FROM memory_events WHERE namespace = ? AND event_id = ?');
  const update = db.prepare(`UPDATE memory_events SET kind = ?, status = ?, title = ?, event_json = ?, updated_at = ?,
    session_id = COALESCE(session_id, ?), position = ? WHERE id = ?`);
  const insert = db.prepare(`INSERT INTO memory_events
    (namespace, event_id, kind, status, title, event_json, created_at, updated_at, session_id, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const rowIds: number[] = [];
  for (const { event: conversation, position } of items) {
    let event = fromForegroundEvent(conversation, sessionId);
    const existing = byId.get(namespace, event.id) as { id: number; event_json: string } | undefined;
    let rowId: number;
    if (existing !== undefined) {
      const old = memoryEventSchema.parse(JSON.parse(existing.event_json));
      const kept = old.sources.filter((source) => !isTranscript(source) || source.sessionId !== sessionId);
      event = memoryEventSchema.parse({ ...event, sources: [...event.sources, ...kept].slice(0, MAX_TRANSCRIPT_SOURCES + MAX_SOURCES) });
      update.run(event.kind, event.status, event.title, JSON.stringify(event), now, sessionId, position, existing.id);
      rowId = existing.id;
    } else {
      rowId = Number(insert.run(namespace, event.id, event.kind, event.status, event.title, JSON.stringify(event), now, now, sessionId, position).lastInsertRowid);
    }
    writeFts(db, rowId, event);
    rowIds.push(rowId);
  }
  return rowIds;
}

function writeFts(db: Database.Database, rowId: number, event: MemoryEvent): void {
  db.prepare('DELETE FROM memory_event_fts WHERE rowid = ?').run(rowId);
  db.prepare('INSERT INTO memory_event_fts (rowid, title, summary) VALUES (?, ?, ?)')
    .run(rowId, segmentText(event.title), segmentText(event.summary));
}

function sourceKey(source: MemoryEventSource): string {
  return JSON.stringify(source);
}

export function applyEventChanges(
  db: Database.Database,
  namespace: string,
  changes: readonly MemoryEventChange[],
  source: MemoryEventSource,
  now: number,
): ApplyResult {
  const written: MemoryEventView[] = [];
  let rejected = 0;
  db.transaction(() => {
    const byId = db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_events WHERE namespace = ? AND event_id = ?`);
    const byTitle = db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_events
      WHERE namespace = ? AND title = ? AND status <> 'superseded' ORDER BY updated_at DESC LIMIT 1`);
    const update = db.prepare(`UPDATE memory_events SET kind = ?, status = ?, title = ?, event_json = ?, updated_at = ?
      WHERE id = ?`);
    const insert = db.prepare(`INSERT INTO memory_events (namespace, event_id, kind, status, title, event_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const change of changes) {
      const title = change.title.trim();
      const existing = (change.id !== null ? byId.get(namespace, change.id) : byTitle.get(namespace, title)) as EventRow | undefined;
      if (change.id !== null && existing === undefined) {
        rejected += 1;
        continue;
      }
      const old = existing !== undefined ? memoryEventSchema.parse(JSON.parse(existing.event_json)) : undefined;
      // 对话原文区间整组保留（后台改的是同一件事的结论，不切断它与原文 / 素材的关联）；其他来源新→旧去重限量
      const transcript = (old?.sources ?? []).filter(isTranscript).slice(0, MAX_TRANSCRIPT_SOURCES);
      const others = [...new Map([source, ...(old?.sources ?? []).filter((item) => !isTranscript(item))]
        .map((item) => [sourceKey(item), item])).values()].slice(0, MAX_SOURCES);
      const sources = [...transcript, ...others];
      const parsed = memoryEventSchema.safeParse({
        ...(old?.participants ? { participants: old.participants } : {}),
        ...(old?.media ? { media: old.media } : {}),
        ...(old?.legacySource ? { legacySource: true } : {}),
        id: old?.id ?? `mev_${randomUUID()}`,
        kind: change.kind,
        title,
        summary: change.summary.trim(),
        status: change.status,
        time: change.time?.trim() ? change.time.trim() : null,
        sources,
      });
      if (!parsed.success) {
        rejected += 1;
        continue;
      }
      const event = parsed.data;
      const json = JSON.stringify(event);
      let rowId: number;
      let createdAt: number;
      if (existing !== undefined) {
        update.run(event.kind, event.status, event.title, json, now, existing.id);
        rowId = existing.id;
        createdAt = existing.created_at;
      } else {
        rowId = Number(insert.run(namespace, event.id, event.kind, event.status, event.title, json, now, now).lastInsertRowid);
        createdAt = now;
      }
      writeFts(db, rowId, event);
      written.push({ ...event, ...(existing?.session_id ? { sessionId: existing.session_id } : {}), createdAt, updatedAt: now });
    }
  })();
  return { written, rejected };
}

export function listEvents(db: Database.Database, namespace: string, limit: number): MemoryEventView[] {
  return (db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_events WHERE namespace = ?
    ORDER BY updated_at DESC, id DESC LIMIT ?`).all(namespace, limit) as EventRow[]).map(toView);
}

export function getEvent(db: Database.Database, namespace: string, eventId: string): MemoryEventView | undefined {
  const row = db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_events WHERE namespace = ? AND event_id = ?`)
    .get(namespace, eventId) as EventRow | undefined;
  return row === undefined ? undefined : toView(row);
}

/** 标题 + 摘要 BM25（命名空间内）；非法 MATCH 或无有效检索词返回空。 */
export function searchEvents(db: Database.Database, namespace: string, query: string, limit: number): MemoryEventView[] {
  const match = buildFtsMatchQuery(query);
  if (match === '') return [];
  try {
    return (db.prepare(`SELECT e.id, e.event_json, e.created_at, e.updated_at, e.session_id FROM memory_event_fts f
      JOIN memory_events e ON e.id = f.rowid
      WHERE memory_event_fts MATCH ? AND e.namespace = ?
      ORDER BY bm25(memory_event_fts), e.updated_at DESC LIMIT ?`).all(match, namespace, limit) as EventRow[]).map(toView);
  } catch {
    return [];
  }
}

/** 向量化用的文本（标题 + 摘要）。 */
export function eventEmbeddingText(event: Pick<MemoryEvent, 'title' | 'summary'>): string {
  return `${event.title}：${event.summary}`;
}

function contentHash(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/** 需要（重新）向量化的事件：没有向量、内容变了或向量模型换了。新→旧。 */
export function pendingEventVectors(db: Database.Database, embeddingKey: string, limit: number): Array<{ rowId: number; text: string; hash: string }> {
  const rows = db.prepare(`SELECT e.id, e.event_json, v.embedding_key, v.content_hash FROM memory_events e
    LEFT JOIN memory_event_vectors v ON v.event_row_id = e.id
    ORDER BY e.updated_at DESC, e.id DESC`).iterate() as IterableIterator<{ id: number; event_json: string; embedding_key: string | null; content_hash: string | null }>;
  const out: Array<{ rowId: number; text: string; hash: string }> = [];
  for (const row of rows) {
    const text = eventEmbeddingText(memoryEventSchema.parse(JSON.parse(row.event_json)));
    const hash = contentHash(text);
    if (row.embedding_key === embeddingKey && row.content_hash === hash) continue;
    out.push({ rowId: row.id, text, hash });
    if (out.length >= limit) break;
  }
  return out;
}

/** 写回一批向量（事件在向量化期间被删就跳过）。 */
export function writeEventVectors(db: Database.Database, embeddingKey: string, items: Array<{ rowId: number; hash: string; vector: Float32Array }>): void {
  const exists = db.prepare('SELECT 1 FROM memory_events WHERE id = ?');
  const upsert = db.prepare(`INSERT INTO memory_event_vectors (event_row_id, embedding, embedding_key, content_hash) VALUES (?, ?, ?, ?)
    ON CONFLICT(event_row_id) DO UPDATE SET embedding = excluded.embedding, embedding_key = excluded.embedding_key, content_hash = excluded.content_hash`);
  db.transaction(() => {
    for (const item of items) {
      if (!exists.get(item.rowId)) continue;
      upsert.run(item.rowId, Buffer.from(item.vector.buffer, item.vector.byteOffset, item.vector.byteLength), embeddingKey, item.hash);
    }
  })();
}

/** 向量路：命名空间内按余弦距离取近邻（只用当前向量模型、内容未变的向量）。 */
export function vectorSearchEvents(db: Database.Database, namespace: string, embeddingKey: string, vector: Float32Array, limit: number): MemoryEventView[] {
  try {
    const rows = db.prepare(`SELECT e.id, e.event_json, e.created_at, e.updated_at, e.session_id, v.content_hash FROM memory_event_vectors v
      JOIN memory_events e ON e.id = v.event_row_id
      WHERE e.namespace = ? AND v.embedding_key = ?
      ORDER BY vec_distance_cosine(v.embedding, ?), e.updated_at DESC LIMIT ?`)
      .all(namespace, embeddingKey, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), limit * 2) as Array<EventRow & { content_hash: string }>;
    return rows
      .filter((row) => {
        const event = memoryEventSchema.parse(JSON.parse(row.event_json));
        return contentHash(eventEmbeddingText(event)) === row.content_hash;
      })
      .slice(0, limit)
      .map(toView);
  } catch {
    return [];
  }
}

/** 补齐缺失的 FTS 行（v35 迁移出的旧 L1 事件 / 分词器先前不可用时写入的行）。返回补齐条数。 */
export function reindexEventFts(db: Database.Database): number {
  const rows = db.prepare(`SELECT id, event_json FROM memory_events
    WHERE id NOT IN (SELECT rowid FROM memory_event_fts)`).all() as Array<{ id: number; event_json: string }>;
  if (rows.length === 0) return 0;
  db.transaction(() => {
    for (const row of rows) writeFts(db, row.id, memoryEventSchema.parse(JSON.parse(row.event_json)));
  })();
  return rows.length;
}

export type MemoryLanguage = 'zh' | 'en';

const KIND_TEXT: Record<MemoryLanguage, Record<MemoryEventKind, string>> = {
  zh: { preference: '偏好', fact: '事实', decision: '约定', task: '待办', episode: '经历' },
  en: { preference: 'Preference', fact: 'Fact', decision: 'Agreement', task: 'To-do', episode: 'Episode' },
};
const HEADER: Record<MemoryLanguage, string> = {
  zh: '【长期记忆】以下是之前记下的用户偏好、事实、约定和待办，回答时与之保持一致；用户没问起时不要主动复述。',
  en: '[Long-term memory] Preferences, facts, agreements and to-dos recorded earlier. Stay consistent with them; do not recite them unless the user asks.',
};

export function renderEventLine(event: Pick<MemoryEvent, 'kind' | 'title' | 'summary' | 'status' | 'time'>, language: MemoryLanguage): string {
  const time = event.time ? (language === 'zh' ? `（时间：${event.time}）` : ` (time: ${event.time})`) : '';
  const sep = language === 'zh' ? '｜' : ' | ';
  const colon = language === 'zh' ? '：' : ': ';
  return `- ${KIND_TEXT[language][event.kind]}${sep}${event.title}${colon}${event.summary}${time}`;
}

/**
 * 注入语音模型的长期记忆段：偏好 / 事实 / 约定（未被取代）+ 未完成待办，新→旧，条数与字符双上限；
 * 下一条放不下即停，不截断单条。没有可注入的事件返回空串。
 */
export function renderLongTermMemory(
  db: Database.Database,
  namespace: string,
  options: { maxEntries: number; maxChars: number; language: MemoryLanguage; excludeSessionId?: string },
): { text: string; selected: number } {
  const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_events
    WHERE namespace = ? AND status <> 'superseded' AND (? IS NULL OR session_id IS NOT ?)
      AND (kind IN ('preference', 'fact', 'decision') OR (kind = 'task' AND status = 'open'))
    ORDER BY updated_at DESC, id DESC LIMIT ?`).all(namespace, options.excludeSessionId ?? null, options.excludeSessionId ?? null, options.maxEntries) as EventRow[];
  const header = HEADER[options.language];
  const lines: string[] = [];
  let size = header.length;
  for (const row of rows) {
    const line = renderEventLine(toView(row), options.language);
    if (size + 1 + line.length > options.maxChars) break;
    lines.push(line);
    size += 1 + line.length;
  }
  return lines.length === 0 ? { text: '', selected: 0 } : { text: [header, ...lines].join('\n'), selected: lines.length };
}
