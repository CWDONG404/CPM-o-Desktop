/**
 * 指令操作覆盖层的状态归约与动画辅助（纯逻辑，不碰 DOM；test/overlay-state.test.ts 直接驱动）：
 * - 事件（presence / cursor / ring / hint / ink / erase / clear，形状见 @cpmo/protocol cua.ts）→ OverlayState；
 *   全局桌面点按显示器原点换算成本地坐标；同 id 的 ring/hint/ink 原位替换（ring 带平滑移动）。
 * - 光标：从当前位置沿二次贝塞尔弧线飞到目标（时长 clamp(距离/900, 0.55, 1.2)s，easeInOutCubic；reduce-motion 时瞬时），
 *   手势时间轴、轨迹点（每 22ms 一个、最多 12 个渐隐）、飞行倾斜、状态呼吸；
 * - 圈选（ring）：0.35s 展开、同 id 平滑移动、ttl 到期前 0.4s 淡出；提示（hint）：0.25s 上浮淡入、ttl 到期淡出；
 * - 墨迹（ink）：生命周期 = 绘制时长 + 6000ms（末 800ms 淡出），keep / answer 保留到 erase/clear；
 *   ink 事件里的 erase（按 id 或矩形命中）与 clear 直接就地删墨迹。
 */
import type { CuaCursorMode, CuaOverlayEvent, CuaOverlayState } from '@cpmo/protocol';
import {
  CURSOR_TILT_MAX_RAD,
  CURSOR_TRAIL_FADE_MS,
  CURSOR_TRAIL_INTERVAL_MS,
  CURSOR_TRAIL_MAX_POINTS,
  clamp,
  clamp01,
  cursorArcControl,
  cursorFlightDurationMs,
  dockPoint,
  easeInOutCubic,
  easeOutCubic,
  globalToLocal,
  lerp,
  quadraticPoint,
  quadraticTangent,
  type OverlayLayout,
  type Point,
  type Rect,
} from './base';
import {
  buildInkItem,
  inkHitsRect,
  inkExpired,
  isInkVerb,
  localizeEraseRect,
  localizeInkArgs,
  normalizeInkVerb,
  type InkItem,
} from './ink';

export * from './base';
export * from './ink';

// ─── 状态形状 ────────────────────────────────────────────────

export interface PresenceState {
  on: boolean;
  state: CuaOverlayState;
  label?: string;
  /** 本状态起始时刻（done 绽放 / error 抖动一次从这里起算）；关闭态用于整层淡出。 */
  since: number;
}

export interface CursorState {
  /** 本次飞行的起点（本地坐标）；到位后等于 to。 */
  from: Point;
  to: Point;
  /** 二次贝塞尔控制点。 */
  control: Point;
  /** 飞行起始时刻与时长（毫秒；reduce-motion 或原地时为 0）。 */
  start: number;
  duration: number;
  mode: CuaCursorMode;
  /** 手势开始时刻（飞行结束之后）。 */
  gestureStart: number;
  /** drag 终点（本地坐标）。 */
  x2?: number;
  y2?: number;
  /** scroll 方向/幅度（原样，点在协议里已是相对量）。 */
  dx?: number;
  dy?: number;
  label?: string;
}

export type RingTone = 'target' | 'point' | 'region';

export interface RingState {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
  step?: number;
  tone: RingTone;
  createdAt: number;
  /** 最后一次收到同 id 事件的时刻（ttl 从这里重新起算）。 */
  updatedAt: number;
  ttlMs?: number;
  /** 同 id 再次到达时，从当时显示中的矩形平滑过渡到新矩形。 */
  from?: Rect;
  moveStart?: number;
}

export type HintTone = 'info' | 'ok' | 'warn';

export interface HintState {
  id: string;
  x: number;
  y: number;
  text: string;
  tone: HintTone;
  createdAt: number;
  updatedAt: number;
  ttlMs: number;
}

export interface OverlayState {
  presence: PresenceState;
  cursor: CursorState | null;
  rings: RingState[];
  hints: HintState[];
  inks: InkItem[];
  nextInkKey: number;
}

