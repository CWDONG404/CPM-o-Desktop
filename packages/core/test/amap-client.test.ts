/**
 * services/amap-client.ts（前后台 map_search 共用的高德客户端）单测：
 * - 鉴权两种：配了网关形态的 amapJsServiceHost 就走网关（Bearer、URL 不带 key），
 *   否则直连 restapi.amap.com 带 key=（不内置任何网关地址；amapJsServiceHost 不是网关形态时也不改走 Bearer）；
 * - 报错不回显 Key；HTTP / 业务错误 / 超时都折成 AmapError；
 * - 解析：坐标串（含写反）、POI 字段（[] 空值）、路线 steps 折线拼接去重、GCJ-02 → WGS-84；
 * - 路线组卡：起终点 marker + 抽稀折线，过 protocol card schema；地点组卡；
 * - runMapSearch 编排：未配置 / 无结果 / 地点 / 路线（起点在城市内找不到时放开城市再找）。
 */
import { describe, expect, it } from 'vitest';
import { safeCardSchema } from '@cpmo/protocol';
import {
  AMAP_REST_BASE,
  AMAP_ROUTE_MAX_POINTS,
  AmapError,
  amapGet,
  describeRoute,
  formatDistanceZh,
  formatDurationZh,
  gatewayBaseOf,
  gcj02ToWgs84,
  parseCoordinateText,
  parseMapSearchArgs,
  resolveAmapEndpoint,
  runMapSearch,
  simplifyPath,
} from '../src/services/amap-client';
import { createAmapFake } from './fixtures/amap-fake';

const GATEWAY_KEY = 'gw-test-key-0123456789';
/** 网关服务地址（路径以 /services/amap 结尾才算网关形态）。 */
const GATEWAY_BASE = 'https://gw.example.com/v1/services/amap';
const AMAP_KEY = '0123456789abcdef0123456789abcdef';

function argsOf(raw: Record<string, unknown>) {
  const parsed = parseMapSearchArgs(raw);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.args;
}

describe('resolveAmapEndpoint（按有没有配网关选鉴权，不按 Key 形态）', () => {
  it('配了网关服务地址 → 网关（去尾斜杠）；不内置任何网关地址', () => {
    expect(resolveAmapEndpoint({ apiKey: GATEWAY_KEY, serviceHost: `${GATEWAY_BASE}/` })).toEqual({
      mode: 'gateway',
      base: GATEWAY_BASE,
    });
    expect(gatewayBaseOf('not a url')).toBeUndefined();
    expect(gatewayBaseOf('ftp://gw.example.com/services/amap')).toBeUndefined();
  });

  it('没配网关 → 直连；自建 JS 安全代理不是 REST 网关，也走直连；空 Key → null', () => {
    expect(resolveAmapEndpoint({ apiKey: AMAP_KEY })).toEqual({ mode: 'direct', base: AMAP_REST_BASE });
    // 没有内置网关兜底：不填 serviceHost 一律直连
    expect(resolveAmapEndpoint({ apiKey: GATEWAY_KEY })).toEqual({ mode: 'direct', base: AMAP_REST_BASE });
    expect(resolveAmapEndpoint({ apiKey: GATEWAY_KEY, serviceHost: 'https://proxy.example.com/_AMapService' })).toEqual({
      mode: 'direct',
      base: AMAP_REST_BASE,
    });
    expect(resolveAmapEndpoint({ apiKey: '   ' })).toBeNull();
  });
});

