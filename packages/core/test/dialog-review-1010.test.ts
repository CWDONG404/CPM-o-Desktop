/**
 * 10-10 对话复盘修复的回归：后台结论常说「详细内容在屏幕上」，屏幕上却什么都没有，前台也不调展示工具、直接转述。
 * 本机 10-09～10-10 说「在屏幕上」的 6 条结论：2 条登记了内容卡片（但只登记不展示），1 条真开了画布，3 条什么都没上屏
 * （其中 1 条只带了 web_search 结果卡片——画在过程组里，任务结束就收起）。
 * - 内容卡片默认随结论自动展示（interaction.contentBlockAutoShow；整栈断言在 interaction-bridge.test.ts「内容块闭环」）；
 * - 「说做了没做」守卫新增一条：说「在屏幕上 / 已展示 / 卡片里有」而本任务既没真登记成内容卡片、也没成功开过画布 → 补一轮；
 * - publish_content_block 的返回措辞跟着展示方式走；回填尾注「已展示」版。
 */
import { Context } from 'cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContentBlockShownNote } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { ContentBlockStore } from '../src/services/content-blocks';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import { CLAIMED_ACTION_NUDGE_PREFIX, CONTENT_BLOCK_CLAIM_TOKEN, unmetClaimedActions } from '../src/plugins/brain/claimed-actions';
import { createPublishContentBlockTool, resolveContentBlockAutoShow } from '../src/plugins/brain/content-block-tools';
import { cleanupHarnesses, createHarness, expectEachClosedOnce, final } from './delegation-harness';
import type { LlmChatResponse } from '../src/plugins/brain';

afterEach(cleanupHarnesses);

const none = new Set<string>();

describe('「在屏幕上」守卫（claimed-actions）', () => {
  it('本机真实结论的说法都能认出来；没登记内容卡片也没开画布 → 尾注点名 publish_content_block / show_canvas', () => {
    const claims = [
      '详细内容在屏幕上，包括美国把AI重新定义为超级智能、美中欧监管路线分歧加深。',
      '详细赛程在屏幕上了，最早那场阿森纳对利兹联19:30就开打，记得准时看。',
      '派出的 Claude Code 任务也是 0 个在跑。列表在屏幕上，想看哪一个的详情告诉我。',
      '你在桌面应用里自己开的会话，我只能看不能从这里停，详细清单在屏幕上。',
      '代码已经写好了，卡片里有全文。',
      '结果已经展示在屏幕上了。',
      '图表放到屏幕上了，你可以点开看。',
    ];
    for (const claim of claims) {
      const nudge = unmetClaimedActions(claim, none);
      expect(nudge, claim).toBeDefined();
      expect(nudge).toContain(CLAIMED_ACTION_NUDGE_PREFIX);
      expect(nudge).toContain('publish_content_block');
      expect(nudge).toContain('show_canvas');
    }
  });

  it('真登记成了内容卡片 / 成功开过或更新过画布 → 放行；只跑过 web_search（结果卡片收在过程组里）不算', () => {
    const claim = '详细内容在屏幕上，第三产业占比最高。';
    expect(unmetClaimedActions(claim, new Set([CONTENT_BLOCK_CLAIM_TOKEN]))).toBeUndefined();
    expect(unmetClaimedActions(claim, new Set(['show_canvas']))).toBeUndefined();
    expect(unmetClaimedActions(claim, new Set(['update_canvas']))).toBeUndefined();
    expect(unmetClaimedActions(claim, new Set(['web_search', 'read_web']))).toBeDefined();
    // 合成标记由 brain 按 task.contentBlocks 补记：只调过 publish_content_block（可能登记失败）不算
    expect(unmetClaimedActions(claim, new Set(['publish_content_block']))).toBeDefined();
  });

  it('指引用户在屏幕上操作、或根本没提屏幕：不算宣称展示', () => {
    expect(unmetClaimedActions('订票前需要你在屏幕上确认一下出发城市。', none)).toBeUndefined();
    expect(unmetClaimedActions('请在屏幕上点一下同意，我就继续。', none)).toBeUndefined();
    expect(unmetClaimedActions('明天北京晴，最高 22 度，适合出门。', none)).toBeUndefined();
  });

  it('「代码已经写好了」：写进内容卡片也算兑现（之前只认写文件，代码放进卡片的结论也被误补一轮）；「已保存」仍只认写文件', () => {
    const claim = '代码已经写好了，详细内容在屏幕上。';
    expect(unmetClaimedActions(claim, new Set([CONTENT_BLOCK_CLAIM_TOKEN]))).toBeUndefined();
    expect(unmetClaimedActions(claim, none)).toContain('写好');
    expect(unmetClaimedActions('代码已经写好了。', new Set(['file_write']))).toBeUndefined();
    expect(unmetClaimedActions('代码已保存，详细内容在屏幕上。', new Set([CONTENT_BLOCK_CLAIM_TOKEN]))).toContain('写文件');
  });

  it('和 10-09 的两条守卫可以同时命中，尾注一次列全', () => {
    const nudge = unmetClaimedActions('页面已经保存，详细说明在屏幕上。', none);
    expect(nudge).toContain('写文件');
    expect(nudge).toContain('屏幕上');
  });
});

