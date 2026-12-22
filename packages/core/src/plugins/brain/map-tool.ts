/**
 * 后台 map_search —— 高德地点搜索 + 两地路线（驾车 / 步行）的任务模型工具（brain-tools.mapSearchEnabled 开关管）。
 *
 * 为什么后台也要有：GPT-Live 这类前台没有工具面（client 委派），用户说「看下从 A 到 B 的路线 / 距离」只能委派到后台；
 * 此前后台没有任何地图工具，模型只好 open_path 打开网页地图、再编一个距离（10-12 事故：说 3–4 公里，实际 5.3 公里 / 15 分钟）。
 *
 * - HTTP 调用 / 参数解析 / 组卡与前台 map_search 共用 services/amap-client.ts（配了网关服务地址走 Bearer，否则直连）；
 *   Key 读 interaction.amapWebApiKey（与前台同一把），未配置时如实回「未配置」，不编坐标。
 * - 结果卡片走 BrainToolResult.screenCard：brain 不把它挂在过程消息上，交互桥把它作为 delegation.card 独立卡片行推到屏幕
 *   （O5 与 GPT-Live 同一条路；过程组收起也看得见）。
 * - 常驻工具（不走 find_tools 按需装载）：schema 不大，语音场景里省一轮检索；find_tools 搜「地图 / 路线」也会指到它。
 */
import type { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import {
  AmapError,
  MAP_SEARCH_PARAMETERS,
  describeRoute,
  formatDistanceZh,
  parseMapSearchArgs,
  resolveAmapEndpoint,
  routeRoads,
  runMapSearch,
  type AmapCredentials,
} from '../../services/amap-client';
import type { BrainTool } from './tools';

export const MAP_SEARCH_TOOL_NAME = 'map_search';

/** 高德 Key 所在配置面（与前台 map_search、地图卡片底图同一配置面）。 */
const AMAP_CONFIG = { namespace: 'interaction', apiKey: 'amapWebApiKey', serviceHost: 'amapJsServiceHost' } as const;

/** 路线结论里列出的步骤上限（给模型复述「怎么走」用，口播结论只需一句话）。 */
const ROUTE_STEPS_IN_RESULT = 6;

export const BACKGROUND_MAP_SEARCH_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: MAP_SEARCH_TOOL_NAME,
    description:
      '高德地图：查地点 / POI 的位置，或查两地之间的驾车 / 步行路线、距离和用时（地图、路线、导航、距离、多远、多久、怎么走都用它）。' +
      '结果的地图卡片（地点标注或路线轨迹）会直接显示在用户屏幕上，不用另做展示。' +
      '需要地点、路线、距离时优先用它，按返回的真实距离和用时回答，不要自己估算；' +
      '不要用 open_path 打开网页地图（uri.amap.com 等），除非用户明确要求在浏览器里打开。' +
      '搜地点给 query；查路线给 origin + destination（地名或高德坐标"经度,纬度"，最好带 city），mode 缺省驾车。',
    parameters: MAP_SEARCH_PARAMETERS,
  },
} as const satisfies ToolDefinition;

function credentialsOf(ctx: Context): AmapCredentials {
  const read = (key: string): string => {
    const value = ctx.configCenter?.get<unknown>(AMAP_CONFIG.namespace, key, '');
    return typeof value === 'string' ? value : '';
  };
  return { apiKey: read(AMAP_CONFIG.apiKey), serviceHost: read(AMAP_CONFIG.serviceHost) };
}

export function createMapSearchTool(ctx: Context, fetchImpl?: typeof fetch): BrainTool {
  return {
    definition: BACKGROUND_MAP_SEARCH_TOOL_DEFINITION,
    availability() {
      const endpoint = resolveAmapEndpoint(credentialsOf(ctx));
      if (endpoint === null) {
        return {
          status: 'unavailable',
          detail: '未配置高德 Web 服务 API Key（设置 › 对话 › 会话接入 › 高德 Web 服务 API Key）',
          config: { namespace: AMAP_CONFIG.namespace, key: AMAP_CONFIG.apiKey },
        };
      }
      return { status: 'ok', detail: endpoint.mode === 'gateway' ? `高德 Web 服务（经网关 ${endpoint.base}）` : '高德 Web 服务（直连 restapi.amap.com）' };
    },
    async execute(rawArgs, context) {
      const parsed = parseMapSearchArgs(rawArgs);
      if (!parsed.ok) return { spoken: `[参数错误] map_search：${parsed.message}` };
      try {
        const outcome = await runMapSearch(parsed.args, credentialsOf(ctx), {
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
        if (outcome.kind === 'unconfigured') {
          return {
            spoken:
              '[未配置] 高德地图需要 Web 服务 API Key（设置 › 对话 › 会话接入 › 高德 Web 服务 API Key）。' +
              '如实告诉用户地图服务还没配置；不要编造坐标、不要估算距离，也不要改用网页地图冒充结果。',
          };
        }
        if (outcome.kind === 'empty') return { spoken: `[无结果] ${outcome.message}。换个更具体的叫法（带上城市 / 区）再查，不要编造位置。` };
        if (outcome.kind === 'places') {
          const lines = outcome.places.map(
            (place, index) =>
              `${index + 1}. ${place.name}${place.address !== null ? `｜${place.address}` : ''}` +
              `${place.distanceMeters !== null ? `｜距离 ${formatDistanceZh(place.distanceMeters)}` : ''}｜坐标 ${place.lng},${place.lat}`,
          );
          return {
            spoken:
              `高德找到 ${outcome.places.length} 个「${outcome.query}」相关地点${outcome.city !== '' ? `（${outcome.city}）` : ''}：\n${lines.join('\n')}\n` +
              '（坐标是高德坐标，可直接当 origin / destination 查路线。）地图卡片已显示在用户屏幕上，结论里一句话说结果即可。',
            screenCard: outcome.card,
          };
        }
        const { route } = outcome;
        const roads = routeRoads(route);
        const steps = route.steps.slice(0, ROUTE_STEPS_IN_RESULT).map((step, index) => `${index + 1}. ${step.instruction}`);
        const extras = [
          route.trafficLights !== null && route.trafficLights > 0 ? `红绿灯约 ${route.trafficLights} 个` : '',
          route.taxiCostYuan !== null && route.taxiCostYuan > 0 ? `打车约 ${Math.round(route.taxiCostYuan)} 元` : '',
        ].filter((item) => item !== '');
        return {
          spoken:
            `${route.origin.name}${route.origin.address !== null ? `（${route.origin.address}）` : ''} → ` +
            `${route.destination.name}${route.destination.address !== null ? `（${route.destination.address}）` : ''}：` +
            `${describeRoute(route)}（高德路线规划，距离 ${route.distanceMeters} 米、用时 ${route.durationSeconds} 秒）。` +
            `${roads.length > 0 ? `途经${roads.join('、')}。` : ''}${extras.length > 0 ? `${extras.join('，')}。` : ''}\n` +
            `${steps.length > 0 ? `主要步骤：\n${steps.join('\n')}${route.steps.length > steps.length ? `\n（共 ${route.steps.length} 步）` : ''}\n` : ''}` +
            '路线地图卡片已显示在用户屏幕上：结论里一句话说清距离和用时即可，就用这里的数字，不要另行估算，也不要再用 open_path 打开网页地图。',
          screenCard: outcome.card,
        };
      } catch (error) {
        if (context.signal?.aborted === true) throw error; // 取消不是失败：交给执行器折叠为 [已取消]
        return { spoken: `[工具失败] map_search：${error instanceof AmapError ? error.message : String(error).slice(0, 200)}` };
      }
    },
  };
}
