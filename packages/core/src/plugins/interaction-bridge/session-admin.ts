/**
 * 会话管理（分组 / 归档 / 删除）的 SQL 落点——interaction-bridge 的 InteractionBridgeCenter 只留薄转发，
 * 判「进行中」、跨插件的内存缓存清理与磁盘删除由 Center 粘合（见 index.ts deleteSession）。
 *
 * 表结构（sqlite.ts migrate 末尾按存在性补齐、不占 user_version）：
 * - sessions.group_id：所属分组（NULL = 虚拟的默认分组；指向已不存在的分组也按默认分组显示）；
 * - sessions.archived_at：归档时间（NULL = 未归档）；只是从侧栏主列表收起，不动 pinned / 清理口径、不动 updated_at
 *   （updated_at 兼作已结束会话的 endedAt）；
 * - session_groups：用户自建分组（id / name / sort_order / created_at / updated_at）。
 *
 * 删除（不可恢复）：单事务删掉会话自身的全部记录（含 fork 副本，按 parent_id 递归），磁盘文件在提交后删；
 * 跨会话资产（memory_l1/l2、canvas_templates、rules、todos、cron_jobs、configs …）一律不动。逐表口径见 deleteSessionRows。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  AdminValidationError,
  DEFAULT_SESSION_GROUP_ID,
  SESSION_GROUP_NAME_MAX,
  type SessionArchivedFilter,
  type SessionGroupItem,
  type SessionGroupMutation,
  type SessionMutationResult,
} from '@cpmo/protocol';

/** 分组 id 前缀（同 sess_ / task_ / cv_ 的口径：前缀 + 8 位随机）。 */
export const SESSION_GROUP_ID_PREFIX = 'grp_';

/** 后台任务终态（与 brain 的 isTerminal 同口径）；此外的状态（pending / running / waiting_tool / paused / cancelling）都算「未结束」。 */
export const TERMINAL_TASK_STATUSES: readonly string[] = ['done', 'failed', 'cancelled', 'destroyed'];

/** 子智能体运行「未结束」（agent-runner run-store 的 ACTIVE_SQL 同口径）。 */
const ACTIVE_AGENT_RUN_STATUSES: readonly string[] = ['queued', 'running'];

interface SessionGroupRow {
  id: string;
  name: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

function toGroupItem(row: SessionGroupRow): SessionGroupItem {
  return { id: row.id, name: row.name, sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at };
}

/** 数组参数一律经 json_each 传（不拼占位符，不受变量数上限影响）。 */
function jsonList(values: readonly string[]): string {
  return JSON.stringify(values);
}

const IN_LIST = '(SELECT value FROM json_each(?))';

function hasTable(db: Database.Database, table: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((item) => item.name === column);
}

// ─────────────────────────────────────────────────────────────
// 列表 / 归一
// ─────────────────────────────────────────────────────────────

/** GET /sessions?archived= 的 SQL 过滤（在 SQL 里滤，limit 对过滤后的结果生效）。 */
export function archivedWhere(filter: SessionArchivedFilter | undefined): string {
  if (filter === 'exclude') return 'WHERE archived_at IS NULL';
  if (filter === 'only') return 'WHERE archived_at IS NOT NULL';
  return '';
}

/** 会话行（新→旧，按 archived 过滤）。 */
export function listSessionRows<T>(db: Database.Database, limit: number, filter: SessionArchivedFilter | undefined): T[] {
  return db.prepare(`SELECT * FROM sessions ${archivedWhere(filter)} ORDER BY created_at DESC LIMIT ?`).all(limit) as T[];
}

/** 列表里显示的分组 id：NULL / 指向已不存在的分组 → 默认分组。 */
export function effectiveGroupId(db: Database.Database, groupId: string | null | undefined): string {
  if (groupId === null || groupId === undefined || groupId === '' || groupId === DEFAULT_SESSION_GROUP_ID) return DEFAULT_SESSION_GROUP_ID;
  return db.prepare('SELECT 1 FROM session_groups WHERE id = ?').get(groupId) !== undefined ? groupId : DEFAULT_SESSION_GROUP_ID;
}

/** 分组名归一：trim 后 1..SESSION_GROUP_NAME_MAX 个字（按 Unicode 码点数）；不合法返回 undefined。 */
export function normalizeGroupName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= SESSION_GROUP_NAME_MAX ? trimmed : undefined;
}

