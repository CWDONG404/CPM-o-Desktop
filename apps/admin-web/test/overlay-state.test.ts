/**
 * 指令操作覆盖层（src/overlay/overlayState.ts / overlaySocket.ts）的纯逻辑测试（Node 环境，无 DOM）：
 * - 坐标换算 / 显示器参数解析 / 停靠点；
 * - 颜色解析（颜色名、#RRGGBB、#RRGGBBAA、缺省暖橙）与 rgbaString；
 * - 缓动、二次贝塞尔控制点/弧高/飞行时长/采样点数、折线截取；
 * - 事件归约：presence（开关 / 状态 switch / 关闭清空 ink+ring+hint / 重新打开回停靠点）、
 *   cursor（本地坐标、贝塞尔飞行、reduce-motion、同点、飞行中断、标签、轨迹点、倾斜）、
 *   ring（同 id 平滑移动、tone/step/label、ttl 淡出与过期、prune）、
 *   hint（缺省 ttl、同 id 替换、淡入淡出、过期）、
 *   ink（坐标换算、别名、颜色/线宽/速度、生命周期、keep/answer 保留、同 id 替换、erase 按 id/矩形、ink clear、顶层 erase/clear、未知动词忽略）；
 * - answer 卡片的简单 Markdown 解析；
 * - WS 链路：URL、帧校验、ready 问候、断线退避重连。
 */
import { describe, expect, it } from 'vitest';
import * as protocol from '@cpmo/protocol';
import type { CuaOverlayEvent } from '@cpmo/protocol';
import {
  CURSOR_TRAIL_FADE_MS,
  CURSOR_TILT_MAX_RAD,
  GESTURE_DURATIONS,
  HINT_DEFAULT_TTL_MS,
  INK_FADE_MS,
  INK_HOLD_MS,
  RING_APPEAR_MS,
  RING_FADE_MS,
  RING_MOVE_MS,
  applyOverlayEvent,
  catmullRomPoints,
  clamp,
  clamp01,
  createOverlayLayout,
  createOverlayState,
  cursorArcControl,
  cursorFlightDurationMs,
  cursorFlightProgress,
  cursorLabel,
  cursorPointAt,
  cursorPosition,
  cursorTiltRad,
  cursorTrail,
  dockPoint,
  easeInOutCubic,
  easeOutCubic,
  globalToLocal,
  hintExpired,
  hintOpacity,
  inkArrowPathPoints,
  inkExpired,
  inkHitsRect,
  inkInkPoints,
  inkOpacity,
  inkProgress,
  inkStrokePathPoints,
  lerp,
  localToGlobal,
  overlayNeedsFrame,
  parseAnswerMarkdown,
  parseColor,
  parseOverlayParams,
  partialPolyline,
  polylineLength,
  presenceAlpha,
  pruneExpired,
  quadraticPoint,
  quadraticTangent,
  ringExpired,
  ringOpacity,
  ringRectAt,
  rgbaString,
  sampleQuadratic,
  stripMarkdownInline,
  type OverlayLayout,
  type OverlayState,
} from '../src/overlay/overlayState';
import { CUA_OVERLAY_WS_PATH, OVERLAY_READY_MESSAGE, OverlayLink, buildOverlayWsUrl, nextReconnectDelay, parseOverlayFrame, type OverlaySocketLike } from '../src/overlay/overlaySocket';

// ─── 夹具 ────────────────────────────────────────────────────

const LAYOUT: OverlayLayout = { ox: 200, oy: 100, width: 1440, height: 900, reduceMotion: false };
const REDUCED: OverlayLayout = { ...LAYOUT, reduceMotion: true };

function presenceEvent(on: boolean, extra: { state?: 'idle' | 'listening' | 'thinking' | 'working' | 'waiting' | 'done' | 'error'; label?: string } = {}): CuaOverlayEvent {
  return { type: 'cua.overlay', kind: 'presence', on, ts: 1, ...extra };
}

function cursorEvent(fields: {
  mode: 'move' | 'click' | 'double' | 'right' | 'drag' | 'scroll' | 'type' | 'wait' | 'ok' | 'fail';
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  dx?: number;
  dy?: number;
  label?: string;
}): CuaOverlayEvent {
  return { type: 'cua.overlay', kind: 'cursor', ts: 1, ...fields };
}

function ringEvent(fields: { id: string; x: number; y: number; w: number; h: number; label?: string; step?: number; tone?: 'target' | 'point' | 'region'; ttlMs?: number }): CuaOverlayEvent {
  return { type: 'cua.overlay', kind: 'ring', ts: 1, ...fields };
}

function hintEvent(fields: { id: string; x: number; y: number; text: string; tone?: 'info' | 'ok' | 'warn'; ttlMs?: number }): CuaOverlayEvent {
  return { type: 'cua.overlay', kind: 'hint', ts: 1, ...fields };
}

function inkEvent(verb: string, args: Record<string, unknown>, id?: string): CuaOverlayEvent {
  return { type: 'cua.overlay', kind: 'ink', verb, args, raw: verb, ts: 1, ...(id !== undefined ? { id } : {}) };
}

function applyAll(state: OverlayState, events: Array<[CuaOverlayEvent, number]>, layout: OverlayLayout = LAYOUT): OverlayState {
  return events.reduce((acc, [event, now]) => applyOverlayEvent(acc, event, now, layout), state);
}

// ─── 坐标 / 查询参数 ─────────────────────────────────────────

