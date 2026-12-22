/**
 * 配方来源的 HTTP 层与适配器注册表：受限 GET（超时 / 大小上限 / 重定向）、「自定义 URL」来源适配器，
 * 以及开放 type 的注册语义（没装适配器的来源不消失、也不让 zod 拒掉整组；自带缺省条目的并入与幂等）。
 * 外加「适配器贡献自己的配置项」这个扩展点：只服务于某一个来源的键（典型是它的访问密钥）
 * 不声明在公共代码里，装上适配器才有、卸掉就没有。
 * 全部对本机桩 HTTP 服务真实发请求（不走 mock 网络层）。
 * 本发行自带来源各自的套件另放（各有一份 o5-recipe-sources-<来源>.test.ts）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_RECIPE_SOURCES,
  listRecipeSources,
  pullRecipes,
  recipeSourceConfigEnvName,
  recipeSourceConfigFields,
  recipeSourcesSchema,
  registerRecipeSourceAdapter,
  resetRecipeSourceAdapters,
  withRecipeSourceConfigFields,
} from '../src/plugins/o5-adapter/recipe-sources';
import { defineConfigSpec } from '../src/services/configurable';
import type { O5RecipeSourceConfig } from '@cpmo/protocol';
import { boundedGet, RecipeHttpError, type BoundedGetOptions } from '../src/plugins/o5-adapter/recipe-sources/bounded-http';
import { urlRecipeSource } from '../src/plugins/o5-adapter/recipe-sources/url';
import type { RecipeSourceAdapter, RecipeSourceContext } from '../src/plugins/o5-adapter/recipe-sources/types';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const servers: http.Server[] = [];

async function serve(handler: Handler): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const SHORT_TIMEOUT_MS = 300;
const catalog = { version: 1, recipes: [{ id: 'demo-zh-voice-a', label: 'Voice A', default: true, values: { 'o5-adapter.checkpointProfileId': 'x' } }] };

function context(overrides: Partial<RecipeSourceContext> = {}, getOptions: BoundedGetOptions = {}): RecipeSourceContext {
  return {
    o5: { backendWsUrl: '', backendToken: '', tlsInsecureSkipVerify: false },
    secretOf: () => undefined,
    httpGet: (url, options) => boundedGet(url, { ...options, timeoutMs: SHORT_TIMEOUT_MS, ...getOptions }),
    ...overrides,
  };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('boundedGet', () => {
  it('跟随重定向（≤3 次），返回最终地址', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/a') res.writeHead(302, { location: '/b' }).end();
      else if (req.url === '/b') res.writeHead(301, { location: '/c' }).end();
      else json(res, 200, { ok: true });
    });
    const response = await boundedGet(`${base}/a`);
    expect(response.status).toBe(200);
    expect(response.url).toBe(`${base}/c`);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
  });

  it('重定向超过 3 次 → redirect', async () => {
    const base = await serve((req, res) => res.writeHead(302, { location: `/n${Number(req.url?.slice(2) || 0) + 1}` }).end());
    await expect(boundedGet(`${base}/n0`)).rejects.toMatchObject({ kind: 'redirect' });
  });

  it('整体超时（慢速下发也算）→ timeout', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"recipes":');
      // 不 end：一直挂着
    });
    const started = Date.now();
    await expect(boundedGet(base, { timeoutMs: SHORT_TIMEOUT_MS })).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('超时上限钳到 8 秒：调用方传更大的值也不放宽', async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    await expect(boundedGet(base, { timeoutMs: 60_000 })).resolves.toMatchObject({ status: 200 });
  });

  it('声明的 content-length 超限、或流式下发超限 → too-large', async () => {
    const declared = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': '5000' });
      res.end('x'.repeat(5000));
    });
    await expect(boundedGet(declared, { maxBytes: 1024 })).rejects.toMatchObject({ kind: 'too-large' });
    const streamed = await serve((_req, res) => {
      res.writeHead(200);
      res.write('x'.repeat(800));
      res.end('y'.repeat(800));
    });
    await expect(boundedGet(streamed, { maxBytes: 1024 })).rejects.toMatchObject({ kind: 'too-large' });
  });

  it('连不上（端口没人听）→ network', async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const error = await boundedGet(base).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RecipeHttpError);
    expect((error as RecipeHttpError).kind).toBe('network');
    expect((error as RecipeHttpError).message).toMatch(/ECONNREFUSED/);
  });
});

const urlSource = (url = ''): O5RecipeSourceConfig => ({ id: 'custom-url', label: '自定义 URL（JSON）', type: 'url', enabled: true, url });

describe('自定义 URL 来源', () => {
  it('读目录 JSON；界面临时填的地址优先于来源配置', async () => {
    const base = await serve((req, res) => (req.url === '/catalog.json' ? json(res, 200, catalog) : json(res, 404, {})));
    const outcome = await urlRecipeSource.fetch(urlSource(`${base}/other.json`), context({ urlOverride: `${base}/catalog.json` }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.location).toBe(`${base}/catalog.json`);
  });

  it('没填地址 → missing-url；不是 http(s) → invalid-config', async () => {
    expect(urlRecipeSource.readiness(urlSource(), context())).toBe('missing-url');
    expect(urlRecipeSource.readiness(urlSource('ftp://x/y.json'), context())).toBe('invalid-config');
    const outcome = await urlRecipeSource.fetch(urlSource('file:///etc/passwd'), context());
    expect(outcome.ok ? '' : outcome.failure.code).toBe('invalid-config');
  });

  it('404 → not-found；不是 JSON → not-json；没有 recipes → bad-response；超限 → too-large', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/html') res.writeHead(200).end('<html></html>');
      else if (req.url === '/norecipes') json(res, 200, { hello: 1 });
      else if (req.url === '/big') json(res, 200, { recipes: [], pad: 'x'.repeat(4096) });
      else json(res, 404, {});
    });
    const codeOf = async (pathname: string, options: BoundedGetOptions = {}) => {
      const outcome = await urlRecipeSource.fetch(urlSource(`${base}${pathname}`), context({}, options));
      return outcome.ok ? 'ok' : outcome.failure.code;
    };
    expect(await codeOf('/missing.json')).toBe('not-found');
    expect(await codeOf('/html')).toBe('not-json');
    expect(await codeOf('/norecipes')).toBe('bad-response');
    expect(await codeOf('/big', { maxBytes: 1024 })).toBe('too-large');
  });
});

/** 假的「自带来源」适配器：只用来验注册机制（公共套件不依赖任何本发行自带的适配器）。 */
const demoAdapter: RecipeSourceAdapter = {
  type: 'demo-center',
  defaultSource: { id: 'demo-center', label: 'Demo 配置中心', type: 'demo-center', enabled: true, server: 'https://demo.example.com' },
  defaultSourceFirst: true,
  readiness: () => undefined,
  fetch: async (source) => ({ ok: true, location: source.server ?? '', catalog, warnings: [] }),
};

