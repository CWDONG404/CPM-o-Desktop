/**
 * 墨迹（ink）事件解析与几何：draw 语法（box/highlight/circle/ellipse/line/arrow/stroke/step/label/card/text/pen/marker/answer，
 * 外加 erase / clear）的参数归一化、全局点 → 本地坐标换算、颜色/线宽/速度缺省、绘制时长、路径点采样、命中测试与
 * answer 卡片的简单 Markdown 解析。纯函数，不碰 DOM。
 *
 * 与 packages/core/src/plugins/cua/draw.ts 同语义：颜色缺省暖橙 #FF7A3D；width 1–24；speed 缺省 700 pts/s（slow/normal/fast 预设）。
 */
import {
  OVERLAY_ACCENT,
  arcControlPoint,
  catmullRomPoints,
  clamp,
  clamp01,
  globalToLocal,
  parseColor,
  polylineLength,
  quadraticPoint,
  rectsIntersect,
  type OverlayLayout,
  type Point,
  type Rect,
  type Rgba,
} from './base';

export const INK_VERBS = ['box', 'highlight', 'circle', 'ellipse', 'line', 'arrow', 'stroke', 'step', 'label', 'card', 'text', 'pen', 'marker', 'answer'] as const;
export type InkVerb = (typeof INK_VERBS)[number];

export const INK_ALIASES: Record<string, string> = {
  rect: 'box',
  rectangle: 'box',
  oval: 'ellipse',
  polyline: 'stroke',
  highlighter: 'marker',
  badge: 'step',
  eraser: 'erase',
  callout: 'card',
};

export function normalizeInkVerb(verb: string): string {
  const lower = verb.trim().toLowerCase();
  return INK_ALIASES[lower] ?? lower;
}

export function isInkVerb(verb: string): verb is InkVerb {
  return (INK_VERBS as readonly string[]).includes(verb);
}

/** 非 keep 墨迹的存活：绘制时长 + 6000ms，最后 800ms 淡出。 */
export const INK_HOLD_MS = 6000;
export const INK_FADE_MS = 800;
export const INK_SPEED_DEFAULT = 700;
export const INK_SPEED_PRESETS: Record<string, number> = { slow: 300, normal: 700, fast: 1600 };
export const INK_MIN_SPEED = 50;
export const INK_MAX_SPEED = 4000;
export const INK_MAX_WIDTH = 24;
/** 有可选 label 的墨迹形状（在形状旁画小胶囊）。 */
export const INK_LABELED_VERBS: ReadonlySet<InkVerb> = new Set<InkVerb>(['box', 'highlight', 'circle', 'ellipse', 'arrow', 'step']);

export const INK_DEFAULT_WIDTH: Record<InkVerb, number> = {
  box: 3,
  highlight: 3,
  circle: 3,
  ellipse: 3,
  line: 3,
  arrow: 3,
  stroke: 3,
  step: 2,
  label: 2,
  card: 2,
  text: 2,
  pen: 3,
  marker: 16,
  answer: 2,
};

/** 本地坐标下的 draw 参数（坐标已减去显示器原点；moves 是增量，不换算）。 */
export interface InkArgsLocal {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  r?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  pts?: Point[];
  moves?: Point[];
  n?: number;
  text?: string;
  label?: string;
  icon?: string;
  color?: string;
  width?: number;
  speed?: number;
  straight?: boolean;
  keep?: boolean;
  id?: string;
}

export interface InkItem {
  /** 内部唯一键（有 id 用 `id:<id>`，匿名用 `ink:<seq>`）。 */
  key: string;
  id?: string;
  verb: InkVerb;
  args: InkArgsLocal;
  raw: string;
  createdAt: number;
  /** 描边/落笔动画时长。 */
  drawMs: number;
  /** true = 保留到 erase/clear（keep 或 answer）。 */
  keep: boolean;
  /** 到期时刻（keep 时无）；到期前 INK_FADE_MS 内淡出。 */
  expiresAt?: number;
  color: Rgba;
  width: number;
  speed: number;
}

function readNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function readString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

function readPoints(value: unknown, layout: OverlayLayout, translate: boolean): Point[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Point[] = [];
  for (const entry of value) {
    let px: number | undefined;
    let py: number | undefined;
    if (Array.isArray(entry) && entry.length >= 2) {
      const [a, b] = entry as [unknown, unknown];
      if (typeof a === 'number' && Number.isFinite(a)) px = a;
      else if (typeof a === 'string' && a.trim() !== '' && Number.isFinite(Number(a))) px = Number(a);
      if (typeof b === 'number' && Number.isFinite(b)) py = b;
      else if (typeof b === 'string' && b.trim() !== '' && Number.isFinite(Number(b))) py = Number(b);
    } else if (typeof entry === 'object' && entry !== null) {
      const rec = entry as Record<string, unknown>;
      const a = rec.x;
      const b = rec.y;
      if (typeof a === 'number' && Number.isFinite(a)) px = a;
      if (typeof b === 'number' && Number.isFinite(b)) py = b;
    }
    if (px === undefined || py === undefined) continue;
    out.push(translate ? globalToLocal(layout, px, py) : { x: px, y: py });
  }
  return out.length > 0 ? out : undefined;
}

export function resolveInkSpeed(raw: unknown): number {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    const preset = INK_SPEED_PRESETS[trimmed];
    if (preset !== undefined) return preset;
    if (trimmed !== '') {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return clamp(Math.round(n), INK_MIN_SPEED, INK_MAX_SPEED);
    }
    return INK_SPEED_DEFAULT;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return clamp(Math.round(raw), INK_MIN_SPEED, INK_MAX_SPEED);
  }
  return INK_SPEED_DEFAULT;
}

export function resolveInkWidth(verb: InkVerb, raw: unknown): number {
  let n: number | undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) n = raw;
  else if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) n = Number(raw);
  if (n !== undefined) return clamp(Math.round(n), 1, INK_MAX_WIDTH);
  return INK_DEFAULT_WIDTH[verb];
}

/** 把 ink 事件的 args（全局点）换算成本地坐标参数。 */
export function localizeInkArgs(verb: InkVerb, raw: Record<string, unknown>, layout: OverlayLayout): InkArgsLocal {
  const out: InkArgsLocal = {};
  const x = readNumber(raw, 'x');
  if (x !== undefined) out.x = x - layout.ox;
  const y = readNumber(raw, 'y');
  if (y !== undefined) out.y = y - layout.oy;
  const x1 = readNumber(raw, 'x1');
  if (x1 !== undefined) out.x1 = x1 - layout.ox;
  const y1 = readNumber(raw, 'y1');
  if (y1 !== undefined) out.y1 = y1 - layout.oy;
  const x2 = readNumber(raw, 'x2');
  if (x2 !== undefined) out.x2 = x2 - layout.ox;
  const y2 = readNumber(raw, 'y2');
  if (y2 !== undefined) out.y2 = y2 - layout.oy;
  const w = readNumber(raw, 'w');
  if (w !== undefined) out.w = w;
  const h = readNumber(raw, 'h');
  if (h !== undefined) out.h = h;
  const r = readNumber(raw, 'r');
  if (r !== undefined) out.r = r;
  const n = readNumber(raw, 'n');
  if (n !== undefined) out.n = Math.round(n);
  const pts = readPoints(raw.pts, layout, true);
  if (pts !== undefined) out.pts = pts;
  const moves = readPoints(raw.moves, layout, false);
  if (moves !== undefined) out.moves = moves;
  const text = readString(raw, 'text');
  if (text !== undefined) out.text = text;
  const label = readString(raw, 'label');
  if (label !== undefined) out.label = label;
  const icon = readString(raw, 'icon');
  if (icon !== undefined) out.icon = icon;
  const color = readString(raw, 'color');
  if (color !== undefined && color.trim() !== '') out.color = color;
  if (raw.width !== undefined) out.width = resolveInkWidth(verb, raw.width);
  if (raw.speed !== undefined) out.speed = resolveInkSpeed(raw.speed);
  if (raw.straight === true) out.straight = true;
  if (raw.keep === true) out.keep = true;
  const id = readString(raw, 'id');
  if (id !== undefined && id.trim() !== '') out.id = id;
  return out;
}

