/**
 * 图表预设画布（bar/pie/line，SVG 自绘，不引图表库）。
 *
 * 遵循 dataviz 规范（画板已对本应用表面 #FAF9F5 跑过校验器，全项通过）：
 * - 分类色固定顺序分配（绝不循环）；单序列柱状统一用 1 号色，身份在类目轴不在颜色；
 * - 低对比槽位（aqua/yellow/magenta WARN）的补偿：图例常在（≥2 序列）+ 值直接标签用文本墨色 + 悬停 tooltip；
 * - 细马克：柱端 4px 圆角只在数据端、基线锚定；线 2px；相邻填充 2px 表面缝；
 * - 单轴；网格退后（细线、次要墨色）；文字一律文本 token，不穿序列色；
 * - 饼图 >8 片折叠为「其他」（分类槽位只有 8 个，绝不生成第 9 色）。
 */
import React from 'react';
import { BG_CONTAINER, BG_CONTAINER_RAW, BORDER_SUBTLE, BORDER_SUBTLE_RAW, FONT_UTILITY, TEXT_PRIMARY, TEXT_SECONDARY, TEXT_SECONDARY_RAW } from '../../../theme/tokens';

/** 分类色固定顺序（dataviz 参考画板 light 列；validate_palette.js 对 #FAF9F5 全项 PASS）。 */
export const CHART_SERIES_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'] as const;
const MAX_SLICES = 8;

export interface ChartCanvasProps {
  chartType: 'bar' | 'pie' | 'line';
  data: unknown;
  /** 放大态（Modal/全屏）：更高画幅与更大的字号。 */
  expanded?: boolean;
  /** 全屏：画幅按容器高度铺满（父级须是给定高度的 flex 列）。 */
  fill?: boolean;
  /**
   * 定高画框（画廊卡缩略图）：整张图（含多序列图例）按这个总高度排——不给时画幅是停靠栏的默认 200px，
   * 塞进更矮的画框会把坐标轴最下面的刻度、类目标签和图例裁掉（手册截图反馈 12-01：缩略图里「6.50」「55」被裁一半）。
   */
  frameHeight?: number;
  /** 点选数据点（label/序列/值），非最终事件；undefined=纯展示。 */
  onPoint?: (point: { label: string; series?: string; value: number }) => void;
}

interface NormalizedChart {
  categories: string[];
  series: Array<{ name: string; values: number[] }>;
  unit: string;
}

/** points | categories+series → 统一形状（坏数据回 null，渲染端出占位提示）。 */
export function normalizeChartData(raw: unknown): NormalizedChart | null {
  if (raw === null || typeof raw !== 'object') return null;
  const value = raw as { points?: unknown; categories?: unknown; series?: unknown; unit?: unknown };
  const unit = typeof value.unit === 'string' ? value.unit : '';
  if (Array.isArray(value.points) && value.points.length > 0) {
    const points = value.points.filter(
      (point): point is { label?: string; value: number } => point !== null && typeof point === 'object' && typeof (point as { value?: unknown }).value === 'number',
    );
    if (points.length === 0) return null;
    return {
      categories: points.map((point, index) => point.label ?? `#${index + 1}`),
      series: [{ name: '', values: points.map((point) => point.value) }],
      unit,
    };
  }
  if (Array.isArray(value.categories) && Array.isArray(value.series) && value.categories.length > 0 && value.series.length > 0) {
    const categories = value.categories.filter((item): item is string => typeof item === 'string');
    const series = value.series
      .filter(
        (item): item is { name: string; values: number[] } =>
          item !== null && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' && Array.isArray((item as { values?: unknown }).values),
      )
      .map((item) => ({ name: item.name, values: item.values.filter((v): v is number => typeof v === 'number') }));
    if (categories.length === 0 || series.length === 0) return null;
    return { categories, series, unit };
  }
  return null;
}

const fmt = (value: number): string => {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return Number.isInteger(value) ? String(value) : value.toFixed(abs < 10 ? 2 : 1);
};