describe('坐标换算与显示器参数', () => {
  it('parseOverlayParams：读取 ox/oy/w/h，负数原点、非法值与缺省', () => {
    expect(parseOverlayParams('?ox=200&oy=-50&w=1920&h=1080')).toEqual({ ox: 200, oy: -50, w: 1920, h: 1080 });
    expect(parseOverlayParams('ox=10&oy=20')).toEqual({ ox: 10, oy: 20 });
    expect(parseOverlayParams('')).toEqual({ ox: 0, oy: 0 });
    expect(parseOverlayParams('?ox=abc&oy=&w=-5&h=0')).toEqual({ ox: 0, oy: 0 });
    expect(parseOverlayParams('?x=1&y=2')).toEqual({ ox: 0, oy: 0 });
  });

  it('createOverlayLayout：视口优先，视口为 0 时退回查询参数 w/h', () => {
    expect(createOverlayLayout('?ox=100&oy=50&w=800&h=600', 0, 0, false)).toEqual({ ox: 100, oy: 50, width: 800, height: 600, reduceMotion: false });
    expect(createOverlayLayout('?ox=100&oy=50&w=800&h=600', 1440, 900, true)).toEqual({ ox: 100, oy: 50, width: 1440, height: 900, reduceMotion: true });
    expect(createOverlayLayout('', 0, 0, false)).toEqual({ ox: 0, oy: 0, width: 0, height: 0, reduceMotion: false });
  });

  it('全局点 ↔ 本地坐标（含主屏左侧/上方的负原点）', () => {
    expect(globalToLocal({ ox: 200, oy: 100 }, 260, 140)).toEqual({ x: 60, y: 40 });
    expect(localToGlobal({ ox: 200, oy: 100 }, 60, 40)).toEqual({ x: 260, y: 140 });
    expect(globalToLocal({ ox: -1440, oy: -200 }, -1400, -150)).toEqual({ x: 40, y: 50 });
    expect(localToGlobal({ ox: -1440, oy: -200 }, 40, 50)).toEqual({ x: -1400, y: -150 });
  });

  it('停靠点 = 本地右下角内侧 (width-72, height-64)', () => {
    expect(dockPoint({ width: 1440, height: 900 })).toEqual({ x: 1368, y: 836 });
  });
});

// ─── 颜色 ────────────────────────────────────────────────────

describe('color', () => {
  it('十六进制 6 / 8 位与颜色名；缺省暖橙；认不出回落', () => {
    expect(parseColor('#FF7A3D')).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(parseColor('#ff7a3d')).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(parseColor('#00ff0080')).toEqual({ r: 0, g: 255, b: 0, a: 128 / 255 });
    expect(parseColor('red')).toEqual({ r: 255, g: 69, b: 58, a: 1 });
    expect(parseColor('ORANGE')).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(parseColor('mint')).toEqual({ r: 99, g: 230, b: 190, a: 1 });
    expect(parseColor('black')).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(parseColor(undefined)).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(parseColor('nonsense')).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(parseColor('#123', '#ffffff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor(null, '#00ff00')).toEqual({ r: 0, g: 255, b: 0, a: 1 });
  });

  it('rgbaString：alpha 相乘并收口', () => {
    expect(rgbaString({ r: 10, g: 20, b: 30, a: 0.5 }, 0.5)).toBe('rgba(10, 20, 30, 0.25)');
    expect(rgbaString({ r: 255, g: 122, b: 61, a: 1 })).toBe('rgba(255, 122, 61, 1)');
    expect(rgbaString({ r: 255, g: 122, b: 61, a: 1.5 }, 2)).toBe('rgba(255, 122, 61, 1)');
  });
});

// ─── 缓动 / 贝塞尔 / 折线 ────────────────────────────────────

describe('缓动与贝塞尔', () => {
  it('clamp / lerp / easeInOutCubic / easeOutCubic', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(2)).toBe(1);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.5)).toBe(0.5);
    expect(easeInOutCubic(0.25)).toBeCloseTo(0.0625);
    expect(easeInOutCubic(0.75)).toBeCloseTo(0.9375);
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875);
  });

  it('弧线控制点：弧高 = min(距离*0.22, 110)，统一向上（水平）/向右（垂直）拱', () => {
    const short = cursorArcControl({ x: 0, y: 0 }, { x: 100, y: 0 });
    expect(short.x).toBeCloseTo(50);
    expect(short.y).toBeCloseTo(-22);
    const capped = cursorArcControl({ x: 0, y: 0 }, { x: 1000, y: 0 });
    expect(capped.x).toBeCloseTo(500);
    expect(capped.y).toBeCloseTo(-110);
    const vertical = cursorArcControl({ x: 0, y: 0 }, { x: 0, y: 100 });
    expect(vertical.x).toBeCloseTo(22);
    expect(vertical.y).toBeCloseTo(50);
    const leftward = cursorArcControl({ x: 100, y: 0 }, { x: 0, y: 0 });
    expect(leftward.x).toBeCloseTo(50);
    expect(leftward.y).toBeCloseTo(-22);
    expect(cursorArcControl({ x: 5, y: 5 }, { x: 5, y: 5 })).toEqual({ x: 5, y: 5 });
  });

  it('飞行时长：clamp(距离/900, 0.55, 1.2) 秒；同点 0', () => {
    expect(cursorFlightDurationMs({ x: 0, y: 0 }, { x: 0, y: 0 })).toBe(0);
    expect(cursorFlightDurationMs({ x: 0, y: 0 }, { x: 100, y: 0 })).toBe(550);
    expect(cursorFlightDurationMs({ x: 0, y: 0 }, { x: 900, y: 0 })).toBe(1000);
    expect(cursorFlightDurationMs({ x: 0, y: 0 }, { x: 5000, y: 0 })).toBe(1200);
  });

  it('二次贝塞尔：端点、中点、切线与采样点数', () => {
    const p0 = { x: 0, y: 0 };
    const control = { x: 50, y: -100 };
    const p1 = { x: 100, y: 0 };
    expect(quadraticPoint(p0, control, p1, 0)).toEqual(p0);
    expect(quadraticPoint(p0, control, p1, 1)).toEqual(p1);
    expect(quadraticPoint(p0, control, p1, 0.5)).toEqual({ x: 50, y: -50 });
    expect(quadraticTangent(p0, control, p1, 0)).toEqual({ x: 100, y: -200 });
    expect(quadraticTangent(p0, control, p1, 1)).toEqual({ x: 100, y: 200 });
    const pts = sampleQuadratic(p0, control, p1, 5);
    expect(pts).toHaveLength(5);
    expect(pts[0]).toEqual(p0);
    expect(pts[4]).toEqual(p1);
    expect(pts[2]).toEqual(quadraticPoint(p0, control, p1, 0.5));
    expect(sampleQuadratic(p0, control, p1, 1)).toEqual([p0]);
    const many = sampleQuadratic(p0, control, p1, 25);
    expect(many).toHaveLength(25);
    expect(many[12]?.x).toBeCloseTo(50);
  });

  it('折线长度 / 按比例截取 / Catmull-Rom 过点', () => {
    const line = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
    expect(polylineLength(line)).toBe(20);
    expect(polylineLength([])).toBe(0);
    expect(partialPolyline(line, 0)).toEqual([{ x: 0, y: 0 }]);
    expect(partialPolyline(line, 1)).toEqual(line);
    expect(partialPolyline(line, 0.5)).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }]);
    const threeQuarter = partialPolyline(line, 0.75);
    const last = threeQuarter.at(-1);
    expect(last?.x).toBeCloseTo(10);
    expect(last?.y).toBeCloseTo(5);
    expect(partialPolyline([], 0.5)).toEqual([]);

    const smoothed = catmullRomPoints([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 0 }], 8);
    expect(smoothed[0]).toEqual({ x: 0, y: 0 });
    expect(smoothed.at(-1)).toEqual({ x: 20, y: 0 });
    expect(smoothed.length).toBeGreaterThan(8);
    expect(catmullRomPoints([{ x: 1, y: 2 }], 4)).toEqual([{ x: 1, y: 2 }]);
    expect(catmullRomPoints([{ x: 0, y: 0 }, { x: 4, y: 0 }], 2)).toEqual([
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 4, y: 0 },
    ]);
  });
});