/** ink 事件里的 erase 矩形（全局 x,y,w,h → 本地）。缺字段或非正宽高返回 undefined。 */
export function localizeEraseRect(raw: Record<string, unknown>, layout: OverlayLayout): Rect | undefined {
  const x = readNumber(raw, 'x');
  const y = readNumber(raw, 'y');
  const w = readNumber(raw, 'w');
  const h = readNumber(raw, 'h');
  if (x === undefined || y === undefined || w === undefined || h === undefined || w <= 0 || h <= 0) return undefined;
  const local = globalToLocal(layout, x, y);
  return { x: local.x, y: local.y, w, h };
}

function ellipsePerimeter(rx: number, ry: number): number {
  const a = Math.abs(rx);
  const b = Math.abs(ry);
  if (a === 0 && b === 0) return 0;
  return Math.PI * (3 * (a + b) - Math.sqrt(Math.max(0, (3 * a + b) * (a + 3 * b))));
}

/** 描边/落笔动画时长：形状按周长、折线按长度与 speed 算（夹在合理区间）。 */
export function computeInkDrawMs(verb: InkVerb, args: InkArgsLocal, speed: number = INK_SPEED_DEFAULT): number {
  const pace = (len: number, min: number, max: number): number => Math.round(clamp((len / 800) * 1000, min, max));
  switch (verb) {
    case 'box':
    case 'highlight': {
      const w = Math.abs(args.w ?? 0);
      const h = Math.abs(args.h ?? 0);
      return pace(2 * (w + h), 280, 1000);
    }
    case 'circle':
      return pace(2 * Math.PI * Math.abs(args.r ?? 0), 300, 1000);
    case 'ellipse':
      return pace(ellipsePerimeter(Math.abs((args.w ?? 0) / 2), Math.abs((args.h ?? 0) / 2)), 300, 1000);
    case 'line':
    case 'arrow': {
      const from: Point = { x: args.x1 ?? 0, y: args.y1 ?? 0 };
      const to: Point = { x: args.x2 ?? 0, y: args.y2 ?? 0 };
      return pace(Math.hypot(to.x - from.x, to.y - from.y), 260, 900);
    }
    case 'stroke': {
      const len = polylineLength(inkStrokePathPoints(args));
      return Math.round(clamp((len / speed) * 1000, 300, 4000));
    }
    case 'pen':
    case 'marker': {
      const len = polylineLength(inkInkPoints(args));
      return Math.round(clamp((len / speed) * 1000, 200, 6000));
    }
    case 'step':
      return 260;
    case 'label':
    case 'text':
      return 280;
    case 'card':
    case 'answer':
      return 320;
    default:
      return 300;
  }
}

/** pen / marker 的路径点：起点 (x,y) 后按 moves 的增量累加。 */
export function inkInkPoints(args: InkArgsLocal): Point[] {
  const start: Point = { x: args.x ?? 0, y: args.y ?? 0 };
  const pts: Point[] = [start];
  let cx = start.x;
  let cy = start.y;
  for (const move of args.moves ?? []) {
    cx += move.x;
    cy += move.y;
    pts.push({ x: cx, y: cy });
  }
  return pts;
}

/** stroke 的平滑路径：2 点直连，≥3 点用 Catmull-Rom 过点。 */
export function inkStrokePathPoints(args: InkArgsLocal): Point[] {
  const pts = args.pts ?? [];
  if (pts.length < 2) return [];
  if (pts.length === 2) return pts.map((pt) => ({ ...pt }));
  return catmullRomPoints(pts, 10);
}

