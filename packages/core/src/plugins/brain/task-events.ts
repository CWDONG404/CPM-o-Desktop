/**
 * 任务事件落库（brain_task_events，v25）：任务过程全持久化——进度 / 工具调用 / 工具结果 / 模型文本 /
 * 推理内容 / 追加指令…每条中间消息一行，重启与对话结束后都能回放。
 *
 * 分工：BrainCenter.publishTaskMessage 是中间消息唯一汇聚点，入内存环（最近 128 条，给实时界面）的同时
 * 经 append 落一行（同步小 INSERT，永不抛错——持久化是旁路，绝不反噬 ReAct）；读路径在内存环覆盖不到
 * after、任务不在内存（重启后 / 200 条回灌之外 / 终态淘汰之后）时回落 list；重启后 seq 从 maxSeq 续起、最新进度从库恢复。
 * 内容上限：库内 ≤8KB（UTF-8 字节，回放看全），messages(after) 回落时按调用方给的字符上限再截（与内存环同口径）。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type {
  BrainTaskMessage,
  BrainTaskMessageKind,
  BrainTaskMessageRole,
  BrainTaskProgress,
  BrainTaskToolRef,
  CardSpecLike,
  DelegationTaskOrigin,
  SessionTaskEventItem,
} from '@cpmo/protocol';
import { BRAIN_TASK_EVENT_CONTENT_MAX_BYTES, BRAIN_TASK_EVENTS_READ_MAX } from '../../constants';
import { pruneTaskEventRows, type TaskEventPruneOptions } from './event-retention';

interface TaskEventRow {
  id: number;
  task_id: string;
  seq: number;
  session_id: string | null;
  ts: number;
  iteration: number;
  role: string;
  kind: string;
  content: string;
  payload_json: string | null;
}

/** payload_json 结构：既有结构体（卡片 / 进度）+ 工具标识。 */
interface TaskEventPayload {
  card?: CardSpecLike;
  progress?: BrainTaskProgress;
  tool?: BrainTaskToolRef;
}

/** brain_tasks 行（重启回灌 / 不在内存时的单任务回落 / 翻页共用）。 */
export interface BrainTaskRow {
  id: string;
  session_id: string | null;
  request: string;
  mode: string;
  status: string;
  rounds: number;
  result: string | null;
  error: string | null;
  /** 停止原因（打断中止线 brain_tasks.cancel_reason；启动时按列存在性补列，任何库都有这一列）。 */
  cancel_reason: string | null;
  /** 父任务（编排线 brain_tasks.parent_task_id：run_subtask 派出的子任务；顶层任务为 NULL。同样按列存在性补列）。 */
  parent_task_id: string | null;
  /**
   * 任务来源 JSON（定时执行线 brain_tasks.origin：定时任务到点发起的 = {"kind":"cron","jobId":"..."}；
   * 前台 / 对外接口委派为 NULL。同样按列存在性补列）。读取一律经 parseTaskOrigin（坏 JSON / 形状不对忽略）。
   */
  origin: string | null;
  created_at: number;
  updated_at: number;
}

const TASK_COLUMNS =
  'id, session_id, request, mode, status, rounds, result, error, cancel_reason, parent_task_id, origin, created_at, updated_at';
const EVENT_COLUMNS = 'id, task_id, seq, session_id, ts, iteration, role, kind, content, payload_json';

/** brain_tasks.origin 的合法形状（目前只有定时任务一种来源）。 */
const taskOriginSchema = z.object({ kind: z.literal('cron'), jobId: z.string().min(1) });

/** brain_tasks.origin 落库形态（JSON）；没有来源时为 NULL。 */
export function serializeTaskOrigin(origin: DelegationTaskOrigin | undefined): string | null {
  return origin !== undefined ? JSON.stringify({ kind: origin.kind, jobId: origin.jobId }) : null;
}

/** brain_tasks.origin → 任务来源；NULL / 坏 JSON / 形状不对（老版本、手改库）一律视为没有来源。 */
export function parseTaskOrigin(raw: string | null | undefined): DelegationTaskOrigin | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  try {
    const parsed = taskOriginSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { kind: parsed.data.kind, jobId: parsed.data.jobId } : undefined;
  } catch {
    return undefined;
  }
}

/** 按 UTF-8 字节截断（退到字符边界，不留半个多字节字符）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text; // 每个 UTF-16 单元至多 3 字节：短文本免编码
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1; // 落在续字节上：退到字符起点
  return buffer.subarray(0, end).toString('utf8');
}

/** 推理内容归一（OpenAI reasoning_content / Anthropic thinking 共用）：非空字符串截 ≤8KB，否则缺省。 */
export function boundReasoning(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return truncateUtf8(raw, BRAIN_TASK_EVENT_CONTENT_MAX_BYTES);
}

