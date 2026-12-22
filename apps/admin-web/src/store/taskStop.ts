/**
 * 后台任务停止 / 取消的纯函数层（打断中止线）：状态归类、brain 台账状态 → 交互端委派状态映射、
 * delegation.update 合并、管理 WS delegation.event / GET /tasks 回写、乐观「正在停止…」、
 * cancelling 超时提示判定、停止接口 404（任务已结束）判定。UI 组件与 store 只做接线。
 * 单测：test/task-stop.test.ts
 */
import type {
  CancelReason,
  DelegationStatusEvent,
  DelegationTaskStatusView,
  DelegationTaskView,
  DelegationUpdateMessage,
  DelegationUpdateStatus,
} from '@cpmo/protocol';

/** 进入 cancelling 后超过此时长仍未落终态 → 附提示「后台进程可能仍在退出」（服务端宽限约 5 秒，留一倍余量）。 */
export const CANCELLING_SLOW_MS = 10_000;

/** 可停止（停止按钮可点）的交互端委派状态；cancelling 已在停止中，不可再停。 */
export const STOPPABLE_DELEGATION_STATUSES: readonly DelegationUpdateStatus[] = ['queued', 'running'];
/** 未落终态（仍活跃：计时继续、按「进行中」归类）的交互端委派状态。 */
export const LIVE_DELEGATION_STATUSES: readonly DelegationUpdateStatus[] = ['queued', 'running', 'cancelling'];
/** 可停止的任务台账状态（/tasks 视图；与 store/taskGroups ACTIVE_TASK_STATUSES 同口径）。 */
export const STOPPABLE_TASK_STATUSES: readonly DelegationTaskStatusView[] = ['pending', 'running', 'waiting_tool', 'paused'];

export function isStoppableDelegation(status: DelegationUpdateStatus): boolean {
  return STOPPABLE_DELEGATION_STATUSES.includes(status);
}

export function isLiveDelegation(status: DelegationUpdateStatus): boolean {
  return LIVE_DELEGATION_STATUSES.includes(status);
}

export function isStoppableTask(status: DelegationTaskStatusView): boolean {
  return STOPPABLE_TASK_STATUSES.includes(status);
}

/** brain 台账状态 → 交互端委派状态（Record 保证新增状态时编译期报缺）。 */
const BRAIN_TO_DELEGATION: Record<DelegationTaskStatusView, DelegationUpdateStatus> = {
  pending: 'queued',
  running: 'running',
  waiting_tool: 'running',
  paused: 'running',
  cancelling: 'cancelling',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  destroyed: 'cancelled',
};

export function toDelegationStatus(status: DelegationTaskStatusView): DelegationUpdateStatus {
  return BRAIN_TO_DELEGATION[status];
}

/**
 * 委派状态的单调序：queued → running → cancelling → 终态。状态机里没有回退边，
 * 所以旁路来源（管理 WS 事件 / 轮询快照）若带来更低序的状态，必是迟到的旧消息，忽略。
 */
const DELEGATION_STATUS_RANK: Record<DelegationUpdateStatus, number> = {
  queued: 0,
  running: 1,
  cancelling: 2,
  done: 3,
  failed: 3,
  cancelled: 3,
};

/** 委派状态在单调序里的位次（终态同档；store/delegationSync 的「只前进不倒退」也按它判）。 */
export function delegationStatusRank(status: DelegationUpdateStatus): number {
  return DELEGATION_STATUS_RANK[status];
}

/**
 * delegation.update 合并：新帧整体替换旧帧（服务端权威、按序到达），但新帧缺 cancelReason /
 * frontDetached 时保留旧值——服务端最终 cancelled 帧可能不带 cancelReason。
 */
export function mergeDelegationUpdate(prev: DelegationUpdateMessage | undefined, next: DelegationUpdateMessage): DelegationUpdateMessage {
  if (prev === undefined) return next;
  return {
    ...next,
    ...(next.cancelReason === undefined && prev.cancelReason !== undefined ? { cancelReason: prev.cancelReason } : {}),
    ...(next.frontDetached === undefined && prev.frontDetached !== undefined ? { frontDetached: prev.frontDetached } : {}),
  };
}