function requireGroupName(name: string): string {
  const normalized = normalizeGroupName(name);
  if (normalized === undefined) throw new AdminValidationError(`分组名称需为 1–${SESSION_GROUP_NAME_MAX} 个字`);
  return normalized;
}

// ─────────────────────────────────────────────────────────────
// 分组 CRUD
// ─────────────────────────────────────────────────────────────

/** 用户自建分组（不含默认分组），按 sort_order、created_at 升序。 */
export function listSessionGroups(db: Database.Database): SessionGroupItem[] {
  const rows = db
    .prepare('SELECT id, name, sort_order, created_at, updated_at FROM session_groups ORDER BY sort_order ASC, created_at ASC, id ASC')
    .all() as SessionGroupRow[];
  return rows.map(toGroupItem);
}

/** 同名分组（忽略大小写；excludeId = 改名时排除自己）。分组表很小，取全表在 JS 里比（SQLite lower() 只认 ASCII）。 */
function duplicateGroup(db: Database.Database, name: string, excludeId?: string): boolean {
  const target = name.toLowerCase();
  const rows = db.prepare('SELECT id, name FROM session_groups').all() as Array<{ id: string; name: string }>;
  return rows.some((row) => row.id !== excludeId && row.name.toLowerCase() === target);
}

/** 新建分组：sortOrder = 当前最大 + 1；同名（忽略大小写）→ duplicate。名称不合法抛 AdminValidationError（路由先校验成 400）。 */
export function createSessionGroup(db: Database.Database, rawName: string, now: number = Date.now()): SessionGroupMutation {
  const name = requireGroupName(rawName);
  return db.transaction((): SessionGroupMutation => {
    if (duplicateGroup(db, name)) return { ok: false, reason: 'duplicate' };
    const max = db.prepare('SELECT MAX(sort_order) AS m FROM session_groups').get() as { m: number | null };
    const row: SessionGroupRow = {
      id: `${SESSION_GROUP_ID_PREFIX}${randomUUID().slice(0, 8)}`,
      name,
      sort_order: (max.m ?? 0) + 1,
      created_at: now,
      updated_at: now,
    };
    db.prepare('INSERT INTO session_groups (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      row.id,
      row.name,
      row.sort_order,
      row.created_at,
      row.updated_at,
    );
    return { ok: true, group: toGroupItem(row) };
  })();
}

/** 重命名分组：不存在 → not_found；与别的分组同名（忽略大小写）→ duplicate；只改大小写允许。 */
export function renameSessionGroup(db: Database.Database, groupId: string, rawName: string, now: number = Date.now()): SessionGroupMutation {
  const name = requireGroupName(rawName);
  return db.transaction((): SessionGroupMutation => {
    const row = db.prepare('SELECT id, name, sort_order, created_at, updated_at FROM session_groups WHERE id = ?').get(groupId) as
      | SessionGroupRow
      | undefined;
    if (row === undefined) return { ok: false, reason: 'not_found' };
    if (duplicateGroup(db, name, groupId)) return { ok: false, reason: 'duplicate' };
    db.prepare('UPDATE session_groups SET name = ?, updated_at = ? WHERE id = ?').run(name, now, groupId);
    return { ok: true, group: toGroupItem({ ...row, name, updated_at: now }) };
  })();
}

/** 删除分组：组内会话（含已归档的）group_id 置 NULL 回默认分组，返回移回的会话数；不存在（含 'default'）返回 undefined。 */
export function deleteSessionGroup(db: Database.Database, groupId: string): { movedSessions: number } | undefined {
  return db.transaction((): { movedSessions: number } | undefined => {
    if (db.prepare('SELECT 1 FROM session_groups WHERE id = ?').get(groupId) === undefined) return undefined;
    const moved = db.prepare('UPDATE sessions SET group_id = NULL WHERE group_id = ?').run(groupId).changes;
    db.prepare('DELETE FROM session_groups WHERE id = ?').run(groupId);
    return { movedSessions: moved };
  })();
}

