import type { ToolDefinition } from '@cpmo/protocol';
import { MAP_SEARCH_PARAMETERS } from '../../services/amap-client';

/**
 * 前台 map_search 定义（o5-adapter.mapSearchEnabled 开关管；HTTP 调用与参数解析在 services/amap-client.ts，与后台同名工具共用）。
 * 两种结果走法不同：地点结果照旧把 card 交给 show_card（checkpoint 训练的顺序）；路线结果折线点多、塞不进 2KB 回填，
 * 由 bridge 直接推 delegation.card 上屏，回填只给距离 / 用时摘要。
 * 线上 O5 部署的工具描述会被裁到约 80 token：要紧的说法放前面。
 */
export const MAP_SEARCH_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: 'map_search',
    description:
      '搜索地点 / POI，或查两地之间的驾车 / 步行路线与距离。不要编造坐标、不要估算距离。' +
      '搜地点给 query：返回 { status, count, card }，把 card 原样传给 show_card（card 参数），不要修改坐标。' +
      '查路线给 origin + destination（可带 city、mode）：路线卡片会直接显示在屏幕上，不用再调 show_card，只需一句话说距离和用时。',
    parameters: MAP_SEARCH_PARAMETERS,
  },
} as const satisfies ToolDefinition;

/** 坐标换算已挪进共用模块（前后台 map_search 共用）；这里保留旧导出路径。 */
export { gcj02ToWgs84 } from '../../services/amap-client';
