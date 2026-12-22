/**
 * 后台任务的下次会话提醒（这份提醒只在界面上，不口播）——开始页问候下方与下一个会话的对话页顶部各提醒一句；
 * 点「去看看」或 × 后本机不再提醒这些任务。两类任务：
 * - 「让后台做完」：结束会话时选了「让后台做完」，任务在会话关闭后才做完 / 没做成；
 * - 定时任务（origin.kind='cron'：定时任务到点自动发起，不挂会话、没有前台调用）：会话之外做完的在下次会话提醒，
 *   会话进行中做完的随任务轮询实时出现在本会话顶部（支持独立通知的语音协议另由 core 口头念一句，这里照样提醒）。
 *
 * 口径（纯函数 computeBackgroundRecap，单测 test/background-recap.test.ts）：
 * - 水位 W = 最近一次结束的语音会话的结束时刻（/sessions 的 endedAt；在跑的会话没有 endedAt，天然不算）与 ackedThrough 取大；
 * - 提醒 = 在 W 之后才到终态 done / failed 的顶层任务，且属于某个已结束语音会话、或是定时任务发起的：
 *   会话任务——W 不早于任务所属会话的结束时刻，所以「W 之后」就是「所属会话结束之后才做完」，会话里做完、当场口播过的不算；
 *   定时任务——不看会话号，W 之后做完即算（没有已结束会话时 W 就是 ackedThrough）；
 * - 每个任务只提醒一次，两类同一套水位：只在它完成后的第一个会话里提醒，那个会话一结束 W 就越过它；
 *   上一会话留下的任务若在本会话进行中才做完，随任务轮询实时出现在本会话顶部；
 * - 已取消 / 已销毁不算（用户自己停的）；其余不属于语音会话的不算（对外接口会话 bsess_* 不在会话列表里）；
 *   子任务不算（run_subtask 派出、沿用父任务会话号，是父任务内部的事——提醒只说顶层任务）；
 * - ackedThrough：点过「去看看」或 × 时记下的完成时刻（localStorage），只提醒其后才完成的。
 * 被数到的都是上次会话结束之后才做完的，所以 i18n 的「上次会话结束后，后台做完了 N 个任务」对定时任务同样成立；
 * 还一个会话都没结束过（只有定时任务做完了）时 afterSession=false，提醒行不说「上次会话结束后」。
 * 开场口播（core interaction-bridge/background-notices）不念定时任务，只念「让后台做完」的。
 * 语音模型不知道这些任务：提醒不进前台任务提示词（checkpoint 对提示词面敏感，见 架构说明 §14.10）。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { SessionListItem } from '@cpmo/protocol';
import type { TaskSummary } from '../types/api';

/** 一行里最多列几条任务摘要、每条最多几个字（其余记「等 N 个」）。 */
export const RECAP_MAX_ITEMS = 3;
export const RECAP_ITEM_MAX_CHARS = 24;

export interface BackgroundRecap {
  /** 做完的（按完成先后）。 */
  done: TaskSummary[];
  /** 没做成的（按完成先后）。 */
  failed: TaskSummary[];
  /** 其中最晚的完成时刻（确认后记为水位）。 */
  latestAt: number;
  /**
   * 有没有结束过的语音会话（水位来自会话）：false = 还一个会话都没结束过、只有定时任务做完了——
   * 提醒行不说「上次会话结束后」（缺省按 true）。
   */
  afterSession?: boolean;
}

export function computeBackgroundRecap({
  tasks,
  sessions,
  ackedThrough = 0,
}: {
  tasks: readonly TaskSummary[];
  sessions: readonly SessionListItem[];
  /** 已确认到的完成时刻（点过「去看看」或 ×）；缺省 0。 */
  ackedThrough?: number;
}): BackgroundRecap | null {
  const ended = new Set<string>();
  let watermark = ackedThrough;
  for (const session of sessions) {
    if (session.endedAt === undefined) continue;
    ended.add(session.sessionId);
    watermark = Math.max(watermark, session.endedAt);
  }
  const finished = tasks
    .filter(
      (task) =>
        task.parentTaskId === undefined &&
        // 已结束语音会话留下的任务；定时任务到点发起的不挂会话，不看会话号
        ((task.sessionId !== undefined && ended.has(task.sessionId)) || task.origin?.kind === 'cron') &&
        (task.status === 'done' || task.status === 'failed') &&
        task.updatedAt > watermark,
    )
    .sort((a, b) => a.updatedAt - b.updatedAt);
  if (finished.length === 0) return null;
  return {
    done: finished.filter((task) => task.status === 'done'),
    failed: finished.filter((task) => task.status === 'failed'),
    latestAt: finished[finished.length - 1]!.updatedAt,
    afterSession: ended.size > 0,
  };
}

/** 行内列出的摘要：先做完的、再没做成的，压空白、按字符截断；more = 没列出的条数。 */
export function recapItems(recap: BackgroundRecap): { items: string[]; more: number } {
  const all = [...recap.done, ...recap.failed];
  const items = all.slice(0, RECAP_MAX_ITEMS).map((task) => {
    const characters = Array.from(task.request.replace(/\s+/g, ' ').trim());
    return characters.length > RECAP_ITEM_MAX_CHARS ? `${characters.slice(0, RECAP_ITEM_MAX_CHARS).join('')}…` : characters.join('');
  });
  return { items, more: all.length - items.length };
}

/** 「去看看」去哪：只有一个任务直达任务页，否则进任务列表（按会话归组，组头标「会话结束后又做完 N 个」）。 */
export function recapTarget(recap: BackgroundRecap): string {
  const all = [...recap.done, ...recap.failed];
  return all.length === 1 ? `/tasks/${all[0]!.id}` : '/tasks';
}

interface BackgroundRecapAckState {
  /** 已确认到的完成时刻（ms；0 = 从没确认过）。 */
  ackedThrough: number;
  acknowledge(at: number): void;
}

export const useBackgroundRecapAck = create<BackgroundRecapAckState>()(
  persist(
    (set) => ({
      ackedThrough: 0,
      acknowledge: (at) => set((state) => ({ ackedThrough: Math.max(state.ackedThrough, at) })),
    }),
    { name: 'cpm-admin.background-recap' },
  ),
);
