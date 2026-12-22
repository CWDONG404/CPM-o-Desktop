/**
 * wire 台账的「对话」归属（wire_conversations，v25）：一段对话在台账里占两个会话 id——
 * 浏览器侧 interaction-<ts>-<n>（session bridge 落账的交互帧）与模型侧 sess_*（o5-adapter 落账的 O5 wire）。
 * 环形保留按对话计数（两个 id 合计一个名额），「保留」豁免两种 id 都认。
 *
 * - 每个台账会话首次落账时登记一行（conversation_id 先等于自身）；
 * - 浏览器侧会话收到带 sessionId 的 session.state 帧时，把它归并到该 core 会话 id 名下；
 * - 存量由 v25 迁移按 session.state 帧回填。
 * 全部同步小语句（每段对话一两次），失败由调用方吞掉——台账是旁路。
 */
import type Database from 'better-sqlite3';

/** 一段对话：归属 id + 成员台账会话 + 最早一行台账的 rowid（判老用）。 */
export interface WireConversation {
  conversationId: string;
  members: string[];
  firstEventId: number;
}

/** 台账会话首次落账：登记（已登记则不动）。 */
export function registerWireSession(db: Database.Database, sessionId: string, firstEventId: number, createdAt: number): void {
  db.prepare(
    `INSERT OR IGNORE INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(sessionId, sessionId, firstEventId, createdAt);
}

/** 浏览器侧台账会话 → 归并到 core 会话 id 名下（未登记则补登记）。 */
export function linkWireConversation(
  db: Database.Database,
  wireSessionId: string,
  conversationId: string,
  eventId: number,
  createdAt: number,
): void {
  db.prepare(
    `INSERT INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(wire_session_id) DO UPDATE SET conversation_id = excluded.conversation_id`,
  ).run(wireSessionId, conversationId, eventId, createdAt);
}

/** 全部对话（按最早一行台账先后，旧→新）。 */
export function listWireConversations(db: Database.Database): WireConversation[] {
  const rows = db
    .prepare('SELECT wire_session_id, conversation_id, first_event_id FROM wire_conversations ORDER BY first_event_id ASC')
    .all() as Array<{ wire_session_id: string; conversation_id: string; first_event_id: number }>;
  const byConversation = new Map<string, WireConversation>();
  for (const row of rows) {
    const existing = byConversation.get(row.conversation_id);
    if (existing === undefined) {
      byConversation.set(row.conversation_id, {
        conversationId: row.conversation_id,
        members: [row.wire_session_id],
        firstEventId: row.first_event_id,
      });
    } else {
      existing.members.push(row.wire_session_id);
      existing.firstEventId = Math.min(existing.firstEventId, row.first_event_id);
    }
  }
  return [...byConversation.values()].sort((a, b) => a.firstEventId - b.firstEventId);
}

/** 删除一段对话的全部台账行与归属登记。 */
export function deleteWireConversation(db: Database.Database, conversation: WireConversation): void {
  const removeEvents = db.prepare('DELETE FROM wire_events WHERE session_id = ?');
  for (const member of conversation.members) removeEvents.run(member);
  db.prepare('DELETE FROM wire_conversations WHERE conversation_id = ?').run(conversation.conversationId);
}

/** 按 core 会话 id 找它的浏览器侧台账会话（最近一段；没有回 undefined）。 */
export function findLinkedWireSession(db: Database.Database, conversationId: string): string | undefined {
  const row = db
    .prepare(
      `SELECT wire_session_id FROM wire_conversations
       WHERE conversation_id = ? AND wire_session_id != ? ORDER BY first_event_id DESC LIMIT 1`,
    )
    .get(conversationId, conversationId) as { wire_session_id: string } | undefined;
  return row?.wire_session_id;
}