// ─── presence ────────────────────────────────────────────────

describe('presence 事件', () => {
  it('初始关闭；on 后从停靠点出光标并记状态与 since；状态切换更新 since，同状态不变', () => {
    let state = createOverlayState(1000);
    expect(state.presence).toEqual({ on: false, state: 'idle', since: 1000 });
    expect(state.cursor).toBeNull();
    expect(overlayNeedsFrame(state, 1000 + 250)).toBe(false);

    state = applyOverlayEvent(state, presenceEvent(true, { state: 'working', label: '执行中' }), 1000, LAYOUT);
    expect(state.presence).toEqual({ on: true, state: 'working', label: '执行中', since: 1000 });
    expect(state.cursor).not.toBeNull();
    expect(cursorPointAt(state.cursor!, 1000)).toEqual({ x: 1368, y: 836 });
    expect(overlayNeedsFrame(state, 1000)).toBe(true);

    state = applyOverlayEvent(state, presenceEvent(true, { state: 'done' }), 1500, LAYOUT);
    expect(state.presence.state).toBe('done');
    expect(state.presence.since).toBe(1500);
    expect(state.presence.label).toBe('执行中');

    state = applyOverlayEvent(state, presenceEvent(true, { state: 'done' }), 1800, LAYOUT);
    expect(state.presence.since).toBe(1500);
  });

  it('on=false：整层淡出并把 ink/ring/hint 一并清掉；再次打开光标回到停靠点、状态缺省 idle', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true, { state: 'working', label: '执行中' }), 0, LAYOUT);
    state = applyAll(state, [
      [cursorEvent({ mode: 'move', x: 300, y: 200 }), 100],
      [ringEvent({ id: 'r1', x: 220, y: 120, w: 50, h: 40 }), 100],
      [hintEvent({ id: 'h1', x: 220, y: 120, text: '提示' }), 100],
      [inkEvent('box', { x: 220, y: 120, w: 50, h: 40 }), 100],
    ]);
    expect(state.rings).toHaveLength(1);
    expect(state.hints).toHaveLength(1);
    expect(state.inks).toHaveLength(1);

    state = applyOverlayEvent(state, presenceEvent(false), 2000, LAYOUT);
    expect(state.presence).toEqual({ on: false, state: 'working', since: 2000 });
    expect(state.rings).toEqual([]);
    expect(state.hints).toEqual([]);
    expect(state.inks).toEqual([]);
    expect(presenceAlpha(state.presence, 2000)).toBe(1);
    expect(presenceAlpha(state.presence, 2125)).toBeCloseTo(0.5);
    expect(presenceAlpha(state.presence, 2300)).toBe(0);
    expect(overlayNeedsFrame(state, 2050)).toBe(true);
    expect(overlayNeedsFrame(state, 2300)).toBe(false);

    state = applyOverlayEvent(state, presenceEvent(true), 3000, LAYOUT);
    expect(state.presence).toEqual({ on: true, state: 'idle', since: 3000 });
    expect(cursorPointAt(state.cursor!, 3000)).toEqual({ x: 1368, y: 836 });
  });
});

// ─── cursor ──────────────────────────────────────────────────