// ─── 时长常量 ────────────────────────────────────────────────

export const PRESENCE_FADE_MS = 250;
export const RING_APPEAR_MS = 350;
export const RING_MOVE_MS = 280;
export const RING_FADE_MS = 400;
export const HINT_APPEAR_MS = 250;
export const HINT_FADE_MS = 300;
export const HINT_DEFAULT_TTL_MS = 6000;

/** 光标手势的可见总时长（含淡出段；毫秒）。 */
export const GESTURE_DURATIONS: Record<CuaCursorMode, number> = {
  move: 0,
  click: 550,
  double: 720,
  right: 950,
  drag: 1600,
  scroll: 1000,
  type: 950,
  wait: 2600,
  ok: 600,
  fail: 400,
};

export function createOverlayState(now: number = 0): OverlayState {
  return {
    presence: { on: false, state: 'idle', since: now },
    cursor: null,
    rings: [],
    hints: [],
    inks: [],
    nextInkKey: 0,
  };
}

// ─── 光标辅助 ────────────────────────────────────────────────

export function cursorFlightProgress(cursor: CursorState, now: number): number {
  if (cursor.duration <= 0) return 1;
  return easeInOutCubic((now - cursor.start) / cursor.duration);
}

function cursorPathPointAt(cursor: CursorState, time: number): Point {
  if (cursor.duration <= 0) return { ...cursor.to };
  const raw = clamp01((time - cursor.start) / cursor.duration);
  return quadraticPoint(cursor.from, cursor.control, cursor.to, easeInOutCubic(raw));
}

/** 光标在 now 时刻的位置（本地坐标）。飞行中在弧线上，到位后停在 to。 */
export function cursorPointAt(cursor: CursorState, now: number): Point {
  if (cursor.duration <= 0 || now >= cursor.start + cursor.duration) return { ...cursor.to };
  if (now <= cursor.start) return { ...cursor.from };
  return cursorPathPointAt(cursor, now);
}

/** 光标在 now 时刻的位置；还没有 cursor 状态时用停靠点。 */
export function cursorPosition(state: OverlayState, now: number, layout: OverlayLayout): Point {
  if (state.cursor !== null) return cursorPointAt(state.cursor, now);
  return dockPoint(layout);
}

/** 飞行进度（未缓动的线性 0–1）。 */
export function cursorFlightRawProgress(cursor: CursorState, now: number): number {
  if (cursor.duration <= 0) return 1;
  return clamp01((now - cursor.start) / cursor.duration);
}

/**
 * 飞行中朝切线方向的倾斜角（弧度）：按贝塞尔切线方向与基准朝向的差夹到 ±35°，两端用 sin 过渡到 0。
 * 静止 / reduce-motion 时为 0。
 */
export function cursorTiltRad(cursor: CursorState, now: number): number {
  if (cursor.duration <= 0 || now < cursor.start || now >= cursor.start + cursor.duration) return 0;
  const raw = clamp01((now - cursor.start) / cursor.duration);
  if (raw <= 0 || raw >= 1) return 0;
  const u = easeInOutCubic(raw);
  const tangent = quadraticTangent(cursor.from, cursor.control, cursor.to, u);
  if (Math.abs(tangent.x) < 1e-6 && Math.abs(tangent.y) < 1e-6) return 0;
  const tangentAngle = Math.atan2(tangent.y, tangent.x);
  // 光标造型的「尖端」朝左上（基准方向 -135°）
  let diff = tangentAngle - (-3 * Math.PI) / 4;
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff < -Math.PI) diff += 2 * Math.PI;
  return clamp(diff, -CURSOR_TILT_MAX_RAD, CURSOR_TILT_MAX_RAD) * Math.sin(Math.PI * raw);
}

export interface TrailPoint {
  x: number;
  y: number;
  alpha: number;
}

/**
 * 飞行轨迹拖点：最新点在当前光标位置，每 22ms 往前取一个（最多 12 个），按年龄渐隐。
 * 到位后轨迹在 CURSOR_TRAIL_FADE_MS 内淡完；reduce-motion / 原地移动没有轨迹。
 */
