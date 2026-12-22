/**
 * 高德 Web 服务（REST）共用客户端 —— 前台 map_search（interaction-bridge）与后台 map_search（brain）共用这一份，
 * 不各写一套 HTTP 调用。
 *
 * - 鉴权两种，**按有没有配网关判，不按 Key 形态判**：
 *   - 自建网关：interaction.amapJsServiceHost 是网关服务地址（路径以 `/services/amap` 结尾）时走它，
 *     请求 `${base}/v3/...` 带 `Authorization: Bearer <key>`，URL 里不带 key（这类网关只认 Bearer）。
 *     不内置任何网关地址——没配就不走网关。
 *   - 直连高德（缺省）：`https://restapi.amap.com/v3/...?key=<key>`。amapJsServiceHost 不是网关形态时
 *     也**不**改走 Bearer：那可能是用户自建的 JS 安全代理，不是 REST 网关。
 * - 能力：地点搜索（v3/place/text）+ 路线规划（v3/direction/driving | walking）；起终点是地名时先取首个 POI 的坐标。
 * - 坐标口径：高德进出都是 GCJ-02；落 MapCard 前转 WGS-84（MapCardView 渲染高德底图时再转回，OSM 底图直接用）。
 *   路线折线抽稀到 ≤ AMAP_ROUTE_MAX_POINTS 个点（MapCardView 只画前 300 个点，不抽稀长路线会被截掉后半段）。
 * - 错误信息里绝不回显 Key（网关 / 高德的报错原文里出现了也抹掉）。
 */
import { coerceCard, type MapCard, type MapCoordinate, type MapMarker } from '@cpmo/protocol';

/** 高德 Web 服务直连地址。 */
export const AMAP_REST_BASE = 'https://restapi.amap.com';
/** 单次高德请求超时。 */
export const AMAP_REQUEST_TIMEOUT_MS = 10_000;
/** 路线折线最多保留的点数（MapCardView 渲染上限 300，留余量；也控制卡片帧体积）。 */
export const AMAP_ROUTE_MAX_POINTS = 200;
/** 地点搜索最多返回的条数。 */
export const AMAP_PLACE_MAX = 20;
/** 地点搜索缺省条数。 */
export const AMAP_PLACE_DEFAULT = 10;
/** 支持的出行方式（高德 v3 direction 同形状的两种；MapCard 的 MAP_ROUTE_MODES 子集）。 */
export const AMAP_ROUTE_MODES = ['driving', 'walking'] as const;
export type AmapRouteMode = (typeof AMAP_ROUTE_MODES)[number];

const ROUTE_MODE_LABELS: Record<AmapRouteMode, string> = { driving: '驾车', walking: '步行' };
const ROUTE_PATHS: Record<AmapRouteMode, string> = { driving: '/v3/direction/driving', walking: '/v3/direction/walking' };

// ─── 坐标 ──────────────────────────────────────────────────

/**
 * GCJ-02（国测局/高德）坐标 → WGS-84（GPS 标准）坐标转换。
 * 算法来源：https://github.com/googollee/eviltransform（MIT）。
 * MapCardView 渲染高德底图时会把 WGS-84 再转回 GCJ-02，卡片里必须存 WGS-84。
 */
export function gcj02ToWgs84(latGcj: number, lngGcj: number): [number, number] {
  const PI = Math.PI;
  const EE = 0.00669342162296594323;
  const A = 6378245.0;

  function outOfChina(lat: number, lng: number): boolean {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }

  if (outOfChina(latGcj, lngGcj)) return [latGcj, lngGcj];

  function transformLat(x: number, y: number): number {
    let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
    ret += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3;
    ret += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3;
    return ret;
  }

  function transformLng(x: number, y: number): number {
    let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
    ret += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3;
    ret += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3;
    return ret;
  }

  const x = lngGcj - 105;
  const y = latGcj - 35;
  const rad = (latGcj / 180) * PI;
  const magic = Math.sin(rad);
  const sqrtMagic = Math.sqrt(1 - EE * magic * magic);

  const dLat = (transformLat(x, y) * 180) / (((A * (1 - EE)) / (sqrtMagic * sqrtMagic * sqrtMagic)) * PI);
  const dLng = (transformLng(x, y) * 180) / ((A / sqrtMagic) * Math.cos(rad) * PI);

  return [latGcj - dLat, lngGcj - dLng];
}