describe('amapGet 鉴权与报错', () => {
  it('网关：Authorization: Bearer，URL 不带 key；直连：URL 带 key=，不带 Authorization', async () => {
    const gateway = createAmapFake();
    await amapGet({ apiKey: GATEWAY_KEY, serviceHost: GATEWAY_BASE }, '/v3/place/text', { keywords: '大钟寺' }, { fetchImpl: gateway.fetchImpl });
    const gatewayCall = gateway.calls[0]!;
    expect(`${gatewayCall.url.origin}${gatewayCall.url.pathname}`).toBe(`${GATEWAY_BASE}/v3/place/text`);
    expect(gatewayCall.url.searchParams.has('key')).toBe(false);
    expect(gatewayCall.url.searchParams.get('output')).toBe('JSON');
    expect(gatewayCall.headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);

    const direct = createAmapFake();
    await amapGet({ apiKey: AMAP_KEY }, '/v3/place/text', { keywords: '大钟寺' }, { fetchImpl: direct.fetchImpl });
    const directCall = direct.calls[0]!;
    expect(`${directCall.url.origin}${directCall.url.pathname}`).toBe(`${AMAP_REST_BASE}/v3/place/text`);
    expect(directCall.url.searchParams.get('key')).toBe(AMAP_KEY);
    expect(directCall.headers.authorization).toBeUndefined();
  });

  it('网关 401：AmapError 带状态码与指路，响应体回显的 Key 被抹掉', async () => {
    const fake = createAmapFake({ httpError: { status: 401, body: JSON.stringify({ error: { message: `invalid token ${GATEWAY_KEY}` } }) } });
    const error = await amapGet({ apiKey: GATEWAY_KEY, serviceHost: GATEWAY_BASE }, '/v3/place/text', { keywords: 'x' }, { fetchImpl: fake.fetchImpl }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AmapError);
    const message = (error as AmapError).message;
    expect(message).toContain('HTTP 401');
    expect(message).toContain('invalid token');
    expect(message).toContain('网关');
    expect(message).not.toContain(GATEWAY_KEY);
  });

  it('高德业务错误（status=0）→ AmapError「高德返回：<info>」；网络错误 / 超时也折成 AmapError；调用方取消原样抛', async () => {
    const business = createAmapFake({ businessError: 'INVALID_USER_KEY' });
    await expect(amapGet({ apiKey: AMAP_KEY }, '/v3/place/text', {}, { fetchImpl: business.fetchImpl })).rejects.toThrow('高德返回：INVALID_USER_KEY');

    const broken = (async () => {
      throw new TypeError(`fetch failed for key ${AMAP_KEY}`);
    }) as unknown as typeof fetch;
    const network = await amapGet({ apiKey: AMAP_KEY }, '/v3/place/text', {}, { fetchImpl: broken }).catch((caught: unknown) => caught);
    expect(network).toBeInstanceOf(AmapError);
    expect((network as Error).message).toContain('请求失败');
    expect((network as Error).message).not.toContain(AMAP_KEY);

    const hang = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))) as unknown as typeof fetch;
    await expect(amapGet({ apiKey: AMAP_KEY }, '/v3/place/text', {}, { fetchImpl: hang, timeoutMs: 20 })).rejects.toThrow('超时');

    const controller = new AbortController();
    const pending = amapGet({ apiKey: AMAP_KEY }, '/v3/place/text', {}, { fetchImpl: hang, signal: controller.signal });
    controller.abort();
    const cancelled = await pending.catch((caught: unknown) => caught);
    expect(cancelled).not.toBeInstanceOf(AmapError);
  });
});