export function cursorTrail(cursor: CursorState, now: number): TrailPoint[] {
  if (cursor.duration <= 0) return [];
  const start = cursor.start;
  const end = cursor.start + cursor.duration;
  const points: TrailPoint[] = [];
  if (now <= end) {
    for (let k = 0; k < CURSOR_TRAIL_MAX_POINTS; k += 1) {
      const t = now - k * CURSOR_TRAIL_INTERVAL_MS;
      if (t < start) break;
      const pt = cursorPathPointAt(cursor, t);
      points.push({ x: pt.x, y: pt.y, alpha: 1 - k / CURSOR_TRAIL_MAX_POINTS });
    }
    return points;
  }
  const lag = now - end;
  if (lag >= CURSOR_TRAIL_FADE_MS) return [];
  for (let k = 0; k < CURSOR_TRAIL_MAX_POINTS; k += 1) {
    const age = lag + k * CURSOR_TRAIL_INTERVAL_MS;
    if (age >= CURSOR_TRAIL_FADE_MS) break;
    const t = end - k * CURSOR_TRAIL_INTERVAL_MS;
    if (t < start) break;
    const pt = cursorPathPointAt(cursor, t);
    points.push({ x: pt.x, y: pt.y, alpha: (1 - age / CURSOR_TRAIL_FADE_MS) * (1 - k / CURSOR_TRAIL_MAX_POINTS) });
  }
  return points;
}

/** 覆盖层整体显隐系数：开启 = 1；关闭后 PRESENCE_FADE_MS 内 1→0。 */
export function presenceAlpha(presence: PresenceState, now: number): number {
  if (presence.on) return 1;
  return 1 - clamp01((now - presence.since) / PRESENCE_FADE_MS);
}

/** 光标上方显示的标签：cursor.label 优先，落在 presence.label 上（空串不算）。 */
export function cursorLabel(state: OverlayState): string | undefined {
  const fromCursor = state.cursor?.label;
  if (fromCursor !== undefined && fromCursor.trim() !== '') return fromCursor;
  const fromPresence = state.presence.label;
  if (fromPresence !== undefined && fromPresence.trim() !== '') return fromPresence;
  return undefined;
}

// ─── 圈选（ring）辅助 ────────────────────────────────────────

export function ringRectAt(ring: RingState, now: number): Rect {
  const target: Rect = { x: ring.x, y: ring.y, w: ring.w, h: ring.h };
  if (ring.from === undefined || ring.moveStart === undefined) return target;
  const raw = clamp01((now - ring.moveStart) / RING_MOVE_MS);
  if (raw >= 1) return target;
  const t = easeInOutCubic(raw);
  return {
    x: lerp(ring.from.x, target.x, t),
    y: lerp(ring.from.y, target.y, t),
    w: lerp(ring.from.w, target.w, t),
    h: lerp(ring.from.h, target.h, t),
  };
}

/** 出现时 0.35s 淡入（比例在绘制器里做 0.96→1）；ttl 到期前 0.4s 淡出。 */
export function ringOpacity(ring: RingState, now: number): number {
  let opacity = easeOutCubic(clamp01((now - ring.createdAt) / RING_APPEAR_MS));
  if (ring.ttlMs !== undefined) {
    const expireAt = ring.updatedAt + ring.ttlMs;
    const remaining = expireAt - now;
    if (remaining <= 0) return 0;
    const fadeMs = Math.min(RING_FADE_MS, Math.max(1, ring.ttlMs));
    if (remaining < fadeMs) opacity *= clamp01(remaining / fadeMs);
  }
  return opacity;
}

export function ringExpired(ring: RingState, now: number): boolean {
  return ring.ttlMs !== undefined && now >= ring.updatedAt + ring.ttlMs;
}

// ─── 提示（hint）辅助 ────────────────────────────────────────

export function hintOpacity(hint: HintState, now: number): number {
  const appear = easeOutCubic(clamp01((now - hint.createdAt) / HINT_APPEAR_MS));
  const expireAt = hint.updatedAt + hint.ttlMs;
  const remaining = expireAt - now;
  if (remaining <= 0) return 0;
  const fadeMs = Math.min(HINT_FADE_MS, Math.max(1, hint.ttlMs));
  const fade = remaining < fadeMs ? clamp01(remaining / fadeMs) : 1;
  return appear * fade;
}

