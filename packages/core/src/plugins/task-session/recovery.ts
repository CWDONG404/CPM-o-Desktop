/**
 * 启动收口：上次进程退出 / 崩溃时仍为 active（或 paused）的会话——本进程里不可能有活着的会话，
 * 它们都是僵尸（实库里有十几条永远「进行中」的会话）。启动时统一改为 closed：
 * - updated_at（即会话列表的 endedAt）取该会话**最后一次活动时间**：unit 节拍 / 语音段 / 工具调用 /
 *   wire 台账（含同一段对话的浏览器侧台账）/ 会话转写 / 后台任务 / 任务过程事件里最晚的一个，都没有则用创建时间；
 * - end_reason='interrupted'（v25 列）：界面可区分「正常结束」与「进程退出时没收口」。
 * 每个来源单独查、单独吞错（残缺旧库少一张表 / 一列不影响其余来源），整体失败不反噬装配。
 *
 * 「被重启收口的任务」不算活动：brain 的目录序在 task-session 之前，它的启动回灌先把未落终态的任务收口为
 * failed，并把 brain_tasks.updated_at 改成**这次启动的时刻**（旧版 main / 0.1.4 的回灌同样如此，只是那时没有
 * cancel_reason 列，只能靠写进 error 的那句说明认出来）。直接取 MAX(updated_at) 会把会话结束时间算到启动时刻
 * （实库里 6 分钟的会话被算成 87 小时）。所以这类行取发起时刻 created_at；任务过程事件里收口时补的那条 failed
 * 进度，修复前的版本把它打在启动时刻（ts ≥ 收口后的 updated_at），同样剔除——修复后它打在收口前的最后活动时刻。
 *
 * 存量修复（repairRestartInflatedSessionEnds）：已经按旧口径收口、结束时间恰好等于某个被重启收口任务的
 * updated_at 的会话（这个指纹只可能来自被污染的来源），按上面的口径重算，只往前改不往后改。指纹在修好后即消失，
 * 所以每次启动跑一遍也是幂等的（只多一条带索引的查询）。
 */
import type Database from 'better-sqlite3';
import { CANCEL_ERROR_NOTICES } from '../brain/task-stop';

/** 非正常结束原因：进程退出时会话未收口，下次启动补收口。 */
export const SESSION_END_REASON_INTERRUPTED = 'interrupted';

/**
 * 旧版（main / 0.1.4）重启收口写进 brain_tasks.error 的说明。那时还没有 cancel_reason 列，
 * 只能靠这句文案认出「被重启收口」的行；新版收口统一带 cancel_reason='restart'。
 */
export const LEGACY_RESTART_NOTICE = '任务模型重启，任务中断（重启前的进度已丢失，需要重新发起）';

/** brain_tasks 行（别名 b）是被重启收口的：updated_at 是那次启动的时刻，不是活动时间。NULL 一律按不是。 */
const RESTART_CLOSED = `(COALESCE(b.cancel_reason, '') = 'restart' OR COALESCE(b.error, '') = @legacy)`;
/** 同上，给没有 cancel_reason 列的残缺旧库用。 */
const RESTART_CLOSED_LEGACY_ONLY = `(COALESCE(b.error, '') = @legacy)`;

const taskActivitySql = (restartClosed: string): string =>
  `SELECT MAX(CASE WHEN ${restartClosed} THEN b.created_at ELSE b.updated_at END) AS t
   FROM brain_tasks b WHERE b.session_id = @id`;
const taskEventActivitySql = (restartClosed: string): string =>
  `SELECT MAX(e.ts) AS t FROM brain_task_events e LEFT JOIN brain_tasks b ON b.id = e.task_id
   WHERE e.session_id = @id AND NOT (b.id IS NOT NULL AND ${restartClosed} AND e.ts >= b.updated_at)`;

/**
 * 会话最后活动时间的各来源（同一会话 id 绑定 @id）。每个来源是一组候选 SQL：从前往后试，第一条能执行的生效
 * （后面的候选给缺列 / 缺表的残缺旧库兜底）。
 */
const LAST_ACTIVITY_SOURCES: ReadonlyArray<readonly string[]> = [
  ['SELECT MAX(created_at) AS t FROM units WHERE session_id = @id'],
  ['SELECT MAX(started_at + duration_ms) AS t FROM utterances WHERE session_id = @id'],
  ['SELECT MAX(created_at) AS t FROM tool_call_log WHERE session_id = @id'],
  ['SELECT MAX(created_at) AS t FROM wire_events WHERE session_id = @id'],
  [
    `SELECT MAX(w.created_at) AS t FROM wire_events w
     JOIN wire_conversations c ON c.wire_session_id = w.session_id WHERE c.conversation_id = @id`,
  ],
  ['SELECT MAX(ts) AS t FROM session_transcript WHERE session_id = @id'],
  // 后台任务：被重启收口的行取发起时刻
  [taskActivitySql(RESTART_CLOSED), taskActivitySql(RESTART_CLOSED_LEGACY_ONLY)],
  // 任务过程事件：剔除被重启收口任务在收口那一刻补的进度（修复前打在启动时刻）
  [
    taskEventActivitySql(RESTART_CLOSED),
    taskEventActivitySql(RESTART_CLOSED_LEGACY_ONLY),
    'SELECT MAX(ts) AS t FROM brain_task_events WHERE session_id = @id',
  ],
];