/** arrow 的路径：straight 时直线，否则二次贝塞尔弧（弧高 min(距离*0.18, 48)）。 */
export function inkArrowPathPoints(args: InkArgsLocal): Point[] {
  const p1: Point = { x: args.x1 ?? 0, y: args.y1 ?? 0 };
  const p2: Point = { x: args.x2 ?? 0, y: args.y2 ?? 0 };
  if (args.straight === true) return [p1, p2];
  const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  if (len < 1) return [p1, p2];
  const control = arcControlPoint(p1, p2, 0.18, 48);
  const out: Point[] = [];
  const count = 24;
  for (let i = 0; i <= count; i += 1) out.push(quadraticPoint(p1, control, p2, i / count));
  return out;
}

export function buildInkItem(input: { verb: InkVerb; args: InkArgsLocal; raw: string; now: number; id?: string; key: string }): InkItem {
  const { verb, args, raw, now, id, key } = input;
  const speed = args.speed ?? INK_SPEED_DEFAULT;
  const width = args.width ?? INK_DEFAULT_WIDTH[verb];
  const color = parseColor(args.color, OVERLAY_ACCENT);
  const drawMs = computeInkDrawMs(verb, args, speed);
  const keep = args.keep === true || verb === 'answer';
  const item: InkItem = { key, verb, args, raw, createdAt: now, drawMs, keep, color, width, speed };
  if (id !== undefined) item.id = id;
  if (!keep) item.expiresAt = now + drawMs + INK_HOLD_MS;
  return item;
}

// ─── 命中测试（erase X Y W H）────────────────────────────────

function normalizeRect(x: number, y: number, w: number, h: number): Rect {
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) };
}

