/**
 * 后台无管道通知的文案与「开场回顾」口径（interaction-bridge 经 FrontendNotifier 发；红线：≤60 字、克制）。
 *
 * - noticeForTaskEnd：任务在没有前台管道时收尾（管道 rotated / aborted，或根本不是本会话委派的——定时任务到点发起的
 *   任务没有会话也没有管道，同样走这里）→ 一句「题目 + 结论」；定时任务另带「定时任务」字样，用户知道这不是刚才交代的事；
 * - computeSessionStartRecap：新会话开场，上一会话「让后台做完」已完成但还没向用户汇报过的顶层任务 → 一句回顾。
 *   口径与前端 apps/admin-web/src/store/backgroundRecap.ts 一致（纯函数，可单测）：
 *   水位 W = 最近一次结束的语音会话的结束时刻（sessions.updated_at，status=closed），提醒 = 属于某个已结束会话、
 *   在 W 之后才到终态 done / failed 的顶层任务——每个任务只在它完成后的第一个会话里回顾一次；
 *   本会话进行中才做完的上一会话任务不在这里，由「任务无管道收尾」通知实时覆盖。
 *   定时任务到点发起的任务不挂会话，本来就不在这里：前端提醒（backgroundRecap.ts）另含定时任务，开场口播不念——
 *   例行定时任务每次开场挨个念打扰大于帮助，会话进行中做完的由「无管道收尾」实时通知。
 */
import type Database from 'better-sqlite3';
import type { DelegationTaskOrigin } from '@cpmo/protocol';
import { topicOf } from './progress-speech';
import { toSpokenText } from './spoken-text';
import { fitNotice } from './frontend-notifier';

/** 回顾 / 收尾通知看得到的任务字段（brain DelegateTask 的子集，便于单测构造）。 */
export interface RecapTaskLike {
  id: string;
  request: string;
  status: string;
  sessionId?: string;
  parentTaskId?: string;
  updatedAt: number;
  result?: string;
  error?: string;
  /** 任务来源（定时任务到点发起的带 {kind:'cron', jobId}）。 */
  origin?: DelegationTaskOrigin;
}

/** 已结束会话（sessions 表 status=closed 的行；endedAt = updated_at）。 */
export interface EndedSessionLike {
  id: string;
  endedAt: number;
}

/** 任务无管道收尾的一句通知（≤60 字）：done 带结论首句，failed 只说没做成；定时任务到点发起的带「定时任务」字样。 */
export function noticeForTaskEnd(task: RecapTaskLike, outcome: 'done' | 'failed'): string {
  const topic = topicOf(task.request);
  const subject = task.origin?.kind === 'cron' ? `定时任务「${topic}」` : `「${topic}」`;
  if (outcome === 'failed') return fitNotice(`【后台通知】${subject}没做成${task.error !== undefined && task.error !== '' ? `：${task.error}` : ''}`);
  const spoken = toSpokenText(task.result ?? '').replace(/\s+/g, ' ').trim();
  return fitNotice(`【后台通知】${subject}已完成${spoken !== '' ? `：${spoken}` : ''}`);
}

/**
 * 开场回顾：返回要念的一句（≤60 字）或 undefined（没有遗留）。
 * 只报数量与首个题目：「上次让后台做的 2 件事已完成：查明天北京天气」；全部没做成时说「没做成」。
 */
export function computeSessionStartRecap(
  tasks: readonly RecapTaskLike[],
  endedSessions: readonly EndedSessionLike[],
  currentSessionId: string | undefined,
): string | undefined {
  const ended = new Map<string, number>();
  let watermark = 0;
  for (const session of endedSessions) {
    if (session.id === currentSessionId) continue;
    ended.set(session.id, session.endedAt);
    watermark = Math.max(watermark, session.endedAt);
  }
  if (ended.size === 0) return undefined;
  const finished = tasks
    .filter(
      (task) =>
        task.parentTaskId === undefined &&
        task.sessionId !== undefined &&
        task.sessionId !== currentSessionId &&
        ended.has(task.sessionId) &&
        (task.status === 'done' || task.status === 'failed') &&
        task.updatedAt > watermark,
    )
    .sort((a, b) => a.updatedAt - b.updatedAt);
  if (finished.length === 0) return undefined;
  const done = finished.filter((task) => task.status === 'done');
  const first = topicOf(finished[0]!.request);
  if (done.length === 0) return fitNotice(`【后台通知】上次让后台做的 ${finished.length} 件事没做成：${first}`);
  const failedNote = finished.length > done.length ? `，${finished.length - done.length} 件没做成` : '';
  return fitNotice(`【后台通知】上次让后台做的 ${done.length} 件事已完成${failedNote}：${first}`);
}

/** 读最近 N 个已结束会话（status=closed；endedAt=updated_at）。读库失败返回空数组（旁路纪律）。 */
export function readEndedSessions(db: Database.Database, limit = 50): EndedSessionLike[] {
  try {
    const rows = db
      .prepare(`SELECT id, updated_at FROM sessions WHERE status = 'closed' ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Array<{ id: string; updated_at: number }>;
    return rows.map((row) => ({ id: row.id, endedAt: row.updated_at }));
  } catch {
    return [];
  }
}
