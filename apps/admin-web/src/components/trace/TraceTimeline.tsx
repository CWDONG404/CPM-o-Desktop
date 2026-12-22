/**
 * Wire 时间轴画布（本页签名元素）：x=时间，泳道=direction×eventType 家族
 * （上行在上、下行在下）。交互语
 * 汇（滚轮缩放/拖拽平移/点击选中），零依赖重写。
 *
 * 性能护栏：所有重绘统一走 rAF 合帧；画布 CSS 宽上限 CANVAS_MAX_WIDTH、
 * dpr 上限 2——事件再多每帧至多画 TRACE_EVENTS_MAX 个 rect。无任何补间
 * 动效（天然满足 prefers-reduced-motion）。
 *
 * 设计留痕：试过每泳道自适应高度与悬停 tooltip，前者让 9 泳道跳动、后者
 * 与列表职责重复，均否决——详情一律走点击选中 + 右侧面板。
 */
import { useCallback, useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Typography } from 'antd';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, BORDER_SUBTLE_RAW, FONT_UTILITY, SURFACE_SUBTLE_RAW, TEXT_SECONDARY_RAW } from '../../theme/tokens';
import {
  TRACE_LANES,
  UNACKED_COLOR,
  chooseTickMs,
  classifyLane,
  formatClock,
  formatRelativeMs,
  laneIndexOf,
  type TraceEvent,
} from './traceModel';

const LANE_HEIGHT = 20;
const AXIS_HEIGHT = 24;
const LABEL_WIDTH = 118;
/** 画布渲染宽度上限（超宽显示器不放大绘制成本）。 */
const CANVAS_MAX_WIDTH = 1600;
const CANVAS_HEIGHT = AXIS_HEIGHT + TRACE_LANES.length * LANE_HEIGHT;
const MIN_SPAN_MS = 200;
const HIT_SLOP_PX = 3;
const FONT_LABEL = `11px ${FONT_UTILITY}`;

interface ViewRange {
  start: number;
  end: number;
}

interface HitRect {
  x0: number;
  x1: number;
  lane: number;
  key: string;
}

export interface TraceTimelineProps {
  events: TraceEvent[];
  selectedKey: string | null;
  unackedKeys: Set<string>;
  onSelect: (key: string) => void;
}

