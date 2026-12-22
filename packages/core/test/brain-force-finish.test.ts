/**
 * 撞轮数上限的强制收尾（brain.forceFinishOnBudgetExhausted，默认开）整栈行为：
 * 后台 ReAct 跑满 maxRounds 后不再直接判失败，而是多给一轮「强制收尾」（只给 finish + 只读工具）：
 * - 收尾轮模型调 finish（或给非空结论正文）→ 任务 done（partial），结论带 partial 口播前缀；
 * - 收尾轮模型仍只调工具 / 正文为空 → 回退 max_rounds 失败（旧行为）。
 * 桩 LLM 为强制收尾那一轮额外 release 一次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { partialResultSpokenPreamble } from '../src/plugins/brain/task-stop';
import { cleanupHarnesses, createHarness, toolRound } from './delegation-harness';

afterEach(cleanupHarnesses);

describe('撞轮数上限强制收尾（forceFinishOnBudgetExhausted，默认开）', () => {
  it('收尾轮模型调 finish：任务 done，结论带 partial 口播前缀', async () => {
    const h = await createHarness({ router: 'fallback', maxRounds: 1 }); // 默认 forceFinish=true
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(toolRound('Searching')); // 第 1 轮只调工具 → 撞 maxRounds=1，while 退出
    // 撞顶后进入强制收尾轮：多一次 chat（只给 finish + 只读工具）
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release({
      content: '',
      toolCalls: [
        {
          id: 'fin',
          name: 'finish',
          arguments: JSON.stringify({ conclusion: '北京明天晴，25℃', status: 'partial', unfinished: '湿度还没查到' }),
        },
      ],
    });
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('done'));
    const result = h.ctx.brain.observe(task.id)!.result!;
    expect(result).toContain(partialResultSpokenPreamble()); // 「这件事步骤较多…可能还不完整」
    expect(result).toContain('北京明天晴，25℃');
  });

  it('收尾轮模型仍只调工具 / 正文为空：回退 max_rounds 失败', async () => {
    const h = await createHarness({ router: 'fallback', maxRounds: 1 }); // 默认 forceFinish=true
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(toolRound('Searching')); // 第 1 轮只调工具 → 撞 maxRounds=1
    await vi.waitFor(() => expect(h.llm.pending).toBe(1)); // 强制收尾轮
    // 不调 finish、正文为空：强制收尾拿不到结论 → 按 max_rounds 收口为失败
    h.llm.release({ content: '', toolCalls: [{ id: 'bg', name: 'no_such_tool', arguments: '{}' }] });
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('failed'));
    expect(h.ctx.brain.observe(task.id)?.error).toContain('exceeded max rounds');
  });
});