/** 6 位小数（约 0.1 米）：卡片坐标不需要更高精度，省帧体积。 */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** 高德坐标（GCJ-02，经度在前）→ 卡片坐标（WGS-84）。 */
export function toCardCoordinate(lng: number, lat: number): MapCoordinate {
  const [latitude, longitude] = gcj02ToWgs84(lat, lng);
  return { latitude: round6(latitude), longitude: round6(longitude) };
}

function validLngLat(lng: number, lat: number): boolean {
  return Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90;
}

/** 高德 location 串（"lng,lat"）→ [lng, lat]；坏值 null。 */
function parseLocation(text: unknown): [number, number] | null {
  if (typeof text !== 'string') return null;
  const [lngText, latText] = text.split(',');
  const lng = Number.parseFloat(lngText ?? '');
  const lat = Number.parseFloat(latText ?? '');
  return validLngLat(lng, lat) ? [lng, lat] : null;
}

/**
 * 模型给的起终点若是坐标串（"116.34,39.96"，高德口径经度在前）就直接用；写反了（"39.96,116.34"）按取值范围纠正。
 * 不是坐标串返回 null（按地名查）。
 */
export function parseCoordinateText(text: string): { lng: number; lat: number } | null {
  const match = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*[,，]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/u.exec(text);
  if (match === null) return null;
  const first = Number.parseFloat(match[1] ?? '');
  const second = Number.parseFloat(match[2] ?? '');
  if (Math.abs(second) <= 90 && validLngLat(first, second)) return { lng: first, lat: second };
  if (Math.abs(first) <= 90 && validLngLat(second, first)) return { lng: second, lat: first };
  return null;
}

/**
 * 折线抽稀：先 Douglas–Peucker（容差约 2 米，去掉直路上的共线点、保住拐点），仍超上限再等距取点。首尾点始终保留。
 * 点是 [lng, lat]（度）；距离按纬度余弦缩放经度，城市尺度足够准。
 */
export function simplifyPath(points: ReadonlyArray<readonly [number, number]>, max: number = AMAP_ROUTE_MAX_POINTS): Array<[number, number]> {
  const copy = points.map((point): [number, number] => [point[0], point[1]]);
  if (copy.length <= 2 || copy.length <= max) return copy;
  const tolerance = 0.00002;
  const keep = new Uint8Array(copy.length);
  keep[0] = 1;
  keep[copy.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, copy.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    const a = copy[start]!;
    const b = copy[end]!;
    const scale = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
    const ax = a[0] * scale;
    const bx = b[0] * scale;
    const dx = bx - ax;
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    let farthest = -1;
    let farthestDistance = tolerance;
    for (let index = start + 1; index < end; index += 1) {
      const point = copy[index]!;
      const px = point[0] * scale;
      const distance = length === 0 ? Math.hypot(px - ax, point[1] - a[1]) : Math.abs(dy * px - dx * point[1] + bx * a[1] - b[1] * ax) / length;
      if (distance > farthestDistance) {
        farthest = index;
        farthestDistance = distance;
      }
    }
    if (farthest > 0) {
      keep[farthest] = 1;
      stack.push([start, farthest], [farthest, end]);
    }
  }
  const reduced = copy.filter((_, index) => keep[index] === 1);
  if (reduced.length <= max) return reduced;
  const limit = Math.max(2, max);
  const step = (reduced.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => reduced[Math.round(index * step)]!);
}

// ─── 鉴权与请求 ─────────────────────────────────────────────

