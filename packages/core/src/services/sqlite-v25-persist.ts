/**
 * schema v25（任务过程全持久化线）：守卫式迁移——由 sqlite.ts 在「迁移前 user_version < 25」或判定漏跑过
 * （v25PersistMissed）时调用一次，
 * 段内一律幂等（IF NOT EXISTS / 列存在判断），与其他开发线的 v24/v26/v27 按版本号共存、合并顺序无关。
 *
 * - brain_task_events：任务中间消息全量（进度 / 工具调用 / 工具结果 / 模型文本 / 推理内容 / 追加指令…），
 *   重启与对话结束后可回放；内存环只留最近 128 条。
 * - session_transcript：会话转写（按回合聚合：键入 / 语音识别 / 模型口播 / 思考轨 / 系统提示，一回合一行）。
 * - wire_conversations：wire 台账会话 → 所属对话（浏览器侧 interaction-* 与模型侧 sess_* 归并到同一个
 *   core 会话 id），环形保留按对话计数、保留豁免两种 id 都认；存量从现有台账回填。
 * - sessions.end_reason：非正常结束原因（interrupted=进程退出时未收口，下次启动补收口）。
 * - wire-ledger.maxSessions：从未被改过的旧默认种子（50 个台账会话）改成新默认（200 段对话）。
 */
import type Database from 'better-sqlite3';
import { WIRE_LEDGER_DEFAULT_MAX_SESSIONS, WIRE_LEDGER_LEGACY_MAX_SESSIONS } from '../constants';

export const SCHEMA_V25_PERSIST = 25;

const V25_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS brain_task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    session_id TEXT,
    ts INTEGER NOT NULL,
    iteration INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    payload_json TEXT,
    UNIQUE (task_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_brain_task_events_session ON brain_task_events(session_id, id);
  CREATE INDEX IF NOT EXISTS idx_brain_task_events_ts ON brain_task_events(ts);

  CREATE TABLE IF NOT EXISTS session_transcript (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    role TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    unit_index INTEGER,
    turn_id TEXT,
    meta_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_session_transcript_session ON session_transcript(session_id, id);
  CREATE INDEX IF NOT EXISTS idx_session_transcript_ts ON session_transcript(ts);

  CREATE TABLE IF NOT EXISTS wire_conversations (
    wire_session_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    first_event_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wire_conversations_conversation ON wire_conversations(conversation_id);
`;

function hasTable(db: Database.Database, table: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((item) => item.name === column);
}

/**
 * 存量台账回填：每个台账会话登记一行；浏览器侧会话按 session.state 帧里的 core 会话 id 归并。
 * session.state 帧逐行迭代读（不 .all() 一次性读进内存——大库里这类帧有几十万行）；迭代期间同一连接不能执行
 * 别的语句，所以先只记下「台账会话 → core 会话」的映射（每个台账会话一条），迭代完再统一写回。
 */
function backfillWireConversations(db: Database.Database): void {
  db.exec(`
    INSERT OR IGNORE INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at)
    SELECT session_id, session_id, MIN(id), MIN(created_at) FROM wire_events GROUP BY session_id;
  `);
  const states = db.prepare(
    `SELECT session_id, event_json FROM wire_events
     WHERE event_type = 'session.state' AND event_json LIKE '%"sessionId":"%' ORDER BY id ASC`,
  );
  const links = new Map<string, string>();
  for (const row of states.iterate() as IterableIterator<{ session_id: string; event_json: string }>) {
    if (links.has(row.session_id)) continue;
    let coreSessionId: unknown;
    try {
      coreSessionId = (JSON.parse(row.event_json) as { sessionId?: unknown }).sessionId;
    } catch {
      continue; // 坏行跳过：台账是旁路数据，回填不能拦住启动
    }
    if (typeof coreSessionId !== 'string' || coreSessionId === '' || coreSessionId === row.session_id) continue;
    links.set(row.session_id, coreSessionId);
  }
  const link = db.prepare('UPDATE wire_conversations SET conversation_id = ? WHERE wire_session_id = ?');
  for (const [wireSessionId, coreSessionId] of links) link.run(coreSessionId, wireSessionId);
}

/**
 * v25 补跑判定（user_version 已 ≥ 25 却从没跑过本段：只跑过主动性线分支（v26）的开发库，或合入持久化线之前
 * 集成分支建的库）：本段建的 brain_task_events 表不在。表只由本段创建，判定不会误伤跑过的库。
 */
export function v25PersistMissed(db: Database.Database): boolean {
  return !hasTable(db, 'brain_task_events');
}

/**
 * 依赖的既有表（sessions / brain_tasks / wire_events / configs）逐一判在——正常库都在，
 * 判在只为让「残缺旧库」（测试构造的半截库、被裁剪过的库）也能升上来，不因一张表缺失卡住启动。
 */
export function migrateV25Persist(db: Database.Database): void {
  db.exec(V25_TABLES_SQL);
  if (hasTable(db, 'brain_tasks')) {
    // 任务台账翻页（GET /tasks?before=&limit=：按 created_at 新→旧，翻到 200 条回灌之外的历史任务）
    db.exec('CREATE INDEX IF NOT EXISTS idx_brain_tasks_created ON brain_tasks(created_at, id)');
  }
  if (hasTable(db, 'sessions') && !hasColumn(db, 'sessions', 'end_reason')) {
    db.exec('ALTER TABLE sessions ADD COLUMN end_reason TEXT');
  }
  if (hasTable(db, 'wire_events')) backfillWireConversations(db);
  if (hasTable(db, 'configs')) {
    // 保留口径改为按对话计数：只改从未被设置页 / API 写过的旧默认种子（version=1，同 v22 口径）
    db.prepare(
      `UPDATE configs SET value_json = ?, updated_at = ?
       WHERE namespace = 'wire-ledger' AND key = 'maxSessions' AND value_json = ? AND version = 1`,
    ).run(String(WIRE_LEDGER_DEFAULT_MAX_SESSIONS), Date.now(), String(WIRE_LEDGER_LEGACY_MAX_SESSIONS));
  }
}
