/**
 * 画布浏览器侧单测：normalizeCanvas 与协议层 coerceCanvas 同口径（同批样本，
 * 对照 packages/core/test/canvas-center.test.ts 的 CANVAS_COERCE_SAMPLES）、
 * canvasSource 展开、会话过滤、图表数据归一、store 事件流。
 */
import { describe, expect, it } from 'vitest';
import type { CanvasSpec, CanvasTemplateRecord } from '@cpmo/protocol';
import { canvasSource, chatCanvasSessionId, normalizeCanvas, sessionCanvases, useCanvases } from '../src/store/canvases';
import { normalizeChartData } from '../src/components/canvas/presets/ChartCanvas';

const BAR_DATA = { points: [{ label: 'Q1', value: 12 }, { label: 'Q2', value: 18 }] };

/** 与 core 侧 CANVAS_COERCE_SAMPLES 同批（两边口径钉死）。 */
const SAMPLES: Record<string, unknown> = {
  preset: { canvasId: 'cv_1', title: '图', template: { kind: 'preset', preset: 'bar' }, data: BAR_DATA, interactive: true, state: 'active', createdAt: 1, updatedAt: 1 },
  custom: { canvasId: 'cv_2', title: '页', template: { kind: 'custom', code: { html: '<b>x</b>' } }, data: null, interactive: true, state: 'submitted', createdAt: 1, updatedAt: 2 },
  library: {
    canvasId: 'cv_3',
    title: '复用',
    template: { kind: 'library', templateId: 'tpl_1', resolved: { kind: 'preset', preset: 'pie' } },
    data: BAR_DATA,
    interactive: false,
    state: 'archived',
    createdAt: 1,
    updatedAt: 3,
  },
};

describe('normalizeCanvas（与协议层 coerceCanvas 同口径）', () => {
  it('三类模板引用的合法样本全部通过', () => {
    for (const [key, sample] of Object.entries(SAMPLES)) {
      const normalized = normalizeCanvas(sample);
      expect(normalized, `样本 ${key} 应通过`).not.toBeNull();
      // 旧载荷缺 dataVersion：补 0（与协议层 coerceCanvas 同口径）
      expect(normalized?.dataVersion).toBe(0);
    }
  });

  it('坏样本一律 null：缺 id/坏 state/坏模板引用/library 缺 resolved/非对象', () => {
    const base = SAMPLES.preset as Record<string, unknown>;
    expect(normalizeCanvas({ ...base, canvasId: '' })).toBeNull();
    expect(normalizeCanvas({ ...base, state: 'gone' })).toBeNull();
    expect(normalizeCanvas({ ...base, template: { kind: 'preset', preset: 'radar' } })).toBeNull();
    expect(normalizeCanvas({ ...base, template: { kind: 'custom', code: {} } })).toBeNull();
    expect(normalizeCanvas({ ...base, template: { kind: 'library', templateId: 'x' } })).toBeNull();
    expect(normalizeCanvas(null)).toBeNull();
    expect(normalizeCanvas([])).toBeNull();
    expect(normalizeCanvas('canvas')).toBeNull();
  });

  it('canvasSource：library 取服务端展开的 resolved；preset/custom 原样', () => {
    const library = normalizeCanvas(SAMPLES.library)!;
    expect(canvasSource(library)).toEqual({ kind: 'preset', preset: 'pie' });
    const custom = normalizeCanvas(SAMPLES.custom)!;
    expect(canvasSource(custom).kind).toBe('custom');
  });
});