/** 悬停提示（跟随定位；文字用文本 token，序列身份用色点承载）。 */
function Tip({ tip }: { tip: { x: number; y: number; label: string; rows: Array<{ name: string; value: string; color: string }> } | null }) {
  if (tip === null) return null;
  return (
    <div
      style={{
        position: 'absolute',
        left: tip.x,
        top: tip.y,
        transform: 'translate(-50%, calc(-100% - 8px))',
        background: BG_CONTAINER,
        border: `1px solid ${BORDER_SUBTLE}`,
        borderRadius: 8,
        boxShadow: '0 4px 14px rgba(0,0,0,0.08)',
        padding: '6px 10px',
        pointerEvents: 'none',
        zIndex: 5,
        whiteSpace: 'nowrap',
      }}
    >
      <div style={{ fontSize: 11, color: TEXT_SECONDARY, marginBottom: tip.rows.length > 0 ? 2 : 0 }}>{tip.label}</div>
      {tip.rows.map((row) => (
        <div key={`${row.name}-${row.color}`} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: TEXT_PRIMARY }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: row.color, flex: 'none' }} />
          {row.name !== '' && <span style={{ color: TEXT_SECONDARY }}>{row.name}</span>}
          <span style={{ fontFamily: FONT_UTILITY }}>{row.value}</span>
        </div>
      ))}
    </div>
  );
}

/** 图例（≥2 序列常在；文字文本墨色，色块承载身份）。 */
function Legend({ items }: { items: Array<{ name: string; color: string; extra?: string }> }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', padding: '6px 2px 0' }}>
      {items.map((item) => (
        <span key={item.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, color: TEXT_SECONDARY }}>
          <span style={{ width: 9, height: 9, borderRadius: 2, background: item.color, flex: 'none' }} />
          <span style={{ color: TEXT_PRIMARY }}>{item.name}</span>
          {item.extra !== undefined && <span style={{ fontFamily: FONT_UTILITY }}>{item.extra}</span>}
        </span>
      ))}
    </div>
  );
}

type TipState = Parameters<typeof Tip>[0]['tip'];