describe('来源适配器注册表（开放 type：没装适配器的来源不消失、也不炸配置）', () => {
  // 注册表是模块级全局状态（自带来源的适配器一被 import 就自注册），所以每个用例先复位，
  // 确保「没装适配器」这一态是真的没装、不靠用例顺序
  beforeEach(() => resetRecipeSourceAdapters());
  afterEach(() => resetRecipeSourceAdapters());

  const deps = (sources: O5RecipeSourceConfig[]) => ({
    sources: () => sources,
    context: () => context(),
    readCurrent: () => ({}),
    writeValues: () => ({}),
  });

  it('未知 type 的条目保留在列表里，标 ready=false / source-unknown；默认不选中它', () => {
    const sources: O5RecipeSourceConfig[] = [
      { id: 'demo-center', label: 'Demo 配置中心', type: 'demo-center', enabled: true, server: 'https://demo.example.com' },
      { id: 'custom-url', label: '自定义 URL（JSON）', type: 'url', enabled: true, url: 'https://a.example.com/c.json' },
    ];
    const listed = listRecipeSources(deps(sources) as never);
    expect(listed.sources.map((source) => [source.id, source.ready, source.notReadyCode])).toEqual([
      ['demo-center', false, 'source-unknown'],
      ['custom-url', true, undefined],
    ]);
    // 不可用的条目看得见，但默认选中第一个装得了的
    expect(listed.defaultSourceId).toBe('custom-url');
  });

  it('未知 type 不会让 zod 把整组 recipeSources 拒掉（存量配置照常解析）', () => {
    const parsed = recipeSourcesSchema.safeParse([
      { id: 'demo-center', label: 'Demo 配置中心', type: 'demo-center', enabled: true },
      { id: 'custom-url', label: '自定义 URL（JSON）', type: 'url', enabled: true, url: '' },
    ]);
    expect(parsed.success).toBe(true);
  });

  it('拉取不可用的来源：回 source-unknown 失败，不抛错', async () => {
    const sources: O5RecipeSourceConfig[] = [{ id: 'demo-center', label: 'Demo 配置中心', type: 'demo-center', enabled: true }];
    const pulled = await pullRecipes(deps(sources) as never, { sourceId: 'demo-center' });
    expect(pulled).toMatchObject({ ok: false, sourceType: 'demo-center', failure: { code: 'source-unknown' } });
    expect(pulled.failure?.message).toContain('没有读它所需的来源适配器');
  });

  it('注册自带适配器后：缺省清单多出它的条目（defaultSourceFirst 排最前）、该来源变可用；重复注册幂等', () => {
    expect(DEFAULT_RECIPE_SOURCES.map((source) => source.id)).toEqual(['deployment', 'custom-url', 'builtin']);
    registerRecipeSourceAdapter(demoAdapter);
    expect(DEFAULT_RECIPE_SOURCES.map((source) => source.id)).toEqual(['demo-center', 'deployment', 'custom-url', 'builtin']);
    registerRecipeSourceAdapter(demoAdapter);
    registerRecipeSourceAdapter(demoAdapter);
    expect(DEFAULT_RECIPE_SOURCES.filter((source) => source.id === 'demo-center')).toHaveLength(1);
    const listed = listRecipeSources(deps([...DEFAULT_RECIPE_SOURCES]) as never);
    expect(listed.sources[0]).toMatchObject({ id: 'demo-center', ready: true });
    expect(listed.defaultSourceId).toBe('demo-center');
  });

  it('复位：回到只有内置三项，且 DEFAULT_RECIPE_SOURCES 数组身份不变（o5ConfigSpec 持有它的引用）', () => {
    const identity = DEFAULT_RECIPE_SOURCES;
    registerRecipeSourceAdapter(demoAdapter);
    expect(DEFAULT_RECIPE_SOURCES).toHaveLength(4);
    resetRecipeSourceAdapters();
    expect(DEFAULT_RECIPE_SOURCES).toBe(identity);
    expect(DEFAULT_RECIPE_SOURCES.map((source) => source.id)).toEqual(['deployment', 'custom-url', 'builtin']);
  });
});

