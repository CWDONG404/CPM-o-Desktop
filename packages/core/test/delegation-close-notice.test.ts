/**
 * 任务终态回填尾行「后台现状」（2026-10-04 真机问题：判定模型不可用回落「按追加处理」，正弦画布的要求并进了对数画布任务，
 * 任务超时失败后前台只听到一句不点名的「任务执行失败」，之后一直说「正弦那个还在处理中」）：
 * - 失败：点名失败的是哪个任务、并入它的追加要求也随它结束、本会话还剩哪些任务（没有就明说）；
 * - 完成：只有并入过追加要求时才加尾行（普通单管道结论口播保持原样）；
 * - 停止：口头取消的确认句带尾行；停止按钮的契约字面量「后台任务已取消。」原样不动。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as brainPlugin from '../src/plugins/brain';
import { RouterStub, advance, cleanupHarnesses, createHarness, final, taskIdIn, toolRound } from './delegation-harness';

afterEach(cleanupHarnesses);

const json = (value: Record<string, unknown>) => JSON.stringify(value);

describe('终态回填尾行「后台现状」', () => {
  it('追加进同一任务后任务失败：最新管道的失败文案点名任务、并入的要求随它结束、现在没有进行中的任务；旧管道仍【忽略】', async () => {
    const router = new RouterStub((messages) => json({ route: 'append', taskId: taskIdIn(messages, '北京') }));
    const h = await createHarness({ router });
    h.delegate('first', { message: '查明天北京的天气' });
    h.delegate('modify', { message: '顺便把上海的也查了' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1));
    await advance(h, toolRound());
    h.llm.fail();
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    const text = h.resultOf('modify') ?? '';
    expect(text).toContain('任务执行失败：');
    expect(text).toContain('【后台现状】『查明天北京的天气』已失败（并入它的要求 『顺便把上海的也查了』 也随它一起结束，没做成）；现在没有进行中的后台任务。');
  });

  it('两个并行任务其一失败：尾行列出还在进行的另一个；另一个正常完成且没并入过要求 → 结论不带尾行', async () => {
    const router = new RouterStub(() => json({ route: 'new', reason: '无关' }));
    const h = await createHarness({ router });
    h.delegate('weather', { message: '查明天北京的天气' });
    h.delegate('flight', { message: '订周五去上海的机票' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    await vi.waitFor(() => expect(h.llm.pending).toBe(2));
    h.llm.fail(); // 最早挂起的 = 天气任务
    await vi.waitFor(() => expect(h.resultOf('weather')).toBeDefined());
    const failed = h.resultOf('weather') ?? '';
    expect(failed).toContain('任务执行失败：');
    expect(failed).toContain('【后台现状】『查明天北京的天气』已失败；还在进行的后台任务：『订周五去上海的机票』（1 个）。');
    h.llm.release(final('机票订好了'));
    await vi.waitFor(() => expect(h.resultOf('flight')).toBeDefined());
    expect(h.resultOf('flight')).toContain('机票订好了');
    expect(h.resultOf('flight')).not.toContain('【后台现状】');
  });

  it('追加后任务完成：结论尾行说明并入的要求也一起处理了、现在没有进行中的任务', async () => {
    const router = new RouterStub((messages) => json({ route: 'append', taskId: taskIdIn(messages, '北京') }));
    const h = await createHarness({ router });
    h.delegate('first', { message: '查明天北京的天气' });
    h.delegate('modify', { message: '改成查后天的' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1));
    await advance(h, toolRound());
    h.llm.release(final('后天北京晴'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    const text = h.resultOf('modify') ?? '';
    expect(text).toContain('后天北京晴');
    expect(text).toContain('【后台现状】『查明天北京的天气』已完成（并入它的要求 『改成查后天的』 也随它一起处理了）；现在没有进行中的后台任务。');
  });

  it('口头取消：确认句带尾行；停止按钮的契约字面量原样不动', async () => {
    const router = new RouterStub(() => json({ route: 'cancel', taskId: 'x' }));
    const h = await createHarness({ router });
    h.delegate('first', { message: '查明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const task = h.ctx.brain.list()[0]!;
    h.ctx.brain.cancel(task.id, { reason: 'voice' });
    await vi.waitFor(() => expect(h.resultOf('first')).toBeDefined());
    expect(h.resultOf('first')).toContain('好，「查明天北京的天气」已经停了。');
    expect(h.resultOf('first')).toContain('【后台现状】『查明天北京的天气』已停止；现在没有进行中的后台任务。');

    const h2 = await createHarness({ router });
    h2.delegate('first', { message: '查明天北京的天气' });
    await vi.waitFor(() => expect(h2.llm.pending).toBe(1));
    const task2 = h2.ctx.brain.list()[0]!;
    h2.ctx.brain.cancel(task2.id, { reason: 'user_stop' });
    await vi.waitFor(() => expect(h2.resultOf('first')).toBeDefined());
    expect(h2.resultOf('first')).toBe(brainPlugin.TASK_CANCELLED_BACKFILL_NOTICE);
  });
});
