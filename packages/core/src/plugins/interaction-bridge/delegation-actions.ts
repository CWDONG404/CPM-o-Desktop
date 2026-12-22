/**
 * 前台委派动作（delegation.action 下行帧）的拼装——纯函数，bridge 只在各处置点调一次 emit：
 * 每次前台 delegate_task 调用落定后一条，说清这次调用被怎么处置了（新建 / 补充到某任务 / 回答后台提问 / 取消 / 查进度 /
 * 没有转入后台），对话流在发生的时刻出一行小标记；另有一种不对应调用：用户问了进度、前台没去查（进度提问兜底到期，unqueried）。
 *
 * - 只描述动作，不承载任务状态（状态仍走 delegation.update），文案由前端按界面语言拼；这里只给结构 + 截断后的原话；
 * - 路由执行（executeRoute）的实际处置可能与判定不同（「另开」因并行已满并进了最新任务、「追加」因目标已收尾另开了新任务……），
 *   所以按执行结果 RouteEffect 出帧，不按判定出帧；
 * - 截断按码点（不切代理对），空串字段不带。
 *
 * 单测：packages/core/test/delegation-actions.test.ts
 */
import type { DelegationActionDetail, DelegationActionKind, DelegationActionMessage } from '@cpmo/protocol';

/** 目标任务原话的截断上限（字）：标记里点名用，界面再按宽度省略。 */
export const DELEGATION_ACTION_TITLE_CHARS = 40;
/** 这次调用原话的截断上限（字）。 */
export const DELEGATION_ACTION_TEXT_CHARS = 120;
/** 回给前台那句（进度句）的截断上限（字）。 */
export const DELEGATION_ACTION_REPLY_CHARS = 160;
/** 一帧最多带几个任务号（与协议 delegationIds.max 一致）。 */
export const DELEGATION_ACTION_MAX_IDS = 20;

/** 一次路由执行的实际处置（executeRoute 各分支给出；缺省按判定的路由算）。 */
export interface RouteEffect {
  action: DelegationActionKind;
  detail?: DelegationActionDetail;
  /** 标记点名的任务（缺省 = 路由落点 taskId；「停掉后另开」时是被停的那个）。 */
  targetTaskId?: string;
  /** 涉及的全部任务（取消全部停掉的、停掉后另开的新任务）。 */
  taskIds?: readonly string[];
  /** 涉及的任务数（取消停掉几个）。 */
  count?: number;
}

export interface DelegationActionInput {
  toolCallId?: string;
  action: DelegationActionKind;
  detail?: DelegationActionDetail;
  taskId?: string;
  taskIds?: readonly string[];
  /** 目标任务原话（未截断；缺省不带）。 */
  title?: string;
  /** 这次调用的原话（未截断）。 */
  text?: string;
  /** 回给前台的那句（未截断）。 */
  reply?: string;
  count?: number;
  ts: number;
}

/** 压空白、按码点截断（超出补「…」）；空串返回 undefined。 */
export function clipActionText(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat === '') return undefined;
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** 拼一帧 delegation.action（字段截断、去重、空值不带）。 */
export function delegationActionFrame(input: DelegationActionInput): DelegationActionMessage {
  const ids = [...new Set((input.taskIds ?? []).filter((id) => id !== ''))].slice(0, DELEGATION_ACTION_MAX_IDS);
  const title = clipActionText(input.title, DELEGATION_ACTION_TITLE_CHARS);
  const text = clipActionText(input.text, DELEGATION_ACTION_TEXT_CHARS);
  const reply = clipActionText(input.reply, DELEGATION_ACTION_REPLY_CHARS);
  return {
    type: 'delegation.action',
    ...(input.toolCallId !== undefined && input.toolCallId !== '' ? { toolCallId: input.toolCallId } : {}),
    action: input.action,
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    ...(input.taskId !== undefined && input.taskId !== '' ? { delegationId: input.taskId } : {}),
    ...(ids.length > 0 ? { delegationIds: ids } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(input.count !== undefined && Number.isInteger(input.count) && input.count >= 0 ? { count: input.count } : {}),
    ts: input.ts,
  };
}

/**
 * 查进度的动作（查询形态 / 路由判成 query 共用）：说到一个任务 → 点名它；多个 → 只给个数；没有 → 都不带（「没有在办的任务」）。
 */
export function queryActionInput(input: { toolCallId: string; taskIds: readonly string[]; reply: string; text?: string; ts: number }): DelegationActionInput {
  const single = input.taskIds.length === 1 ? input.taskIds[0] : undefined;
  return {
    toolCallId: input.toolCallId,
    action: 'query',
    ...(single !== undefined ? { taskId: single } : {}),
    taskIds: input.taskIds,
    count: input.taskIds.length,
    reply: input.reply,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ts: input.ts,
  };
}
