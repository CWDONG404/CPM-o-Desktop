/**
 * 画布渲染分发：预设 → 原生 React 组件（选择 / 图表）；custom 与收藏的 custom → 沙盒 iframe。
 * 用户操作统一经 store.sendEvent 上行（选择提交 final=true；图表点选 point；沙盒 emit 原样转发，
 * 约定 action==='submit' 视为最终提交）。interactive=false 的画布纯展示不上行。
 */
import React from 'react';
import { TEXT_SECONDARY } from '../../theme/tokens';
import { canvasSource, useCanvases, type CanvasSpec } from '../../store/canvases';
import { SelectionCanvas } from './presets/SelectionCanvas';
import { ChartCanvas } from './presets/ChartCanvas';
import { CustomCanvasHost, CustomDockCover, type CanvasSurface } from './CustomCanvasHost';

/** 回灌场景恢复已提交的选择高亮（lastEvent.summary 是 payload 的 JSON 摘要，可能被截断——解析失败就不高亮）。 */
function submittedSelectionIds(canvas: CanvasSpec): string[] | undefined {
  const summary = canvas.lastEvent?.summary;
  if (summary === undefined || summary === '') return undefined;
  try {
    const parsed = JSON.parse(summary) as { selected?: unknown };
    if (Array.isArray(parsed.selected)) return parsed.selected.filter((id): id is string => typeof id === 'string');
  } catch {
    // 截断/非 JSON：不高亮
  }
  return undefined;
}

export function CanvasRenderer({
  canvas,
  expanded = false,
  surface = 'inline',
  fill = false,
}: {
  canvas: CanvasSpec;
  expanded?: boolean;
  surface?: CanvasSurface;
  /** 全屏：自定义画布与图表按父容器高度铺满（父级须是给定高度的 flex 列）；选择类照常排版、由外层滚动。 */
  fill?: boolean;
}) {
  const sendEvent = useCanvases((state) => state.sendEvent);
  const source = canvasSource(canvas);
  const interactive = canvas.interactive;

  if (source.kind === 'custom') {
    // 自定义画布：dock 小预览给封面（不常驻跑循环）；流内/弹窗交给运行策略宿主
    if (surface === 'dock') return <CustomDockCover canvas={canvas} />;
    return <CustomCanvasHost canvas={canvas} code={source.code} surface={surface} fill={fill} />;
  }
  if (source.preset === 'selection') {
    return (
      <SelectionCanvas
        data={canvas.data}
        submitted={canvas.state === 'submitted'}
        submittedIds={submittedSelectionIds(canvas)}
        onSubmit={interactive ? (result) => void sendEvent(canvas.canvasId, { action: 'select', payload: result, final: true }) : undefined}
      />
    );
  }
  return (
    <ChartCanvas
      chartType={source.preset}
      data={canvas.data}
      expanded={expanded}
      fill={fill}
      onPoint={interactive ? (point) => void sendEvent(canvas.canvasId, { action: 'point', payload: point }) : undefined}
    />
  );
}

/** 画布描述行（列表/弹窗共用小字）。 */
export function canvasKindLabel(canvas: CanvasSpec): string {
  const source = canvasSource(canvas);
  if (source.kind === 'custom') return canvas.template.kind === 'library' ? '收藏模板 · 自定义页' : '自定义页';
  const names: Record<string, string> = { selection: '选择', bar: '柱状图', pie: '饼状图', line: '折线图' };
  const base = names[source.preset] ?? source.preset;
  return canvas.template.kind === 'library' ? `收藏模板 · ${base}` : base;
}

export function CanvasEmptyHint() {
  return (
    <div style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>
      后台做好的画布（图表 / 选择 / 自定义演示）会出现在这里；对模型说「用画布展示…」试试，常用的画布可以点 ★ 收藏成模板。
    </div>
  );
}