/** 容器量宽高（dock 窄列与放大态共用一套响应式画幅；高度只在 fill 模式下用）。 */
function useMeasuredSize(): [React.RefObject<HTMLDivElement>, { width: number; height: number }] {
  const ref = React.useRef<HTMLDivElement>(null);
  const [size, setSize] = React.useState({ width: 0, height: 0 });
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const update = (): void => setSize((prev) => (prev.width === el.clientWidth && prev.height === el.clientHeight ? prev : { width: el.clientWidth, height: el.clientHeight }));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/** 停靠栏 / 对话流里的默认画幅高度。 */
export const DOCK_HEIGHT = 200;
/** 放大态画幅高度；fill（全屏）时按容器高度铺满，但不低于它。 */
export const EXPANDED_HEIGHT = 340;
/** 多序列图例占的高度（fill / 定高画框时从可用高度里让出来）。 */
export const LEGEND_ALLOWANCE = 32;
/** 定高画框里画幅的下限（再矮坐标轴就挤成一团）。 */
const FRAME_MIN_BODY = 64;

/** 画幅（SVG）高度：定高画框 frameHeight（扣掉图例）> fill（按容器量高、不低于放大态）> 放大态 > 停靠栏默认。 */
export function chartBodyHeight(options: { frameHeight?: number; fill: boolean; expanded: boolean; boxHeight: number; legendSpace: number }): number {
  const { frameHeight, fill, expanded, boxHeight, legendSpace } = options;
  if (frameHeight !== undefined) return Math.max(FRAME_MIN_BODY, frameHeight - legendSpace);
  if (fill) return Math.max(EXPANDED_HEIGHT, boxHeight - legendSpace);
  return expanded ? EXPANDED_HEIGHT : DOCK_HEIGHT;
}

export function ChartCanvas({ chartType, data, expanded = false, fill = false, frameHeight, onPoint }: ChartCanvasProps) {
  const [ref, { width, height: boxHeight }] = useMeasuredSize();
  const [tip, setTip] = React.useState<TipState>(null);
  const chart = React.useMemo(() => normalizeChartData(data), [data]);
  if (chart === null) {
    return (
      <div style={{ fontSize: 12, color: TEXT_SECONDARY, padding: '12px 4px' }}>
        图表数据不完整（需要 points 或 categories+series）。
      </div>
    );
  }
  const multi = chart.series.length > 1;
  const legendSpace = multi && chartType !== 'pie' ? LEGEND_ALLOWANCE : 0;
  const height = chartBodyHeight({ ...(frameHeight !== undefined ? { frameHeight } : {}), fill, expanded, boxHeight, legendSpace });
  const body =
    width === 0 ? null : chartType === 'pie' ? (
      <PieChart chart={chart} width={width} height={height} expanded={expanded} onPoint={onPoint} setTip={setTip} />
    ) : (
      <AxisChart kind={chartType} chart={chart} width={width} height={height} expanded={expanded} onPoint={onPoint} setTip={setTip} />
    );
  return (
    <div ref={ref} style={{ position: 'relative', width: '100%', ...(fill ? { flex: '1 1 0', minHeight: 0 } : {}) }} onMouseLeave={() => setTip(null)}>
      {body}
      {multi && chartType !== 'pie' && (
        <Legend items={chart.series.map((series, index) => ({ name: series.name === '' ? `序列 ${index + 1}` : series.name, color: CHART_SERIES_COLORS[index % MAX_SLICES]! }))} />
      )}
      <Tip tip={tip} />
    </div>
  );
}

// ─── 柱状 / 折线（同一坐标系骨架：单轴 + 退后网格） ─────────────

interface AxisChartProps {
  kind: 'bar' | 'line';
  chart: NormalizedChart;
  width: number;
  height: number;
  expanded: boolean;
  onPoint?: ChartCanvasProps['onPoint'];
  setTip: (tip: TipState) => void;
}

function AxisChart({ kind, chart, width, height, expanded, onPoint, setTip }: AxisChartProps) {
  const { categories, series, unit } = chart;
  const values = series.flatMap((item) => item.values);
  const rawMax = Math.max(...values, 0);
  const rawMin = Math.min(...values, 0);
  const span = rawMax - rawMin || 1;
  const pad = { top: 14, right: 8, bottom: 20, left: 8 };
  // y 轴刻度宽度按最长标签估算（等宽字体 ~6px/字符）
  const ticks = 4;
  const tickValues = Array.from({ length: ticks + 1 }, (_, index) => rawMin + (span * index) / ticks);
  const tickLabels = tickValues.map((value) => `${fmt(value)}${unit}`);
  const yAxisWidth = Math.max(...tickLabels.map((label) => label.length)) * 6 + 8;
  const plot = { x: pad.left + yAxisWidth, y: pad.top, w: Math.max(40, width - pad.left - yAxisWidth - pad.right), h: height - pad.top - pad.bottom };
  const yOf = (value: number): number => plot.y + plot.h - ((value - rawMin) / span) * plot.h;
  const zeroY = yOf(Math.max(rawMin, Math.min(0, rawMax)));
  const fontSize = expanded ? 11 : 10;
  // 类目轴标签抽样（放不下就隔位出）
  const labelEvery = Math.max(1, Math.ceil((categories.length * 40) / plot.w));

  const showTip = (event: React.MouseEvent, categoryIndex: number): void => {
    const host = (event.currentTarget as SVGElement).closest('div');
    const rect = host?.getBoundingClientRect();
    if (rect === undefined) return;
    setTip({
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      label: categories[categoryIndex] ?? '',
      rows: series.map((item, index) => ({
        name: item.name,
        value: `${fmt(item.values[categoryIndex] ?? 0)}${unit}`,
        color: CHART_SERIES_COLORS[index % MAX_SLICES]!,
      })),
    });
  };

  // 值直接标签：单序列且类目不挤时出（低对比色的 relief；文字用文本墨色）
  const directLabels = series.length === 1 && categories.length <= Math.floor(plot.w / 34);

  return (
    <svg width={width} height={height} role="img" style={{ display: 'block' }}>
      {/* 网格（退后：细线 + 边界色） */}
      {tickValues.map((value, index) => (
        <g key={index}>
          <line x1={plot.x} x2={plot.x + plot.w} y1={yOf(value)} y2={yOf(value)} stroke={BORDER_SUBTLE_RAW} strokeWidth={1} />
          <text x={plot.x - 6} y={yOf(value) + 3} textAnchor="end" fontSize={fontSize - 1} fill={TEXT_SECONDARY_RAW} fontFamily={FONT_UTILITY}>
            {tickLabels[index]}
          </text>
        </g>
      ))}
      {/* 类目标签 */}
      {categories.map((category, index) => {
        if (index % labelEvery !== 0) return null;
        const cx = plot.x + ((index + 0.5) / categories.length) * plot.w;
        const text = category.length > 6 ? `${category.slice(0, 6)}…` : category;
        return (
          <text key={index} x={cx} y={height - 6} textAnchor="middle" fontSize={fontSize - 1} fill={TEXT_SECONDARY_RAW}>
            {text}
          </text>
        );
      })}
      {kind === 'bar'
        ? categories.map((category, categoryIndex) => {
            const slotW = plot.w / categories.length;
            const groupW = Math.min(slotW * 0.72, 26 * series.length);
            const barW = Math.max(4, groupW / series.length - 2); // 相邻填充 2px 表面缝
            const groupX = plot.x + categoryIndex * slotW + (slotW - (barW + 2) * series.length + 2) / 2;
            return (
              <g key={categoryIndex}>
                {/* 命中区盖满整列（tooltip 命中目标大于马克） */}
                <rect
                  x={plot.x + categoryIndex * slotW}
                  y={plot.y}
                  width={slotW}
                  height={plot.h}
                  fill="transparent"
                  onMouseMove={(event) => showTip(event, categoryIndex)}
                  onMouseLeave={() => setTip(null)}
                  style={{ cursor: onPoint !== undefined ? 'pointer' : 'default' }}
                  onClick={() => {
                    const first = series[0];
                    if (onPoint !== undefined && first !== undefined) {
                      onPoint({ label: category, ...(series.length > 1 ? { series: first.name } : {}), value: first.values[categoryIndex] ?? 0 });
                    }
                  }}
                />
                {series.map((item, seriesIndex) => {
                  const value = item.values[categoryIndex] ?? 0;
                  const y1 = yOf(value);
                  const top = Math.min(y1, zeroY);
                  const barH = Math.max(1, Math.abs(zeroY - y1));
                  const x = groupX + seriesIndex * (barW + 2);
                  const r = Math.min(4, barW / 2);
                  const up = value >= 0;
                  // 4px 圆角只在数据端；基线端直角锚定
                  const path = up
                    ? `M${x},${top + barH} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${top + barH} Z`
                    : `M${x},${top} V${top + barH - r} Q${x},${top + barH} ${x + r},${top + barH} H${x + barW - r} Q${x + barW},${top + barH} ${x + barW},${top + barH - r} V${top} Z`;
                  return <path key={seriesIndex} d={path} fill={CHART_SERIES_COLORS[seriesIndex % MAX_SLICES]} pointerEvents="none" />;
                })}
                {directLabels && (
                  <text
                    x={plot.x + (categoryIndex + 0.5) * slotW}
                    y={Math.min(yOf(series[0]?.values[categoryIndex] ?? 0), zeroY) - 4}
                    textAnchor="middle"
                    fontSize={fontSize - 1}
                    fill={TEXT_SECONDARY_RAW}
                    fontFamily={FONT_UTILITY}
                    pointerEvents="none"
                  >
                    {fmt(series[0]?.values[categoryIndex] ?? 0)}
                  </text>
                )}
              </g>
            );
          })
        : series.map((item, seriesIndex) => {
            const color = CHART_SERIES_COLORS[seriesIndex % MAX_SLICES]!;
            const points = categories.map((_, index) => ({
              x: plot.x + ((index + 0.5) / categories.length) * plot.w,
              y: yOf(item.values[index] ?? 0),
            }));
            const d = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ');
            return (
              <g key={seriesIndex}>
                <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {points.map((point, index) => (
                  <g key={index}>
                    {/* 2px 表面环压重叠 + 小马克；命中目标 ≥8px */}
                    <circle cx={point.x} cy={point.y} r={3.5} fill={color} stroke={BG_CONTAINER_RAW} strokeWidth={2} pointerEvents="none" />
                    <circle
                      cx={point.x}
                      cy={point.y}
                      r={9}
                      fill="transparent"
                      onMouseMove={(event) => showTip(event, index)}
                      onMouseLeave={() => setTip(null)}
                      style={{ cursor: onPoint !== undefined ? 'pointer' : 'default' }}
                      onClick={() =>
                        onPoint?.({ label: categories[index] ?? '', ...(series.length > 1 ? { series: item.name } : {}), value: item.values[index] ?? 0 })
                      }
                    />
                  </g>
                ))}
              </g>
            );
          })}
    </svg>
  );
}

// ─── 饼图（>8 片折叠「其他」；2px 表面缝；图例带占比） ──────────

interface PieChartProps {
  chart: NormalizedChart;
  width: number;
  height: number;
  expanded: boolean;
  onPoint?: ChartCanvasProps['onPoint'];
  setTip: (tip: TipState) => void;
}

function PieChart({ chart, width, height, expanded, onPoint, setTip }: PieChartProps) {
  const first = chart.series[0];
  const slicesRaw = chart.categories
    .map((label, index) => ({ label, value: Math.max(0, first?.values[index] ?? 0) }))
    .filter((slice) => slice.value > 0);
  if (slicesRaw.length === 0 || first === undefined) {
    return <div style={{ fontSize: 12, color: TEXT_SECONDARY, padding: '12px 4px' }}>饼图需要非负的单序列数据。</div>;
  }
  // 分类槽位只有 8 个：第 8 起折叠为「其他」（绝不循环生成第 9 色）
  const sorted = [...slicesRaw].sort((a, b) => b.value - a.value);
  const kept = sorted.slice(0, slicesRaw.length > MAX_SLICES ? MAX_SLICES - 1 : MAX_SLICES);
  const rest = sorted.slice(kept.length);
  const slices = rest.length > 0 ? [...kept, { label: '其他', value: rest.reduce((sum, slice) => sum + slice.value, 0) }] : kept;
  const total = slices.reduce((sum, slice) => sum + slice.value, 0) || 1;
  const size = Math.min(expanded ? 260 : 170, height);
  const r = size / 2 - 4;
  const cx = size / 2;
  const cy = size / 2;
  let angle = -Math.PI / 2;
  const arcs = slices.map((slice, index) => {
    const sweep = (slice.value / total) * Math.PI * 2;
    const a0 = angle;
    angle += sweep;
    const a1 = angle;
    const large = sweep > Math.PI ? 1 : 0;
    const x0 = cx + r * Math.cos(a0);
    const y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    return {
      ...slice,
      d: slices.length === 1 ? `M${cx - r},${cy} a${r},${r} 0 1,0 ${r * 2},0 a${r},${r} 0 1,0 ${-r * 2},0` : `M${cx},${cy} L${x0},${y0} A${r},${r} 0 ${large} 1 ${x1},${y1} Z`,
      color: CHART_SERIES_COLORS[index % MAX_SLICES]!,
      pct: Math.round((slice.value / total) * 100),
    };
  });
  return (
    <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
      <svg width={size} height={size} role="img" style={{ flex: 'none', display: 'block' }}>
        {arcs.map((arc, index) => (
          <path
            key={index}
            d={arc.d}
            fill={arc.color}
            stroke={BG_CONTAINER_RAW}
            strokeWidth={2}
            style={{ cursor: onPoint !== undefined ? 'pointer' : 'default' }}
            onMouseMove={(event) => {
              const host = (event.currentTarget as SVGElement).closest('div');
              const rect = host?.getBoundingClientRect();
              if (rect === undefined) return;
              setTip({
                x: event.clientX - rect.left,
                y: event.clientY - rect.top,
                label: arc.label,
                rows: [{ name: '', value: `${fmt(arc.value)}${chart.unit}（${arc.pct}%）`, color: arc.color }],
              });
            }}
            onMouseLeave={() => setTip(null)}
            onClick={() => onPoint?.({ label: arc.label, value: arc.value })}
          />
        ))}
      </svg>
      {/* 图例带占比（低对比槽位的 relief：身份+数值在文字侧，色块只作对应） */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
        {arcs.map((arc) => (
          <span key={arc.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
            <span style={{ width: 9, height: 9, borderRadius: 2, background: arc.color, flex: 'none' }} />
            <span style={{ color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{arc.label}</span>
            <span style={{ color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, flex: 'none' }}>{arc.pct}%</span>
          </span>
        ))}
      </div>
    </div>
  );
}