export function TraceTimeline({ events, selectedKey, unackedKeys, onSelect }: TraceTimelineProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef({ events, selectedKey, unackedKeys });
  const dataRef = useRef<ViewRange | null>(null);
  const viewRef = useRef<ViewRange | null>(null);
  /** 用户缩放/平移过即锁定视口，不再随数据自动 fit（双击复位）。 */
  const lockRef = useRef(false);
  const widthRef = useRef(600);
  const dprRef = useRef(1);
  const hitsRef = useRef<HitRect[]>([]);
  const rafRef = useRef<number | undefined>(undefined);
  const dragRef = useRef<{ x: number; moved: boolean } | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const width = widthRef.current;
    const plotWidth = width - LABEL_WIDTH;
    ctx.setTransform(dprRef.current, 0, 0, dprRef.current, 0, 0);
    ctx.clearRect(0, 0, width, CANVAS_HEIGHT);

    // 泳道底与标签列。
    ctx.fillStyle = SURFACE_SUBTLE_RAW;
    ctx.fillRect(0, 0, LABEL_WIDTH, CANVAS_HEIGHT);
    ctx.font = FONT_LABEL;
    ctx.textBaseline = 'middle';
    TRACE_LANES.forEach((lane, index) => {
      const y = AXIS_HEIGHT + index * LANE_HEIGHT;
      ctx.strokeStyle = BORDER_SUBTLE_RAW;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(width, y + 0.5);
      ctx.stroke();
      ctx.fillStyle = TEXT_SECONDARY_RAW;
      ctx.fillText(lane.label, 8, y + LANE_HEIGHT / 2, LABEL_WIDTH - 14);
    });

    const view = viewRef.current;
    const data = dataRef.current;
    const current = stateRef.current;
    hitsRef.current = [];

    if (view === null || data === null || current.events.length === 0) {
      ctx.fillStyle = TEXT_SECONDARY_RAW;
      ctx.fillText('暂无事件——选择会话，或开着「跟随实时」等新事件进来', LABEL_WIDTH + 12, AXIS_HEIGHT + LANE_HEIGHT * 2);
      return;
    }

    const span = view.end - view.start;
    const xOf = (ts: number) => LABEL_WIDTH + ((ts - view.start) / span) * plotWidth;

    // 时间刻度：相对会话起点的刻度线 + 左端绝对时钟。
    const tick = chooseTickMs(span, plotWidth);
    ctx.fillStyle = TEXT_SECONDARY_RAW;
    for (let t = Math.ceil(view.start / tick) * tick; t <= view.end; t += tick) {
      const x = xOf(t);
      if (x < LABEL_WIDTH) continue;
      ctx.strokeStyle = SURFACE_SUBTLE_RAW;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, AXIS_HEIGHT);
      ctx.lineTo(x + 0.5, CANVAS_HEIGHT);
      ctx.stroke();
      ctx.fillText(formatRelativeMs(t - data.start), x + 3, AXIS_HEIGHT / 2, 72);
    }
    ctx.fillText(formatClock(view.start), 8, AXIS_HEIGHT / 2, LABEL_WIDTH - 14);

    // 事件 mark：普通事件 2px 竖条；媒体聚合泳道画淡色跨度块。
    let selectedRect: { x: number; w: number; y: number } | null = null;
    for (const event of current.events) {
      if (event.spanEnd < view.start || event.spanStart > view.end) continue;
      const laneId = classifyLane(event.direction, event.eventType);
      const laneIdx = laneIndexOf(laneId);
      const lane = TRACE_LANES[laneIdx];
      if (lane === undefined) continue;
      const y = AXIS_HEIGHT + laneIdx * LANE_HEIGHT;
      const x0 = xOf(event.spanStart);
      const w = Math.max(lane.faded ? 3 : 2, xOf(event.spanEnd) - x0);
      const unacked = event.committed === false || current.unackedKeys.has(event.key);
      ctx.globalAlpha = lane.faded ? 0.35 : 1;
      ctx.fillStyle = unacked ? UNACKED_COLOR : lane.color;
      ctx.fillRect(x0, y + (lane.faded ? 4 : 3), w, LANE_HEIGHT - (lane.faded ? 8 : 6));
      ctx.globalAlpha = 1;
      hitsRef.current.push({ x0, x1: x0 + w, lane: laneIdx, key: event.key });
      if (event.key === current.selectedKey) selectedRect = { x: x0, w, y };
    }
    if (selectedRect !== null) {
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(selectedRect.x - 2, selectedRect.y + 1.5, selectedRect.w + 4, LANE_HEIGHT - 3);
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      ctx.moveTo(selectedRect.x + selectedRect.w / 2, AXIS_HEIGHT);
      ctx.lineTo(selectedRect.x + selectedRect.w / 2, CANVAS_HEIGHT);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }, []);

  const schedule = useCallback(() => {
    if (rafRef.current !== undefined) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = undefined;
      draw();
    });
  }, [draw]);

  const fitAll = useCallback(() => {
    const data = dataRef.current;
    if (data === null) {
      viewRef.current = null;
      return;
    }
    const pad = Math.max((data.end - data.start) * 0.02, 100);
    viewRef.current = { start: data.start - pad, end: data.end + pad };
  }, []);

  // 数据/选中变化：更新引用、重算数据范围，未锁定时自动 fit。
  useEffect(() => {
    stateRef.current = { events, selectedKey, unackedKeys };
    if (events.length === 0) {
      dataRef.current = null;
      viewRef.current = null;
      lockRef.current = false;
    } else {
      let start = Infinity;
      let end = -Infinity;
      for (const event of events) {
        if (event.spanStart < start) start = event.spanStart;
        if (event.spanEnd > end) end = event.spanEnd;
      }
      dataRef.current = { start, end: Math.max(end, start + 1000) };
      if (!lockRef.current || viewRef.current === null) fitAll();
    }
    schedule();
  }, [events, selectedKey, unackedKeys, fitAll, schedule]);

  // 外部选中（列表点击 / 键盘）落在视口外时平移居中。
  useEffect(() => {
    if (selectedKey === null) return;
    const view = viewRef.current;
    const event = events.find((item) => item.key === selectedKey);
    if (view === null || event === undefined) return;
    if (event.spanEnd < view.start || event.spanStart > view.end) {
      const span = view.end - view.start;
      viewRef.current = { start: event.spanStart - span / 2, end: event.spanStart + span / 2 };
      schedule();
    }
  }, [selectedKey, events, schedule]);

  // 容器尺寸 → 画布尺寸（宽上限 + dpr 上限 2）。
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (wrap === null || canvas === null) return undefined;
    const observer = new ResizeObserver(() => {
      const width = Math.max(320, Math.min(wrap.clientWidth - 24, CANVAS_MAX_WIDTH));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      widthRef.current = width;
      dprRef.current = dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${CANVAS_HEIGHT}px`;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(CANVAS_HEIGHT * dpr);
      schedule();
    });
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [schedule]);

  // 滚轮缩放需 preventDefault（React 合成 wheel 是 passive 的），走原生监听。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return undefined;
    const onWheel = (raw: WheelEvent) => {
      const view = viewRef.current;
      const data = dataRef.current;
      if (view === null || data === null) return;
      raw.preventDefault();
      const plotWidth = Math.max(1, widthRef.current - LABEL_WIDTH);
      const ratio = Math.min(1, Math.max(0, (raw.offsetX - LABEL_WIDTH) / plotWidth));
      const span = view.end - view.start;
      const maxSpan = Math.max((data.end - data.start) * 4, 60_000);
      const nextSpan = Math.min(Math.max(span * (raw.deltaY > 0 ? 1.25 : 0.8), MIN_SPAN_MS), maxSpan);
      const anchor = view.start + span * ratio;
      viewRef.current = { start: anchor - nextSpan * ratio, end: anchor + nextSpan * (1 - ratio) };
      lockRef.current = true;
      schedule();
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [schedule]);

  useEffect(
    () => () => {
      if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { x: event.clientX, moved: false };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    const view = viewRef.current;
    if (drag === null || view === null) return;
    const dx = event.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) <= 2) return;
    drag.moved = true;
    drag.x = event.clientX;
    const msPerPx = (view.end - view.start) / Math.max(1, widthRef.current - LABEL_WIDTH);
    viewRef.current = { start: view.start - dx * msPerPx, end: view.end - dx * msPerPx };
    lockRef.current = true;
    schedule();
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag === null || drag.moved) return;
    const { offsetX, offsetY } = event.nativeEvent;
    const lane = Math.floor((offsetY - AXIS_HEIGHT) / LANE_HEIGHT);
    let best: { key: string; distance: number } | null = null;
    for (const hit of hitsRef.current) {
      if (hit.lane !== lane || offsetX < hit.x0 - HIT_SLOP_PX || offsetX > hit.x1 + HIT_SLOP_PX) continue;
      const distance = Math.abs(offsetX - (hit.x0 + hit.x1) / 2);
      if (best === null || distance < best.distance) best = { key: hit.key, distance };
    }
    if (best !== null) onSelect(best.key);
  };

  const onDoubleClick = () => {
    lockRef.current = false;
    fitAll();
    schedule();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const list = stateRef.current.events;
    if (list.length === 0) return;
    event.preventDefault();
    const index = stateRef.current.selectedKey === null ? -1 : list.findIndex((item) => item.key === stateRef.current.selectedKey);
    const next =
      event.key === 'ArrowLeft'
        ? Math.max(0, index <= 0 ? 0 : index - 1)
        : Math.min(list.length - 1, index + 1);
    const target = list[next];
    if (target !== undefined) onSelect(target.key);
  };

  return (
    <div
      ref={wrapRef}
      style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 8, padding: '8px 12px 4px' }}
    >
      <canvas
        ref={canvasRef}
        tabIndex={0}
        role="img"
        aria-label="wire 事件时间轴：横轴时间，泳道按方向与事件类型分组；左右方向键逐事件移动选中"
        style={{ display: 'block', cursor: 'grab', touchAction: 'none', outlineColor: ACCENT }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
      />
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        滚轮缩放 · 拖拽平移 · 点击选中 · 双击复位 · ←/→ 逐事件
      </Typography.Text>
    </div>
  );
}