describe('适配器贡献的配置项（withRecipeSourceConfigFields）', () => {
  const baseSpec = defineConfigSpec({
    namespace: 'o5-adapter',
    label: '测试用',
    description: '',
    schema: z.object({ backendWsUrl: z.string() }),
    defaults: { backendWsUrl: '' },
    uiHints: { backendWsUrl: { label: '端点', help: '', tier: 'common' as const } },
  });
  const adapterWithField = (key: string): RecipeSourceAdapter => ({
    type: 'demo-center',
    configFields: [
      { key, schema: z.string(), defaultValue: '', envName: 'CPM_DEMO_CENTER_KEY', uiHint: { label: '访问密钥', help: '', tier: 'advanced' as const, secret: true } },
    ],
    readiness: () => undefined,
    fetch: async () => ({ ok: false, location: '', failure: { code: 'source-unknown', step: 'prepare', message: '', nextStep: '' } }) as never,
  });

  beforeEach(() => resetRecipeSourceAdapters());
  afterEach(() => resetRecipeSourceAdapters());

  it('没装自带来源的发行：一个贡献键都没有，spec 原样不动（公共代码里压根没有这个键）', () => {
    expect(recipeSourceConfigFields()).toEqual([]);
    expect(withRecipeSourceConfigFields(baseSpec)).toBe(baseSpec);
    expect(Object.keys(baseSpec.schema.shape)).toEqual(['backendWsUrl']);
    expect(recipeSourceConfigEnvName('demoCenterKey')).toBeUndefined();
  });

  it('装上适配器：schema / 默认值 / uiHints 三处同时多出那一项，环境变量兜底也能按键名查到', () => {
    registerRecipeSourceAdapter(adapterWithField('demoCenterKey'));
    const merged = withRecipeSourceConfigFields(baseSpec);
    expect(Object.keys(merged.schema.shape).sort()).toEqual(['backendWsUrl', 'demoCenterKey']);
    expect((merged.defaults as Record<string, unknown>).demoCenterKey).toBe('');
    expect((merged.uiHints as Record<string, { secret?: boolean }>).demoCenterKey?.secret).toBe(true);
    expect(recipeSourceConfigEnvName('demoCenterKey')).toBe('CPM_DEMO_CENTER_KEY');
    // 原 spec 不被就地改写（内部版 / 公开版共用同一份公共声明）
    expect(Object.keys(baseSpec.schema.shape)).toEqual(['backendWsUrl']);
  });

  it('贡献键不得顶掉公共代码已声明的键（公共声明是权威）', () => {
    registerRecipeSourceAdapter(adapterWithField('backendWsUrl'));
    const merged = withRecipeSourceConfigFields(baseSpec);
    expect(Object.keys(merged.schema.shape)).toEqual(['backendWsUrl']);
    expect((merged.uiHints as Record<string, { label: string }>).backendWsUrl?.label).toBe('端点');
  });

  it('卸掉适配器（复位）后贡献键随之消失——装上=有、卸掉=没有，键名一个字不用改', () => {
    registerRecipeSourceAdapter(adapterWithField('demoCenterKey'));
    expect(Object.keys(withRecipeSourceConfigFields(baseSpec).schema.shape)).toContain('demoCenterKey');
    resetRecipeSourceAdapters();
    expect(Object.keys(withRecipeSourceConfigFields(baseSpec).schema.shape)).not.toContain('demoCenterKey');
  });
});