/** 会话最后一次活动时间（各来源取最晚；都没有回 undefined）。 */
export function lastActivityAt(db: Database.Database, sessionId: string): number | undefined {
  let latest: number | undefined;
  const params = { id: sessionId, legacy: LEGACY_RESTART_NOTICE };
  for (const candidates of LAST_ACTIVITY_SOURCES) {
    for (const sql of candidates) {
      let value: unknown;
      try {
        value = (db.prepare(sql).get(params) as { t: unknown } | undefined)?.t;
      } catch {
        continue; // 该候选用到的表 / 列缺失（残缺旧库）：试下一条
      }
      if (typeof value === 'number' && Number.isFinite(value) && (latest === undefined || value > latest)) latest = value;
      break;
    }
  }
  return latest;
}

/** 收口全部僵尸会话，返回收口条数。 */
export function closeInterruptedSessions(db: Database.Database): number {
  const zombies = db
    .prepare(`SELECT id, created_at, updated_at FROM sessions WHERE status IN ('active', 'paused')`)
    .all() as Array<{ id: string; created_at: number; updated_at: number }>;
  if (zombies.length === 0) return 0;
  let close: Database.Statement;
  let withReason = true;
  try {
    close = db.prepare(
      `UPDATE sessions SET status = 'closed', end_reason = ?, updated_at = ? WHERE id = ? AND status IN ('active', 'paused')`,
    );
  } catch {
    withReason = false; // 没有 end_reason 列（迁移未到 v25 的残缺库）：只收口状态
    close = db.prepare(`UPDATE sessions SET status = 'closed', updated_at = ? WHERE id = ? AND status IN ('active', 'paused')`);
  }
  let closed = 0;
  db.transaction(() => {
    for (const zombie of zombies) {
      const endedAt = Math.max(zombie.created_at, lastActivityAt(db, zombie.id) ?? zombie.created_at);
      const changes = withReason
        ? close.run(SESSION_END_REASON_INTERRUPTED, endedAt, zombie.id).changes
        : close.run(endedAt, zombie.id).changes;
      closed += changes;
    }
  })();
  return closed;
}

/**
 * 启动收口没闭合的前台工具调用：上次进程退出时 tool_call_log 里仍是 running 的行（前台调用检出即插行、回填时才收口）——
 * 本进程里不可能再回填它们。收成 cancelled（停止原因的说法「服务重启，任务中断」），送达方式记 undelivered
 * （训练数据导出据此不落回填段；会话详情显示「被打断」，不再一直「执行中」）。返回收口条数；没有 close_kind 列的残缺库只收状态。
 */
export function closeInterruptedToolCalls(db: Database.Database): number {
  try {
    return db
      .prepare(`UPDATE tool_call_log SET status = 'cancelled', result = COALESCE(result, ?), close_kind = 'undelivered' WHERE status = 'running'`)
      .run(CANCEL_ERROR_NOTICES.restart).changes;
  } catch {
    try {
      return db.prepare(`UPDATE tool_call_log SET status = 'cancelled', result = COALESCE(result, ?) WHERE status = 'running'`).run(CANCEL_ERROR_NOTICES.restart).changes;
    } catch {
      return 0;
    }
  }
}

/**
 * 存量修复：旧口径收口的会话里，结束时间恰好等于本会话某个被重启收口任务的 updated_at（= 那次启动的时刻）的，
 * 按新口径重算；只在新值更早时改（不把任何会话往后挪，也不碰正常结束的会话）。返回改动条数。
 */
export function repairRestartInflatedSessionEnds(db: Database.Database): number {
  const candidatesSql = (restartClosed: string): string =>
    `SELECT s.id, s.created_at, s.updated_at FROM sessions s
     WHERE s.end_reason = '${SESSION_END_REASON_INTERRUPTED}' AND EXISTS (
       SELECT 1 FROM brain_tasks b WHERE b.session_id = s.id AND ${restartClosed} AND b.updated_at = s.updated_at)`;
  let suspects: Array<{ id: string; created_at: number; updated_at: number }> | undefined;
  for (const sql of [candidatesSql(RESTART_CLOSED), candidatesSql(RESTART_CLOSED_LEGACY_ONLY)]) {
    try {
      suspects = db.prepare(sql).all({ legacy: LEGACY_RESTART_NOTICE }) as typeof suspects;
      break;
    } catch {
      // 缺 cancel_reason 列试下一条；缺 end_reason 列 / brain_tasks 表的库没有可修的会话
    }
  }
  if (suspects === undefined || suspects.length === 0) return 0;
  const update = db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ? AND updated_at = ?');
  let repaired = 0;
  db.transaction(() => {
    for (const suspect of suspects ?? []) {
      const endedAt = Math.max(suspect.created_at, lastActivityAt(db, suspect.id) ?? suspect.created_at);
      if (endedAt < suspect.updated_at) repaired += update.run(endedAt, suspect.id, suspect.updated_at).changes;
    }
  })();
  return repaired;
}
