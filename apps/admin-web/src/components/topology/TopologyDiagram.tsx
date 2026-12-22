/**
 * 链路拓扑 SVG 图（共享组件：拓扑页全量交互版 + Dashboard 缩略只读版）。
 *
 * 设计留痕（UI 规范 §8 · 蓝图风改版）：
 * - 主题=一滴音频从五轨到执行器会流过谁；受众=CPM-o Desktop 开发者/演练者；
 *   唯一任务=「一眼看清链路上每个模块此刻的状态，坏了的立刻跳出来」。
 * - 签名元素=这张按 architecture 数据流排布的实时拓扑本身；视觉语言对齐
 *   架构图的蓝图纸风格：深普鲁士蓝底 + 28px 网格、
 *   制图线矩形节点（1.2–1.6px 描边小圆角）、虚线箭头连接、SF Mono 标注、
 *   宋体图纸标题、底部 FIG 图注。图纸只管画布本身——外围工具条/抽屉/图例
 *   仍走控制台暖色主题，图纸是嵌在其中的一张「制图卡」。
 * - 状态色为深底重选（语义不变）：active=制图青、degraded=琥珀角标、
 *   disabled=淡线虚框、error=深底可读红 #ff7a6e、idle=默认制图线。
 * - 流动感：仅 ACTIVE 边做 dashoffset 流动动画（源自架构文档的 dash-flow），
 *   prefers-reduced-motion 下静止。
 * - 否决方向：力导向图库（布局即架构语义，固定坐标）；节点内嵌 sparkline。
 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useMessages } from '../../i18n/messages';
import type { TopologyEdge, TopologyNode, TopologyNodeStatus, TopologySnapshot } from '../../types/api';

// ─── 蓝图纸色板（与架构图的配色对齐；仅图纸内使用） ─

const BP_BG = '#0e2036';
const BP_PANEL = '#132a45';
const BP_LINE = '#3d6289';
const BP_LINE_SOFT = 'rgba(125,166,214,.28)';
const BP_INK = '#e9f1fb';
const BP_INK_DIM = '#a8c0da';
const BP_INK_FAINT = '#6d89a8';
const BP_AMBER = '#ffc351';
const BP_CYAN = '#8fd8cf';
const BP_RED = '#ff7a6e';
const BP_GRID = 'rgba(255,255,255,.025)';
const BP_MONO = '"SF Mono","JetBrains Mono",Menlo,Consolas,monospace';
const BP_SERIF = '"Songti SC","Noto Serif SC",serif';

// ─── 布局（固定坐标=架构语义；moduleId 与 core 契约对齐） ─────

const NODE_W = 168;
const NODE_H = 56;
const CENTER_W = 116;
const CENTER_H = 50;

interface NodeLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 简短展示名（节点框内空间有限，label 全称进能力卡）。 */
  short: string;
}

/** 泳道 y 基线。 */
const LANE_MAIN = 64;
const LANE_DELEGATE = 190;
const LANE_CENTERS = 322;
const LANE_BYPASS = 452;

export const TOPOLOGY_CANVAS = { width: 1072, height: 540 } as const;

