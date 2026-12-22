/**
 * cron 中心单测（假时钟）：next-run 计算（expr/interval/once，绝对时间对齐防漂移）、
 * 常驻调度触发（AgentBus topic 'cron' + metrics 可选注入）、暂停/恢复、
 * 启动恢复（过期一次性任务停用不补触发）、长停机补触发只补一次。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage } from '@cpmo/protocol';
import { BUS_TOPIC_CRON, MEMORY_DB, METRIC_KIND_CRON_FIRED } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as cronPlugin from '../src/plugins/cron';

/** 假时钟锚点：整分钟边界（cron 表达式按分钟对齐）。 */
const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();
const MINUTE = 60_000;

const contexts: Context[] = [];

interface CreateOptions {
  metrics?: boolean;
  autoStart?: boolean;
}

async function createCtx(options: CreateOptions = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  if (options.metrics === true) {
    ctx.plugin(configCenterPlugin);
    ctx.plugin(metricsPlugin);
  }
  ctx.plugin(cronPlugin, { autoStart: options.autoStart ?? true });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function collectFired(ctx: Context): BusMessage[] {
  const seen: BusMessage[] = [];
  ctx.bus.subscribe(BUS_TOPIC_CRON, (message) => seen.push(message), { subscriber: 'test:cron' });
  return seen;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  vi.useRealTimers();
});

describe('CronCenter 创建与 next-run 计算', () => {
  it('expr / onceAt / intervalMs 三选一，非法表达式拒绝', async () => {
    const ctx = await createCtx();
    expect(() => ctx.cron.create({ prompt: '啥都没给' })).toThrow(/三选一/);
    expect(() => ctx.cron.create({ expr: '*/5 * * * *', onceAt: T0 + 1000, prompt: '给了俩' })).toThrow(/三选一/);
    expect(() => ctx.cron.create({ startAt: T0, onceAt: T0 + 1000, prompt: 'startAt 配错' })).toThrow(/startAt/);
    expect(() => ctx.cron.create({ expr: '不是表达式', prompt: '坏表达式' })).toThrow(/非法 cron 表达式/);
  });

  it('nextRun：expr 按表达式、interval 按 startAt+n×interval 对齐、once 即 onceAt', async () => {
    const ctx = await createCtx({ autoStart: false });
    const byExpr = ctx.cron.create({ expr: '*/5 * * * *', prompt: '每 5 分钟' });
    expect(ctx.cron.nextRun(byExpr.id)).toBe(T0 + 5 * MINUTE);

    // startAt 在过去：槽位仍对齐 startAt + n×interval（绝对对齐，与创建时刻无关）
    const byInterval = ctx.cron.create({ intervalMs: 1000, startAt: T0 - 10_500, prompt: '每秒' });
    expect(ctx.cron.nextRun(byInterval.id)).toBe(T0 - 10_500 + 11_000); // = T0 + 500

    const once = ctx.cron.create({ onceAt: T0 + 42_000, prompt: '一次性' });
    expect(ctx.cron.nextRun(once.id)).toBe(T0 + 42_000);
  });
});

describe('常驻调度触发', () => {
  it('expr 到点触发上总线，last_run_at 记槽位时刻，下一轮从槽位推进（防漂移）', async () => {
    const ctx = await createCtx();
    const seen = collectFired(ctx);
    const job = ctx.cron.create({ expr: '*/5 * * * *', prompt: '巡检一次' });

    await vi.advanceTimersByTimeAsync(5 * MINUTE + 1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.summary).toContain('巡检一次');
    expect(seen[0]?.body_ref).toBe(job.id);
    expect(seen[0]?.source).toBe('cron');
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 5 * MINUTE); // 槽位时刻，非墙钟
    expect(ctx.cron.nextRun(job.id)).toBe(T0 + 10 * MINUTE);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(seen).toHaveLength(2);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 10 * MINUTE);
  });

  it('interval 任务逐槽触发，槽位恒为 startAt + n×interval', async () => {
    const ctx = await createCtx();
    const seen = collectFired(ctx);
    const job = ctx.cron.create({ intervalMs: 1000, startAt: T0, prompt: '每秒一发' });

    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toHaveLength(3);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 3000);
    expect(ctx.cron.nextRun(job.id)).toBe(T0 + 4000);
  });

  it('长停机漏槽只补触发一次，对齐到最近 ≤ now 的槽位（不重放历史）', async () => {
    const ctx = await createCtx({ autoStart: false });
    const seen = collectFired(ctx);
    const job = ctx.cron.create({ intervalMs: 1000, startAt: T0, prompt: '补触发' });

    expect(ctx.cron.runDue(T0 + 5500)).toBe(1); // 漏了 5 个槽，只补 1 次
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 5000); // 对齐槽位
  });

  it('once 任务到点触发一次即停用，触发后不可 resume', async () => {
    const ctx = await createCtx();
    const seen = collectFired(ctx);
    const job = ctx.cron.create({ onceAt: T0 + 2000, prompt: '只此一次' });

    await vi.advanceTimersByTimeAsync(2001);
    expect(seen).toHaveLength(1);
    const after = ctx.cron.get(job.id);
    expect(after?.enabled).toBe(false);
    expect(after?.lastRunAt).toBe(T0 + 2000);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toHaveLength(1); // 不再触发
    expect(ctx.cron.resume(job.id)).toBe(false);
  });

  it('触发打 metrics（可选注入；kind=cron_fired，value=触发延迟）', async () => {
    const ctx = await createCtx({ metrics: true });
    const job = ctx.cron.create({ onceAt: T0 + 1000, prompt: '带指标' });
    await vi.advanceTimersByTimeAsync(1001);
    const rows = ctx.sqlite.db
      .prepare('SELECT ref_id, value FROM metrics_events WHERE kind = ?')
      .all(METRIC_KIND_CRON_FIRED) as Array<{ ref_id: string; value: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ref_id).toBe(job.id);
    expect(rows[0]?.value).toBeLessThanOrEqual(1);
  });
});

describe('暂停 / 恢复 / 启动恢复', () => {
  it('pause 后不触发，resume 后从下一个槽位续跑', async () => {
    const ctx = await createCtx();
    const seen = collectFired(ctx);
    const job = ctx.cron.create({ intervalMs: 1000, startAt: T0, prompt: '可暂停' });

    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toHaveLength(1);

    expect(ctx.cron.pause(job.id)).toBe(true);
    expect(ctx.cron.pause(job.id)).toBe(false); // 重复暂停
    expect(ctx.cron.nextRun(job.id)).toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toHaveLength(1); // 暂停期间无触发

    expect(ctx.cron.resume(job.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(2); // 恢复即补一次最近槽位（漏槽收敛为一次）
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 4000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toHaveLength(3);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 5000); // 继续按槽位对齐推进
  });

  it('start() 启动恢复：过期未触发的一次性任务停用（missed 不补），未过期照常调度', async () => {
    const ctx = await createCtx({ autoStart: false });
    const seen = collectFired(ctx);
    const expired = ctx.cron.create({ onceAt: T0 - 5000, prompt: '早过期了' });
    const future = ctx.cron.create({ onceAt: T0 + 3000, prompt: '还没到点' });

    ctx.cron.start();
    await Promise.resolve();
    expect(seen).toHaveLength(0); // 过期任务不补触发
    expect(ctx.cron.get(expired.id)?.enabled).toBe(false);
    expect(ctx.cron.get(future.id)?.enabled).toBe(true);

    await vi.advanceTimersByTimeAsync(3001);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body_ref).toBe(future.id);
  });
});
