/**
 * 拖拽改尺寸 / 拖拽移位的通用 hook（全站所有可调边界共用一处实现）。
 *
 * - useDragResize：按下把手后水平/垂直拖动改一个尺寸值（min/max 夹紧；invert=把手在
 *   元素左/上侧时方向取反），拖拽期间 body 光标与选中禁用；结束时一次性回写。
 * - useDragMove：拖动元素本体改位置（视口内夹紧）。
 * 两者都只在 mouseup 时提交最终值（拖拽中的中间值走本地 state 即时渲染）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Point } from '../store/uiLayout';

export type ResizeAxis = 'x' | 'y';

export interface DragResizeOptions {
  value: number;
  min: number;
  max: number;
  axis: ResizeAxis;
  /** 把手在元素的起始侧（左/上）：鼠标向右/下拖 = 尺寸变小。 */
  invert?: boolean;
  onChange(next: number): void;
  onDoubleClick?(): void;
}

export interface DragResizeResult {
  /** 当前显示尺寸（拖拽中为实时值）。 */
  size: number;
  dragging: boolean;
  handleProps: {
    onMouseDown: (event: React.MouseEvent) => void;
    onDoubleClick?: () => void;
  };
}

function setBodyDragging(axis: ResizeAxis | 'move', on: boolean): void {
  document.body.style.cursor = on ? (axis === 'x' ? 'col-resize' : axis === 'y' ? 'row-resize' : 'grabbing') : '';
  document.body.style.userSelect = on ? 'none' : '';
}

export function useDragResize(options: DragResizeOptions): DragResizeResult {
  const { value, min, max, axis, invert = false, onChange, onDoubleClick } = options;
  const [live, setLive] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const latest = useRef(value);
  latest.current = value;

  const onMouseDown = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      const start = axis === 'x' ? event.clientX : event.clientY;
      const startValue = latest.current;
      let next = startValue;
      setDragging(true);
      setBodyDragging(axis, true);
      const onMove = (move: MouseEvent): void => {
        const delta = (axis === 'x' ? move.clientX : move.clientY) - start;
        next = Math.min(max, Math.max(min, startValue + (invert ? -delta : delta)));
        setLive(next);
      };
      const onUp = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        setDragging(false);
        setBodyDragging(axis, false);
        setLive(null);
        if (next !== startValue) onChange(next);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    },
    [axis, invert, max, min, onChange],
  );

  return {
    size: live ?? value,
    dragging,
    handleProps: { onMouseDown, ...(onDoubleClick !== undefined ? { onDoubleClick } : {}) },
  };
}

export interface DragMoveOptions {
  /** 当前位置（null=默认位，由调用方决定默认渲染位置）。 */
  position: Point | null;
  /** 默认位（position 为 null 时的起点；拖动从这里算增量）。 */
  fallback: Point;
  /** 元素尺寸（夹紧到视口内用）。 */
  size: { width: number; height: number };
  onChange(next: Point): void;
}

export interface DragMoveResult {
  position: Point;
  dragging: boolean;
  handleProps: { onMouseDown: (event: React.MouseEvent) => void };
}

/** 视口内夹紧（留 8px 边距，防止拖出屏幕拿不回来）。 */
function clampToViewport(point: Point, size: { width: number; height: number }): Point {
  const margin = 8;
  const maxX = Math.max(margin, window.innerWidth - size.width - margin);
  const maxY = Math.max(margin, window.innerHeight - size.height - margin);
  return { x: Math.min(maxX, Math.max(margin, point.x)), y: Math.min(maxY, Math.max(margin, point.y)) };
}

export function useDragMove(options: DragMoveOptions): DragMoveResult {
  const { position, fallback, size, onChange } = options;
  const [live, setLive] = useState<Point | null>(null);
  const [dragging, setDragging] = useState(false);
  const current = live ?? position ?? fallback;
  const currentRef = useRef(current);
  currentRef.current = current;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  // 视口缩小时把元素拉回可见区
  useEffect(() => {
    const onResize = (): void => {
      if (position === null) return;
      const clamped = clampToViewport(position, sizeRef.current);
      if (clamped.x !== position.x || clamped.y !== position.y) onChange(clamped);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [position, onChange]);

  const onMouseDown = useCallback(
    (event: React.MouseEvent) => {
      // 把手内的按钮/输入不触发拖动
      const target = event.target as HTMLElement;
      if (target.closest('button, input, textarea, a, [role="button"]') !== null) return;
      event.preventDefault();
      const startX = event.clientX;
      const startY = event.clientY;
      const origin = currentRef.current;
      let next = origin;
      setDragging(true);
      setBodyDragging('move', true);
      const onMove = (move: MouseEvent): void => {
        next = clampToViewport({ x: origin.x + move.clientX - startX, y: origin.y + move.clientY - startY }, sizeRef.current);
        setLive(next);
      };
      const onUp = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        setDragging(false);
        setBodyDragging('move', false);
        setLive(null);
        if (next !== origin) onChange(next);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    },
    [onChange],
  );

  return { position: current, dragging, handleProps: { onMouseDown } };
}