const NODE_LAYOUTS: Record<string, NodeLayout> = {
  // 主链路：音频输入 → 会话接入 → 数据分发 → 语音模型；唤醒检测/输入过滤横插
  interaction: { x: 24, y: LANE_MAIN, w: NODE_W, h: NODE_H, short: '会话接入' },
  fork: { x: 260, y: LANE_MAIN, w: NODE_W, h: NODE_H, short: '数据分发' },
  'o5-adapter': { x: 496, y: LANE_MAIN, w: NODE_W, h: NODE_H, short: '语音模型（MiniCPM-o 5.5）' },
  'rule-gate': { x: 732, y: LANE_MAIN, w: NODE_W, h: NODE_H, short: '输入过滤/触发' },
  perception: { x: 732, y: LANE_DELEGATE, w: NODE_W, h: NODE_H, short: '唤醒·人脸检测' },
  // 后台任务支路：任务模型 → 命令执行 → 子智能体
  brain: { x: 496, y: LANE_DELEGATE, w: NODE_W, h: NODE_H, short: '任务模型' },
  executor: { x: 260, y: LANE_DELEGATE, w: NODE_W, h: NODE_H, short: '命令执行' },
  'agent-runner': { x: 24, y: LANE_DELEGATE, w: NODE_W, h: NODE_H, short: '子智能体' },
  // 八中心（任务模型的工具面板）
  'task-session': { x: 24, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '会话中心' },
  todo: { x: 156, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '待办' },
  cron: { x: 288, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '定时任务' },
  toolflow: { x: 420, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '工具流' },
  notes: { x: 552, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '笔记' },
  tools: { x: 684, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '工具注册表' },
  memory: { x: 816, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '记忆' },
  search: { x: 948, y: LANE_CENTERS, w: CENTER_W, h: CENTER_H, short: '搜索' },
  // MCP 服务（任务模型工具面的外部扩展；brain → mcp 委派边）——置于中缝，避开旁路/基座虚线框
  mcp: { x: 522, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: 'MCP 服务' },
  // 观测旁路泳道（左）+ 基座（右）
  metrics: { x: 24, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: '监控' },
  'wire-ledger': { x: 156, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: '通信记录' },
  developer: { x: 288, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: '运行日志' },
  sqlite: { x: 816, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: 'SQLite' },
  'config-center': { x: 948, y: LANE_BYPASS, w: CENTER_W, h: CENTER_H, short: '配置中心' },
};

// ─── 状态视觉（语义不变，深底蓝图适配色；文字+色点并示，不只靠颜色） ─────

interface StatusStyle {
  border: string;
  fill: string;
  dot: string;
  text: string;
  subText: string;
  label: string;
  /** disabled 用虚线描边（线型编码，不只靠颜色）。 */
  dash?: string;
}

export const NODE_STATUS_META: Record<TopologyNodeStatus, StatusStyle> = {
  active: {
    border: BP_CYAN,
    fill: 'rgba(143,216,207,.10)',
    dot: BP_CYAN,
    text: BP_INK,
    subText: BP_CYAN,
    label: '在岗',
  },
  idle: {
    border: BP_LINE,
    fill: BP_PANEL,
    dot: BP_INK_FAINT,
    text: BP_INK_DIM,
    subText: BP_INK_FAINT,
    label: '空闲',
  },
  degraded: {
    border: BP_AMBER,
    fill: 'rgba(255,195,81,.08)',
    dot: BP_AMBER,
    text: BP_INK,
    subText: BP_AMBER,
    label: '降级',
  },
  disabled: {
    border: BP_LINE_SOFT,
    fill: 'rgba(255,255,255,.015)',
    dot: BP_INK_FAINT,
    text: BP_INK_FAINT,
    subText: BP_INK_FAINT,
    label: '停用',
    dash: '5 4',
  },
  error: {
    border: BP_RED,
    fill: 'rgba(255,122,110,.10)',
    dot: BP_RED,
    text: BP_INK,
    subText: BP_RED,
    label: '故障',
  },
};

/** 边样式：线型编码类型（不只靠颜色）——主水路长划 / 委派虚线 / 旁路点线。 */
const EDGE_STYLE: Record<TopologyEdge['kind'], { stroke: string; dash: string; width: number; marker: string }> = {
  main: { stroke: BP_INK_DIM, dash: '9 5', width: 1.6, marker: 'bp-arrow-main' },
  delegate: { stroke: BP_LINE, dash: '6 4', width: 1.3, marker: 'bp-arrow-delegate' },
  bypass: { stroke: BP_LINE_SOFT, dash: '2 4', width: 1.2, marker: 'bp-arrow-bypass' },
};

interface Point {
  x: number;
  y: number;
}

/** 起终锚点：按相对位置取节点边中点（水平优先，跨泳道走上下边）。 */
function anchors(from: NodeLayout, to: NodeLayout): { a: Point; b: Point } {
  const fromCx = from.x + from.w / 2;
  const fromCy = from.y + from.h / 2;
  const toCx = to.x + to.w / 2;
  const toCy = to.y + to.h / 2;
  const dx = toCx - fromCx;
  const dy = toCy - fromCy;
  if (Math.abs(dy) <= from.h) {
    // 同泳道：左右边水平出入
    return dx >= 0
      ? { a: { x: from.x + from.w, y: fromCy }, b: { x: to.x, y: toCy } }
      : { a: { x: from.x, y: fromCy }, b: { x: to.x + to.w, y: toCy } };
  }
  // 跨泳道：上下边垂直出入
  return dy >= 0
    ? { a: { x: fromCx, y: from.y + from.h }, b: { x: toCx, y: to.y } }
    : { a: { x: fromCx, y: from.y }, b: { x: toCx, y: to.y + to.h } };
}

