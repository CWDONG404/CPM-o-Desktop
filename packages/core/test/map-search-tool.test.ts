/**
 * map_search 坐标换算单测：高德 Web 服务返回 GCJ-02，落卡片前要转成 WGS-84，
 * 否则 MapCardView 渲染高德底图时再转一次会双重偏移（约 500m）。
 */
import { describe, expect, it } from 'vitest';
import { gcj02ToWgs84, MAP_SEARCH_TOOL_DEFINITION } from '../src/plugins/interaction-bridge/map-search-tool';
import { gcj02ToWgs84 as sharedGcj02ToWgs84 } from '../src/services/amap-client';

describe('gcj02ToWgs84', () => {
  it('北京天安门：GCJ-02 → WGS-84 偏移在 300–700m 量级、方向为西南', () => {
    // 高德 POI 天安门 location（GCJ-02）
    const [lat, lng] = gcj02ToWgs84(39.90923, 116.397428);
    // WGS-84 公认值约 39.9075, 116.3913
    expect(lat).toBeCloseTo(39.9075, 3);
    expect(lng).toBeCloseTo(116.3913, 3);
    expect(lat).toBeLessThan(39.90923);
    expect(lng).toBeLessThan(116.397428);
  });

  it('境外坐标原样返回（高德对境外不加偏）', () => {
    expect(gcj02ToWgs84(35.6895, 139.6917)).toEqual([35.6895, 139.6917]);
    expect(gcj02ToWgs84(51.5074, -0.1278)).toEqual([51.5074, -0.1278]);
  });

  it('工具定义名为 map_search；query（搜地点）与 origin+destination（查路线）二选一，schema 不设必填、由 parseMapSearchArgs 把关', () => {
    expect(MAP_SEARCH_TOOL_DEFINITION.function.name).toBe('map_search');
    expect(MAP_SEARCH_TOOL_DEFINITION.function.parameters.required).toEqual([]);
    expect(Object.keys(MAP_SEARCH_TOOL_DEFINITION.function.parameters.properties)).toEqual(
      expect.arrayContaining(['query', 'city', 'types', 'max', 'origin', 'destination', 'mode']),
    );
  });

  it('旧导出路径的 gcj02ToWgs84 与共用模块是同一个函数', () => {
    expect(gcj02ToWgs84).toBe(sharedGcj02ToWgs84);
  });
});