// ─────────────────────────────────────────────────────────────
// 会话：移动分组 / 归档 / 开局分组
// ─────────────────────────────────────────────────────────────

function sessionExists(db: Database.Database, sessionId: string): boolean {
  return db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId) !== undefined;
}

/** 移动到分组：groupId = 'default' 即回默认分组（置 NULL）；会话不存在 → not_found；分组不存在 → group_not_found。 */
export function setSessionGroup(db: Database.Database, sessionId: string, groupId: string): SessionMutationResult {
  if (!sessionExists(db, sessionId)) return 'not_found';
  if (groupId === DEFAULT_SESSION_GROUP_ID) {
    db.prepare('UPDATE sessions SET group_id = NULL WHERE id = ?').run(sessionId);
    return 'ok';
  }
  if (db.prepare('SELECT 1 FROM session_groups WHERE id = ?').get(groupId) === undefined) return 'group_not_found';
  db.prepare('UPDATE sessions SET group_id = ? WHERE id = ?').run(groupId, sessionId);
  return 'ok';
}

/**
 * 归档开关：只写 archived_at（重复归档保留第一次的时间），不动 updated_at / pinned。
 * 进行中的会话（isActive 判定）不能归档 → active；取消归档不受限。
 */
export function setSessionArchived(
  db: Database.Database,
  sessionId: string,
  archived: boolean,
  isActive: (sessionId: string) => boolean,
  now: number = Date.now(),
): SessionMutationResult {
  if (!sessionExists(db, sessionId)) return 'not_found';
  if (archived && isActive(sessionId)) return 'active';
  if (archived) db.prepare('UPDATE sessions SET archived_at = COALESCE(archived_at, ?) WHERE id = ?').run(now, sessionId);
  else db.prepare('UPDATE sessions SET archived_at = NULL WHERE id = ?').run(sessionId);
  return 'ok';
}

/**
 * session.start 带 groupId：不是 'default' 且分组存在 → 落 group_id（'applied'）；缺省 / 'default' → 'default'；
 * 分组不存在 → 'missing'（静默回落默认分组，调用方可记日志）。
 */
export function applyStartGroup(db: Database.Database, sessionId: string, groupId: string | undefined): 'applied' | 'default' | 'missing' {
  if (groupId === undefined || groupId === '' || groupId === DEFAULT_SESSION_GROUP_ID) return 'default';
  if (db.prepare('SELECT 1 FROM session_groups WHERE id = ?').get(groupId) === undefined) return 'missing';
  db.prepare('UPDATE sessions SET group_id = ? WHERE id = ?').run(groupId, sessionId);
  return 'applied';
}

// ─────────────────────────────────────────────────────────────
// 删除（不可恢复）
// ─────────────────────────────────────────────────────────────

/** 一次删除的范围（事务前收集；事务内按它删，提交后按它清内存缓存与磁盘）。 */
export interface SessionDeletionPlan {
  /** 根会话 + 它的 fork 副本（parent_id 递归），根在前。 */
  sessionIds: string[];
  /** 这些会话名下的后台任务（brain_tasks.session_id）+ 它们派出的子任务（parent_task_id 递归）。 */
  taskIds: string[];
  /** wire 台账成员：模型侧（= core 会话 id）+ 归并到这些会话名下的浏览器侧 interaction-*（wire_conversations）。 */
  wireSessionIds: string[];
  /** 录音文件（utterances.audio_path，相对 recordings 根；空串不收）。 */
  audioPaths: string[];
}

/** 根会话 + fork 副本（按 parent_id 广度优先递归；防环）。根不存在返回 undefined。 */
export function collectSessionTree(db: Database.Database, rootId: string): string[] | undefined {
  if (!sessionExists(db, rootId)) return undefined;
  const children = db.prepare('SELECT id FROM sessions WHERE parent_id = ?');
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const row of children.all(current) as Array<{ id: string }>) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      queue.push(row.id);
    }
  }
  return [...seen];
}