function edgePath(a: Point, b: Point): string {
  const horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
  if (horizontal) {
    const mx = (a.x + b.x) / 2;
    return `M ${a.x} ${a.y} C ${mx} ${a.y}, ${mx} ${b.y}, ${b.x} ${b.y}`;
  }
  const my = (a.y + b.y) / 2;
  return `M ${a.x} ${a.y} C ${a.x} ${my}, ${b.x} ${my}, ${b.x} ${b.y}`;
}

// ─── 图纸外壳（蓝图纸：深蓝底 + 网格 + 宋体标题 + FIG 图注） ─────

/** 图纸内嵌样式：dash-flow 流动动画（仅 ACTIVE 边挂类），减动效下静止。 */
const SHEET_CSS = `
@keyframes cpm-bp-flow { to { stroke-dashoffset: -28; } }
.cpm-bp-flow { animation: cpm-bp-flow 1.6s linear infinite; }
@media (prefers-reduced-motion: reduce) { .cpm-bp-flow { animation: none; } }
`;

function BlueprintSheet({
  mini,
  title,
  caption,
  children,
}: {
  mini: boolean;
  title?: string;
  caption: string;
  children: ReactNode;
}) {
  const m = useMessages();
  const grid = mini ? 14 : 28;
  return (
    <div
      style={{
        background: `linear-gradient(${BP_GRID} 1px, transparent 1px), linear-gradient(90deg, ${BP_GRID} 1px, transparent 1px), ${BP_BG}`,
        backgroundSize: `${grid}px ${grid}px, ${grid}px ${grid}px, auto`,
        border: `1px solid ${BP_LINE_SOFT}`,
        borderRadius: 6,
        padding: mini ? '10px 12px 8px' : '18px 20px 12px',
        overflow: 'hidden',
      }}
    >
      <style>{SHEET_CSS}</style>
      {title !== undefined && (
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 10,
            paddingBottom: 10,
            borderBottom: `1px solid ${BP_LINE_SOFT}`,
          }}
        >
          <span style={{ fontFamily: BP_SERIF, fontSize: 17, fontWeight: 700, letterSpacing: '.02em', color: BP_INK }}>
            {title}
          </span>
          <span style={{ fontFamily: BP_MONO, fontSize: 11, letterSpacing: '.22em', color: BP_INK_FAINT }}>
            {`${m.common.appNameUpper} · LIVE`}
          </span>
        </div>
      )}
      {children}
      <div
        style={{
          fontFamily: BP_MONO,
          fontSize: mini ? 10 : 11.5,
          letterSpacing: '.12em',
          color: BP_INK_FAINT,
          textAlign: 'center',
          marginTop: mini ? 6 : 10,
        }}
      >
        {caption}
      </div>
    </div>
  );
}

/** 蓝图风状态图例行（拓扑页图纸下方用；语义与 NODE_STATUS_META 一致）。 */
export function TopologyBlueprintLegend() {
  const items: { key: TopologyNodeStatus; extra?: string }[] = [
    { key: 'active' },
    { key: 'idle' },
    { key: 'degraded' },
    { key: 'disabled' },
    { key: 'error' },
  ];
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 18,
        background: BP_PANEL,
        border: `1px solid ${BP_LINE_SOFT}`,
        borderRadius: 6,
        padding: '8px 14px',
        marginTop: 8,
        fontFamily: BP_MONO,
        fontSize: 11,
        color: BP_INK_DIM,
      }}
    >
      {items.map(({ key }) => {
        const meta = NODE_STATUS_META[key];
        return (
          <span key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <svg width={22} height={12} aria-hidden>
              <rect
                x={1}
                y={1}
                width={20}
                height={10}
                rx={2}
                fill={meta.fill}
                stroke={meta.border}
                strokeWidth={1.4}
                strokeDasharray={meta.dash}
              />
            </svg>
            <span style={{ color: meta.text === BP_INK ? BP_INK_DIM : meta.text }}>
              {meta.label} {key.toUpperCase()}
            </span>
          </span>
        );
      })}
    </div>
  );
}