/** 一条任务状态（管理 WS delegation.event 的 data，或 GET /tasks 行的子集）。 */
export interface TaskStatusLike {
  delegationId: string;
  status: DelegationTaskStatusView;
  cancelReason?: CancelReason;
  frontDetached?: boolean;
}

/**
 * 任务状态回写到委派列表：只改已存在的同 id 项（状态映射 + 停止字段合并），不新增、不动摘要与时间戳；
 * 迟到的低序状态忽略；无变化时原引用返回（免无谓渲染）。
 */
export function applyTaskStatus(delegations: readonly DelegationUpdateMessage[], event: TaskStatusLike): DelegationUpdateMessage[] {
  const index = delegations.findIndex((item) => item.delegationId === event.delegationId);
  const prev = delegations[index];
  if (prev === undefined) return delegations as DelegationUpdateMessage[];
  const status = toDelegationStatus(event.status);
  if (DELEGATION_STATUS_RANK[status] < DELEGATION_STATUS_RANK[prev.status]) return delegations as DelegationUpdateMessage[];
  const cancelReason = event.cancelReason ?? prev.cancelReason;
  const frontDetached = event.frontDetached ?? prev.frontDetached;
  if (status === prev.status && cancelReason === prev.cancelReason && frontDetached === prev.frontDetached) {
    return delegations as DelegationUpdateMessage[];
  }
  const next: DelegationUpdateMessage = {
    ...prev,
    status,
    ...(cancelReason !== undefined ? { cancelReason } : {}),
    ...(frontDetached !== undefined ? { frontDetached } : {}),
  };
  return [...delegations.slice(0, index), next, ...delegations.slice(index + 1)];
}

/**
 * 停止接口回 200 后的乐观「正在停止…」：仅当该项仍可停止（queued/running）时置 cancelling + user_stop；
 * 若真实状态已先一步到达（cancelling / 终态）则原样不动——防止把已落 cancelled 的项改回 cancelling 卡住。
 */
export function markDelegationCancelling(delegations: readonly DelegationUpdateMessage[], delegationId: string): DelegationUpdateMessage[] {
  const index = delegations.findIndex((item) => item.delegationId === delegationId);
  const prev = delegations[index];
  if (prev === undefined || !isStoppableDelegation(prev.status)) return delegations as DelegationUpdateMessage[];
  const next: DelegationUpdateMessage = { ...prev, status: 'cancelling', cancelReason: prev.cancelReason ?? 'user_stop' };
  return [...delegations.slice(0, index), next, ...delegations.slice(index + 1)];
}

/** 任务台账视图的乐观「正在停止…」（任务页 / 任务详情页的查询缓存用；同样只改仍可停止的行）。 */
export function markTaskCancelling<T extends Pick<DelegationTaskView, 'status' | 'cancelReason' | 'updatedAt'>>(task: T, now: number): T {
  if (!isStoppableTask(task.status)) return task;
  return { ...task, status: 'cancelling', cancelReason: task.cancelReason ?? 'user_stop', updatedAt: now };
}

/**
 * cancelling 计时起点：客户端首次观察到 cancelling 的时刻；任务台账行可用 updatedAt 兜底
 * （服务端进入 cancelling 时刷新 updatedAt）——取两者较早者，打开页面时已停了很久的任务也能立刻提示。
 */
export function cancellingSince(firstSeenAt: number | undefined, updatedAt?: number): number | undefined {
  if (firstSeenAt === undefined) return updatedAt;
  if (updatedAt === undefined) return firstSeenAt;
  return Math.min(firstSeenAt, updatedAt);
}

/** 进入 cancelling 超过阈值仍未落终态 → 该附「后台进程可能仍在退出」提示。 */
export function isCancellingSlow(since: number | undefined, now: number, thresholdMs: number = CANCELLING_SLOW_MS): boolean {
  return since !== undefined && now - since > thresholdMs;
}

/**
 * 停止接口的「任务已结束」判定：HTTP 404（http 层 ApiError.status），或服务端文案含
 * `not running`（`delegation not running: <id>`——已终态或不存在）。这类结果不是「停止失败」。
 */
export function isTaskNotRunningError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  if (status === 404) return true;
  const text = (error as { message?: unknown }).message;
  return typeof text === 'string' && text.includes('not running');
}