describe('cursor 事件', () => {
  it('从停靠点沿贝塞尔飞到本地目标；duration/control/mode/label', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true), 0, LAYOUT);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'click', x: 260, y: 140, label: '点击按钮' }), 1000, LAYOUT);
    const cursor = state.cursor!;
    expect(cursor.to).toEqual({ x: 60, y: 40 });
    expect(cursor.from).toEqual({ x: 1368, y: 836 });
    expect(cursor.mode).toBe('click');
    expect(cursor.label).toBe('点击按钮');
    expect(cursor.duration).toBe(1200);
    expect(cursor.start).toBe(1000);
    expect(cursor.gestureStart).toBe(2200);
    const expectedControl = cursorArcControl(cursor.from, cursor.to);
    expect(cursor.control.x).toBeCloseTo(expectedControl.x);
    expect(cursor.control.y).toBeCloseTo(expectedControl.y);

    expect(cursorFlightProgress(cursor, 1000)).toBe(0);
    expect(cursorFlightProgress(cursor, 1600)).toBeCloseTo(0.5);
    expect(cursorFlightProgress(cursor, 2200)).toBe(1);
    const mid = cursorPointAt(cursor, 1600);
    const expected = quadraticPoint(cursor.from, cursor.control, cursor.to, 0.5);
    expect(mid.x).toBeCloseTo(expected.x);
    expect(mid.y).toBeCloseTo(expected.y);
    expect(cursorPointAt(cursor, 999)).toEqual(cursor.from);
    expect(cursorPointAt(cursor, 9999)).toEqual({ x: 60, y: 40 });
  });

  it('reduced-motion：瞬时到位、无倾斜无轨迹；原地事件时长 0', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true), 0, REDUCED);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'click', x: 260, y: 140 }), 100, REDUCED);
    const cursor = state.cursor!;
    expect(cursor.duration).toBe(0);
    expect(cursor.control).toEqual({ x: (1368 + 60) / 2, y: (836 + 40) / 2 });
    expect(cursorPointAt(cursor, 100)).toEqual({ x: 60, y: 40 });
    expect(cursorTiltRad(cursor, 100)).toBe(0);
    expect(cursorTrail(cursor, 100)).toEqual([]);

    let same = applyOverlayEvent(createOverlayState(0), presenceEvent(true), 0, LAYOUT);
    same = applyOverlayEvent(same, cursorEvent({ mode: 'click', x: 200 + 1368, y: 100 + 836 }), 100, LAYOUT);
    expect(same.cursor!.duration).toBe(0);
    expect(cursorPointAt(same.cursor!, 100)).toEqual({ x: 1368, y: 836 });
  });

  it('连续事件：到位后从上一个目标再起飞；飞行中断则从当前弧线位置起飞；不带 label 即清除', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true), 0, LAYOUT);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'click', x: 260, y: 140, label: '甲' }), 1000, LAYOUT);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'move', x: 300, y: 200 }), 5000, LAYOUT);
    expect(state.cursor!.from).toEqual({ x: 60, y: 40 });
    expect(state.cursor!.to).toEqual({ x: 100, y: 100 });
    expect(state.cursor!.label).toBeUndefined();

    const prev = state.cursor!;
    const at = 5000 + 275; // 270ms 处，飞行中
    const expectedFrom = cursorPointAt(prev, at);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'ok', x: 400, y: 300, label: '好了' }), at, LAYOUT);
    expect(state.cursor!.from.x).toBeCloseTo(expectedFrom.x);
    expect(state.cursor!.from.y).toBeCloseTo(expectedFrom.y);
    expect(state.cursor!.to).toEqual({ x: 200, y: 200 });
    expect(state.cursor!.label).toBe('好了');
  });

  it('drag 终点换算为本地坐标；dx/dy 原样保留；手势时长表', () => {
    let state = applyOverlayEvent(createOverlayState(0), cursorEvent({ mode: 'drag', x: 250, y: 150, x2: 350, y2: 250, label: '拖动' }), 0, LAYOUT);
    expect(state.cursor!.x2).toBeCloseTo(150);
    expect(state.cursor!.y2).toBeCloseTo(150);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'scroll', x: 210, y: 110, dx: 0, dy: 120 }), 10, LAYOUT);
    expect(state.cursor!.dx).toBe(0);
    expect(state.cursor!.dy).toBe(120);
    expect(state.cursor!.x2).toBeUndefined();
    expect(state.cursor!.label).toBeUndefined();
    expect(GESTURE_DURATIONS.click).toBe(550);
    expect(GESTURE_DURATIONS.ok).toBe(600);
    expect(GESTURE_DURATIONS.fail).toBe(400);
  });

  it('倾斜角不超过 ±35°；轨迹点最多 12 个、最新点在最前、渐隐、到位后淡完', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true), 0, LAYOUT);
    state = applyOverlayEvent(state, cursorEvent({ mode: 'click', x: 60, y: 40 }), 1000, LAYOUT);
    const cursor = state.cursor!; // 从 (1368, 836) 到 (60, 40)
    for (const t of [1020, 1200, 1600, 2000, 2190]) {
      expect(Math.abs(cursorTiltRad(cursor, t))).toBeLessThanOrEqual(CURSOR_TILT_MAX_RAD + 1e-9);
    }
    expect(cursorTiltRad(cursor, 1000)).toBe(0);
    expect(cursorTiltRad(cursor, 2200)).toBe(0);

    const trail = cursorTrail(cursor, 1300);
    expect(trail.length).toBeGreaterThan(3);
    expect(trail.length).toBeLessThanOrEqual(12);
    const head = cursorPointAt(cursor, 1300);
    expect(trail[0]!.x).toBeCloseTo(head.x);
    expect(trail[0]!.y).toBeCloseTo(head.y);
    expect(trail[0]!.alpha).toBe(1);
    expect(trail[trail.length - 1]!.alpha).toBeLessThan(trail[0]!.alpha);
    expect(trail[trail.length - 1]!.alpha).toBeGreaterThan(0);
    // 刚起飞时轨迹点很少
    expect(cursorTrail(cursor, 1005).length).toBeLessThanOrEqual(2);
    // 到位后短暂残留再淡完
    expect(cursorTrail(cursor, 2200 + 60).length).toBeGreaterThan(0);
    expect(cursorTrail(cursor, 2200 + CURSOR_TRAIL_FADE_MS + 1)).toEqual([]);
  });

  it('光标标签：cursor.label 优先，回落 presence.label；cursorPosition 无 cursor 时回落停靠点', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true, { state: 'working', label: '正在执行' }), 0, LAYOUT);
    expect(cursorLabel(state)).toBe('正在执行');
    expect(cursorPosition(state, 0, LAYOUT)).toEqual({ x: 1368, y: 836 });
    state = applyOverlayEvent(state, cursorEvent({ mode: 'move', x: 200, y: 100 }), 100, LAYOUT);
    expect(cursorLabel(state)).toBe('正在执行');
    state = applyOverlayEvent(state, cursorEvent({ mode: 'click', x: 200, y: 100, label: '点击' }), 200, LAYOUT);
    expect(cursorLabel(state)).toBe('点击');
    expect(cursorPosition(createOverlayState(0), 0, LAYOUT)).toEqual({ x: 1368, y: 836 });
  });
});

// ─── ring ────────────────────────────────────────────────────