export interface AmapCredentials {
  /** interaction.amapWebApiKey：高德 Web 服务 Key，或自建网关认的 Key。 */
  apiKey: string;
  /** interaction.amapJsServiceHost：网关模式下，它是网关服务地址（…/services/amap）时当 REST base。 */
  serviceHost?: string;
}

export interface AmapEndpoint {
  /** gateway = 自建网关（Bearer）；direct = 直连 restapi.amap.com（?key=）。 */
  mode: 'gateway' | 'direct';
  /** REST base（不带尾斜杠）。 */
  base: string;
}

/** amapJsServiceHost 是网关服务地址（http(s)，路径以 /services/amap 结尾）时返回规整后的 base，否则 undefined。 */
export function gatewayBaseOf(serviceHost: string | undefined): string | undefined {
  const raw = (serviceHost ?? '').trim();
  if (raw === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const pathname = url.pathname.replace(/\/+$/u, '');
  return /\/services\/amap$/iu.test(pathname) ? `${url.origin}${pathname}` : undefined;
}

/** 解析请求目标；没配 Key 返回 null（调用方回「未配置」）。配了网关服务地址走网关，否则直连高德。 */
export function resolveAmapEndpoint(credentials: AmapCredentials): AmapEndpoint | null {
  const apiKey = credentials.apiKey.trim();
  if (apiKey === '') return null;
  const gateway = gatewayBaseOf(credentials.serviceHost);
  return gateway !== undefined ? { mode: 'gateway', base: gateway } : { mode: 'direct', base: AMAP_REST_BASE };
}

export interface AmapCallOptions {
  fetchImpl?: typeof fetch;
  /** 调用方取消闸（前台调用被放弃 / 后台任务被停止）：触发时原样抛出 abort 错误，调用方按取消处理。 */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 高德调用失败（HTTP / 业务错误 / 网络 / 超时）：message 是可直接回填的中文说明，不含 Key。 */
export class AmapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmapError';
  }
}

function redact(text: string, apiKey: string): string {
  return apiKey === '' ? text : text.split(apiKey).join('***');
}

/** 非 2xx 响应体里挑一句说明（网关 JSON error.message / message / 高德 info），截 120 字。 */
async function errorDetail(resp: Response): Promise<string> {
  try {
    if (typeof resp.text !== 'function') return '';
    const body = (await resp.text()).trim();
    if (body === '') return '';
    let message: unknown = body;
    try {
      const json = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown; info?: unknown };
      message = (typeof json.error === 'object' ? json.error?.message : json.error) ?? json.message ?? json.info ?? body;
    } catch {
      // 不是 JSON：用原文
    }
    return `：${String(message).replace(/\s+/gu, ' ').slice(0, 120)}`;
  } catch {
    return '';
  }
}

/** 发一次高德 GET（v3 JSON），status≠'1' / HTTP 错误 / 网络错误都抛 AmapError；调用方取消时原样抛 abort 错误。 */
export async function amapGet(
  credentials: AmapCredentials,
  path: string,
  params: Record<string, string>,
  options: AmapCallOptions = {},
): Promise<Record<string, unknown>> {
  const endpoint = resolveAmapEndpoint(credentials);
  if (endpoint === null) throw new AmapError('未配置高德 Web 服务 API Key');
  const apiKey = credentials.apiKey.trim();
  const query = new URLSearchParams(params);
  query.set('output', 'JSON');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (endpoint.mode === 'gateway') headers.authorization = `Bearer ${apiKey}`;
  else query.set('key', apiKey);
  const timeoutMs = options.timeoutMs ?? AMAP_REQUEST_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal !== undefined ? AbortSignal.any([timeout, options.signal]) : timeout;
  let resp: Response;
  try {
    resp = await (options.fetchImpl ?? fetch)(`${endpoint.base}${path}?${query.toString()}`, { headers, signal });
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    if (timeout.aborted) throw new AmapError(`高德接口超时（${Math.round(timeoutMs / 1000)} 秒没有响应）`);
    throw new AmapError(redact(`高德接口请求失败：${String(error).slice(0, 160)}`, apiKey));
  }
  if (!resp.ok) {
    const hint =
      endpoint.mode === 'gateway' && (resp.status === 401 || resp.status === 403)
        ? '（网关拒绝了这把 Key：检查「高德 Web 服务 API Key」是否是这个网关认的 Key）'
        : '';
    throw new AmapError(redact(`高德接口 HTTP ${resp.status}${await errorDetail(resp)}${hint}`, apiKey));
  }
  let json: unknown;
  try {
    json = await resp.json();
  } catch {
    throw new AmapError('高德接口返回的不是 JSON');
  }
  const record = (typeof json === 'object' && json !== null && !Array.isArray(json) ? json : {}) as Record<string, unknown>;
  if (record.status !== '1') {
    // 高德业务错误（key 无效 / 配额用尽 / 参数错）：info 是错误码说明，原样带回
    const info = typeof record.info === 'string' && record.info !== '' ? record.info : '未知错误';
    throw new AmapError(redact(`高德返回：${info.slice(0, 100)}`, apiKey));
  }
  return record;
}

