/**
 * 会话结束后的委派状态对齐（纯函数层）：交互 WS 关掉以后 delegation.update 不会再来，「让后台做完」的任务
 * 在服务端照常跑完、随会话停止的任务也要落到 cancelled。状态只有两路来源，走同一套规则（不轮询）：
 * - 推送（主）：管理 WS delegation.event（任务状态迁移即推，会话结束后照发；App 级 useTaskStatusSync）；
 * - 对账（兜底）：GET /api/v1/tasks——会话结束时、管理 WS（重）连上时、刷新回灌时（回灌落定后仍有进行中的委派再补一次）
 *   各一次，补齐断线 / 回灌取数期间漏掉的推送。
 *
 * 规则：
 * - 只前进不倒退：queued → running → cancelling → 终态（store/taskStop 的单调序）；终态之间互不覆盖
 *   （实时帧给过的终态优先，任务表的旧缓存不会把做完的任务拉回「处理中」）；
 * - 停止原因（cancelReason）/ 前台脱钩（frontDetached）随更新带上，缺省保留旧值；
 * - 进入终态时换成与实时帧同形的终态 delegation.update（summary=结论 / 原因摘要，ts=任务落终态的时刻）：
 *   委派最新态就地替换（右栏不跳位）；进行中的前进（含 cancelling）只换状态与停止字段（摘要仍是任务原话、ts 仍是起点）；
 * - 终态没进过全历史的（实时帧没来、回灌台账里也没有）补一条进全历史——活动流据此出「后台已返回」标记；
 *   这些委派记进 settled（结论没走实时帧，会话已结束，没有口播）；
 * - 找不到的委派原样保留（不猜状态）；什么都没变返回 undefined（store 据此不 set，不触发重渲染）。
 *
 * 单测：apps/admin-web/test/delegation-sync.test.ts
 */
import type { DelegationUpdateMessage, DelegationUpdateStatus } from '@cpmo/protocol';
import type { TaskSummary } from '../types/api';
import { delegationStatusRank, isLiveDelegation, taskStatusOf, toDelegationStatus, type TaskStatusLike } from './taskStop';

/** 委派摘要上限（与 core interaction-bridge 的 DELEGATION_SUMMARY_CHARS 一致：实时帧也截到 120 字）。 */
export const DELEGATION_SUMMARY_MAX = 120;

/** 终态 = done / failed / cancelled（queued / running / cancelling 都还在路上）。 */
export function isTerminalDelegationStatus(status: DelegationUpdateStatus): boolean {
  return !isLiveDelegation(status);
}

/** 一条任务状态更新（推送的 delegation.event，或任务表一行）：状态 + 停止字段 + 落终态时的说明与时刻。 */
export interface TaskStatusUpdate extends TaskStatusLike {
  /** 终态说明（done=结论、failed / cancelled=原因；≤120 字由本层截）。 */
  summary?: string;
  /** 状态变化时刻（终态帧的 ts）。 */
  ts?: number;
}

/** 任务表一行 → 状态更新（done 取结论、failed / cancelled 取原因；ts=最近一次状态变化）。 */
export function taskStatusUpdateOf(task: TaskSummary): TaskStatusUpdate {
  const text = task.status === 'done' ? task.result : task.error;
  return { ...taskStatusOf(task), ...(text !== undefined && text !== '' ? { summary: text } : {}), ts: task.updatedAt };
}

/** 委派视图里要对齐的两块：每委派最新态（任务卡）+ 全历史（活动流芯片 / 返回标记）。 */
export interface DelegationView {
  delegations: DelegationUpdateMessage[];
  delegationEvents: DelegationUpdateMessage[];
}

export interface DelegationSyncResult extends DelegationView {
  /** 本次补进全历史的终态委派（结论没走实时帧——会话已结束，没有口播）。 */
  settled: string[];
}