export function hintExpired(hint: HintState, now: number): boolean {
  return now >= hint.updatedAt + hint.ttlMs;
}

// ─── 过期清理 / 是否需要继续跑动画 ────────────────────────────

export function pruneExpired(state: OverlayState, now: number): OverlayState {
  const rings = state.rings.filter((ring) => !ringExpired(ring, now));
  const hints = state.hints.filter((hint) => !hintExpired(hint, now));
  const inks = state.inks.filter((item) => !inkExpired(item, now));
  if (rings.length === state.rings.length && hints.length === state.hints.length && inks.length === state.inks.length) return state;
  return { ...state, rings, hints, inks };
}

/** 还有没有在动的东西：presence 开着（呼吸/手势）、关闭后的淡出段，或还有 ring/hint/ink。 */
export function overlayNeedsFrame(state: OverlayState, now: number): boolean {
  if (state.presence.on) return true;
  if (presenceAlpha(state.presence, now) > 0) return true;
  return state.rings.length > 0 || state.hints.length > 0 || state.inks.length > 0;
}

// ─── 事件归约 ────────────────────────────────────────────────

function removeByEraseId(state: OverlayState, id: string): OverlayState {
  const inks = state.inks.filter((item) => item.id !== id);
  const rings = state.rings.filter((ring) => ring.id !== id);
  const hints = state.hints.filter((hint) => hint.id !== id);
  if (inks.length === state.inks.length && rings.length === state.rings.length && hints.length === state.hints.length) return state;
  return { ...state, inks, rings, hints };
}

/**
 * 应用一帧覆盖层事件（纯函数）。now = 本地动画时钟（毫秒）；layout 给出本显示器原点/尺寸/reduce-motion。
 * 认不出的 / 空操作帧原引用返回。
 */
