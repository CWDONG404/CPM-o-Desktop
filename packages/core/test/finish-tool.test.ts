/**
 * 显式收尾工具 finish 单测（定义层，不接内核 ReAct）：
 * - resolveFinishStatus 推导：显式 status 优先，缺省按 unfinished 有无判 done/partial；
 * - 工具定义形状：名字 finish、conclusion 必填、availability ok；
 * - schema 校验：缺 / 空白 conclusion、非法 status、过长一律回参数错误且**不**产出 sentinel（ReAct 续跑）；
 * - sentinel 结构：合法入参产出 BrainToolResult.finish（conclusion/unfinished/status 正确），spoken 兜底含结论。
 */
import { describe, expect, it } from 'vitest';
import { createFinishTool, FINISH_TOOL_NAME, resolveFinishStatus } from '../src/plugins/brain/finish-tool';
import type { BrainToolContext } from '../src/plugins/brain/tools';

const ctx: BrainToolContext = { taskId: 'task_finish', surface: 'background' };
const tool = createFinishTool();
const run = (args: Record<string, unknown>) => tool.execute(args, ctx);

describe('resolveFinishStatus 推导', () => {
  it('显式 status 优先（done 即便带 unfinished 也尊重模型）', () => {
    expect(resolveFinishStatus('done', '还差天气')).toBe('done');
    expect(resolveFinishStatus('partial', undefined)).toBe('partial');
  });

  it('缺省按 unfinished 有无判定', () => {
    expect(resolveFinishStatus(undefined, undefined)).toBe('done');
    expect(resolveFinishStatus(undefined, '还差明天的天气')).toBe('partial');
    expect(resolveFinishStatus(undefined, '   ')).toBe('done'); // 全空白缺口视为无
  });
});

describe('finish 工具定义', () => {
  it('名字是 finish、conclusion 必填、availability ok', () => {
    expect(tool.definition.function.name).toBe(FINISH_TOOL_NAME);
    expect(FINISH_TOOL_NAME).toBe('finish');
    expect(tool.definition.function.parameters?.required).toContain('conclusion');
    expect(tool.availability?.().status).toBe('ok');
    expect(tool.deferred).toBeUndefined(); // 常驻工具，不走 find_tools 按需装载
  });
});

describe('finish schema 校验（非法入参不收尾）', () => {
  it('缺 conclusion：回参数错误、无 sentinel', async () => {
    const result = await run({});
    expect(result.spoken).toMatch(/^\[参数错误\] finish：/);
    expect(result.finish).toBeUndefined();
  });

  it('空白 conclusion：回参数错误、无 sentinel', async () => {
    const result = await run({ conclusion: '   ' });
    expect(result.spoken).toMatch(/^\[参数错误\]/);
    expect(result.finish).toBeUndefined();
  });

  it('非法 status：回参数错误、无 sentinel', async () => {
    const result = await run({ conclusion: '北京今天晴', status: 'maybe' });
    expect(result.spoken).toMatch(/^\[参数错误\]/);
    expect(result.finish).toBeUndefined();
  });

  it('conclusion 过长：回参数错误、无 sentinel', async () => {
    const result = await run({ conclusion: 'x'.repeat(16_001) });
    expect(result.spoken).toMatch(/^\[参数错误\]/);
    expect(result.finish).toBeUndefined();
  });
});

describe('finish sentinel 结构（合法入参收尾）', () => {
  it('只给 conclusion：status=done、无 unfinished、spoken 兜底即结论', async () => {
    const result = await run({ conclusion: '北京今天晴，最高 12 度' });
    expect(result.finish).toEqual({ conclusion: '北京今天晴，最高 12 度', status: 'done' });
    expect(result.finish?.unfinished).toBeUndefined();
    expect(result.spoken).toBe('北京今天晴，最高 12 度');
  });

  it('conclusion 两端空白被 trim', async () => {
    const result = await run({ conclusion: '  北京晴  ' });
    expect(result.finish?.conclusion).toBe('北京晴');
  });

  it('带 unfinished、无 status：推导为 partial，spoken 兜底带未完成标注', async () => {
    const result = await run({ conclusion: '已汇总前两家供应商报价', unfinished: '第三家报价未拿到' });
    expect(result.finish).toEqual({
      conclusion: '已汇总前两家供应商报价',
      unfinished: '第三家报价未拿到',
      status: 'partial',
    });
    expect(result.spoken).toContain('已汇总前两家供应商报价');
    expect(result.spoken).toContain('第三家报价未拿到');
  });

  it('显式 status=partial、无 unfinished：status 保持 partial', async () => {
    const result = await run({ conclusion: '先给一版草稿', status: 'partial' });
    expect(result.finish?.status).toBe('partial');
    expect(result.finish?.unfinished).toBeUndefined();
  });

  it('显式 status=done + unfinished：显式优先 done、unfinished 仍保留', async () => {
    const result = await run({ conclusion: '结论', status: 'done', unfinished: '一个不影响结论的小尾巴' });
    expect(result.finish?.status).toBe('done');
    expect(result.finish?.unfinished).toBe('一个不影响结论的小尾巴');
    expect(result.spoken).toBe('结论'); // done 的兜底不带未完成尾注
  });

  it('unfinished 为空串：当作无缺口（不进 sentinel、status=done）', async () => {
    const result = await run({ conclusion: '做完了', unfinished: '' });
    expect(result.finish?.unfinished).toBeUndefined();
    expect(result.finish?.status).toBe('done');
  });
});