describe('整栈：结论说「在屏幕上」却什么都没上屏 → 补一轮（真实 bridge + brain）', () => {
  it('没调任何展示工具就说「列表在屏幕上」：补一轮，改口后的结论才回填', async () => {
    const h = await createHarness({ router: 'off' });
    h.delegate('scan', { message: '看看 Claude Code 桌面应用里有几个任务在跑' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const before = h.llm.requests.length;
    h.llm.release(final('Claude Code 里 8 个会话都空闲，列表在屏幕上，想看哪个告诉我。'));
    await vi.waitFor(() => expect(h.llm.requests.length).toBe(before + 1));
    const nudged = h.llm.requests[before]!;
    expect(nudged[nudged.length - 1]?.content).toContain(CLAIMED_ACTION_NUDGE_PREFIX);
    expect(nudged[nudged.length - 1]?.content).toContain('publish_content_block');
    expect(h.resultOf('scan')).toBeUndefined(); // 假话没有回给用户
    h.llm.release(final('Claude Code 里 8 个会话都空闲，没有正在跑的任务。'));
    await vi.waitFor(() => expect(h.resultOf('scan')).toContain('没有正在跑的任务'));
    expect(h.resultOf('scan')).not.toContain('屏幕上');
    expectEachClosedOnce(h, ['scan']);
  });

  it('调了 publish_content_block 但登记失败（存储缺席）：不算兑现，照样补一轮', async () => {
    const h = await createHarness({ router: 'off' }); // 整栈夹具不装 ContentBlockStore → 登记必然失败
    h.delegate('cb', { message: '把排序代码写给我看' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const publish: LlmChatResponse = {
      content: '',
      toolCalls: [
        { id: 'pub', name: 'publish_content_block', arguments: JSON.stringify({ kind: 'code', title: '排序', body: 'sorted(xs)' }) },
      ],
    };
    h.llm.release(publish);
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    expect(h.llm.requests.at(-1)?.at(-1)?.content).toContain('登记失败');
    const before = h.llm.requests.length;
    h.llm.release(final('排序代码写好了，详细内容在屏幕上。'));
    await vi.waitFor(() => expect(h.llm.requests.length).toBe(before + 1));
    expect(h.llm.requests[before]!.at(-1)?.content).toContain(CLAIMED_ACTION_NUDGE_PREFIX);
    h.llm.release(final('排序就是 sorted(xs) 一行，直接返回排好序的新列表。'));
    await vi.waitFor(() => expect(h.resultOf('cb')).toContain('sorted'));
    expectEachClosedOnce(h, ['cb']);
  });
});

describe('publish_content_block 的返回措辞跟着展示方式走', () => {
  function createCtx(): Context {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(configCenterPlugin);
    return ctx;
  }

  it('默认（自动展示开）：告诉模型收尾时会自动上屏、结论可以说「详细内容在屏幕上」', async () => {
    const ctx = createCtx();
    await ctx.start();
    expect(resolveContentBlockAutoShow(ctx)).toBe(true);
    const result = await createPublishContentBlockTool(ctx).execute({ kind: 'markdown', title: '会话清单', body: '- a\n- b' }, { taskId: 'task_1' });
    expect(result.contentBlockId).toBe('blk_1');
    expect(result.spoken).toContain('自动展示在屏幕上');
    expect(result.spoken).toContain('详细内容在屏幕上');
    await ctx.stop();
  });

  it('自动展示关：由前台决定，提醒别说「已经在屏幕上」', async () => {
    const ctx = createCtx();
    await ctx.start();
    ctx.configCenter.set('interaction', 'contentBlockAutoShow', false);
    expect(resolveContentBlockAutoShow(ctx)).toBe(false);
    const result = await createPublishContentBlockTool(ctx).execute({ kind: 'markdown', title: '会话清单', body: '- a\n- b' }, { taskId: 'task_1' });
    expect(result.spoken).toContain('是否展示由前台决定');
    expect(result.spoken).toContain('不要说"已经在屏幕上"');
    await ctx.stop();
  });

  it('配置中心缺席（精简装配）按默认开算', () => {
    expect(resolveContentBlockAutoShow(new Context())).toBe(true);
  });
});

describe('回填尾注「已展示」版（buildContentBlockShownNote）', () => {
  it('列出块元信息、小块附正文，要求一句话转述且不要再调 show_card；无块回空串', () => {
    const note = buildContentBlockShownNote([
      { kind: 'markdown', title: '会话清单', filePath: null, lineCount: 8, inlineBody: null },
      { kind: 'code', title: '排序', filePath: 'sort.py', lineCount: 1, inlineBody: 'sorted(xs)' },
    ]);
    expect(note).toContain('内容卡片已展示在屏幕上');
    expect(note).toContain('会话清单·8行');
    expect(note).toContain('sort.py');
    expect(note).toContain('正文：sorted(xs)');
    expect(note).toContain('不要再调 show_card');
    expect(note).not.toContain('tool_call_id');
    expect(buildContentBlockShownNote([])).toBe('');
  });
});