/** 会话名下的后台任务（含子任务递归；子任务本就继承 session_id，这里再按 parent_task_id 兜一层）。 */
export function collectSessionTasks(db: Database.Database, sessionIds: readonly string[]): string[] {
  if (!hasTable(db, 'brain_tasks')) return [];
  const seen = new Set<string>(
    (db.prepare(`SELECT id FROM brain_tasks WHERE session_id IN ${IN_LIST}`).all(jsonList(sessionIds)) as Array<{ id: string }>).map(
      (row) => row.id,
    ),
  );
  if (!hasColumn(db, 'brain_tasks', 'parent_task_id')) return [...seen];
  const children = db.prepare('SELECT id FROM brain_tasks WHERE parent_task_id = ?');
  const queue = [...seen];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const row of children.all(current) as Array<{ id: string }>) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      queue.push(row.id);
    }
  }
  return [...seen];
}

/** 库里还没结束的后台任务（状态不在终态集合里：含 paused / cancelling）。 */
export function unfinishedTaskIds(db: Database.Database, taskIds: readonly string[]): string[] {
  if (taskIds.length === 0 || !hasTable(db, 'brain_tasks')) return [];
  return (
    db
      .prepare(`SELECT id FROM brain_tasks WHERE id IN ${IN_LIST} AND status NOT IN ${IN_LIST}`)
      .all(jsonList(taskIds), jsonList(TERMINAL_TASK_STATUSES)) as Array<{ id: string }>
  ).map((row) => row.id);
}