// ─── 地点搜索 ───────────────────────────────────────────────

export interface AmapPlace {
  id: string;
  name: string;
  address: string | null;
  /** 高德原生坐标（GCJ-02）。 */
  lng: number;
  lat: number;
  /** 与搜索中心点的距离（高德给了才有）。 */
  distanceMeters: number | null;
}

export interface PlaceSearchInput {
  query: string;
  city?: string;
  types?: string;
  max?: number;
  /** 只在 city 内搜（起终点解析用；地点搜索沿用高德默认的「城市优先」）。 */
  cityLimit?: boolean;
}

/** 高德字段：有值是字符串，空值常给 []。 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join('').trim();
  return '';
}

function numberOf(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(textOf(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export async function searchPlaces(credentials: AmapCredentials, input: PlaceSearchInput, options: AmapCallOptions = {}): Promise<AmapPlace[]> {
  const city = (input.city ?? '').trim();
  const types = (input.types ?? '').trim();
  const max = Math.min(Math.max(Math.floor(input.max ?? AMAP_PLACE_DEFAULT), 1), AMAP_PLACE_MAX);
  const params: Record<string, string> = { keywords: input.query, offset: String(max), page: '1', extensions: 'base' };
  if (city !== '') params.city = city;
  if (city !== '' && input.cityLimit === true) params.citylimit = 'true';
  if (types !== '') params.types = types;
  const json = await amapGet(credentials, '/v3/place/text', params, options);
  const pois = Array.isArray(json.pois) ? (json.pois as Array<Record<string, unknown>>) : [];
  const places: AmapPlace[] = [];
  for (const [index, poi] of pois.slice(0, max).entries()) {
    const location = parseLocation(poi.location);
    if (location === null) continue;
    const id = textOf(poi.id);
    const name = textOf(poi.name);
    const address = textOf(poi.address);
    const distance = numberOf(poi.distance);
    places.push({
      id: id !== '' ? id : `poi-${index + 1}`,
      name: name !== '' ? name : input.query,
      address: address === '' ? null : address,
      lng: location[0],
      lat: location[1],
      distanceMeters: distance !== null ? Math.round(distance) : null,
    });
  }
  return places;
}

/**
 * 起终点解析：坐标串直接用；地名取首个 POI（给了城市先在城市内找，找不到再放开城市限制——「北京西站到天津站」）。
 * 找不到返回 null。
 */
export async function resolvePlace(credentials: AmapCredentials, text: string, city: string, options: AmapCallOptions = {}): Promise<AmapPlace | null> {
  const coordinate = parseCoordinateText(text);
  if (coordinate !== null) return { id: 'coordinate', name: text.trim(), address: null, lng: coordinate.lng, lat: coordinate.lat, distanceMeters: null };
  const query = text.trim();
  const scoped = await searchPlaces(credentials, { query, city, max: 1, cityLimit: city !== '' }, options);
  if (scoped[0] !== undefined || city === '') return scoped[0] ?? null;
  const open = await searchPlaces(credentials, { query, max: 1 }, options);
  return open[0] ?? null;
}

