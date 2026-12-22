/**
 * 委派任务管理视图（DelegationTaskView）的组装：内存任务的实时视图 + 只在库里的历史任务视图，
 * 供 BrainGateway 的 list / listPage（GET /tasks?before=&limit= 翻页）/ getTask（GET /tasks/:id 回落）共用。
 */
import type { BrainTaskPageQuery, DelegationTaskStatusView, DelegationTaskView } from '@cpmo/protocol';
import type { BrainCenter, DelegateTask } from './index';
import { parseTaskOrigin, type BrainTaskRow, type TaskEventDigest } from './task-events';
import { isCancelReason } from './task-stop';

/** 翻页缺省 / 上限条数。 */
const TASK_PAGE_DEFAULT_LIMIT = 50;
const TASK_PAGE_MAX_LIMIT = 200;
/** 列表视图里「最新消息」的截断（与内存环同口径）。 */
const VIEW_MESSAGE_MAX_CHARS = 2_000;

/** 内存任务 → 实时视图（最新消息 / 进度 / 待消费追加指令 / 未闭合管道都按次现取）。 */
export function liveTaskView(center: BrainCenter, task: DelegateTask): DelegationTaskView {
  const latest = center.latestMessage(task.id);
  const progress = center.latestProgress(task.id);
  return {
    id: task.id,
    request: task.request,
    mode: task.mode,
    status: task.status,
    rounds: task.rounds,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    // 子任务（编排线 run_subtask）指回父任务：任务页折叠到父任务下、回放按父任务归组
    ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
    // 任务来源（定时任务到点发起的带 {kind:'cron', jobId}）：任务页单独归组、做「下次会话提醒」
    ...(task.origin !== undefined ? { origin: task.origin } : {}),
    ...(task.result !== undefined ? { result: task.result } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    // 停止原因与前台脱钩（打断中止线）：任务页 / 回放据此显示「已停止（原因）」「前台已不再等待」
    ...(task.cancelReason !== undefined ? { cancelReason: task.cancelReason } : {}),
    ...(task.frontDetached === true ? { frontDetached: true } : {}),
    ...(latest !== undefined ? { lastMessage: latest.content, lastMessageAt: latest.ts, lastMessageKind: latest.kind } : {}),
    ...(progress !== undefined ? { lastProgress: progress } : {}),
    pendingSends: center.snapshot(task.id)?.pendingSends ?? 0,
    openPipes: center.pipesOf(task.id).length,
    ...(task.memoryNamespace !== undefined ? { memoryNamespace: task.memoryNamespace } : {}),
  };
}

/** 库内 origin 列 → 视图字段（解析不出来就不带）。 */
function originField(raw: string | null): Pick<DelegationTaskView, 'origin'> {
  const origin = parseTaskOrigin(raw);
  return origin !== undefined ? { origin } : {};
}

/** 库内任务行 → 历史视图（已不在内存：无追加指令 / 管道；最新消息与进度取库内摘要）。 */
export function storedTaskView(row: BrainTaskRow, digest: TaskEventDigest | undefined): DelegationTaskView {
  const latest = digest?.latest;
  return {
    id: row.id,
    request: row.request,
    mode: row.mode,
    status: row.status as DelegationTaskStatusView,
    rounds: row.rounds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    ...(row.parent_task_id !== null ? { parentTaskId: row.parent_task_id } : {}),
    ...originField(row.origin),
    ...(row.result !== null ? { result: row.result } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(isCancelReason(row.cancel_reason) ? { cancelReason: row.cancel_reason } : {}),
    ...(latest !== undefined ? { lastMessage: latest.content, lastMessageAt: latest.ts, lastMessageKind: latest.kind } : {}),
    ...(digest?.progress !== undefined ? { lastProgress: digest.progress } : {}),
    pendingSends: 0,
    openPipes: 0,
  };
}

/** 单任务视图：内存优先，不在内存时回落库（不存在回 undefined）。 */
export function getTaskView(center: BrainCenter, id: string): DelegationTaskView | undefined {
  const task = center.observe(id);
  if (task !== undefined) return liveTaskView(center, task);
  const row = center.events.taskRow(id);
  if (row === undefined) return undefined;
  return storedTaskView(row, center.events.digest([id], VIEW_MESSAGE_MAX_CHARS).get(id));
}

/**
 * 任务台账翻页（库为准，created_at 新→旧；可按会话 / 父任务过滤）：在内存的任务用实时视图覆盖（状态 / 进度更新鲜），
 * 只在库里的用历史视图（批量摘要一次取齐最新消息与进度）。
 */
export function listTaskPage(center: BrainCenter, query: BrainTaskPageQuery): DelegationTaskView[] {
  const limit =
    query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0
      ? Math.min(query.limit, TASK_PAGE_MAX_LIMIT)
      : TASK_PAGE_DEFAULT_LIMIT;
  const rows = center.events.taskPage({
    ...(query.before !== undefined ? { before: query.before } : {}),
    ...(query.beforeId !== undefined ? { beforeId: query.beforeId } : {}),
    ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
    ...(query.parentTaskId !== undefined ? { parentTaskId: query.parentTaskId } : {}),
    limit,
  });
  const storedIds = rows.filter((row) => center.observe(row.id) === undefined).map((row) => row.id);
  const digests = center.events.digest(storedIds, VIEW_MESSAGE_MAX_CHARS);
  return rows.map((row) => {
    const task = center.observe(row.id);
    return task !== undefined ? liveTaskView(center, task) : storedTaskView(row, digests.get(row.id));
  });
}
