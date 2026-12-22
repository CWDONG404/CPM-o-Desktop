/**
 * 指令操作覆盖层（/overlay）的纯基础层：类型、暖橙配色、颜色解析、缓动/二次贝塞尔、折线工具与显示器坐标换算。
 * 不碰 DOM，覆盖层状态机、绘制器和 test/overlay-state.test.ts 共用。
 *
 * 坐标约定：协议里的坐标是全局桌面「点」（主屏左上角为原点）；本页覆盖某个显示器，原点由 URL 的 ox/oy 给出，
 * 本地坐标 = 全局坐标 - (ox, oy)。窗口 CSS 像素 = 点。
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 0–255 通道 + 0–1 透明度。 */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface OverlayOrigin {
  ox: number;
  oy: number;
}

export interface OverlayLayout extends OverlayOrigin {
  /** 视口宽（点）。 */
  width: number;
  /** 视口高（点）。 */
  height: number;
  reduceMotion: boolean;
}

export interface ParsedOverlayParams {
  ox: number;
  oy: number;
  w?: number;
  h?: number;
}

// ─── 配色 ────────────────────────────────────────────────────

/** 覆盖层主色：暖橙（与桌宠 freefall 的青/紫区分开）。 */
export const OVERLAY_ACCENT = '#FF7A3D';
export const OVERLAY_ACCENT_HI = '#FFD9BD';
export const OVERLAY_ACCENT_LO = '#E0561A';
export const OVERLAY_SUCCESS = '#30D158';
export const OVERLAY_WARN = '#FFB020';
export const OVERLAY_ERROR = '#FF453A';
export const OVERLAY_INFO = '#9BA3B4';
export const OVERLAY_GLASS = 'rgba(20, 22, 28, 0.88)';
export const OVERLAY_GLASS_BORDER = 'rgba(255, 255, 255, 0.14)';

/** 墨迹颜色名（与 packages/core/src/plugins/cua/draw.ts 的 COLORS 同表）。 */
export const OVERLAY_COLORS: Record<string, string> = {
  red: '#FF453A',
  orange: '#FF7A3D',
  yellow: '#FFD60A',
  green: '#30D158',
  mint: '#63E6BE',
  teal: '#2DD4BF',
  cyan: '#32D8F0',
  blue: '#0A84FF',
  indigo: '#5E5CE6',
  purple: '#BF5AF2',
  pink: '#FF375F',
  brown: '#A2845E',
  gray: '#8E8E93',
  white: '#F5F5F7',
  black: '#000000',
};

export const OVERLAY_COLOR_NAMES: readonly string[] = Object.keys(OVERLAY_COLORS);

const HEX_COLOR_RE = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function hexToRgba(hex: string): Rgba {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const alphaByte = hex.length === 9 ? parseInt(hex.slice(7, 9), 16) : 255;
  return { r: clampChannel(r), g: clampChannel(g), b: clampChannel(b), a: alphaByte / 255 };
}

function parseColorStrict(input: unknown): Rgba | undefined {
  if (typeof input !== 'string') return undefined;
  const s = input.trim().toLowerCase();
  const named = OVERLAY_COLORS[s];
  if (named !== undefined) return hexToRgba(named);
  if (HEX_COLOR_RE.test(s)) return hexToRgba(s);
  return undefined;
}

/** 颜色名或 #RRGGBB / #RRGGBBAA → RGBA；认不出退回 fallback（缺省暖橙）。 */
export function parseColor(input: string | undefined | null, fallback: string = OVERLAY_ACCENT): Rgba {
  const direct = parseColorStrict(input);
  if (direct !== undefined) return direct;
  const fb = parseColorStrict(fallback);
  return fb ?? { r: 255, g: 122, b: 61, a: 1 };
}

