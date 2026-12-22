/**
 * 高德 Web 服务的测试替身（只在测试代码里）：按 URL 路径回放 v3 place/text 与 direction/driving|walking 的真实响应形状
 * （字段取自 10-12 实打的返回：大钟寺 → 五道口驾车 5292 米 / 903 秒）。记录每次请求的 URL 与请求头，供鉴权断言。
 */

export interface AmapFakeCall {
  url: URL;
  headers: Record<string, string>;
}

export interface AmapFakeOptions {
  /** keyword → POI 列表（缺省见 DEFAULT_POIS）。city 限定时 citylimit=true 只回 city 一致的条目。 */
  pois?: Record<string, Array<{ id: string; name: string; address: string | string[]; location: string; cityname?: string; distance?: string }>>;
  /** 让某路径整体回 HTTP 错误（如网关 401）。 */
  httpError?: { status: number; body: string };
  /** 让某路径回高德业务错误（status='0'）。 */
  businessError?: string;
}

export const DEFAULT_POIS: NonNullable<AmapFakeOptions['pois']> = {
  大钟寺: [{ id: 'BV10006813', name: '大钟寺(地铁站)', address: '13号线', location: '116.345139,39.966612', cityname: '北京市' }],
  五道口: [{ id: 'BV10006816', name: '五道口(地铁站)', address: '13号线', location: '116.338000,39.993000', cityname: '北京市' }],
  天津站: [{ id: 'B0FFG1B1VX', name: '天津站', address: '新纬路1号', location: '117.210813,39.136483', cityname: '天津市' }],
  咖啡: [
    { id: 'B0001', name: '咖啡甲', address: [], location: '116.30,39.98', cityname: '北京市', distance: '120' },
    { id: 'B0002', name: '咖啡乙', address: '某路 2 号', location: '116.31,39.99', cityname: '北京市', distance: '860' },
  ],
};

/** 大钟寺 → 五道口的真实驾车步骤（节选，polyline 为 GCJ-02）。 */
const DRIVING_STEPS = [
  { instruction: '向西行驶160米右转', road: '北三环西路辅路', distance: '160', polyline: '116.345139,39.966612;116.344,39.9667;116.343261,39.966706' },
  { instruction: '沿明光路向北行驶2.1公里右转', road: '明光路', distance: '2100', polyline: '116.343261,39.966706;116.3433,39.975;116.3434,39.9861' },
  { instruction: '沿学院路向北行驶3.0公里到达目的地', road: '学院路', distance: '3032', polyline: '116.3434,39.9861;116.3434,39.9861;116.338,39.993' },
];

export function createAmapFake(options: AmapFakeOptions = {}) {
  const calls: AmapFakeCall[] = [];
  const pois = options.pois ?? DEFAULT_POIS;
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = (async (input: string | URL, init?: { headers?: Record<string, string> }) => {
    const url = new URL(String(input));
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    if (options.httpError !== undefined) {
      const { status, body } = options.httpError;
      return { ok: false, status, json: async () => JSON.parse(body), text: async () => body };
    }
    if (options.businessError !== undefined) return json({ status: '0', info: options.businessError, infocode: '10001' });
    if (url.pathname.endsWith('/v3/place/text')) {
      const keyword = url.searchParams.get('keywords') ?? '';
      const city = url.searchParams.get('city') ?? '';
      const limited = url.searchParams.get('citylimit') === 'true';
      const found = (pois[keyword] ?? []).filter((poi) => !limited || city === '' || (poi.cityname ?? '').startsWith(city));
      return json({ status: '1', info: 'OK', count: String(found.length), pois: found });
    }
    if (url.pathname.endsWith('/v3/direction/driving')) {
      return json({
        status: '1',
        info: 'OK',
        route: {
          origin: url.searchParams.get('origin'),
          destination: url.searchParams.get('destination'),
          taxi_cost: '21',
          paths: [{ distance: '5292', duration: '903', strategy: '速度最快', traffic_lights: '6', steps: DRIVING_STEPS }],
        },
      });
    }
    if (url.pathname.endsWith('/v3/direction/walking')) {
      return json({
        status: '1',
        info: 'OK',
        route: { paths: [{ distance: '3717', duration: '2974', steps: [{ instruction: '向北步行3.7公里', road: [], distance: '3717', polyline: '116.345139,39.966612;116.338,39.993' }] }] },
      });
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
