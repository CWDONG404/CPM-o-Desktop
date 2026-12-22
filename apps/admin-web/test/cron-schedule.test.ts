/**
 * 定时任务触发方式的人话显示与表单默认（utils/cronSchedule，任务页「定时」表用）：
 * - 表单顺序 每隔 → 一次性 → cron，默认「每隔」；
 * - 间隔取能整除的最大单位（天 / 小时 / 分钟），不足一分钟按秒，零碎的按分钟四舍五入；非法值给「—」；
 * - 一次性写成「MM-DD HH:MM 一次」，不在今年的补年份；cron 表达式原样（raw=true，界面等宽显示）。
 * 时间戳一律用本地时间构造，断言与运行机器的时区无关。
 */
import { describe, expect, it } from 'vitest';
import { CRON_KIND_LABELS, CRON_KIND_ORDER, DEFAULT_CRON_KIND, cronScheduleDisplay, formatInterval, formatMonthDayTime, formatOnceAt } from '../src/utils/cronSchedule';

const NOW = new Date(2026, 9, 16, 14, 30).getTime();
const job = (part: { expr?: string; intervalMs?: number; onceAt?: number }) => ({
  expr: part.expr ?? null,
  intervalMs: part.intervalMs ?? null,
  onceAt: part.onceAt ?? null,
});

describe('表单口径', () => {
  it('顺序 每隔 → 一次性 → cron，默认每隔', () => {
    expect(CRON_KIND_ORDER).toEqual(['intervalMs', 'onceAt', 'expr']);
    expect(DEFAULT_CRON_KIND).toBe('intervalMs');
    expect(CRON_KIND_ORDER[0]).toBe(DEFAULT_CRON_KIND);
    expect(CRON_KIND_LABELS.intervalMs).toContain('每隔');
    expect(CRON_KIND_LABELS.onceAt).toBe('一次性');
    expect(CRON_KIND_LABELS.expr).toContain('cron');
  });
});

describe('formatInterval', () => {
  it('取能整除的最大单位', () => {
    expect(formatInterval(30 * 60_000)).toBe('每 30 分钟');
    expect(formatInterval(90 * 60_000)).toBe('每 90 分钟');
    expect(formatInterval(2 * 3_600_000)).toBe('每 2 小时');
    expect(formatInterval(24 * 3_600_000)).toBe('每 1 天');
    expect(formatInterval(7 * 24 * 3_600_000)).toBe('每 7 天');
  });

  it('不足一小时的零碎值按秒，更长的按分钟四舍五入', () => {
    expect(formatInterval(45_000)).toBe('每 45 秒');
    expect(formatInterval(90_000)).toBe('每 90 秒');
    expect(formatInterval(200)).toBe('每 1 秒');
    expect(formatInterval(3_600_000 + 29_000)).toBe('每 60 分钟');
    expect(formatInterval(3_600_000 + 31_000)).toBe('每 61 分钟');
  });

  it('非法值给「—」', () => {
    expect(formatInterval(0)).toBe('—');
    expect(formatInterval(-1)).toBe('—');
    expect(formatInterval(Number.NaN)).toBe('—');
  });
});

describe('formatMonthDayTime / formatOnceAt', () => {
  it('今年：MM-DD HH:MM（补零）', () => {
    expect(formatMonthDayTime(new Date(2026, 9, 16, 9, 0).getTime(), NOW)).toBe('10-16 09:00');
    expect(formatMonthDayTime(new Date(2026, 0, 5, 7, 3).getTime(), NOW)).toBe('01-05 07:03');
    expect(formatOnceAt(new Date(2026, 9, 16, 9, 0).getTime(), NOW)).toBe('10-16 09:00 一次');
  });

  it('不在今年：补年份', () => {
    expect(formatMonthDayTime(new Date(2027, 0, 2, 18, 45).getTime(), NOW)).toBe('2027-01-02 18:45');
    expect(formatOnceAt(new Date(2025, 11, 31, 23, 59).getTime(), NOW)).toBe('2025-12-31 23:59 一次');
  });
});

describe('cronScheduleDisplay', () => {
  it('间隔 / 一次性是人话，cron 表达式原样', () => {
    expect(cronScheduleDisplay(job({ intervalMs: 30 * 60_000 }), NOW)).toEqual({ kind: 'intervalMs', text: '每 30 分钟', raw: false });
    expect(cronScheduleDisplay(job({ onceAt: new Date(2026, 9, 16, 9, 0).getTime() }), NOW)).toEqual({ kind: 'onceAt', text: '10-16 09:00 一次', raw: false });
    expect(cronScheduleDisplay(job({ expr: '0 8 * * *' }), NOW)).toEqual({ kind: 'expr', text: '0 8 * * *', raw: true });
  });

  it('三者都没有给「—」', () => {
    expect(cronScheduleDisplay(job({}), NOW)).toEqual({ kind: null, text: '—', raw: false });
  });
});