describe('坐标与折线', () => {
  it('gcj02ToWgs84：北京天安门偏移在西南几百米；境外原样', () => {
    const [lat, lng] = gcj02ToWgs84(39.90923, 116.397428);
    expect(lat).toBeCloseTo(39.9075, 3);
    expect(lng).toBeCloseTo(116.3913, 3);
    expect(gcj02ToWgs84(35.6895, 139.6917)).toEqual([35.6895, 139.6917]);
  });

  it('parseCoordinateText：经度在前直接用；写反按取值范围纠正；地名回 null', () => {
    expect(parseCoordinateText('116.345139,39.966612')).toEqual({ lng: 116.345139, lat: 39.966612 });
    expect(parseCoordinateText(' 39.966612 ， 116.345139 ')).toEqual({ lng: 116.345139, lat: 39.966612 });
    expect(parseCoordinateText('大钟寺')).toBeNull();
    expect(parseCoordinateText('200,100')).toBeNull();
  });

  it('simplifyPath：共线点被去掉、拐点保住；超上限等距取点、首尾保留', () => {
    const straight: Array<[number, number]> = Array.from({ length: 50 }, (_, index) => [116 + index * 0.001, 39.9]);
    const turned: Array<[number, number]> = [...straight, ...Array.from({ length: 50 }, (_, index): [number, number] => [116.049, 39.9 + (index + 1) * 0.001])];
    const reduced = simplifyPath(turned, 10);
    expect(reduced[0]).toEqual(turned[0]);
    expect(reduced.at(-1)).toEqual(turned.at(-1));
    expect(reduced).toContainEqual([116.049, 39.9]);
    expect(reduced.length).toBeLessThanOrEqual(10);
    const zigzag: Array<[number, number]> = Array.from({ length: 1000 }, (_, index) => [116 + index * 0.0005, 39.9 + (index % 2) * 0.001]);
    const capped = simplifyPath(zigzag);
    expect(capped).toHaveLength(AMAP_ROUTE_MAX_POINTS);
    expect(capped[0]).toEqual(zigzag[0]);
    expect(capped.at(-1)).toEqual(zigzag.at(-1));
    expect(simplifyPath(straight.slice(0, 3))).toHaveLength(3);
  });

  it('人话格式：公里 / 米、分钟 / 小时', () => {
    expect(formatDistanceZh(5292)).toBe('5.3 公里');
    expect(formatDistanceZh(5000)).toBe('5 公里');
    expect(formatDistanceZh(850)).toBe('850 米');
    expect(formatDurationZh(903)).toBe('15 分钟');
    expect(formatDurationZh(4200)).toBe('1 小时 10 分钟');
    expect(formatDurationZh(3600)).toBe('1 小时');
    expect(formatDurationZh(30)).toBe('不到 1 分钟');
  });
});

describe('parseMapSearchArgs', () => {
  it('origin/destination 必须成对；都没有时 query 必填；mode 非法回落 driving；max 钳到 1–20', () => {
    expect(parseMapSearchArgs({ origin: '大钟寺' })).toMatchObject({ ok: false });
    expect(parseMapSearchArgs({})).toMatchObject({ ok: false });
    expect(parseMapSearchArgs(null)).toMatchObject({ ok: false });
    expect(argsOf({ origin: '大钟寺', destination: '五道口', mode: 'flying' }).mode).toBe('driving');
    expect(argsOf({ origin: '大钟寺', destination: '五道口', mode: 'WALKING' }).mode).toBe('walking');
    expect(argsOf({ query: '咖啡', max: 99 }).max).toBe(20);
    expect(argsOf({ query: '咖啡', max: 'x' }).max).toBe(10);
  });
});