/** 带上停止字段（缺省保留旧值）；没变化原引用返回。 */
function withStopFields(item: DelegationUpdateMessage, update: TaskStatusUpdate): DelegationUpdateMessage {
  const cancelReason = update.cancelReason ?? item.cancelReason;
  const frontDetached = update.frontDetached ?? item.frontDetached;
  if (cancelReason === item.cancelReason && frontDetached === item.frontDetached) return item;
  return { ...item, ...(cancelReason !== undefined ? { cancelReason } : {}), ...(frontDetached !== undefined ? { frontDetached } : {}) };
}

/** 与实时终态帧同形的 delegation.update（说明为空时沿用原摘要，不留空标题）。 */
function terminalFrame(current: DelegationUpdateMessage, status: DelegationUpdateStatus, update: TaskStatusUpdate): DelegationUpdateMessage {
  const text = update.summary !== undefined && update.summary !== '' ? update.summary : current.summary;
  return withStopFields(
    {
      type: 'delegation.update',
      delegationId: current.delegationId,
      status,
      summary: text.slice(0, DELEGATION_SUMMARY_MAX),
      ts: update.ts ?? current.ts,
      ...(current.cancelReason !== undefined ? { cancelReason: current.cancelReason } : {}),
      ...(current.frontDetached !== undefined ? { frontDetached: current.frontDetached } : {}),
    },
    update,
  );
}

/** 按状态更新（推送 / 任务表）对齐委派视图（规则见文件头）；无变化返回 undefined。 */
export function settleDelegations(view: DelegationView, updates: readonly TaskStatusUpdate[]): DelegationSyncResult | undefined {
  const byId = new Map(updates.map((update) => [update.delegationId, update]));
  const terminalSeen = new Set(
    view.delegationEvents.filter((event) => isTerminalDelegationStatus(event.status)).map((event) => event.delegationId),
  );
  const appended: DelegationUpdateMessage[] = [];
  let replaced = false;
  const delegations = view.delegations.map((current) => {
    const update = byId.get(current.delegationId);
    if (update === undefined) return current;
    const status = toDelegationStatus(update.status) as DelegationUpdateStatus | undefined;
    if (status === undefined) return current; // 未知状态：不猜
    let next = current;
    if (delegationStatusRank(status) > delegationStatusRank(current.status)) {
      // 进终态换成终态帧；进行中的前进（queued → running → cancelling）只换状态与停止字段（任务卡计时不跳）
      next = isTerminalDelegationStatus(status) ? terminalFrame(current, status, update) : withStopFields({ ...current, status }, update);
    } else if (status === current.status) {
      // 同态：只补停止字段（如推送先给了 cancelling，对账再带来 cancelReason / frontDetached）
      next = withStopFields(current, update);
    }
    if (next !== current) replaced = true;
    if (isTerminalDelegationStatus(next.status) && !terminalSeen.has(next.delegationId)) {
      // 终态没进过全历史：补一条。刷新回灌时最新态已是终态、台账里却没有终态帧——按任务表补（状态对不上就不补，
      // 返回标记不能和任务卡打架）
      const event = next !== current && next.status !== current.status ? next : status === current.status ? terminalFrame(current, status, update) : undefined;
      if (event !== undefined) {
        appended.push(event);
        terminalSeen.add(next.delegationId);
      }
    }
    return next;
  });
  if (!replaced && appended.length === 0) return undefined;
  return {
    delegations: replaced ? delegations : view.delegations,
    delegationEvents: appended.length > 0 ? [...view.delegationEvents, ...appended] : view.delegationEvents,
    settled: appended.map((event) => event.delegationId),
  };
}

/** 按任务表对齐（会话结束对账 / 刷新回灌用）：settleDelegations 的任务表入口。 */
export function reconcileDelegationsWithTasks(view: DelegationView, tasks: readonly TaskSummary[]): DelegationSyncResult | undefined {
  return settleDelegations(view, tasks.map(taskStatusUpdateOf));
}