// ─── 组件 ────────────────────────────────────────────────────

export interface TopologyDiagramProps {
  snapshot: TopologySnapshot;
  /** 缩略只读版（Dashboard）：隐藏边标签/detail，整体安静。 */
  mini?: boolean;
  /** 点节点回调（全量版弹能力卡）。 */
  onNodeClick?: (node: TopologyNode) => void;
  /** 高亮节点（能力卡当前打开的模块）。 */
  selectedModuleId?: string;
}

export function TopologyDiagram({ snapshot, mini = false, onNodeClick, selectedModuleId }: TopologyDiagramProps) {
  const nodesById = useMemo(() => new Map(snapshot.nodes.map((node) => [node.moduleId, node])), [snapshot.nodes]);
  const interactive = onNodeClick !== undefined;
  const { width, height } = TOPOLOGY_CANVAS;

  const svg = (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role={interactive ? 'group' : 'img'}
      aria-label="链路拓扑：主链路 / 后台任务支路 / 八中心 / 观测旁路"
      style={{ width: '100%', display: 'block' }}
    >
      <defs>
        {(
          [
            ['bp-arrow-main', BP_INK_DIM],
            ['bp-arrow-delegate', BP_LINE],
            ['bp-arrow-bypass', BP_LINE_SOFT],
            ['bp-arrow-active', BP_CYAN],
          ] as const
        ).map(([id, color]) => (
          <marker key={id} id={id} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
            <path d="M 0.5 0.8 L 7.5 4 L 0.5 7.2" fill="none" stroke={color} strokeWidth={1.2} />
          </marker>
        ))}
      </defs>

      {/* 泳道底框：观测旁路（红线⑦ 永不反噬）与基座——制图虚线框，不是装饰 */}
      <rect x={12} y={LANE_BYPASS - 34} width={404} height={104} rx={3} fill="rgba(255,255,255,.02)" stroke={BP_LINE_SOFT} strokeWidth={1} strokeDasharray="4 4" />
      <text x={24} y={LANE_BYPASS - 14} fontSize={10.5} fill={BP_INK_FAINT} fontFamily={BP_MONO} letterSpacing=".08em">
        观测旁路 · 永不反噬主链
      </text>
      <rect x={804} y={LANE_BYPASS - 34} width={272} height={104} rx={3} fill="rgba(255,255,255,.02)" stroke={BP_LINE_SOFT} strokeWidth={1} strokeDasharray="4 4" />
      <text x={816} y={LANE_BYPASS - 14} fontSize={10.5} fill={BP_INK_FAINT} fontFamily={BP_MONO} letterSpacing=".08em">
        基座
      </text>

      {/* 泳道眉题（结构即信息） */}
      {!mini && (
        <>
          <text x={24} y={LANE_MAIN - 18} fontSize={10.5} fill={BP_INK_FAINT} fontFamily={BP_MONO} letterSpacing=".08em">
            主链路（音频输入 → 归一 → 语音模型，音频时钟所在）
          </text>
          <text x={24} y={LANE_DELEGATE - 14} fontSize={10.5} fill={BP_INK_FAINT} fontFamily={BP_MONO} letterSpacing=".08em">
            后台任务支路（delegate_task → 任务模型 → 命令执行）
          </text>
          <text x={24} y={LANE_CENTERS - 14} fontSize={10.5} fill={BP_INK_FAINT} fontFamily={BP_MONO} letterSpacing=".08em">
            八中心（任务模型的工具面板）
          </text>
        </>
      )}

      {/* 边（先画线再画节点，节点盖住线头） */}
      {snapshot.edges.map((edge) => {
        const from = NODE_LAYOUTS[edge.from];
        const to = NODE_LAYOUTS[edge.to];
        if (from === undefined || to === undefined) return null;
        const fromNode = nodesById.get(edge.from);
        const toNode = nodesById.get(edge.to);
        // 流动动画：仅两端都在岗的边（ACTIVE 链路），减动效下由 CSS 关闭
        const isActiveFlow = fromNode?.status === 'active' && toNode?.status === 'active';
        const base = EDGE_STYLE[edge.kind];
        const stroke = isActiveFlow ? BP_CYAN : base.stroke;
        const marker = isActiveFlow ? 'bp-arrow-active' : base.marker;
        const { a, b } = anchors(from, to);
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        return (
          <g key={edge.id}>
            <path
              className={isActiveFlow ? 'cpm-bp-flow' : undefined}
              d={edgePath(a, b)}
              fill="none"
              stroke={stroke}
              strokeWidth={base.width}
              strokeDasharray={base.dash}
              markerEnd={`url(#${marker})`}
              opacity={0.95}
            />
            {!mini && edge.metric !== undefined && (
              <g>
                <rect x={midX - 44} y={midY - 9} width={88} height={18} rx={2} fill={BP_PANEL} stroke={BP_LINE} strokeWidth={1} />
                <text x={midX} y={midY + 4} fontSize={10} textAnchor="middle" fontFamily={BP_MONO} fill={BP_CYAN}>
                  {edge.metric.label} {edge.metric.value}
                </text>
              </g>
            )}
            {!mini && edge.metric === undefined && edge.label !== undefined && edge.kind === 'main' && (
              <text x={midX} y={midY - 5} fontSize={9.5} textAnchor="middle" fontFamily={BP_MONO} fill={BP_INK_FAINT}>
                {edge.label}
              </text>
            )}
          </g>
        );
      })}

      {/* 节点：制图线矩形，SF Mono 标注 */}
      {snapshot.nodes.map((node) => {
        const layout = NODE_LAYOUTS[node.moduleId];
        if (layout === undefined) return null;
        const meta = NODE_STATUS_META[node.status] ?? NODE_STATUS_META.idle;
        const selected = node.moduleId === selectedModuleId;
        const compact = layout.h <= CENTER_H;
        const emphasized = node.status === 'active' || node.status === 'error' || node.status === 'degraded';
        return (
          <g
            key={node.moduleId}
            role={interactive ? 'button' : undefined}
            tabIndex={interactive ? 0 : undefined}
            aria-label={`${node.label}：${meta.label}${node.mode !== undefined ? `（${node.mode} 档）` : ''}`}
            style={interactive ? { cursor: 'pointer', outline: 'none' } : undefined}
            onClick={interactive ? () => onNodeClick(node) : undefined}
            onKeyDown={
              interactive
                ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onNodeClick(node);
                    }
                  }
                : undefined
            }
          >
            {/* 悬停对照内部名（改名处工程对照：显示名 · moduleId） */}
            <title>{`${node.label} · ${node.moduleId}`}</title>
            <rect
              x={layout.x}
              y={layout.y}
              width={layout.w}
              height={layout.h}
              rx={3}
              fill={meta.fill}
              stroke={selected ? BP_AMBER : meta.border}
              strokeWidth={selected ? 2 : emphasized ? 1.6 : 1.2}
              strokeDasharray={selected ? undefined : meta.dash}
            />
            {/* degraded：右上琥珀角标（几何编码，不只靠颜色） */}
            {node.status === 'degraded' && (
              <path
                d={`M ${layout.x + layout.w - 14} ${layout.y} L ${layout.x + layout.w} ${layout.y} L ${layout.x + layout.w} ${layout.y + 14} Z`}
                fill={BP_AMBER}
              />
            )}
            <circle cx={layout.x + 13} cy={layout.y + (compact ? 17 : 19)} r={3.5} fill={meta.dot} />
            <text
              x={layout.x + 23}
              y={layout.y + (compact ? 21 : 23)}
              fontSize={compact ? 11 : 12}
              fontWeight={600}
              fontFamily={BP_MONO}
              fill={meta.text}
              opacity={node.status === 'disabled' ? 0.85 : 1}
            >
              {layout.short}
            </text>
            <text
              x={layout.x + 23}
              y={layout.y + (compact ? 38 : 42)}
              fontSize={10}
              fontFamily={BP_MONO}
              fill={meta.subText}
              letterSpacing=".04em"
            >
              {node.status === 'error' ? '⚠ ' : ''}
              {meta.label}
              {node.mode !== undefined ? ` · ${node.mode}` : ''}
            </text>
          </g>
        );
      })}
    </svg>
  );

  return (
    <BlueprintSheet
      mini={mini}
      title={mini ? undefined : '实时链路拓扑图'}
      caption={mini ? 'FIG.LIVE — 实时链路' : 'FIG.LIVE — 实时链路 · 每 2s 刷新 · 点节点看能力卡'}
    >
      {svg}
    </BlueprintSheet>
  );
}