describe('runMapSearch（前后台共用编排）', () => {
  it('未配置 Key：不发请求，回 unconfigured', async () => {
    const fake = createAmapFake();
    await expect(runMapSearch(argsOf({ query: '咖啡' }), { apiKey: '' }, { fetchImpl: fake.fetchImpl })).resolves.toEqual({ kind: 'unconfigured' });
    expect(fake.calls).toHaveLength(0);
  });

  it('路线：起终点按地名在城市内取首个 POI → driving 规划 → 卡片过 schema（WGS-84、起终点两个 marker、途经道路）', async () => {
    const fake = createAmapFake();
    const outcome = await runMapSearch(argsOf({ origin: '大钟寺', destination: '五道口', city: '北京' }), { apiKey: GATEWAY_KEY, serviceHost: GATEWAY_BASE }, { fetchImpl: fake.fetchImpl });
    expect(outcome.kind).toBe('route');
    if (outcome.kind !== 'route') return;
    const placeCalls = fake.calls.filter((call) => call.url.pathname.endsWith('/v3/place/text'));
    expect(placeCalls.map((call) => call.url.searchParams.get('citylimit'))).toEqual(['true', 'true']);
    const routeCall = fake.calls.find((call) => call.url.pathname.endsWith('/v3/direction/driving'))!;
    expect(routeCall.url.searchParams.get('origin')).toBe('116.345139,39.966612');
    expect(routeCall.url.searchParams.get('destination')).toBe('116.338000,39.993000');
    expect(fake.calls.every((call) => call.headers.authorization === `Bearer ${GATEWAY_KEY}` && !call.url.searchParams.has('key'))).toBe(true);
    const { route, card } = outcome;
    expect(route.distanceMeters).toBe(5292);
    expect(route.durationSeconds).toBe(903);
    expect(route.taxiCostYuan).toBe(21);
    expect(route.trafficLights).toBe(6);
    expect(describeRoute(route)).toBe('驾车约 5.3 公里，约 15 分钟');
    // 步骤间共享的端点只留一个
    expect(route.path).toHaveLength(6);
    expect(safeCardSchema.safeParse(card).success).toBe(true);
    expect(card.title).toBe('大钟寺(地铁站) → 五道口(地铁站)');
    expect(card.markers.map((marker) => marker.name)).toEqual(['起点 · 大钟寺(地铁站)', '终点 · 五道口(地铁站)']);
    expect(card.routes).toHaveLength(1);
    expect(card.routes![0]).toMatchObject({ mode: 'driving', distanceMeters: 5292, durationSeconds: 903 });
    // GCJ-02 → WGS-84：北京一带纬度、经度都变小
    expect(card.markers[0]!.latitude).toBeLessThan(39.966612);
    expect(card.markers[0]!.longitude).toBeLessThan(116.345139);
    expect(card.routes![0]!.path[0]).toEqual({ latitude: card.markers[0]!.latitude, longitude: card.markers[0]!.longitude });
    expect(card.note).toBe('途经：北三环西路辅路、明光路、学院路');
  });

  it('步行路线；坐标串起点不查 POI；起点在城市内找不到时放开城市限制再找（北京 → 天津站）', async () => {
    const walking = createAmapFake();
    const outcome = await runMapSearch(argsOf({ origin: '116.345139,39.966612', destination: '五道口', city: '北京', mode: 'walking' }), { apiKey: AMAP_KEY }, { fetchImpl: walking.fetchImpl });
    expect(outcome.kind).toBe('route');
    if (outcome.kind === 'route') {
      expect(outcome.route.mode).toBe('walking');
      expect(outcome.card.routes![0]!.mode).toBe('walking');
    }
    expect(walking.calls.filter((call) => call.url.pathname.endsWith('/v3/place/text'))).toHaveLength(1);
    expect(walking.calls.every((call) => call.url.searchParams.get('key') === AMAP_KEY)).toBe(true);

    const crossCity = createAmapFake();
    const across = await runMapSearch(argsOf({ origin: '大钟寺', destination: '天津站', city: '北京' }), { apiKey: AMAP_KEY }, { fetchImpl: crossCity.fetchImpl });
    expect(across.kind).toBe('route');
    const tianjin = crossCity.calls.filter((call) => call.url.searchParams.get('keywords') === '天津站');
    expect(tianjin.map((call) => call.url.searchParams.get('citylimit'))).toEqual(['true', null]);
  });

  it('找不到起点 / 地点 → empty（带人话说明，不编坐标）；地点结果组卡（[] 地址按 null）', async () => {
    const fake = createAmapFake();
    const missing = await runMapSearch(argsOf({ origin: '不存在的地方', destination: '五道口', city: '北京' }), { apiKey: AMAP_KEY }, { fetchImpl: fake.fetchImpl });
    expect(missing).toEqual({ kind: 'empty', message: '高德没有找到起点「不存在的地方」（北京）' });
    const none = await runMapSearch(argsOf({ query: '火星基地' }), { apiKey: AMAP_KEY }, { fetchImpl: fake.fetchImpl });
    expect(none.kind).toBe('empty');
    const places = await runMapSearch(argsOf({ query: '咖啡', city: '北京' }), { apiKey: AMAP_KEY }, { fetchImpl: fake.fetchImpl });
    expect(places.kind).toBe('places');
    if (places.kind !== 'places') return;
    expect(safeCardSchema.safeParse(places.card).success).toBe(true);
    expect(places.card.title).toBe('咖啡（2 个结果）');
    expect(places.card.routes).toBeNull();
    expect(places.card.note).toBe('搜索范围：北京');
    expect(places.card.markers.map((marker) => [marker.name, marker.address, marker.distanceMeters])).toEqual([
      ['咖啡甲', null, 120],
      ['咖啡乙', '某路 2 号', 860],
    ]);
  });
});