/** 停止副文案用到的文案子集（i18n chat.taskStop 的一部分；纯函数层不依赖 React）。 */
export interface StopNoteWords {
  cancellingSlow: string;
  frontDetached: string;
  reasons: Record<CancelReason, string>;
}

/** 停止副文案的输入（委派项 / 任务台账行共有的字段 + 是否已停得太久）。 */
export interface StopNoteFields {
  cancelReason?: CancelReason;
  frontDetached?: boolean;
  slow?: boolean;
}

/**
 * 状态旁的停止副文案片段（顺序：停止原因 → 前台已不再等待此结果 → 后台进程可能仍在退出）；
 * 未知原因（新服务端多了枚举值）原样显示，不吞。
 */
export function stopNoteParts(words: StopNoteWords, fields: StopNoteFields): string[] {
  const parts: string[] = [];
  if (fields.cancelReason !== undefined) parts.push(words.reasons[fields.cancelReason] ?? fields.cancelReason);
  if (fields.frontDetached === true) parts.push(words.frontDetached);
  if (fields.slow === true) parts.push(words.cancellingSlow);
  return parts;
}

/** 任务台账行（GET /tasks、/tasks/:id）→ 任务状态（回写委派项用）。 */
export function taskStatusOf(task: Pick<DelegationTaskView, 'id' | 'status' | 'cancelReason' | 'frontDetached'>): TaskStatusLike {
  return {
    delegationId: task.id,
    status: task.status,
    ...(task.cancelReason !== undefined ? { cancelReason: task.cancelReason } : {}),
    ...(task.frontDetached !== undefined ? { frontDetached: task.frontDetached } : {}),
  };
}

/**
 * 会话结束对账：仍处于 queued/running/cancelling 的委派项按 GET /tasks 的真实状态回写
 * （会话结束后交互 WS 不再推 delegation.update，不对账就会一直卡「处理中」）；台账里没有的项原样保留。
 */
export function reconcileDelegations(
  delegations: readonly DelegationUpdateMessage[],
  tasks: ReadonlyArray<Pick<DelegationTaskView, 'id' | 'status' | 'cancelReason' | 'frontDetached'>>,
): DelegationUpdateMessage[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let next = delegations as DelegationUpdateMessage[];
  for (const item of delegations) {
    if (!isLiveDelegation(item.status)) continue;
    const task = byId.get(item.delegationId);
    if (task !== undefined) next = applyTaskStatus(next, taskStatusOf(task));
  }
  return next;
}

/** 管理 WS 推任务状态变化的帧型（与 @cpmo/protocol WS_MSG_DELEGATION_EVENT 一致；前端只做类型依赖，常量写死）。 */
export const WS_MSG_DELEGATION_EVENT = 'delegation.event';

/**
 * 管理 WS 帧 → 任务状态事件（`{ type: 'delegation.event', data: DelegationStatusEvent }`）；
 * 非 JSON / 别的帧型 / 缺 delegationId 或 status 的残帧一律 undefined（同一 socket 上还有别的推送）。
 */
export function parseDelegationEventFrame(raw: unknown): (TaskStatusLike & Pick<DelegationStatusEvent, 'ts' | 'summary'>) | undefined {
  let frame: unknown = raw;
  if (typeof raw === 'string') {
    try {
      frame = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (typeof frame !== 'object' || frame === null) return undefined;
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type !== WS_MSG_DELEGATION_EVENT || typeof data !== 'object' || data === null) return undefined;
  const event = data as Partial<DelegationStatusEvent>;
  if (typeof event.delegationId !== 'string' || event.delegationId === '' || typeof event.status !== 'string') return undefined;
  if (!(event.status in BRAIN_TO_DELEGATION)) return undefined;
  return {
    delegationId: event.delegationId,
    status: event.status,
    ...(event.cancelReason !== undefined ? { cancelReason: event.cancelReason } : {}),
    ...(typeof event.frontDetached === 'boolean' ? { frontDetached: event.frontDetached } : {}),
    // 终态说明（结论 / 失败或停止原因，≤120 字）：会话结束后由它补出终态帧与「后台已返回」标记
    ...(typeof event.summary === 'string' && event.summary !== '' ? { summary: event.summary } : {}),
    ts: typeof event.ts === 'number' ? event.ts : Date.now(),
  };
}