// ─── 路线规划 ───────────────────────────────────────────────

export interface AmapRouteStep {
  instruction: string;
  road: string | null;
  distanceMeters: number | null;
}

export interface AmapRoute {
  mode: AmapRouteMode;
  origin: AmapPlace;
  destination: AmapPlace;
  distanceMeters: number;
  durationSeconds: number;
  /** GCJ-02 折线（[lng, lat]，已去连续重复点，未抽稀）。 */
  path: Array<[number, number]>;
  steps: AmapRouteStep[];
  /** 驾车：打车费估算（元，高德给了才有）。 */
  taxiCostYuan: number | null;
  /** 驾车：红绿灯个数（高德给了才有）。 */
  trafficLights: number | null;
}

function formatLngLat(place: AmapPlace): string {
  return `${place.lng.toFixed(6)},${place.lat.toFixed(6)}`;
}

/** 两个已解析的端点之间规划一条路线（取高德首选方案 paths[0]）。 */
export async function planRoute(
  credentials: AmapCredentials,
  mode: AmapRouteMode,
  origin: AmapPlace,
  destination: AmapPlace,
  options: AmapCallOptions = {},
): Promise<AmapRoute> {
  const params: Record<string, string> = { origin: formatLngLat(origin), destination: formatLngLat(destination) };
  if (mode === 'driving') params.extensions = 'base';
  const json = await amapGet(credentials, ROUTE_PATHS[mode], params, options);
  const route = (typeof json.route === 'object' && json.route !== null ? json.route : {}) as Record<string, unknown>;
  const paths = Array.isArray(route.paths) ? (route.paths as Array<Record<string, unknown>>) : [];
  const first = paths[0];
  if (first === undefined) throw new AmapError('高德没有找到可用路线');
  const distanceMeters = numberOf(first.distance);
  const durationSeconds = numberOf(first.duration);
  if (distanceMeters === null || durationSeconds === null) throw new AmapError('高德路线缺少距离或用时');
  const rawSteps = Array.isArray(first.steps) ? (first.steps as Array<Record<string, unknown>>) : [];
  const path: Array<[number, number]> = [];
  const steps: AmapRouteStep[] = [];
  for (const step of rawSteps) {
    const instruction = textOf(step.instruction);
    if (instruction !== '') {
      const road = textOf(step.road);
      const distance = numberOf(step.distance);
      steps.push({ instruction, road: road === '' ? null : road, distanceMeters: distance !== null ? Math.round(distance) : null });
    }
    for (const pair of textOf(step.polyline).split(';')) {
      const point = parseLocation(pair);
      if (point === null) continue;
      const last = path[path.length - 1];
      if (last !== undefined && last[0] === point[0] && last[1] === point[1]) continue;
      path.push(point);
    }
  }
  const lights = numberOf(first.traffic_lights);
  return {
    mode,
    origin,
    destination,
    distanceMeters: Math.round(distanceMeters),
    durationSeconds: Math.round(durationSeconds),
    path,
    steps,
    taxiCostYuan: mode === 'driving' ? numberOf(route.taxi_cost) : null,
    trafficLights: mode === 'driving' && lights !== null ? Math.round(lights) : null,
  };
}

// ─── 人话格式 ───────────────────────────────────────────────

export function routeModeLabel(mode: AmapRouteMode): string {
  return ROUTE_MODE_LABELS[mode];
}

/** 5292 → "5.3 公里"；850 → "850 米"。 */
export function formatDistanceZh(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(1).replace(/\.0$/u, '')} 公里` : `${Math.round(meters)} 米`;
}

/** 903 → "15 分钟"；4200 → "1 小时 10 分钟"；30 → "不到 1 分钟"。 */
export function formatDurationZh(seconds: number): string {
  if (seconds < 60) return '不到 1 分钟';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} 小时` : `${Math.floor(minutes / 60)} 小时 ${rest} 分钟`;
}

