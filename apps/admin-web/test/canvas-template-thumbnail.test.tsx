/**
 * 画布模板库画廊卡的缩略图画框（手册截图反馈 12-01：折线 / 柱状缩略图最下面的刻度「6.50」「55」被裁掉一半，类目标签、图例、饼图下半圈整段看不见）：
 * - 根因：预设图表不给高度时按停靠栏默认 200px 画，塞进 150px 画框（扣顶部留白与底边线只剩 139px）底部被 overflow 裁掉；
 * - 修法：ChartCanvas 的 frameHeight 定高模式——整张图（含多序列图例）按缩略图给的总高排，画框底部再留一段与顶部同宽的空；
 * - 其它场景（停靠栏 200 / 放大态 340 / 全屏按容器量高）的画幅高度不变。
 * 前端测试不带 DOM（SSR 量不到宽度，图表本体不渲染）：这里测纯函数与画框常量。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DOCK_HEIGHT, EXPANDED_HEIGHT, LEGEND_ALLOWANCE, chartBodyHeight } from '../src/components/canvas/presets/ChartCanvas';
import { PREVIEW_FRAME, previewChartHeight } from '../src/pages/canvasTemplateMeta';

/** AxisChart 把类目标签的基线画在画幅底边上方 6px、字号 9px：字形下缘约在基线下 2px。 */
const CATEGORY_BASELINE_FROM_BOTTOM = 6;
const DESCENT = 2;

describe('缩略图画框', () => {
  const inner = PREVIEW_FRAME.height - PREVIEW_FRAME.border - PREVIEW_FRAME.padTop;

  it('图表总高 = 画框高 − 底边线 − 顶部留白 − 底部同宽留白；顶底留白对称', () => {
    expect(previewChartHeight()).toBe(PREVIEW_FRAME.height - PREVIEW_FRAME.border - 2 * PREVIEW_FRAME.padTop);
    expect(inner - previewChartHeight()).toBe(PREVIEW_FRAME.padTop);
  });

  it('修之前的形态：停靠栏默认画幅比画框可用高度高，底部必被裁（定高模式存在的理由）', () => {
    expect(DOCK_HEIGHT).toBeGreaterThan(inner);
  });

  it('单序列（折线 / 单序列柱状 / 饼图）：画幅就是图表总高，类目标签整行落在画框里', () => {
    const body = chartBodyHeight({ frameHeight: previewChartHeight(), fill: false, expanded: false, boxHeight: 0, legendSpace: 0 });
    expect(body).toBe(previewChartHeight());
    expect(body - CATEGORY_BASELINE_FROM_BOTTOM + DESCENT).toBeLessThanOrEqual(inner);
    // 饼图边长取 min(170, 画幅)：整圆落在画框里
    expect(Math.min(170, body)).toBeLessThanOrEqual(inner);
  });

  it('多序列：画幅让出图例的高度，画幅 + 图例不超出画框', () => {
    const body = chartBodyHeight({ frameHeight: previewChartHeight(), fill: false, expanded: false, boxHeight: 0, legendSpace: LEGEND_ALLOWANCE });
    expect(body).toBe(previewChartHeight() - LEGEND_ALLOWANCE);
    expect(body + LEGEND_ALLOWANCE).toBeLessThanOrEqual(inner);
  });

  it('画框再矮也有下限，坐标轴不至于挤成一条线', () => {
    expect(chartBodyHeight({ frameHeight: 40, fill: false, expanded: false, boxHeight: 0, legendSpace: LEGEND_ALLOWANCE })).toBeGreaterThanOrEqual(64);
  });

  it('画廊卡确实按定高模式渲染预设图表', () => {
    const page = readFileSync(new URL('../src/pages/CanvasTemplatesPage.tsx', import.meta.url), 'utf8');
    expect(page).toMatch(/<ChartCanvas[^>]*frameHeight=\{previewChartHeight\(\)\}/);
  });
});

describe('不给 frameHeight：其它场景画幅不变', () => {
  it('停靠栏 200 / 放大态 340', () => {
    expect(chartBodyHeight({ fill: false, expanded: false, boxHeight: 0, legendSpace: 0 })).toBe(200);
    expect(chartBodyHeight({ fill: false, expanded: true, boxHeight: 0, legendSpace: LEGEND_ALLOWANCE })).toBe(EXPANDED_HEIGHT);
  });
  it('全屏按容器量高、扣图例，不低于放大态', () => {
    expect(chartBodyHeight({ fill: true, expanded: true, boxHeight: 700, legendSpace: LEGEND_ALLOWANCE })).toBe(700 - LEGEND_ALLOWANCE);
    expect(chartBodyHeight({ fill: true, expanded: true, boxHeight: 100, legendSpace: 0 })).toBe(EXPANDED_HEIGHT);
  });
});
