/**
 * 定时任务触发方式的人话显示与表单口径（任务页「定时」表 TaskTables.CronTable / CronCreateDrawer，
 * 自动化页定时规则选定时任务时也用它给选项起名）。
 *
 * - 触发方式三选一（与 core cron 的 expr / onceAt / intervalMs 一一对应）：表单顺序 每隔 → 一次性 → cron，默认「每隔」；
 * - 列表把间隔与一次性写成人话（「每 30 分钟」「10-16 09:00 一次」）；cron 表达式原样给出（等宽显示，开发者自己读）。
 * 只做显示与默认值，不碰调度语义（到点由任务模型执行提示词，见 core plugins/cron 与 docs/后台主动性设计说明.md §8）。
 */
import type { CronJobView } from '../types/api';

export type CronScheduleKind = 'intervalMs' | 'onceAt' | 'expr';

/** 新建表单里的顺序（第一个即默认）。 */
export const CRON_KIND_ORDER: readonly CronScheduleKind[] = ['intervalMs', 'onceAt', 'expr'];
export const DEFAULT_CRON_KIND: CronScheduleKind = 'intervalMs';

export const CRON_KIND_LABELS: Record<CronScheduleKind, string> = {
  intervalMs: '每隔 N 分钟',
  onceAt: '一次性',
  expr: 'cron 表达式',
};

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 固定间隔 → 「每 N 天 / 小时 / 分钟 / 秒」：取能整除的最大单位；不足一分钟按秒、零碎的按分钟四舍五入。 */
export function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms % DAY_MS === 0) return `每 ${ms / DAY_MS} 天`;
  if (ms % HOUR_MS === 0) return `每 ${ms / HOUR_MS} 小时`;
  if (ms % MINUTE_MS === 0) return `每 ${ms / MINUTE_MS} 分钟`;
  if (ms < HOUR_MS) return `每 ${Math.max(1, Math.round(ms / SECOND_MS))} 秒`;
  return `每 ${Math.round(ms / MINUTE_MS)} 分钟`;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** 本地时间「MM-DD HH:MM」；不在今年的前面补年份「YYYY-MM-DD HH:MM」。 */
export function formatMonthDayTime(ts: number, now: number = Date.now()): string {
  const date = new Date(ts);
  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return `${sameYear ? '' : `${date.getFullYear()}-`}${monthDay} ${clock}`;
}

/** 一次性定时 → 「10-16 09:00 一次」。 */
export function formatOnceAt(ts: number, now: number = Date.now()): string {
  return `${formatMonthDayTime(ts, now)} 一次`;
}

export interface CronScheduleDisplay {
  kind: CronScheduleKind | null;
  text: string;
  /** cron 表达式原样（界面用等宽字体显示）；间隔 / 一次性是人话，false。 */
  raw: boolean;
}

/** 一条定时任务的触发方式怎么显示（三选一；都没有给「—」）。 */
export function cronScheduleDisplay(job: Pick<CronJobView, 'expr' | 'intervalMs' | 'onceAt'>, now: number = Date.now()): CronScheduleDisplay {
  if (job.expr !== null) return { kind: 'expr', text: job.expr, raw: true };
  if (job.intervalMs !== null) return { kind: 'intervalMs', text: formatInterval(job.intervalMs), raw: false };
  if (job.onceAt !== null) return { kind: 'onceAt', text: formatOnceAt(job.onceAt, now), raw: false };
  return { kind: null, text: '—', raw: false };
}