describe('ring 事件', () => {
  it('新建：局部矩形、缺省 tone=target、创建/更新时刻；出现 0.35s 淡入', () => {
    let state = applyOverlayEvent(createOverlayState(0), ringEvent({ id: 'r1', x: 250, y: 150, w: 100, h: 50, label: '提交按钮', step: 2 }), 1000, LAYOUT);
    expect(state.rings).toHaveLength(1);
    const ring = state.rings[0]!;
    expect(ring).toMatchObject({ id: 'r1', x: 50, y: 50, w: 100, h: 50, tone: 'target', step: 2, label: '提交按钮', createdAt: 1000, updatedAt: 1000 });
    expect(ring.from).toBeUndefined();
    expect(ring.ttlMs).toBeUndefined();
    expect(ringOpacity(ring, 1000)).toBe(0);
    expect(ringOpacity(ring, 1000 + RING_APPEAR_MS / 2)).toBeCloseTo(easeOutCubic(0.5));
    expect(ringOpacity(ring, 1000 + RING_APPEAR_MS)).toBe(1);
    expect(ringRectAt(ring, 1000)).toEqual({ x: 50, y: 50, w: 100, h: 50 });
    expect(ringOpacity(ring, 999999)).toBe(1);
    expect(ringExpired(ring, 999999)).toBe(false);
  });

  it('同 id 再次到达：矩形平滑移动（from = 当时显示矩形），保留 createdAt、label 缺省沿用', () => {
    let state = applyOverlayEvent(createOverlayState(0), ringEvent({ id: 'r1', x: 250, y: 150, w: 100, h: 50, label: '提交按钮', tone: 'point', step: 2 }), 1000, LAYOUT);
    state = applyOverlayEvent(state, ringEvent({ id: 'r1', x: 350, y: 250, w: 120, h: 60, step: 3 }), 2000, LAYOUT);
    expect(state.rings).toHaveLength(1);
    const ring = state.rings[0]!;
    expect(ring).toMatchObject({ x: 150, y: 150, w: 120, h: 60, createdAt: 1000, updatedAt: 2000, step: 3, label: '提交按钮', tone: 'point' });
    expect(ring.from).toEqual({ x: 50, y: 50, w: 100, h: 50 });
    const mid = ringRectAt(ring, 2000 + RING_MOVE_MS / 2);
    expect(mid.x).toBeCloseTo(100);
    expect(mid.y).toBeCloseTo(100);
    expect(mid.w).toBeCloseTo(110);
    expect(mid.h).toBeCloseTo(55);
    expect(ringRectAt(ring, 2000 + RING_MOVE_MS)).toEqual({ x: 150, y: 150, w: 120, h: 60 });
    // 新 id 追加
    state = applyOverlayEvent(state, ringEvent({ id: 'r2', x: 210, y: 110, w: 40, h: 40 }), 2100, LAYOUT);
    expect(state.rings.map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  it('ttl：到期前 0.4s 淡出，到期 prune 移除；同 id 更新重新计时', () => {
    let state = applyOverlayEvent(createOverlayState(0), ringEvent({ id: 'r3', x: 200, y: 100, w: 10, h: 10, ttlMs: 1000 }), 3000, LAYOUT);
    const ring = state.rings[0]!;
    expect(ringExpired(ring, 3999)).toBe(false);
    expect(ringExpired(ring, 4000)).toBe(true);
    expect(ringOpacity(ring, 3600)).toBe(1);
    expect(ringOpacity(ring, 3800)).toBeCloseTo(0.5);
    expect(ringOpacity(ring, 4000)).toBe(0);
    expect(pruneExpired(state, 4000).rings).toEqual([]);
    state = applyOverlayEvent(state, ringEvent({ id: 'r3', x: 200, y: 100, w: 10, h: 10, ttlMs: 1000 }), 3500, LAYOUT);
    expect(ringExpired(state.rings[0]!, 4400)).toBe(false);
    expect(ringExpired(state.rings[0]!, 4500)).toBe(true);
    expect(RING_FADE_MS).toBe(400);
  });
});

// ─── hint ────────────────────────────────────────────────────

describe('hint 事件', () => {
  it('新建：本地坐标、缺省 tone=info 与缺省 ttl；出现 0.25s 淡入', () => {
    let state = applyOverlayEvent(createOverlayState(0), hintEvent({ id: 'h1', x: 300, y: 200, text: '这里' }), 1000, LAYOUT);
    expect(state.hints).toHaveLength(1);
    const hint = state.hints[0]!;
    expect(hint).toMatchObject({ id: 'h1', x: 100, y: 100, text: '这里', tone: 'info', ttlMs: HINT_DEFAULT_TTL_MS, createdAt: 1000, updatedAt: 1000 });
    expect(hintOpacity(hint, 1000)).toBe(0);
    expect(hintOpacity(hint, 1060)).toBeCloseTo(easeOutCubic(60 / 250));
    expect(hintOpacity(hint, 1250)).toBe(1);
    expect(hintOpacity(hint, 1000 + HINT_DEFAULT_TTL_MS - 150)).toBeCloseTo(0.5);
    expect(hintOpacity(hint, 1000 + HINT_DEFAULT_TTL_MS)).toBe(0);
    expect(hintExpired(hint, 1000 + HINT_DEFAULT_TTL_MS - 1)).toBe(false);
    expect(hintExpired(hint, 1000 + HINT_DEFAULT_TTL_MS)).toBe(true);
  });

  it('同 id 替换：重置动画与 ttl；到期 prune 移除', () => {
    let state = applyOverlayEvent(createOverlayState(0), hintEvent({ id: 'h1', x: 300, y: 200, text: '甲', tone: 'ok' }), 1000, LAYOUT);
    state = applyOverlayEvent(state, hintEvent({ id: 'h1', x: 310, y: 210, text: '乙', ttlMs: 500 }), 2000, LAYOUT);
    expect(state.hints).toHaveLength(1);
    const hint = state.hints[0]!;
    expect(hint).toMatchObject({ id: 'h1', x: 110, y: 110, text: '乙', tone: 'info', ttlMs: 500, createdAt: 2000, updatedAt: 2000 });
    expect(hintOpacity(hint, 2000)).toBe(0);
    expect(hintExpired(hint, 2499)).toBe(false);
    expect(hintExpired(hint, 2500)).toBe(true);
    expect(hintOpacity(hint, 2500)).toBe(0);
    expect(pruneExpired(state, 2500).hints).toEqual([]);
    state = applyOverlayEvent(state, hintEvent({ id: 'h2', x: 210, y: 110, text: '丙', tone: 'warn' }), 2010, LAYOUT);
    expect(state.hints).toHaveLength(2);
  });
});

// ─── ink ─────────────────────────────────────────────────────

describe('ink 事件', () => {
  it('box：全局→本地坐标、缺省暖橙/线宽 3、生命周期 = 绘制时长 + 6000（末 800 淡出）', () => {
    const state = applyOverlayEvent(createOverlayState(0), inkEvent('box', { x: 260, y: 140, w: 100, h: 50, label: '目标', id: 'b1' }), 1000, LAYOUT);
    expect(state.inks).toHaveLength(1);
    const item = state.inks[0]!;
    expect(item).toMatchObject({ id: 'b1', verb: 'box', key: 'id:b1', createdAt: 1000, keep: false, width: 3 });
    expect(item.args).toMatchObject({ x: 60, y: 40, w: 100, h: 50, label: '目标', id: 'b1' });
    expect(item.color).toEqual({ r: 255, g: 122, b: 61, a: 1 });
    expect(item.drawMs).toBeGreaterThan(0);
    expect(item.expiresAt).toBe(1000 + item.drawMs + INK_HOLD_MS);
    expect(inkProgress(item, 1000)).toBe(0);
    expect(inkProgress(item, 1000 + item.drawMs / 2)).toBeCloseTo(0.5);
    expect(inkProgress(item, 1000 + item.drawMs)).toBe(1);
    expect(inkOpacity(item, item.expiresAt!)).toBe(0);
    expect(inkOpacity(item, item.expiresAt! - INK_FADE_MS)).toBe(1);
    expect(inkOpacity(item, item.expiresAt! - INK_FADE_MS / 2)).toBeCloseTo(0.5);
    expect(inkExpired(item, item.expiresAt! - 1)).toBe(false);
    expect(inkExpired(item, item.expiresAt!)).toBe(true);
    expect(pruneExpired(state, item.expiresAt!).inks).toEqual([]);
    expect(INK_FADE_MS).toBe(800);
  });

  it('别名、颜色/线宽解析与夹取、keep 保留、answer 自动保留', () => {
    let state = applyOverlayEvent(createOverlayState(0), inkEvent('rect', { x: 210, y: 110, w: 20, h: 20, color: '#00FF0080', width: 99, keep: true }), 500, LAYOUT);
    const item = state.inks[0]!;
    expect(item.verb).toBe('box');
    expect(item.args.x).toBe(10);
    expect(item.args.y).toBe(10);
    expect(item.color).toEqual({ r: 0, g: 255, b: 0, a: 128 / 255 });
    expect(item.width).toBe(24);
    expect(item.keep).toBe(true);
    expect(item.expiresAt).toBeUndefined();
    expect(item.id).toBeUndefined();
    expect(item.key).toBe('ink:0');
    expect(inkOpacity(item, 1e9)).toBe(1);

    state = applyOverlayEvent(createOverlayState(0), inkEvent('answer', { text: '# 标题\n- 条目' }), 500, LAYOUT);
    expect(state.inks[0]!.keep).toBe(true);
    expect(state.inks[0]!.expiresAt).toBeUndefined();

    state = applyOverlayEvent(createOverlayState(0), inkEvent('box', { x: 200, y: 100, w: 10, h: 10, color: 'purple', width: 0 }), 0, LAYOUT);
    expect(state.inks[0]!.color).toEqual({ r: 191, g: 90, b: 242, a: 1 });
    expect(state.inks[0]!.width).toBe(1);
  });

  it('stroke 的 pts 换算坐标，pen 的 moves 保持增量；speed 影响绘制时长', () => {
    let state = applyOverlayEvent(createOverlayState(0), inkEvent('stroke', { pts: [[200, 100], [300, 100], [300, 200]] }), 0, LAYOUT);
    expect(state.inks[0]!.args.pts).toEqual([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }]);
    expect(inkStrokePathPoints(state.inks[0]!.args).at(-1)).toEqual({ x: 100, y: 100 });

    const moves = Array.from({ length: 20 }, () => [10, 0]);
    const slow = applyOverlayEvent(createOverlayState(0), inkEvent('pen', { x: 200, y: 100, moves, speed: 300 }), 0, LAYOUT).inks[0]!;
    const fast = applyOverlayEvent(createOverlayState(0), inkEvent('pen', { x: 200, y: 100, moves, speed: 'fast' }), 0, LAYOUT).inks[0]!;
    const def = applyOverlayEvent(createOverlayState(0), inkEvent('pen', { x: 200, y: 100, moves }), 0, LAYOUT).inks[0]!;
    expect(slow.args.x).toBe(0);
    expect(slow.args.y).toBe(0);
    expect(slow.args.moves).toHaveLength(20);
    expect(slow.args.moves?.[0]).toEqual({ x: 10, y: 0 });
    expect(slow.speed).toBe(300);
    expect(fast.speed).toBe(1600);
    expect(def.speed).toBe(700);
    expect(slow.drawMs).toBeGreaterThan(fast.drawMs);
    expect(fast.drawMs).toBeGreaterThan(0);
    const inkPts = inkInkPoints(def.args);
    expect(inkPts).toHaveLength(21);
    expect(inkPts[3]).toEqual({ x: 30, y: 0 });

    const marker = applyOverlayEvent(createOverlayState(0), inkEvent('marker', { x: 200, y: 100, moves }), 0, LAYOUT).inks[0]!;
    expect(marker.width).toBe(16);
    expect(marker.verb).toBe('marker');

    const arrow = applyOverlayEvent(createOverlayState(0), inkEvent('arrow', { x1: 200, y1: 100, x2: 400, y2: 100, straight: true }), 0, LAYOUT).inks[0]!;
    expect(inkArrowPathPoints(arrow.args)).toEqual([{ x: 0, y: 0 }, { x: 200, y: 0 }]);
    const curved = applyOverlayEvent(createOverlayState(0), inkEvent('arrow', { x1: 200, y1: 100, x2: 400, y2: 100 }), 0, LAYOUT).inks[0]!;
    const arrowPts = inkArrowPathPoints(curved.args);
    expect(arrowPts.length).toBe(25);
    expect(arrowPts.at(-1)).toEqual({ x: 200, y: 0 });
    expect(Math.min(...arrowPts.map((pt) => pt.y))).toBeLessThan(-10);
  });

  it('同 id 替换旧的；不同 id / 匿名顺序追加；nextInkKey 递增', () => {
    let state = applyOverlayEvent(createOverlayState(0), inkEvent('box', { x: 200, y: 100, w: 10, h: 10, id: 'same' }), 100, LAYOUT);
    state = applyOverlayEvent(state, inkEvent('circle', { x: 250, y: 150, r: 20, id: 'same' }), 200, LAYOUT);
    expect(state.inks).toHaveLength(1);
    expect(state.inks[0]!.verb).toBe('circle');
    expect(state.inks[0]!.args).toMatchObject({ x: 50, y: 50, r: 20 });
    expect(state.inks[0]!.createdAt).toBe(200);

    state = applyOverlayEvent(state, inkEvent('box', { x: 200, y: 100, w: 10, h: 10 }), 300, LAYOUT);
    state = applyOverlayEvent(state, inkEvent('box', { x: 200, y: 100, w: 10, h: 10 }), 400, LAYOUT);
    expect(state.inks.map((item) => item.key)).toEqual(['id:same', 'ink:2', 'ink:3']);
    // 事件顶层 id 优先于 args.id
    state = applyOverlayEvent(state, inkEvent('box', { x: 200, y: 100, w: 10, h: 10, id: 'inner' }, 'outer'), 500, LAYOUT);
    expect(state.inks.at(-1)!.id).toBe('outer');
    expect(state.inks.at(-1)!.key).toBe('id:outer');
  });

  it('ink 动词 erase：按 id 删、按矩形命中删；clear 只清墨迹；未知动词忽略', () => {
    let state = applyOverlayEvent(createOverlayState(0), inkEvent('box', { x: 260, y: 140, w: 40, h: 40, id: 'inside' }), 0, LAYOUT);
    state = applyOverlayEvent(state, inkEvent('box', { x: 500, y: 400, w: 40, h: 40, id: 'outside' }), 0, LAYOUT);
    state = applyOverlayEvent(state, inkEvent('erase', { x: 200, y: 100, w: 100, h: 100 }), 10, LAYOUT);
    expect(state.inks.map((item) => item.id)).toEqual(['outside']);
    state = applyOverlayEvent(state, inkEvent('erase', { id: 'outside' }), 20, LAYOUT);
    expect(state.inks).toEqual([]);
    // 无 id 无矩形：忽略
    const one = applyOverlayEvent(createOverlayState(0), inkEvent('box', { x: 200, y: 100, w: 10, h: 10, id: 'keepme' }), 0, LAYOUT);
    expect(applyOverlayEvent(one, inkEvent('erase', {}), 1, LAYOUT).inks).toHaveLength(1);
    expect(applyOverlayEvent(one, inkEvent('clear', {}), 1, LAYOUT).inks).toEqual([]);

    const hit = one.inks[0]!;
    expect(inkHitsRect(hit, { x: 0, y: 0, w: 50, h: 50 }, LAYOUT)).toBe(true);
    expect(inkHitsRect(hit, { x: 100, y: 100, w: 50, h: 50 }, LAYOUT)).toBe(false);

    const unknown = applyOverlayEvent(createOverlayState(0), inkEvent('blurp', { x: 200, y: 100 }), 0, LAYOUT);
    expect(unknown.inks).toEqual([]);
  });

  it('顶层 erase：带 id 删同名 ink/ring/hint，不带 id 清全部墨迹；顶层 clear 清 ink/ring/hint、保留 presence 与 cursor', () => {
    let state = applyOverlayEvent(createOverlayState(0), presenceEvent(true, { state: 'working' }), 0, LAYOUT);
    state = applyAll(state, [
      [inkEvent('box', { x: 200, y: 100, w: 10, h: 10, id: 'x1' }), 0],
      [ringEvent({ id: 'x1', x: 200, y: 100, w: 10, h: 10 }), 0],
      [hintEvent({ id: 'x1', x: 200, y: 100, text: 'hi' }), 0],
      [inkEvent('box', { x: 200, y: 100, w: 10, h: 10, id: 'x2' }), 0],
    ]);
    state = applyOverlayEvent(state, { type: 'cua.overlay', kind: 'erase', id: 'x1', ts: 1 }, 10, LAYOUT);
    expect(state.inks.map((item) => item.id)).toEqual(['x2']);
    expect(state.rings).toEqual([]);
    expect(state.hints).toEqual([]);
    expect(state.presence.on).toBe(true);

    state = applyOverlayEvent(state, { type: 'cua.overlay', kind: 'erase', ts: 1 }, 11, LAYOUT);
    expect(state.inks).toEqual([]);

    state = applyAll(state, [
      [ringEvent({ id: 'r', x: 200, y: 100, w: 10, h: 10 }), 12],
      [hintEvent({ id: 'h', x: 200, y: 100, text: 't' }), 12],
      [inkEvent('box', { x: 200, y: 100, w: 10, h: 10 }), 12],
    ]);
    state = applyOverlayEvent(state, { type: 'cua.overlay', kind: 'clear', ts: 1 }, 20, LAYOUT);
    expect(state.rings).toEqual([]);
    expect(state.hints).toEqual([]);
    expect(state.inks).toEqual([]);
    expect(state.presence.on).toBe(true);
    expect(state.presence.state).toBe('working');
    expect(state.cursor).not.toBeNull();
  });
});

// ─── answer Markdown ─────────────────────────────────────────

describe('answer 卡片的简单 Markdown 解析', () => {
  it('标题 / 列表 / 代码块 / 链接去语法 / 粗体与行内代码', () => {
    const blocks = parseAnswerMarkdown('# 标题\n\n- 第一项\n1. 第二步\n[文档](https://example.com)\n```ts\nconst x = 1;\n```');
    expect(blocks).toEqual([
      { kind: 'heading', text: '标题', depth: 1 },
      { kind: 'gap', text: '' },
      { kind: 'bullet', text: '第一项', depth: 0, marker: '•' },
      { kind: 'bullet', text: '第二步', depth: 0, marker: '1.' },
      { kind: 'text', text: '文档' },
      { kind: 'code', text: 'const x = 1;' },
    ]);
    expect(stripMarkdownInline('**加粗** 与 `代码` 和 <https://a.test>')).toBe('加粗 与 代码 和 https://a.test');
    expect(parseAnswerMarkdown('  - 子项').at(0)).toEqual({ kind: 'bullet', text: '子项', depth: 1, marker: '•' });
  });
});

// ─── WS 通道 ─────────────────────────────────────────────────

class FakeSock implements OverlaySocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.(null);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(null);
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}

describe('WS 通道（overlaySocket.ts）', () => {
  it('URL 与帧解析（过协议 schema）', () => {
    expect(buildOverlayWsUrl({ protocol: 'http:', host: '127.0.0.1:46300' })).toBe('ws://127.0.0.1:46300/ws/cua-overlay');
    expect(buildOverlayWsUrl({ protocol: 'https:', host: 'example.test' })).toBe('wss://example.test/ws/cua-overlay');
    // 与 @cpmo/protocol 防漂移：路径常量、ready 帧、各帧型解析结果与 schema 一致
    expect(CUA_OVERLAY_WS_PATH).toBe(protocol.CUA_OVERLAY_WS_PATH);
    expect(protocol.cuaOverlayClientMessageSchema.safeParse(JSON.parse(OVERLAY_READY_MESSAGE)).success).toBe(true);
    const samples: unknown[] = [
      { type: 'cua.overlay', kind: 'clear', ts: 1 },
      { type: 'cua.overlay', kind: 'presence', on: true, state: 'working', label: '执行中', ts: 2 },
      { type: 'cua.overlay', kind: 'cursor', mode: 'drag', x: 1, y: 2, x2: 3, y2: 4, label: '拖动', ts: 3, extra: 'x' },
      { type: 'cua.overlay', kind: 'ring', id: 'r', x: 1, y: 2, w: 3, h: 4, step: 2, tone: 'point', ttlMs: 500, ts: 4 },
      { type: 'cua.overlay', kind: 'hint', id: 'h', x: 1, y: 2, text: '提示', tone: 'warn', ts: 5 },
      { type: 'cua.overlay', kind: 'ink', id: 'i', verb: 'box', args: { x: 1 }, raw: 'box 1 2 3 4', ts: 6 },
      { type: 'cua.overlay', kind: 'erase', id: 'i', ts: 7 },
    ];
    for (const sample of samples) {
      const expected = protocol.cuaOverlayEventSchema.parse(sample);
      expect(parseOverlayFrame(JSON.stringify(sample))).toEqual(expected);
    }
    expect(parseOverlayFrame(JSON.stringify({ type: 'cua.overlay', kind: 'ring', id: 'r', x: 1, y: 2, w: 3, h: 4, step: 100, ts: 1 }))).toBeUndefined();
    expect(parseOverlayFrame(JSON.stringify({ type: 'cua.overlay', kind: 'cursor', mode: 'nope', x: 1, y: 2, ts: 1 }))).toBeUndefined();
    expect(parseOverlayFrame(JSON.stringify({ type: 'cua.overlay', kind: 'nope', ts: 1 }))).toBeUndefined();
    expect(parseOverlayFrame('not json')).toBeUndefined();
    expect(parseOverlayFrame(123)).toBeUndefined();
    expect(JSON.parse(OVERLAY_READY_MESSAGE)).toEqual({ type: 'cua.overlay.ready' });
  });

  it('重连退避 0.5s → 5s 封顶', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(nextReconnectDelay)).toEqual([500, 1000, 2000, 4000, 5000, 5000, 5000]);
  });

  it('open 后发 ready；下行事件回调、坏帧丢弃；断开按退避重连，open 成功重置退避；stop 阻止重连', () => {
    const sockets: FakeSock[] = [];
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const events: CuaOverlayEvent[] = [];
    const link = new OverlayLink({
      createSocket: () => {
        const sock = new FakeSock();
        sockets.push(sock);
        return sock;
      },
      onEvent: (event) => events.push(event),
      setTimeoutFn: (fn, ms) => {
        const timer = { fn, ms, cancelled: false };
        timers.push(timer);
        return timer;
      },
      clearTimeoutFn: (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    });
    link.start();
    expect(sockets).toHaveLength(1);
    const first = sockets[0]!;
    first.open();
    expect(link.connected).toBe(true);
    expect(first.sent).toEqual([OVERLAY_READY_MESSAGE]);
    first.receive(JSON.stringify({ type: 'cua.overlay', kind: 'clear', ts: 1 }));
    expect(events).toHaveLength(1);
    first.receive('garbage');
    first.receive(JSON.stringify({ type: 'cua.overlay', kind: 'nope', ts: 1 }));
    expect(events).toHaveLength(1);

    first.close();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(500);
    timers[0]!.fn();
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.open(); // 成功 → 重置退避
    second.close();
    expect(timers.at(-1)!.ms).toBe(500);
    timers.at(-1)!.fn();
    expect(sockets).toHaveLength(3);
    sockets[2]!.close(); // 没 open 过就断：退避继续增长
    expect(timers.at(-1)!.ms).toBe(1000);
    timers.at(-1)!.fn();
    expect(sockets).toHaveLength(4);
    sockets[3]!.close();
    expect(timers.at(-1)!.ms).toBe(2000);

    link.stop();
    expect(timers.at(-1)!.cancelled).toBe(true);
    // stop 之后定时器就算触发也不再重连（模拟被取消的情况也验 stopped 门）
    timers.at(-1)!.fn();
    expect(sockets).toHaveLength(4);
  });

  it('构造 socket 抛错：按退避重试', () => {
    let fail = true;
    const sockets: FakeSock[] = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const link = new OverlayLink({
      createSocket: () => {
        if (fail) throw new Error('nope');
        const sock = new FakeSock();
        sockets.push(sock);
        return sock;
      },
      onEvent: () => undefined,
      setTimeoutFn: (fn, ms) => {
        const timer = { fn, ms };
        timers.push(timer);
        return timer;
      },
      clearTimeoutFn: () => undefined,
    });
    link.start();
    expect(sockets).toHaveLength(0);
    expect(timers.map((timer) => timer.ms)).toEqual([500]);
    fail = false;
    timers[0]!.fn();
    expect(sockets).toHaveLength(1);
    link.stop();
    expect(sockets[0]!.closed).toBe(true);
  });
});