/** "驾车约 5.3 公里，约 15 分钟"。 */
export function describeRoute(route: AmapRoute): string {
  return `${routeModeLabel(route.mode)}约 ${formatDistanceZh(route.distanceMeters)}，约 ${formatDurationZh(route.durationSeconds)}`;
}

/** 途经的主要道路（按出现顺序去重，最多 limit 条）。 */
export function routeRoads(route: AmapRoute, limit = 4): string[] {
  const roads: string[] = [];
  for (const step of route.steps) {
    if (step.road !== null && !roads.includes(step.road)) roads.push(step.road);
    if (roads.length >= limit) break;
  }
  return roads;
}

// ─── 组卡（protocol MapCard，经 coerceCard 校验） ─────────────

/** 地点搜索结果 → map 卡片（markers，routes=null）；不符合卡片结构返回 null。 */
export function placesCard(places: readonly AmapPlace[], query: string, city: string): MapCard | null {
  const markers: MapMarker[] = places.map((place) => ({
    id: place.id,
    name: place.name,
    address: place.address,
    ...toCardCoordinate(place.lng, place.lat),
    distanceMeters: place.distanceMeters,
  }));
  const card = coerceCard({
    type: 'map',
    title: markers.length === 1 ? (markers[0]?.name ?? query) : `${query}（${markers.length} 个结果）`,
    provider: 'amap',
    markers,
    routes: null,
    note: city !== '' ? `搜索范围：${city}` : null,
  });
  return card?.type === 'map' ? card : null;
}

/** 路线 → map 卡片（起终点两个 marker + 一条抽稀后的路线）；不符合卡片结构返回 null。 */
export function routeCard(route: AmapRoute): MapCard | null {
  const marker = (role: '起点' | '终点', place: AmapPlace, id: string): MapMarker => ({
    id,
    name: `${role} · ${place.name}`,
    address: place.address,
    ...toCardCoordinate(place.lng, place.lat),
    distanceMeters: null,
  });
  const path = simplifyPath(route.path).map(([lng, lat]) => toCardCoordinate(lng, lat));
  const roads = routeRoads(route);
  const card = coerceCard({
    type: 'map',
    title: `${route.origin.name} → ${route.destination.name}`,
    provider: 'amap',
    markers: [marker('起点', route.origin, 'origin'), marker('终点', route.destination, 'destination')],
    // 高德没给折线（极少见）就不画线：只留起终点，距离 / 用时写进备注——不拿两点直线冒充路线
    routes: path.length > 0 ? [{ mode: route.mode, distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds, path }] : null,
    note:
      path.length > 0
        ? roads.length > 0
          ? `途经：${roads.join('、')}`
          : null
        : `${describeRoute(route)}（高德未返回路线轨迹）`,
  });
  return card?.type === 'map' ? card : null;
}

// ─── 一次 map_search（前后台共用的编排：参数 → 高德 → 结果 + 卡片） ─────────────

export interface MapSearchArgs {
  query: string;
  city: string;
  types: string;
  max: number;
  origin: string;
  destination: string;
  mode: AmapRouteMode;
}

/** 宽松解析模型给的参数（字符串裁长、数字钳范围）；缺必要参数返回中文错误。 */
export function parseMapSearchArgs(raw: unknown): { ok: true; args: MapSearchArgs } | { ok: false; message: string } {
  const record = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const text = (value: unknown, limit: number): string => (typeof value === 'string' ? value.trim().slice(0, limit) : '');
  const maxRaw = Number(record.max);
  const modeRaw = text(record.mode, 20).toLowerCase();
  const args: MapSearchArgs = {
    query: text(record.query, 200),
    city: text(record.city, 50),
    types: text(record.types, 100),
    max: Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.min(Math.floor(maxRaw), AMAP_PLACE_MAX) : AMAP_PLACE_DEFAULT,
    origin: text(record.origin, 200),
    destination: text(record.destination, 200),
    mode: (AMAP_ROUTE_MODES as readonly string[]).includes(modeRaw) ? (modeRaw as AmapRouteMode) : 'driving',
  };
  if (args.origin !== '' || args.destination !== '') {
    if (args.origin === '' || args.destination === '') return { ok: false, message: '查路线要同时给 origin（起点）和 destination（终点）' };
    return { ok: true, args };
  }
  if (args.query === '') return { ok: false, message: '搜地点要给非空 query；查路线 / 距离要给 origin 和 destination' };
  return { ok: true, args };
}