/** 还没结束的子智能体运行（executor_runs.agent_status 为 queued / running；agent-runner 没补过列的库视为没有）。 */
export function unfinishedAgentRuns(db: Database.Database, sessionIds: readonly string[], taskIds: readonly string[]): number {
  if (!hasTable(db, 'executor_runs') || !hasColumn(db, 'executor_runs', 'agent_status')) return 0;
  const bySession = hasColumn(db, 'executor_runs', 'session_id') ? ` OR session_id IN ${IN_LIST}` : '';
  const params: unknown[] = [jsonList(ACTIVE_AGENT_RUN_STATUSES), jsonList(taskIds)];
  if (bySession !== '') params.push(jsonList(sessionIds));
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM executor_runs WHERE agent_status IN ${IN_LIST} AND (task_id IN ${IN_LIST}${bySession})`)
    .get(...params) as { n: number };
  return row.n;
}

/** 收集删除范围（根会话不存在返回 undefined）。只读，不改库。 */
export function planSessionDeletion(db: Database.Database, rootId: string): SessionDeletionPlan | undefined {
  const sessionIds = collectSessionTree(db, rootId);
  if (sessionIds === undefined) return undefined;
  const ids = jsonList(sessionIds);
  const taskIds = collectSessionTasks(db, sessionIds);
  const wire = new Set<string>(sessionIds);
  if (hasTable(db, 'wire_conversations')) {
    const members = db
      .prepare(`SELECT wire_session_id FROM wire_conversations WHERE conversation_id IN ${IN_LIST}`)
      .all(ids) as Array<{ wire_session_id: string }>;
    for (const row of members) wire.add(row.wire_session_id);
  }
  const audioPaths = hasTable(db, 'utterances')
    ? (
        db.prepare(`SELECT audio_path FROM utterances WHERE session_id IN ${IN_LIST} AND audio_path != ''`).all(ids) as Array<{
          audio_path: string;
        }>
      ).map((row) => row.audio_path)
    : [];
  return { sessionIds, taskIds, wireSessionIds: [...wire], audioPaths };
}

/**
 * 级联删除（单事务）。逐表口径：
 * - 以会话 id 归属：units / utterances / session_transcript / tool_call_log（前台调用 + 后台任务自己的调用都带 session_id）/
 *   metrics_events / trace_spans / session_rotations；
 * - 会话 id 或该会话后台任务 id 归属：bus_messages（session_id / body_ref=任务 id）、metrics_events（ref_id=任务 id）、
 *   canvas_instances、content_blocks、brain_task_events、executor_runs（task_id；有 agent-runner 补的 session_id 列时也按它）；
 * - brain_tasks：上面收集到的任务（含子任务）；
 * - wire_events / wire_conversations：台账成员（模型侧 sess_* + 浏览器侧 interaction-*）的全部行与归属登记；
 * - sessions：根会话 + fork 副本。
 * 缺表（残缺库）跳过；返回每张表删掉的行数。
 */
export function deleteSessionRows(db: Database.Database, plan: SessionDeletionPlan): Record<string, number> {
  const sessions = jsonList(plan.sessionIds);
  const tasks = jsonList(plan.taskIds);
  const wire = jsonList(plan.wireSessionIds);
  const steps: Array<{ table: string; where: string; params: unknown[]; column?: string }> = [
    { table: 'units', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'utterances', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'session_transcript', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'tool_call_log', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'bus_messages', where: `session_id IN ${IN_LIST} OR body_ref IN ${IN_LIST}`, params: [sessions, tasks] },
    { table: 'metrics_events', where: `session_id IN ${IN_LIST} OR ref_id IN ${IN_LIST}`, params: [sessions, tasks] },
    { table: 'trace_spans', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'session_rotations', where: `session_id IN ${IN_LIST}`, params: [sessions] },
    { table: 'canvas_instances', where: `session_id IN ${IN_LIST} OR task_id IN ${IN_LIST}`, params: [sessions, tasks] },
    { table: 'content_blocks', where: `session_id IN ${IN_LIST} OR task_id IN ${IN_LIST}`, params: [sessions, tasks] },
    { table: 'brain_task_events', where: `session_id IN ${IN_LIST} OR task_id IN ${IN_LIST}`, params: [sessions, tasks] },
    { table: 'executor_runs', where: `task_id IN ${IN_LIST}`, params: [tasks] },
    { table: 'executor_runs', where: `session_id IN ${IN_LIST}`, params: [sessions], column: 'session_id' },
    { table: 'brain_tasks', where: `id IN ${IN_LIST}`, params: [tasks] },
    { table: 'wire_events', where: `session_id IN ${IN_LIST}`, params: [wire] },
    { table: 'wire_conversations', where: `wire_session_id IN ${IN_LIST} OR conversation_id IN ${IN_LIST}`, params: [wire, sessions] },
    { table: 'sessions', where: `id IN ${IN_LIST}`, params: [sessions] },
  ];
  return db.transaction((): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const step of steps) {
      if (!hasTable(db, step.table)) continue;
      if (step.column !== undefined && !hasColumn(db, step.table, step.column)) continue;
      const changes = db.prepare(`DELETE FROM ${step.table} WHERE ${step.where}`).run(...step.params).changes;
      counts[step.table] = (counts[step.table] ?? 0) + changes;
    }
    return counts;
  })();
}

/** 路径必须落在根目录之内（不能是根本身），防 audio_path / 会话 id 里的 .. 穿越。 */
function insideRoot(root: string, target: string): string | undefined {
  const resolvedRoot = path.resolve(root);
  const abs = path.resolve(resolvedRoot, target);
  return abs !== resolvedRoot && abs.startsWith(resolvedRoot + path.sep) ? abs : undefined;
}

/**
 * 提交后删录音：每个会话目录（<root>/<sessionId>，与 recording 容量清理同一删法 rmSync recursive+force）+
 * 不在会话目录下的零散录音文件（老数据兜底）。失败吞掉——库已删干净，磁盘残留只占空间。
 */
export function removeRecordingFiles(root: string, plan: SessionDeletionPlan): { removedDirs: number } {
  let removedDirs = 0;
  for (const sessionId of plan.sessionIds) {
    const dir = insideRoot(root, sessionId);
    if (dir === undefined) continue;
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removedDirs += 1;
      }
    } catch {
      // 旁路：残留目录只占空间
    }
  }
  for (const relative of plan.audioPaths) {
    const file = insideRoot(root, relative);
    if (file === undefined) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // 同上
    }
  }
  return { removedDirs };
}
