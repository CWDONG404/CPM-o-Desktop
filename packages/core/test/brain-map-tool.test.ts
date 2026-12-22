/**
 * 后台 map_search（brain/map-tool.ts）单测：
 * - 常驻内建工具、默认开，brain-tools.mapSearchEnabled 关掉即从 ReAct 工具列表剔除；
 * - 描述带「地图 / 路线 / 导航 / 距离 / 高德 / 怎么走」并劝阻 open_path 与估算；
 * - 未配 Key：如实「未配置」、不发请求，availability 直达 interaction.amapWebApiKey；
 * - 网关 Key：路线 / 地点结果 spoken 带真实数字，地图卡走 screenCard（不挂 card——过程组里不重复出一张）；
 * - 高德报错 → [工具失败]（结论守卫不算做成）；
 * - find_tools：搜「地图 路线 导航」等指到常驻 map_search（10-12 事故：后台在按需索引里搜地图一无所获）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { safeCardSchema } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { BRAIN_TOOLS_NAMESPACE } from '../src/plugins/brain/tool-config';
import { CONTENT_BLOCK_CLAIM_TOKEN, SCREEN_CARD_CLAIM_TOKEN, unmetClaimedActions } from '../src/plugins/brain/claimed-actions';
import { createAmapFake } from './fixtures/amap-fake';

const contexts: Context[] = [];
const GATEWAY_KEY = 'sk-test-gateway-0123456789';
const TOOL_CONTEXT = { taskId: 'task_map_test' };

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function buildCtx(fetchImpl?: typeof fetch): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, fetchImpl !== undefined ? { fetchImpl } : {});
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const names = (ctx: Context) => ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name);

describe('后台 map_search 工具面', () => {
  it('常驻、默认开；开关关掉从定义剔除；描述覆盖地图 / 路线类说法并劝阻 open_path 与估算', async () => {
    const ctx = await buildCtx();
    expect(names(ctx)).toContain('map_search');
    expect(ctx.brain.toolExecutor.isDeferred('map_search')).toBe(false);
    const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'map_search')!;
    expect(info).toMatchObject({ source: 'builtin', switchKey: 'mapSearchEnabled', enabled: true });
    for (const word of ['地图', '路线', '导航', '距离', '高德', '怎么走', 'open_path', '不要自己估算']) expect(info.description).toContain(word);
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'mapSearchEnabled', false);
    expect(names(ctx)).not.toContain('map_search');
    expect((await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ query: '咖啡' }), TOOL_CONTEXT)).spoken).toContain('[已停用]');
  });

  it('未配 Key：回「未配置」且不发请求；availability 给 interaction.amapWebApiKey 直达', async () => {
    const fake = createAmapFake();
    const ctx = await buildCtx(fake.fetchImpl);
    const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'map_search')!;
    expect(info.availability).toMatchObject({ status: 'unavailable', config: { namespace: 'interaction', key: 'amapWebApiKey' } });
    const result = await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ origin: '大钟寺', destination: '五道口' }), TOOL_CONTEXT);
    expect(result.spoken).toContain('[未配置]');
    expect(result.spoken).toContain('不要估算距离');
    expect(result.screenCard).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });

  it('网关 Key：路线结果带真实距离 / 用时，地图卡走 screenCard（不挂 card）；请求走 Bearer', async () => {
    const fake = createAmapFake();
    const ctx = await buildCtx(fake.fetchImpl);
    ctx.configCenter.set('interaction', 'amapWebApiKey', GATEWAY_KEY);
    ctx.configCenter.set('interaction', 'amapJsServiceHost', 'https://gw.example.com/v1/services/amap');
    expect(ctx.brain.toolExecutor.listTools().find((item) => item.name === 'map_search')!.availability.status).toBe('ok');
    const result = await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ origin: '大钟寺', destination: '五道口', city: '北京' }), TOOL_CONTEXT);
    expect(result.spoken).toContain('驾车约 5.3 公里，约 15 分钟');
    expect(result.spoken).toContain('5292 米');
    expect(result.spoken).toContain('已显示在用户屏幕上');
    expect(result.spoken).not.toContain(GATEWAY_KEY);
    expect(result.card).toBeUndefined();
    expect(safeCardSchema.safeParse(result.screenCard).success).toBe(true);
    expect(result.screenCard).toMatchObject({ type: 'map', routes: [{ mode: 'driving', distanceMeters: 5292, durationSeconds: 903 }] });
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((call) => call.headers.authorization === `Bearer ${GATEWAY_KEY}` && !call.url.searchParams.has('key'))).toBe(true);

    const places = await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ query: '咖啡', city: '北京' }), TOOL_CONTEXT);
    expect(places.spoken).toContain('高德找到 2 个「咖啡」相关地点');
    expect(places.spoken).toContain('坐标 116.3,39.98');
    expect(places.screenCard).toMatchObject({ type: 'map', routes: null });
  });

  it('高德报错 → [工具失败]；参数缺一半 → [参数错误]', async () => {
    const fake = createAmapFake({ businessError: 'DAILY_QUERY_OVER_LIMIT' });
    const ctx = await buildCtx(fake.fetchImpl);
    ctx.configCenter.set('interaction', 'amapWebApiKey', 'plain-amap-key');
    const failed = await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ query: '咖啡' }), TOOL_CONTEXT);
    expect(failed.spoken).toBe('[工具失败] map_search：高德返回：DAILY_QUERY_OVER_LIMIT');
    expect(failed.screenCard).toBeUndefined();
    expect((await ctx.brain.toolExecutor.execute('map_search', JSON.stringify({ origin: '大钟寺' }), TOOL_CONTEXT)).spoken).toContain('[参数错误]');
  });
});

describe('find_tools 指到常驻 map_search', () => {
  it('「地图 路线 导航」「高德」「怎么走」「距离」：没有按需工具命中时回「已在工具列表」；有命中时附带提示；不激活常驻工具', async () => {
    const ctx = await buildCtx();
    const find = async (query: string) => (await ctx.brain.toolExecutor.execute('find_tools', JSON.stringify({ query }), TOOL_CONTEXT)).spoken;
    for (const query of ['地图 路线 导航', '高德地图 导航 路线', '高德', '怎么走', '距离']) {
      const spoken = await find(query);
      expect(spoken, query).toContain('[已在工具列表]');
      expect(spoken, query).toContain('map_search');
    }
    expect(ctx.brain.toolExecutor.activatedFor(TOOL_CONTEXT.taskId)).toEqual([]);
    // 索引里有按需工具但不相干（10-12 现场：只有 Playwright 一类 MCP 工具）
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'mcp_playwright_browser_navigate', description: 'Navigate to a URL', parameters: { type: 'object', properties: {} } } },
      deferred: true,
      execute: async () => ({ spoken: 'ok' }),
    });
    const miss = await find('地图 路线 导航');
    expect(miss).toContain('[已在工具列表] 没有按需工具匹配');
    expect(miss).toContain('map_search');
    // 按需工具命中时：照常激活，并附带常驻工具提示
    const both = await find('navigate 地图');
    expect(both).toContain('[已启用 1 个工具]');
    expect(both).toContain('另外这些已在你的工具列表里');
    expect(ctx.brain.toolExecutor.activatedFor(TOOL_CONTEXT.taskId)).toEqual(['mcp_playwright_browser_navigate']);
    // 开关关掉的常驻工具不会被提示
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'mapSearchEnabled', false);
    expect(await find('高德')).not.toContain('map_search');
  });
});

describe('「说做了没做」守卫认上屏卡', () => {
  it('结论说「路线已显示在屏幕上」：推过上屏卡（或内容卡片）就放行，什么都没推仍要补轮', () => {
    const claim = '从大钟寺开车到五道口约 5.3 公里，路线已显示在屏幕上。';
    expect(unmetClaimedActions(claim, new Set(['map_search']))).toBeDefined();
    expect(unmetClaimedActions(claim, new Set(['map_search', SCREEN_CARD_CLAIM_TOKEN]))).toBeUndefined();
    expect(unmetClaimedActions(claim, new Set([CONTENT_BLOCK_CLAIM_TOKEN]))).toBeUndefined();
  });
});
