/**
 * web_search 多服务商降级链单测（WebSearchChain，KUI v0.2.1 搜索模块口径）：
 * - auto 链序：只把已配 key 的服务商放进链（Tavily→Serper→Brave），最后免 key AnySearch 兜底；
 *   报错/限流（429/402）/空结果都继续下一家，第一家非空即停；
 * - 指定服务商：缺 key 回退 auto；失败/空结果仍走 AnySearch 兜底（采纳分析文档 P2，较 KUI 收紧）；
 * - 结果规范化：trim/去空 URL/按规范化 URL 去重/条数钳制；
 * - AnySearch locale 按 query 语种探测（KUI 固定 en 的中文召回问题）；
 * - 工具层：max_results 执行器钳制 1..10、query trim+长度收紧、错误折叠不打断 ReAct。
 */
import { describe, expect, it } from 'vitest';
import {
  WebSearchChain,
  detectSearchLanguage,
  normalizeSearchResults,
  type WebSearchChainOptions,
  type WebSearchResult,
} from '../src/plugins/brain/web-search';
import { createWebSearchTool } from '../src/plugins/brain/center-tools';
import type { BrainToolContext } from '../src/plugins/brain/tools';

const CONTEXT: BrainToolContext = { taskId: 'task-web-search' };

/** 极简 Response 假体（链只用 ok/status/json 三个面）。 */
function respond(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/** 按 URL 片段路由的假 fetch：记录调用序，未命中路由抛错（模拟网络失败）。 */
function fakeFetch(routes: Array<[match: string, reply: () => Response]>, calls: FetchCall[]): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    for (const [match, reply] of routes) {
      if (String(url).includes(match)) return reply();
    }
    throw new Error(`no route: ${String(url)}`);
  }) as typeof fetch;
}

function buildChain(overrides: Partial<WebSearchChainOptions>, fetchImpl: typeof fetch): WebSearchChain {
  return new WebSearchChain({
    provider: () => 'auto',
    tavilyApiKey: () => undefined,
    tavilyEndpoint: () => 'https://tavily.test/search',
    serperApiKey: () => undefined,
    braveApiKey: () => undefined,
    fetchImpl,
    ...overrides,
  });
}

const item = (n: number, host = 'example.com'): { title: string; url: string; content: string } => ({
  title: `结果 ${n}`,
  url: `https://${host}/${n}`,
  content: `摘要 ${n}`,
});

describe('WebSearchChain auto 降级链', () => {
  it('首选家报错 → 继续下一家；第一家非空即停，attempts 完整记账', async () => {
    const calls: FetchCall[] = [];
    const chain = buildChain(
      { tavilyApiKey: () => 'tk', serperApiKey: () => 'sk' },
      fakeFetch(
        [
          ['tavily.test', () => respond({}, 500)],
          ['google.serper.dev', () => respond({ organic: [{ title: 't', link: 'https://a/1', snippet: 's' }] })],
        ],
        calls,
      ),
    );
    const payload = await chain.search('q', 5);
    expect(payload.provider).toBe('serper');
    expect(payload.results).toEqual([{ title: 't', url: 'https://a/1', content: 's' }]);
    expect(payload.attempts).toEqual([
      { provider: 'tavily', status: 'error', error: 'tavily http 500' },
      { provider: 'serper', status: 'ok', resultCount: 1 },
    ]);
    // serper 命中后不再打 AnySearch
    expect(calls.map((c) => c.url)).toEqual(['https://tavily.test/search', 'https://google.serper.dev/search']);
  });

  it('429/402 归类限流继续链路；空结果同样继续；零家命中 → provider none', async () => {
    const calls: FetchCall[] = [];
    const chain = buildChain(
      { tavilyApiKey: () => 'tk', braveApiKey: () => 'bk' },
      fakeFetch(
        [
          ['tavily.test', () => respond({}, 429)],
          ['api.search.brave.com', () => respond({ web: { results: [] } })],
          ['api.anysearch.com', () => respond({ code: 0, data: { results: [] } })],
        ],
        calls,
      ),
    );
    const payload = await chain.search('q', 5);
    expect(payload.provider).toBe('none');
    expect(payload.results).toEqual([]);
    expect(payload.attempts).toEqual([
      { provider: 'tavily', status: 'error', error: 'tavily http 429（限流/欠费）' },
      { provider: 'brave', status: 'empty' },
      { provider: 'anysearch_free', status: 'empty' },
    ]);
  });

  it('零 key：链中只剩免 key AnySearch；中文 query 传 zh-CN、条数进请求体', async () => {
    const calls: FetchCall[] = [];
    const chain = buildChain(
      {},
      fakeFetch([['api.anysearch.com', () => respond({ code: 0, data: { results: [item(1)] } })]], calls),
    );
    const payload = await chain.search('杭州 明天 天气', 3);
    expect(payload.provider).toBe('anysearch_free');
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ query: '杭州 明天 天气', max_results: 3, language: 'zh-CN' });
  });

  it('AnySearch 信封错误（HTTP 200 但 code≠0）按报错记账', async () => {
    const chain = buildChain(
      {},
      fakeFetch([['api.anysearch.com', () => respond({ code: 42, message: 'quota' })]], []),
    );
    const payload = await chain.search('q', 5);
    expect(payload.provider).toBe('none');
    expect(payload.attempts[0]).toMatchObject({ provider: 'anysearch_free', status: 'error' });
    expect(payload.attempts[0]!.error).toContain('quota');
  });
});

