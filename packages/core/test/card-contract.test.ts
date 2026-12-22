/**
 * 展示卡片链路单测：协议层归一化（coerceCard）+ 后台搜索工具产卡。
 *
 * 覆盖：
 * - web_search 命中足够多结果 → list 卡随 tool_result 下发；不足下限 / 开关关 → 不产卡（口播原样保留）。
 */
import { describe, expect, it } from 'vitest';
import { CARD_TYPES, coerceCard, coerceShowCardArguments } from '@cpmo/protocol';
import { createWebSearchTool } from '../src/plugins/brain/center-tools';
import { WebSearchChain, type WebSearchResult } from '../src/plugins/brain/web-search';
import type { BrainToolContext } from '../src/plugins/brain/tools';

const CONTEXT: BrainToolContext = { taskId: 'task-card' };

/** 假降级链：search 直接回给定结果（不发网络请求，provider 标 tavily）。 */
function fakeChain(items: WebSearchResult[]): WebSearchChain {
  const chain = new WebSearchChain({
    provider: () => 'auto',
    tavilyApiKey: () => 'fake-key',
    tavilyEndpoint: () => 'https://fake.invalid/search',
    serperApiKey: () => undefined,
    braveApiKey: () => undefined,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (chain as any).search = async (query: string) => ({
    query,
    provider: 'tavily',
    results: items,
    attempts: [{ provider: 'tavily', status: 'ok', resultCount: items.length }],
  });
  return chain;
}

function results(count: number): WebSearchResult[] {
  return Array.from({ length: count }, (_, i) => ({
    title: `结果 ${i + 1}`,
    url: `https://example.com/${i + 1}`,
    content: `摘要片段 ${i + 1}`,
  }));
}

describe('coerceCard（协议层归一化）', () => {
    }
  });

    expect(coerceCard('hint')).toBeNull();
    expect(coerceCard(null)).toBeNull();
    expect(coerceCard(undefined)).toBeNull();
    expect(coerceCard(42)).toBeNull();
  });

  });

  });
describe('coerceShowCardArguments（顶层 function 参数：card / tool_call_id 互斥两通路）', () => {

  it('自产六型卡片：{ card }（tool_call_id 缺省或 null）→ { kind:"card" }', () => {
    expect(coerceShowCardArguments({ card })).toEqual({ kind: 'card', card });
    expect(coerceShowCardArguments({ card, tool_call_id: null })).toEqual({ kind: 'card', card });
  });

  it('展示内容卡片：{ card:null, tool_call_id }（trim 后非空）→ { kind:"block" }', () => {
    expect(coerceShowCardArguments({ card: null, tool_call_id: 'tc_delegate_1' })).toEqual({
      kind: 'block',
      toolCallId: 'tc_delegate_1',
    });
    // 首尾空白裁掉
    expect(coerceShowCardArguments({ card: null, tool_call_id: '  tc_x  ' })).toEqual({
      kind: 'block',
      toolCallId: 'tc_x',
    });
  });

  it('两条通路恰好一条生效：都给 / 都空 / 空串 tool_call_id / 多余字段 / 裸 card / 旧 card_ref 一律拒绝', () => {
    expect(coerceShowCardArguments({ card, tool_call_id: 'tc_1' })).toBeNull(); // 都给
    expect(coerceShowCardArguments({ card: null, tool_call_id: null })).toBeNull(); // 都空
    expect(coerceShowCardArguments({ card: null, tool_call_id: '   ' })).toBeNull(); // 空白 tool_call_id
    expect(coerceShowCardArguments({ card, extra: true })).toBeNull(); // 多余字段
    expect(coerceShowCardArguments(card)).toBeNull(); // 裸 card
    expect(coerceShowCardArguments({ card_ref: 'legacy' })).toBeNull(); // 旧字段名
  });
});

describe('web_search 产卡（工具结果直出）', () => {
  it('结果够多 → 随 tool_result 附带 list 卡，最多 5 行', async () => {
    const tool = createWebSearchTool(fakeChain(results(8)));
    const out = await tool.execute({ query: '杭州天气' }, CONTEXT);
    expect(out.card).toBeDefined();
    expect(out.card?.type).toBe('list');
    // 口播照常给全，卡片只是附带（不替代文本）
    expect(out.spoken).toContain('搜到 8 条');
  });

  it('结果太少（不值得展示）→ 不产卡，口播原样', async () => {
    const tool = createWebSearchTool(fakeChain(results(2)));
    const out = await tool.execute({ query: '冷门词' }, CONTEXT);
    expect(out.card).toBeUndefined();
    expect(out.spoken).toContain('搜到 2 条');
  });

  it('卡片开关关 → 结果再多也不产卡', async () => {
    const tool = createWebSearchTool(fakeChain(results(8)), () => false);
    const out = await tool.execute({ query: '杭州天气' }, CONTEXT);
    expect(out.card).toBeUndefined();
  });

  it('产出的卡片本身能过 coerceCard（前后端同一把尺）', async () => {
    const tool = createWebSearchTool(fakeChain(results(5)));
    const out = await tool.execute({ query: 'x' }, CONTEXT);
    expect(coerceCard(out.card)).not.toBeNull();
  });
});