/** RGBA → canvas 可用的 `rgba(r, g, b, a)` 字符串（alpha 与传入的倍数相乘并收进 0–1）。 */
export function rgbaString(color: Rgba, alpha: number = 1): string {
  const a = clamp01(color.a * alpha);
  const rounded = Math.round(a * 1000) / 1000;
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${rounded})`;
}

// ─── 缓动与几何 ──────────────────────────────────────────────

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function easeOutCubic(t: number): number {
  const x = clamp01(t);
  return 1 - Math.pow(1 - x, 3);
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * 从 from 到 to 的弧线控制点：中点沿法线偏移 height = min(长度 × ratio, maxHeight)。
 * 法线统一取「向上/向右」那一侧（水平移动向上拱，垂直移动向右拱），保证弧线视觉方向一致。
 */
export function arcControlPoint(from: Point, to: Point, ratio: number, maxHeight: number): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  const mid: Point = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  if (len < 1e-6) return mid;
  const height = Math.min(len * ratio, maxHeight);
  let nx = -dy / len;
  let ny = dx / len;
  if (ny > 0 || (ny === 0 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }
  return { x: mid.x + nx * height, y: mid.y + ny * height };
}

/** 光标飞行弧高上限与比例（弧高 = min(距离*0.22, 110pt)）。 */
export const CURSOR_ARC_RATIO = 0.22;
export const CURSOR_ARC_MAX = 110;
/** 光标飞行速度：距离 / 900（秒），时长夹在 0.55–1.2 秒。 */
export const CURSOR_SPEED_PT_PER_S = 900;
export const CURSOR_MIN_FLIGHT_MS = 550;
export const CURSOR_MAX_FLIGHT_MS = 1200;
/** 飞行中朝切线的最大倾斜角。 */
export const CURSOR_TILT_MAX_RAD = (35 * Math.PI) / 180;
export const CURSOR_TRAIL_INTERVAL_MS = 22;
export const CURSOR_TRAIL_MAX_POINTS = 12;
export const CURSOR_TRAIL_FADE_MS = 420;
export const CURSOR_DOCK_RIGHT = 72;
export const CURSOR_DOCK_BOTTOM = 64;

export function cursorArcControl(from: Point, to: Point): Point {
  return arcControlPoint(from, to, CURSOR_ARC_RATIO, CURSOR_ARC_MAX);
}

export function cursorFlightDurationMs(from: Point, to: Point): number {
  const dist = distance(from, to);
  if (dist < 0.5) return 0;
  return Math.round(clamp((dist / CURSOR_SPEED_PT_PER_S) * 1000, CURSOR_MIN_FLIGHT_MS, CURSOR_MAX_FLIGHT_MS));
}

export function quadraticPoint(p0: Point, control: Point, p1: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * control.x + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * control.y + t * t * p1.y,
  };
}

/** 二次贝塞尔在参数 t 处的导数（切线方向向量，未归一化）。 */
export function quadraticTangent(p0: Point, control: Point, p1: Point, t: number): Point {
  return {
    x: 2 * (1 - t) * (control.x - p0.x) + 2 * t * (p1.x - control.x),
    y: 2 * (1 - t) * (control.y - p0.y) + 2 * t * (p1.y - control.y),
  };
}

/** 在二次贝塞尔上均匀采样 count 个点（含首尾；count <= 1 时只返回起点）。 */
export function sampleQuadratic(p0: Point, control: Point, p1: Point, count: number): Point[] {
  if (count <= 1) return [{ ...p0 }];
  const out: Point[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(quadraticPoint(p0, control, p1, i / (count - 1)));
  }
  return out;
}

// ─── 折线工具 ────────────────────────────────────────────────

export function polylineLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) continue;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

/** 折线按总长度比例截取前 progress 段（含插值出的末点；progress <= 0 只留首点）。 */
export function partialPolyline(points: readonly Point[], progress: number): Point[] {
  if (points.length === 0) return [];
  const first = points[0];
  if (first === undefined) return [];
  const p = clamp01(progress);
  if (p <= 0 || points.length === 1) return [{ ...first }];
  if (p >= 1) return points.map((pt) => ({ ...pt }));
  const total = polylineLength(points);
  if (total <= 0) return [{ ...first }];
  const target = total * p;
  const out: Point[] = [{ ...first }];
  let walked = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) continue;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (walked + seg >= target) {
      const t = seg > 0 ? (target - walked) / seg : 0;
      out.push({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
      return out;
    }
    out.push({ ...b });
    walked += seg;
  }
  return out;
}

/** Catmull-Rom 样条：过所有给定点的平滑曲线采样（每段 samplesPerSegment 个采样点）。 */
export function catmullRomPoints(points: readonly Point[], samplesPerSegment: number = 10): Point[] {
  const n = points.length;
  if (n === 0) return [];
  if (n === 1) {
    const only = points[0];
    return only === undefined ? [] : [{ ...only }];
  }
  if (n === 2) {
    const a = points[0];
    const b = points[1];
    if (a === undefined || b === undefined) return [];
    const out: Point[] = [];
    const steps = Math.max(1, Math.floor(samplesPerSegment));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      out.push({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
    }
    return out;
  }
  const steps = Math.max(1, Math.floor(samplesPerSegment));
  const out: Point[] = [];
  const first = points[0];
  if (first === undefined) return [];
  out.push({ ...first });
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[Math.max(i - 1, 0)] ?? first;
    const p1 = points[i] ?? first;
    const p2 = points[i + 1] ?? first;
    const p3 = points[Math.min(i + 2, n - 1)] ?? p2;
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push({
        x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
      });
    }
  }
  return out;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// ─── 显示器坐标换算 ──────────────────────────────────────────

function parseFiniteNumber(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/** 解析 `/overlay?ox=&oy=&w=&h=`（ox/oy 可为负——显示器在主屏左侧/上方时）。缺省/非法按 0，w/h 非正忽略。 */
export function parseOverlayParams(search: string): ParsedOverlayParams {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  const ox = parseFiniteNumber(params.get('ox')) ?? 0;
  const oy = parseFiniteNumber(params.get('oy')) ?? 0;
  const out: ParsedOverlayParams = { ox, oy };
  const w = parseFiniteNumber(params.get('w'));
  const h = parseFiniteNumber(params.get('h'));
  if (w !== undefined && w > 0) out.w = w;
  if (h !== undefined && h > 0) out.h = h;
  return out;
}

/** 视口尺寸优先；视口还测不到（0）时退回查询参数里的 w/h。 */
export function createOverlayLayout(search: string, viewportWidth: number, viewportHeight: number, reduceMotion: boolean): OverlayLayout {
  const params = parseOverlayParams(search);
  const width = viewportWidth > 0 ? viewportWidth : params.w ?? 0;
  const height = viewportHeight > 0 ? viewportHeight : params.h ?? 0;
  return { ox: params.ox, oy: params.oy, width, height, reduceMotion };
}

export function globalToLocal(origin: Pick<OverlayLayout, 'ox' | 'oy'>, x: number, y: number): Point {
  return { x: x - origin.ox, y: y - origin.oy };
}

export function localToGlobal(origin: Pick<OverlayLayout, 'ox' | 'oy'>, x: number, y: number): Point {
  return { x: x + origin.ox, y: y + origin.oy };
}

/** 光标静止时的停靠点：本显示器右下角内侧（width-72, height-64）。 */
export function dockPoint(layout: Pick<OverlayLayout, 'width' | 'height'>): Point {
  return { x: layout.width - CURSOR_DOCK_RIGHT, y: layout.height - CURSOR_DOCK_BOTTOM };
}