function pointsBounds(points: readonly Point[]): Rect | undefined {
  if (points.length === 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** 卡片 / 文本的粗略边界（不依赖 canvas 测量，足够 erase 命中用）。 */
export function inkTextBounds(args: InkArgsLocal, maxWidth: number): Rect {
  const text = args.text ?? args.label ?? '';
  const lines = text.split('\n');
  let longest = 0;
  for (const line of lines) longest = Math.max(longest, line.length);
  const w = Math.min(maxWidth, Math.max(80, longest * 9 + 24));
  const h = Math.max(24, lines.length * 20 + 16);
  return { x: args.x ?? 0, y: args.y ?? 0, w, h };
}

/** answer 卡片的粗略区域（无 x,y 时居中）。 */
export function answersCardBounds(args: InkArgsLocal, layout: OverlayLayout): Rect {
  const w = Math.min(540, Math.max(240, layout.width - 48));
  const lines = (args.text ?? '').split('\n').length;
  const h = Math.min(layout.height - 32, Math.max(72, lines * 24 + 48));
  if (args.x !== undefined && args.y !== undefined) {
    return { x: clamp(args.x, 8, Math.max(8, layout.width - w - 8)), y: clamp(args.y, 8, Math.max(8, layout.height - h - 8)), w, h };
  }
  return { x: (layout.width - w) / 2, y: clamp(layout.height * 0.3, 16, Math.max(16, layout.height - h - 16)), w, h };
}

export function inkBounds(item: InkItem): Rect | undefined {
  const a = item.args;
  switch (item.verb) {
    case 'box':
    case 'highlight':
    case 'ellipse': {
      if (a.x === undefined || a.y === undefined || a.w === undefined || a.h === undefined) return undefined;
      return normalizeRect(a.x, a.y, a.w, a.h);
    }
    case 'circle': {
      if (a.x === undefined || a.y === undefined || a.r === undefined) return undefined;
      const r = Math.abs(a.r);
      return { x: a.x - r, y: a.y - r, w: 2 * r, h: 2 * r };
    }
    case 'line':
    case 'arrow': {
      if (a.x1 === undefined || a.y1 === undefined || a.x2 === undefined || a.y2 === undefined) return undefined;
      if (item.verb === 'arrow') return pointsBounds(inkArrowPathPoints(a));
      return normalizeRect(a.x1, a.y1, a.x2 - a.x1, a.y2 - a.y1);
    }
    case 'stroke':
      return pointsBounds(inkStrokePathPoints(a));
    case 'pen':
    case 'marker':
      return pointsBounds(inkInkPoints(a));
    case 'step': {
      if (a.x === undefined || a.y === undefined) return undefined;
      return { x: a.x - 15, y: a.y - 15, w: 30, h: 30 };
    }
    case 'label':
      return a.x === undefined || a.y === undefined ? undefined : inkTextBounds(a, 320);
    case 'text':
      return a.x === undefined || a.y === undefined ? undefined : inkTextBounds(a, 360);
    case 'card':
      return a.x === undefined || a.y === undefined ? undefined : inkTextBounds(a, 320);
    case 'answer':
      return a.x === undefined || a.y === undefined ? undefined : inkTextBounds(a, 540);
    default:
      return undefined;
  }
}

/** 墨迹是否被矩形命中（边界相交；answer 无坐标时按视图内居中卡片算）。 */
export function inkHitsRect(item: InkItem, rect: Rect, layout: OverlayLayout): boolean {
  if (item.verb === 'answer' && (item.args.x === undefined || item.args.y === undefined)) {
    return rectsIntersect(answersCardBounds(item.args, layout), rect);
  }
  const bounds = inkBounds(item);
  if (bounds === undefined) return false;
  return rectsIntersect(bounds, rect);
}

// ─── 生命周期 ────────────────────────────────────────────────

export function inkProgress(item: InkItem, now: number): number {
  if (item.drawMs <= 0) return 1;
  return clamp01((now - item.createdAt) / item.drawMs);
}

export function inkOpacity(item: InkItem, now: number): number {
  if (item.expiresAt === undefined) return 1;
  const remaining = item.expiresAt - now;
  if (remaining <= 0) return 0;
  if (remaining >= INK_FADE_MS) return 1;
  return clamp01(remaining / INK_FADE_MS);
}

export function inkExpired(item: InkItem, now: number): boolean {
  return item.expiresAt !== undefined && now >= item.expiresAt;
}

// ─── answer 卡片的简单 Markdown 解析 ─────────────────────────

export type AnswerBlockKind = 'heading' | 'bullet' | 'code' | 'text' | 'gap';

export interface AnswerBlock {
  kind: AnswerBlockKind;
  text: string;
  /** heading：1–6 级；bullet：缩进层（0 起）。 */
  depth?: number;
  /** bullet 的标记（• 或 1.）。 */
  marker?: string;
}

const MD_AUTOLINK_RE = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*)>/g;
const MD_LINK_RE = /\[([^\]\n]*)\]\(([^)\n]*)\)/g;

/** 去掉链接语法只留文字（不渲染成可点链接）与常见的粗体/斜体/行内代码标记。 */
export function stripMarkdownInline(text: string): string {
  return text
    .replace(MD_AUTOLINK_RE, '$1')
    .replace(MD_LINK_RE, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

export function parseAnswerMarkdown(markdown: string): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let inCode = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      blocks.push({ kind: 'code', text: line });
      continue;
    }
    if (trimmed === '') {
      const last = blocks.at(-1);
      if (blocks.length > 0 && last !== undefined && last.kind !== 'gap') blocks.push({ kind: 'gap', text: '' });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(trimmed);
    if (heading !== null) {
      const hashes = heading[1] ?? '#';
      const content = heading[2] ?? '';
      blocks.push({ kind: 'heading', text: stripMarkdownInline(content), depth: hashes.length });
      continue;
    }
    const list = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    if (list !== null) {
      const indent = list[1] ?? '';
      const rawMarker = list[2] ?? '-';
      const content = stripMarkdownInline(list[3] ?? '');
      const ordered = /^\d/.test(rawMarker);
      blocks.push({
        kind: 'bullet',
        text: content,
        depth: Math.floor(indent.length / 2),
        marker: ordered ? rawMarker : '•',
      });
      continue;
    }
    blocks.push({ kind: 'text', text: stripMarkdownInline(trimmed) });
  }
  return blocks;
}
