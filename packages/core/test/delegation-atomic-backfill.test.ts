/**
 * 多管道回填一律原子（审查 P2-11，红线 §14.4 / §14.9）：同一任务要闭合 ≥2 个前台调用时，DONE 回填与中途【回复】
 * 每段包上口播指令后都 ≤2048B，超出就截断正文并注明省略，绝不拆成 input.tool_result.delta；只有一个管道时保持原样
 * （由适配器按字符边界分片成 delta，中文不会被劈成两半）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import * as brainPlugin from '../src/plugins/brain';
import { cleanupHarnesses, createHarness, final, type Harness } from './delegation-harness';

afterEach(cleanupHarnesses);

const LONG = '结论'.repeat(1_500); // 9000B
/**
 * 本文件的对照面（单管道 → 适配器切 delta）只在 semantic-v3 成立：v4 / v5 的 input.tool_result 按文档只收原子字符串
 * （pushToolResult 对 base64 semantic 方言永不发 delta/done）。缺省方言已改为 semantic-v5，故显式钉住 v3。
 */
const useV3 = (ctx: Context): void => {
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v3');
};
const deltas = (h: Harness, id: string) => h.outbound.filter((event) => event.type === 'input.tool_result.delta' && event.tool_call_id === id);
const bytes = (text: string | undefined) => Buffer.byteLength(text ?? '', 'utf8');

describe('多管道原子回填', () => {
  it('DONE：路由到某个管道的长结论截到包装后 ≤2048B 并注明省略，不拆 delta；另一管道回【忽略】', async () => {
    const h = await createHarness({ router: 'off', beforeSession: useV3 });
    h.delegate('first', { message: 'Check Beijing weather' });
    h.delegate('second', { message: 'Also include Shanghai' }); // 旧行为：追加为同一任务的第二个管道
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('Draft before the append')); // 结论生成期间到了追加：这份作废，带上追加再跑一轮
    await vi.waitFor(() => expect(h.llm.requests).toHaveLength(2));
    h.llm.release(final(`【回复:second】${LONG}`));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    const text = h.resultOf('second')!;
    expect(bytes(text)).toBeLessThanOrEqual(2_048);
    expect(text).toContain('（后面的内容较长，已省略）');
    expect(deltas(h, 'second')).toHaveLength(0);
  });

  it('中途【回复】：多管道时较早那条拿到的中途答复同样原子回填（≤2048B、不拆 delta）', async () => {
    const h = await createHarness({ router: 'off', beforeSession: useV3 });
    h.delegate('first', { message: 'Check Beijing weather' });
    h.delegate('second', { message: 'Also include Shanghai' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release({ content: `【回复:first】${LONG}`, toolCalls: [{ id: 'bg_1', name: 'no_such_tool', arguments: '{}' }] });
    await vi.waitFor(() => expect(h.resultOf('first')).toBeDefined());
    expect(bytes(h.resultOf('first'))).toBeLessThanOrEqual(2_048);
    expect(h.resultOf('first')).toContain('（后面的内容较长，已省略）');
    expect(deltas(h, 'first')).toHaveLength(0);
  });

  it('只有一个管道：不做原子截断（口播去 Markdown 后 ≤2048B，包上口播指令后超出的由适配器按字符边界分片）', async () => {
    const h = await createHarness({ router: 'off', beforeSession: useV3 });
    h.delegate('only', { message: 'Write a long report' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final(LONG));
    await vi.waitFor(() => expect(deltas(h, 'only').length).toBeGreaterThan(0));
    const joined = deltas(h, 'only').map((event) => (event as { delta: string }).delta).join('');
    expect(joined).toContain(LONG.slice(0, 600)); // 口播结论是原文开头（去 Markdown 后截到 2048B），不是原子截断的省略说明
    expect(joined).not.toContain('已省略');
    // 分片按字符边界切：中文不会被劈成两半解码成替换字符
    expect(joined).not.toContain('\uFFFD');
    for (const event of deltas(h, 'only')) expect(bytes((event as { delta: string }).delta)).toBeLessThanOrEqual(1_024);
  });
});