function parsePayload(raw: string | null): TaskEventPayload {
  if (raw === null || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? (parsed as TaskEventPayload) : {};
  } catch {
    return {};
  }
}

function rowToMessage(row: TaskEventRow, contentMaxChars?: number): BrainTaskMessage {
  const payload = parsePayload(row.payload_json);
  return {
    seq: row.seq,
    taskId: row.task_id,
    role: row.role as BrainTaskMessageRole,
    kind: row.kind as BrainTaskMessageKind,
    content: contentMaxChars !== undefined ? row.content.slice(0, contentMaxChars) : row.content,
    ...(payload.card !== undefined ? { card: payload.card } : {}),
    ...(payload.progress !== undefined ? { progress: payload.progress } : {}),
    ...(payload.tool !== undefined ? { tool: payload.tool } : {}),
    iteration: row.iteration,
    ts: row.ts,
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isInteger(limit) || limit <= 0) return BRAIN_TASK_EVENTS_READ_MAX;
  return Math.min(limit, BRAIN_TASK_EVENTS_READ_MAX);
}

/** 重启回灌 / 翻页的批量补全结果：库内最大 seq、最新一条消息、最新进度（count 仅在 withCount 时给）。 */
export interface TaskEventDigest {
  maxSeq: number;
  latest?: BrainTaskMessage;
  progress?: BrainTaskProgress;
  count?: number;
}

export class TaskEventStore {
  private insertStmt: Database.Statement | undefined;
  private preparedFor: Database.Database | undefined;

  /** db 现取（brain 的 sqlite 为可选依赖：精简测试上下文没有库时全部静默降级为空）。 */
  constructor(private readonly db: () => Database.Database | undefined) {}

  /**
   * 落一条中间消息（同步小 INSERT；失败静默——只丢本条）。
   * content 传完整文本（库内截到 ≤8KB）；内存环里的版本由调用方另行截断。
   */
  append(message: BrainTaskMessage, sessionId: string | undefined, content: string): void {
    try {
      const db = this.db();
      if (db === undefined) return;
      if (this.insertStmt === undefined || this.preparedFor !== db) {
        this.insertStmt = db.prepare(
          `INSERT OR IGNORE INTO brain_task_events
           (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json)
           VALUES (@taskId, @seq, @sessionId, @ts, @iteration, @role, @kind, @content, @payload)`,
        );
        this.preparedFor = db;
      }
      const payload: TaskEventPayload = {
        ...(message.card !== undefined ? { card: message.card } : {}),
        ...(message.progress !== undefined ? { progress: message.progress } : {}),
        ...(message.tool !== undefined ? { tool: message.tool } : {}),
      };
      this.insertStmt.run({
        taskId: message.taskId,
        seq: message.seq,
        sessionId: sessionId ?? null,
        ts: message.ts,
        iteration: message.iteration,
        role: message.role,
        kind: message.kind,
        content: truncateUtf8(content, BRAIN_TASK_EVENT_CONTENT_MAX_BYTES),
        payload: Object.keys(payload).length > 0 ? JSON.stringify(payload) : null,
      });
    } catch {
      // 旁路纪律：落库失败只丢本条，绝不反噬 ReAct
    }
  }

  /** 任务内 seq > after 的消息（升序，limit 上限 1000；contentMaxChars 给了就按字符再截）。 */
  list(taskId: string, after = 0, limit?: number, contentMaxChars?: number): BrainTaskMessage[] {
    try {
      const db = this.db();
      if (db === undefined) return [];
      const rows = db
        .prepare(
          `SELECT ${EVENT_COLUMNS} FROM brain_task_events
           WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
        )
        .all(taskId, after, clampLimit(limit)) as TaskEventRow[];
      return rows.map((row) => rowToMessage(row, contentMaxChars));
    } catch {
      return [];
    }
  }

  /** 会话内全部任务的事件（行 id > afterId 升序；content 为库内版本 ≤8KB）。 */
  listBySession(sessionId: string, afterId = 0, limit?: number): SessionTaskEventItem[] {
    try {
      const db = this.db();
      if (db === undefined) return [];
      const rows = db
        .prepare(
          `SELECT ${EVENT_COLUMNS} FROM brain_task_events
           WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        )
        .all(sessionId, afterId, clampLimit(limit)) as TaskEventRow[];
      return rows.map((row) => ({ ...rowToMessage(row), id: row.id, taskId: row.task_id, sessionId }));
    } catch {
      return [];
    }
  }