describe('sessionCanvases（画布区过滤）', () => {
  const mk = (id: string, sessionId?: string): CanvasSpec =>
    normalizeCanvas({ ...(SAMPLES.preset as Record<string, unknown>), canvasId: id, ...(sessionId !== undefined ? { sessionId } : {}) })!;
  it('给了会话就严格过滤（历史画布不串场）；没有会话身份不给画布', () => {
    const all = [mk('cv_a', 's1'), mk('cv_b', 's2'), mk('cv_c')];
    expect(sessionCanvases(all, 's1').map((canvas) => canvas.canvasId)).toEqual(['cv_a']);
    expect(sessionCanvases(all, 's_none')).toHaveLength(0);
    // 没有会话身份 = 没有画布（10-10：开新会话连接期间给全量会刷出所有历史画布）
    expect(sessionCanvases(all, undefined)).toHaveLength(0);
  });

  it('chatCanvasSessionId：活跃会话优先；空闲时用回灌的上一会话；连接中身份未到 → undefined', () => {
    const hydrated = { coreSessionId: 'core-prev' };
    expect(chatCanvasSessionId({ status: 'connected', session: { sessionId: 'core-next' }, hydrated })).toBe('core-next');
    expect(chatCanvasSessionId({ status: 'idle', session: null, hydrated })).toBe('core-prev');
    expect(chatCanvasSessionId({ status: 'connecting', session: null, hydrated })).toBeUndefined();
    expect(chatCanvasSessionId({ status: 'connected', session: null, hydrated: null })).toBeUndefined();
  });
});

describe('normalizeChartData（points 与 categories+series 双形状）', () => {
  it('points 归一为单序列；categories+series 保多序列；unit 透传', () => {
    const single = normalizeChartData({ points: [{ label: 'A', value: 1 }, { value: 2 }], unit: 'ms' })!;
    expect(single.categories).toEqual(['A', '#2']);
    expect(single.series).toEqual([{ name: '', values: [1, 2] }]);
    expect(single.unit).toBe('ms');
    const multi = normalizeChartData({ categories: ['一', '二'], series: [{ name: '甲', values: [1, 2] }, { name: '乙', values: [3, 4] }] })!;
    expect(multi.series).toHaveLength(2);
  });

  it('坏数据回 null：空/缺字段/非法项过滤后为空', () => {
    expect(normalizeChartData(null)).toBeNull();
    expect(normalizeChartData({})).toBeNull();
    expect(normalizeChartData({ points: [] })).toBeNull();
    expect(normalizeChartData({ points: [{ label: 'x' }] })).toBeNull();
    expect(normalizeChartData({ categories: ['一'], series: [] })).toBeNull();
  });
});

describe('canvases store 事件流', () => {
  it('shown/updated 去重合并、removed 出列并关弹窗、template.saved 置顶去重', () => {
    const store = useCanvases.getState();
    useCanvases.setState({ canvases: [], templates: [], openCanvasId: null });
    const canvas = normalizeCanvas(SAMPLES.preset)!;
    store.apply({ type: 'shown', canvas });
    store.apply({ type: 'updated', canvas: { ...canvas, title: '改了' } });
    expect(useCanvases.getState().canvases).toHaveLength(1);
    expect(useCanvases.getState().canvases[0]?.title).toBe('改了');
    store.apply({ type: 'shown', canvas: { bad: true } as never });
    expect(useCanvases.getState().canvases).toHaveLength(1);
    useCanvases.setState({ openCanvasId: canvas.canvasId });
    store.apply({ type: 'removed', canvasId: canvas.canvasId });
    expect(useCanvases.getState().canvases).toHaveLength(0);
    expect(useCanvases.getState().openCanvasId).toBeNull();
    const template = { id: 'tpl_1', name: '模板', source: { kind: 'preset', preset: 'bar' }, dataExample: null, usageCount: 0, createdAt: 1, updatedAt: 1 } as CanvasTemplateRecord;
    store.apply({ type: 'template.saved', template });
    store.apply({ type: 'template.saved', template: { ...template, name: '改名' } });
    expect(useCanvases.getState().templates).toEqual([{ ...template, name: '改名' }]);
    store.apply({ type: 'template.removed', templateId: 'tpl_1' });
    expect(useCanvases.getState().templates).toHaveLength(0);
  });
});