describe('WebSearchChain 指定服务商模式', () => {
  it('指定家缺 key → 回退 auto（用已配 key 的家）', async () => {
    const chain = buildChain(
      { provider: () => 'brave', tavilyApiKey: () => 'tk' },
      fakeFetch([['tavily.test', () => respond({ results: [item(1)] })]], []),
    );
    const payload = await chain.search('q', 5);
    expect(payload.provider).toBe('tavily');
  });

  it('指定家空结果 → 仍走 AnySearch 兜底（文档 P2：与失败同口径）', async () => {
    const chain = buildChain(
      { provider: () => 'serper', serperApiKey: () => 'sk' },
      fakeFetch(
        [
          ['google.serper.dev', () => respond({ organic: [] })],
          ['api.anysearch.com', () => respond({ results: [item(9, 'fallback.dev')] })],
        ],
        [],
      ),
    );
    const payload = await chain.search('q', 5);
    expect(payload.provider).toBe('anysearch_free');
    expect(payload.results[0]!.url).toBe('https://fallback.dev/9');
    expect(payload.attempts.map((a) => a.provider)).toEqual(['serper', 'anysearch_free']);
  });
});

describe('结果规范化与语种探测', () => {
  it('去空 URL、按规范化 URL 去重（hash/尾斜杠/大小写）、截断条数、trim 字段', () => {
    const raw: WebSearchResult[] = [
      { title: ' A ', url: 'https://Example.com/a/', content: ' c1 ' },
      { title: 'A-dup', url: 'https://example.com/a#frag', content: 'c2' },
      { title: 'no-url', url: '  ', content: 'c3' },
      { title: 'B', url: 'https://example.com/b', content: 'c4' },
      { title: 'C', url: 'https://example.com/c', content: 'c5' },
    ];
    const out = normalizeSearchResults(raw, 2);
    expect(out).toEqual([
      { title: 'A', url: 'https://Example.com/a/', content: 'c1' },
      { title: 'B', url: 'https://example.com/b', content: 'c4' },
    ]);
  });

  it('detectSearchLanguage：汉字/假名/谚文/其余', () => {
    expect(detectSearchLanguage('杭州天气')).toBe('zh-CN');
    expect(detectSearchLanguage('東京の天気 てんき')).toBe('ja');
    expect(detectSearchLanguage('서울 날씨')).toBe('ko');
    expect(detectSearchLanguage('weather tokyo')).toBe('en');
  });

  it('brave 字段映射（web.results/description）+ configuredProviders/describe', async () => {
    const chain = buildChain(
      { braveApiKey: () => 'bk' },
      fakeFetch(
        [['api.search.brave.com', () => respond({ web: { results: [{ title: 'b', url: 'https://b/1', description: 'd' }] } })]],
        [],
      ),
    );
    expect(chain.configuredProviders()).toEqual(['brave']);
    expect(chain.describe()).toContain('brave');
    const payload = await chain.search('q', 5);
    expect(payload.results).toEqual([{ title: 'b', url: 'https://b/1', content: 'd' }]);
  });
});

describe('web_search 工具层（钳制与折叠）', () => {
  const okChain = (calls: Array<{ query: string; maxResults: number }>): WebSearchChain => {
    const chain = buildChain({}, fakeFetch([], []));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chain as any).search = async (query: string, maxResults: number) => {
      calls.push({ query, maxResults });
      return {
        query,
        provider: 'tavily',
        results: [item(1)],
        attempts: [{ provider: 'tavily', status: 'ok', resultCount: 1 }],
      };
    };
    return chain;
  };

  it('maxResults 超上限由 schema 拒绝；缺省 10；口播带来源与不可信提示', async () => {
    const calls: Array<{ query: string; maxResults: number }> = [];
    const tool = createWebSearchTool(okChain(calls));
    const rejected = await tool.execute({ query: 'q', maxResults: 50 }, CONTEXT);
    expect(rejected.spoken).toContain('[参数错误] web_search');
    const out = await tool.execute({ query: 'q', maxResults: 10 }, CONTEXT);
    expect(calls.at(-1)).toEqual({ query: 'q', maxResults: 10 });
    expect(out.spoken).toContain('来源 tavily');
    expect(out.spoken).toContain('未核实');
    await tool.execute({ query: 'q2' }, CONTEXT);
    expect(calls.at(-1)).toEqual({ query: 'q2', maxResults: 10 });
  });

  it('query 收紧：空白串/超 500 字/非正整数条数 → [参数错误]（不发请求）', async () => {
    const calls: Array<{ query: string; maxResults: number }> = [];
    const tool = createWebSearchTool(okChain(calls));
    for (const args of [{ query: '   ' }, { query: 'x'.repeat(501) }, { query: 'q', maxResults: 0 }, { query: 'q', maxResults: 1.5 }]) {
      const out = await tool.execute(args, CONTEXT);
      expect(out.spoken).toContain('[参数错误] web_search');
    }
    expect(calls).toHaveLength(0);
  });

  it('恒可用：零 key 时 availability 仍 ok 且 detail 报免 key 兜底 + 配置直达', () => {
    const tool = createWebSearchTool(buildChain({}, fakeFetch([], [])));
    const availability = tool.availability!();
    expect(availability.status).toBe('ok');
    expect(availability.detail).toContain('免 key');
    expect(availability.config).toEqual({ namespace: 'brain-tools', key: 'tavilyApiKey' });
  });

  it('全链皆墨 → 「没有搜到」一句话含尝试摘要（错误折叠不抛出）', async () => {
    const chain = buildChain({ tavilyApiKey: () => 'tk' }, fakeFetch([], []));
    const tool = createWebSearchTool(chain);
    const out = await tool.execute({ query: '深奥问题' }, CONTEXT);
    expect(out.spoken).toContain('没有搜到');
    expect(out.spoken).toContain('tavily 出错');
    expect(out.spoken).toContain('anysearch_free 出错');
  });
});