  /** 库内该任务的最大 seq（无记录为 0）：重启后 seq 续号起点。 */
  maxSeq(taskId: string): number {
    try {
      const row = this.db()
        ?.prepare('SELECT MAX(seq) AS seq FROM brain_task_events WHERE task_id = ?')
        .get(taskId) as { seq: number | null } | undefined;
      return row?.seq ?? 0;
    } catch {
      return 0;
    }
  }

  /** 库内最新一条 progress 的结构化进度（重启后 lastProgress 恢复源）。 */
  lastProgress(taskId: string): BrainTaskProgress | undefined {
    try {
      const row = this.db()
        ?.prepare(
          `SELECT ${EVENT_COLUMNS} FROM brain_task_events
           WHERE task_id = ? AND kind = 'progress' ORDER BY seq DESC LIMIT 1`,
        )
        .get(taskId) as TaskEventRow | undefined;
      return row !== undefined ? rowToMessage(row).progress : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 批量摘要（重启回灌 / 翻页视图）：每个任务的最大 seq、最新消息、最新进度（withCount 时附条数）。
   * 逐任务走 (task_id, seq) 唯一索引倒序取一行——任务再长也是常数次索引查找，不扫事件全量。
   */
  digest(taskIds: readonly string[], contentMaxChars?: number, withCount = false): Map<string, TaskEventDigest> {
    const result = new Map<string, TaskEventDigest>();
    if (taskIds.length === 0) return result;
    try {
      const db = this.db();
      if (db === undefined) return result;
      const latestStmt = db.prepare(
        `SELECT ${EVENT_COLUMNS} FROM brain_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 1`,
      );
      const progressStmt = db.prepare(
        `SELECT ${EVENT_COLUMNS} FROM brain_task_events WHERE task_id = ? AND kind = 'progress' ORDER BY seq DESC LIMIT 1`,
      );
      const countStmt = withCount ? db.prepare('SELECT COUNT(*) AS n FROM brain_task_events WHERE task_id = ?') : undefined;
      for (const taskId of new Set(taskIds)) {
        const latest = latestStmt.get(taskId) as TaskEventRow | undefined;
        if (latest === undefined) continue;
        const progressRow = progressStmt.get(taskId) as TaskEventRow | undefined;
        const progress = progressRow !== undefined ? rowToMessage(progressRow).progress : undefined;
        result.set(taskId, {
          maxSeq: latest.seq,
          latest: rowToMessage(latest, contentMaxChars),
          ...(progress !== undefined ? { progress } : {}),
          ...(countStmt !== undefined ? { count: (countStmt.get(taskId) as { n: number }).n } : {}),
        });
      }
    } catch {
      // 旁路：摘要缺失只影响列表上的「最新消息/进度」展示
    }
    return result;
  }

  /**
   * 保留期清理（超期 / 单任务上限 / 保留会话豁免；与会话转写共用一轮调度，见 event-retention.ts）。
   * 返回删除行数与是否删完（超出单轮时间预算时 complete=false）。库缺席回 undefined。
   */
  prune(options: TaskEventPruneOptions): { deleted: number; complete: boolean } | undefined {
    const db = this.db();
    if (db === undefined) return undefined;
    return pruneTaskEventRows(db, options);
  }

  /** brain_tasks 单行（不在内存的任务回落用）。 */
  taskRow(taskId: string): BrainTaskRow | undefined {
    try {
      return this.db()?.prepare(`SELECT ${TASK_COLUMNS} FROM brain_tasks WHERE id = ?`).get(taskId) as
        | BrainTaskRow
        | undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * brain_tasks 翻页（created_at 新→旧，(before, beforeId) 为上一页最后一条的游标）。
   * sessionId（走 (session_id, created_at) 索引）/ parentTaskId（走子任务部分索引）只要这个会话 / 这个父任务名下的行。
   */
  taskPage(query: { before?: number; beforeId?: string; limit: number; sessionId?: string; parentTaskId?: string }): BrainTaskRow[] {
    try {
      const db = this.db();
      if (db === undefined) return [];
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (query.sessionId !== undefined) {
        where.push('session_id = ?');
        params.push(query.sessionId);
      }
      if (query.parentTaskId !== undefined) {
        where.push('parent_task_id = ?');
        params.push(query.parentTaskId);
      }
      if (query.before !== undefined && query.beforeId === undefined) {
        where.push('created_at < ?');
        params.push(query.before);
      } else if (query.before !== undefined && query.beforeId !== undefined) {
        where.push('(created_at < ? OR (created_at = ? AND id < ?))');
        params.push(query.before, query.before, query.beforeId);
      }
      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM brain_tasks ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...params, query.limit) as BrainTaskRow[];
    } catch {
      return [];
    }
  }
}
