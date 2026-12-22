import { afterEach, expect, it, vi } from 'vitest';
import { advance, cleanupHarnesses, createHarness, final } from './delegation-harness';

afterEach(cleanupHarnesses);

async function setup(effort: string, maxRounds = 10) {
  const h = await createHarness({ router: 'fallback', maxRounds, beforeSession(ctx) {
    ctx.configCenter.set('brain', 'explorationEffort', effort);
    ctx.configCenter.set('brain', 'explorationReviewTools', ['ask_user']);
  }, userPrompt: true });
  h.delegate('pipe', { message: '核对订单状态' });
  await vi.waitFor(() => expect(h.llm.pending).toBe(1));
  return h;
}
const retry = final(JSON.stringify({ decision: 'retry', nextStep: '先用订单号查询订单状态' }));
const finish = { content: '', toolCalls: [{ id: 'fin', name: 'finish', arguments: '{"status":"partial","conclusion":"请联系支持"}' }] };

it.each([['standard', 0], ['high', 1], ['very_high', 2], ['ultra', 3]] as const)(
  '%s: 复核配额与普通轮数分别计数', async (effort, limit) => {
    const h = await setup(effort);
    for (let i = 0; i < limit; i++) {
      await advance(h, i % 2 ? finish : final('请自行查询。'));
      const evidence = JSON.parse(h.llm.requests.at(-1)!.at(-1)!.content);
      expect(evidence).toMatchObject({ round: i + 1, maxRounds: 10 });
      await advance(h, retry);
      expect(h.llm.requests.at(-1)!.at(-1)!.content).toContain('先用订单号查询');
      expect(h.results()).toHaveLength(0);
    }
    h.llm.release(final('订单已确认。'));
    await vi.waitFor(() => expect(h.resultOf('pipe')).toContain('订单已确认'));
    expect(h.ctx.brain.list()[0]!.rounds).toBe(limit + 1);
    expect(h.llm.requests).toHaveLength(2 * limit + 1);
  },
);

it('退回整批工具动作，不发布提问、不执行同批 finish；accept 可以提前收尾', async () => {
  const h = await setup('ultra');
  const ask = { id: 'ask', name: 'ask_user', arguments: '{"question":"需要转交客服吗？","options":[]}' };
  await advance(h, { content: '', toolCalls: [ask, ...finish.toolCalls] });
  await advance(h, retry);
  expect(h.events.some(e => e.type === 'prompt.request')).toBe(false);
  expect(h.ctx.userPrompt.list(h.sessionId)).toEqual([]);
  await advance(h, final('已核对。'));
  h.llm.release(final('{"decision":"accept"}'));
  await vi.waitFor(() => expect(h.resultOf('pipe')).toContain('已核对'));
  expect(h.llm.requests).toHaveLength(4);
});

it('复核期间有追加，即使判定通过也不提交旧候选；非法判定回落原结论', async () => {
  const h = await setup('very_high');
  await advance(h, finish);
  expect(h.ctx.brain.send(h.ctx.brain.list()[0]!.id, '也核对发货时间').sent).toBe(true);
  await advance(h, final('{"decision":"accept"}'));
  expect(h.results()).toHaveLength(0);
  expect(h.llm.requests.at(-1)!.at(-1)!.content).toContain('也核对发货时间');
  await advance(h, final('下午发货。'));
  h.llm.release(final('not JSON'));
  await vi.waitFor(() => expect(h.resultOf('pipe')).toContain('下午发货'));
});

it('最后一个普通轮次不复核，不追加轮数', async () => {
  const h = await setup('ultra', 1);
  h.llm.release(finish);
  await vi.waitFor(() => expect(h.resultOf('pipe')).toContain('请联系支持'));
  expect(h.llm.requests).toHaveLength(1);
});