export function applyOverlayEvent(state: OverlayState, event: CuaOverlayEvent, now: number, layout: OverlayLayout): OverlayState {
  switch (event.kind) {
    case 'presence': {
      if (!event.on) {
        if (!state.presence.on && state.rings.length === 0 && state.hints.length === 0 && state.inks.length === 0) return state;
        return {
          ...state,
          presence: { on: false, state: event.state ?? state.presence.state, since: now },
          rings: [],
          hints: [],
          inks: [],
        };
      }
      const wasOn = state.presence.on;
      const nextState = event.state ?? (wasOn ? state.presence.state : 'idle');
      const stateChanged = !wasOn || nextState !== state.presence.state;
      let label = wasOn ? state.presence.label : undefined;
      if (event.label !== undefined) label = event.label;
      const presence: PresenceState = {
        on: true,
        state: nextState,
        since: stateChanged ? now : state.presence.since,
        ...(label !== undefined ? { label } : {}),
      };
      let cursor = state.cursor;
      if (!wasOn || cursor === null) {
        const dock = dockPoint(layout);
        cursor = { from: dock, to: dock, control: dock, start: now, duration: 0, mode: 'move', gestureStart: now };
      }
      return { ...state, presence, cursor };
    }
    case 'cursor': {
      const target = globalToLocal(layout, event.x, event.y);
      const from = state.cursor !== null ? cursorPointAt(state.cursor, now) : dockPoint(layout);
      const reduce = layout.reduceMotion;
      const duration = reduce ? 0 : cursorFlightDurationMs(from, target);
      const control = reduce ? { x: (from.x + target.x) / 2, y: (from.y + target.y) / 2 } : cursorArcControl(from, target);
      const cursor: CursorState = {
        from,
        to: target,
        control,
        start: now,
        duration,
        mode: event.mode,
        gestureStart: now + duration,
        ...(event.x2 !== undefined && event.y2 !== undefined ? (() => { const p = globalToLocal(layout, event.x2, event.y2); return { x2: p.x, y2: p.y }; })() : {}),
        ...(event.dx !== undefined ? { dx: event.dx } : {}),
        ...(event.dy !== undefined ? { dy: event.dy } : {}),
        ...(event.label !== undefined ? { label: event.label } : {}),
      };
      return { ...state, cursor };
    }
    case 'ring': {
      const local = globalToLocal(layout, event.x, event.y);
      const rect: Rect = { x: local.x, y: local.y, w: Math.max(1, event.w), h: Math.max(1, event.h) };
      const index = state.rings.findIndex((ring) => ring.id === event.id);
      const existing = index >= 0 ? state.rings[index] : undefined;
      let next: RingState;
      if (existing !== undefined) {
        const from = ringRectAt(existing, now);
        const label = event.label ?? existing.label;
        const step = event.step ?? existing.step;
        const ttlMs = event.ttlMs ?? existing.ttlMs;
        next = {
          id: event.id,
          ...rect,
          tone: event.tone ?? existing.tone,
          createdAt: existing.createdAt,
          updatedAt: now,
          from,
          moveStart: now,
          ...(label !== undefined ? { label } : {}),
          ...(step !== undefined ? { step } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
        };
      } else {
        next = {
          id: event.id,
          ...rect,
          tone: event.tone ?? 'target',
          createdAt: now,
          updatedAt: now,
          ...(event.label !== undefined ? { label: event.label } : {}),
          ...(event.step !== undefined ? { step: event.step } : {}),
          ...(event.ttlMs !== undefined ? { ttlMs: event.ttlMs } : {}),
        };
      }
      const rings = index >= 0 ? state.rings.map((ring, i) => (i === index ? next : ring)) : [...state.rings, next];
      return { ...state, rings };
    }
    case 'hint': {
      const local = globalToLocal(layout, event.x, event.y);
      const ttlMs = event.ttlMs ?? HINT_DEFAULT_TTL_MS;
      const hint: HintState = {
        id: event.id,
        x: local.x,
        y: local.y,
        text: event.text,
        tone: event.tone ?? 'info',
        createdAt: now,
        updatedAt: now,
        ttlMs,
      };
      const index = state.hints.findIndex((item) => item.id === event.id);
      const hints = index >= 0 ? state.hints.map((item, i) => (i === index ? hint : item)) : [...state.hints, hint];
      return { ...state, hints };
    }
    case 'ink': {
      const verb = normalizeInkVerb(event.verb);
      if (verb === 'clear') {
        return state.inks.length === 0 ? state : { ...state, inks: [] };
      }
      if (verb === 'erase') {
        const rawId = typeof event.args.id === 'string' && event.args.id.trim() !== '' ? event.args.id : undefined;
        const id = event.id ?? rawId;
        if (id !== undefined) {
          if (!state.inks.some((item) => item.id === id)) return state;
          return { ...state, inks: state.inks.filter((item) => item.id !== id) };
        }
        const rect = localizeEraseRect(event.args, layout);
        if (rect === undefined) return state;
        const inks = state.inks.filter((item) => !inkHitsRect(item, rect, layout));
        return inks.length === state.inks.length ? state : { ...state, inks };
      }
      if (!isInkVerb(verb)) return state;
      const args = localizeInkArgs(verb, event.args, layout);
      const id = event.id ?? args.id;
      if (id !== undefined) args.id = id;
      const key = id !== undefined ? `id:${id}` : `ink:${state.nextInkKey}`;
      const item = buildInkItem({ verb, args, raw: event.raw, now, key, ...(id !== undefined ? { id } : {}) });
      const replaced = id !== undefined && state.inks.some((existing) => existing.id === id);
      const inks = replaced ? state.inks.map((existing) => (existing.id === id ? item : existing)) : [...state.inks, item];
      return { ...state, inks, nextInkKey: state.nextInkKey + 1 };
    }
    case 'erase': {
      if (event.id !== undefined) return removeByEraseId(state, event.id);
      return state.inks.length === 0 ? state : { ...state, inks: [] };
    }
    case 'clear': {
      if (state.rings.length === 0 && state.hints.length === 0 && state.inks.length === 0) return state;
      return { ...state, rings: [], hints: [], inks: [] };
    }
    default:
      return state;
  }
}
