/**
 * 最终结论为空时前台调用照样闭合（审查 P0，相对 main 的回归）：
 * - 最后一轮正文为空 / 去掉【回复:id】标记后为空：预算够就带一句尾注再跑一轮要结论（结论照常回填）；
 * - 预算已尽：按失败收口（FAILED + failureSpokenNotice），每个前台调用照样闭合；
 * - 终态总线消息（done / failed / cancelled）校验失败时不静默吞：打 error 日志、换兜底摘要再发一次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as brainPlugin from '../src/plugins/brain';
import { cleanupHarnesses, createHarness, expectEachClosedOnce, final } from './delegation-harness';

afterEach(cleanupHarnesses);

describe('结论为空', () => {
  it('预算够：带尾注再跑一轮要结论，前台调用拿到第二轮的结论（恰好闭合一次）', async () => {
    const h = await createHarness({ maxRounds: 3 });
    h.delegate('tc_empty', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final(''));
    await vi.waitFor(() => expect(h.llm.requests).toHaveLength(2));
    // 第二轮带着尾注：要一句能口播的结论
    expect(h.llm.requests[1]!.at(-1)).toMatchObject({ role: 'user' });
    expect(h.llm.requests[1]!.at(-1)!.content).toContain('上一轮没有给出结论');
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');
    expect(h.results()).toHaveLength(0);
    h.llm.release(final('Beijing sunny'));
    await vi.waitFor(() => expect(h.resultOf('tc_empty')).toContain('Beijing sunny'));
    expect(h.ctx.brain.observe(task.id)?.status).toBe('done');
    expectEachClosedOnce(h, ['tc_empty']);
  });

  it('预算已尽、正文只有【回复:id】标记：按失败收口，前台调用拿到失败说明（不悬空）', async () => {
    const h = await createHarness({ maxRounds: 1 });
    h.delegate('tc_marker', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release({ content: '【回复:tc_marker】', toolCalls: [] });
    await vi.waitFor(() => expect(h.resultOf('tc_marker')).toBeDefined());
    expect(h.resultOf('tc_marker')).toContain(`任务执行失败：${brainPlugin.failureSpokenNotice('empty_result')}`);
    expect(h.ctx.brain.observe(task.id)).toMatchObject({ status: 'failed', failureKind: 'empty_result' });
    expectEachClosedOnce(h, ['tc_marker']);
  });

  it('终态总线消息校验失败（空摘要）：打 error 日志，换兜底摘要再发一次；非终态消息照旧静默', async () => {
    const h = await createHarness();
    const errors = vi.spyOn(h.ctx.logger, 'error').mockImplementation(() => undefined);
    const done: string[] = [];
    h.ctx.bus.subscribe('brain.task.done', (message) => void done.push(message.summary), { subscriber: 'test:p0' });
    const publishSafely = (h.ctx.brain as unknown as { publishSafely(message: Record<string, unknown>): void }).publishSafely.bind(h.ctx.brain);
    publishSafely({ topic: 'brain.task.done', priority: 1, summary: '', source: 'brain', body_ref: 'task_x' });
    publishSafely({ topic: 'brain.task.progress', priority: 1, summary: '', source: 'brain', body_ref: 'task_x' });
    await vi.waitFor(() => expect(done).toEqual(['任务已完成']));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain('terminal bus message rejected');
    errors.mockRestore();
  });
});