export type MapSearchOutcome =
  | { kind: 'unconfigured' }
  | { kind: 'empty'; message: string }
  | { kind: 'places'; card: MapCard; places: AmapPlace[]; query: string; city: string }
  | { kind: 'route'; card: MapCard; route: AmapRoute };

/**
 * 执行一次 map_search：有 origin+destination 走路线（先解析起终点再规划），否则走地点搜索。
 * 未配 Key → unconfigured；查不到 → empty（带人话说明）；高德失败抛 AmapError；调用方取消原样抛 abort 错误。
 */
export async function runMapSearch(args: MapSearchArgs, credentials: AmapCredentials, options: AmapCallOptions = {}): Promise<MapSearchOutcome> {
  if (resolveAmapEndpoint(credentials) === null) return { kind: 'unconfigured' };
  const scope = args.city !== '' ? `（${args.city}）` : '';
  if (args.origin !== '' && args.destination !== '') {
    const [origin, destination] = await Promise.all([
      resolvePlace(credentials, args.origin, args.city, options),
      resolvePlace(credentials, args.destination, args.city, options),
    ]);
    if (origin === null) return { kind: 'empty', message: `高德没有找到起点「${args.origin}」${scope}` };
    if (destination === null) return { kind: 'empty', message: `高德没有找到终点「${args.destination}」${scope}` };
    const route = await planRoute(credentials, args.mode, origin, destination, options);
    const card = routeCard(route);
    if (card === null) throw new AmapError('路线结果不符合地图卡片结构');
    return { kind: 'route', card, route };
  }
  const places = await searchPlaces(credentials, { query: args.query, city: args.city, types: args.types, max: args.max }, options);
  if (places.length === 0) return { kind: 'empty', message: `高德没有找到「${args.query}」${scope}相关地点` };
  const card = placesCard(places, args.query, args.city);
  if (card === null) throw new AmapError('地点结果不符合地图卡片结构');
  return { kind: 'places', card, places, query: args.query, city: args.city };
}

// ─── 工具参数（前台 / 后台 map_search 共用同一份 JSON Schema，描述各自写） ─────────────

export const MAP_SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: { type: 'string', description: '搜地点：关键词，如"天安门"、"附近咖啡厅"、"北京西站"。查路线时省略。' },
    city: { type: 'string', description: '限定城市，如"北京"；起终点是地名时建议带上。省略则全国搜索。' },
    types: { type: 'string', description: '高德 POI 类型码，如"050000"（餐饮）；省略不限类型。' },
    max: {
      type: 'integer',
      description: `搜地点最多返回几个结果（1–${AMAP_PLACE_MAX}，默认 ${AMAP_PLACE_DEFAULT}）。`,
      minimum: 1,
      maximum: AMAP_PLACE_MAX,
      default: AMAP_PLACE_DEFAULT,
    },
    origin: { type: 'string', description: '查路线 / 距离：起点（地名，或高德坐标"经度,纬度"）；与 destination 一起给。' },
    destination: { type: 'string', description: '查路线 / 距离：终点（地名，或高德坐标"经度,纬度"）。' },
    mode: { type: 'string', enum: [...AMAP_ROUTE_MODES], description: '出行方式：driving=驾车（默认）/ walking=步行。' },
  },
  required: [],
} as const;
