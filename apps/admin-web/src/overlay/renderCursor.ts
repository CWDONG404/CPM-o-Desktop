/**
 * 伴侣光标（覆盖层最上层）的绘制：指南针/纸飞机式尖角指针 + 柔和光晕 + 尾部拖点。
 * - 造型：双面折纸风筝形「指南针针尖」，尖端落在光标点（0,0），尾部沿右下 45°；暖橙渐变 + 白色折痕；
 *   静止时尾部三颗渐隐小圆点；飞行时每 22ms 一点的最多 12 点拖尾；
 * - 飞行：位置/倾斜/缩放来自 overlayState（二次贝塞尔 + easeInOutCubic，倾斜 ≤±35°，scale 1→1.12→1）；
 * - 手势：click/double 涟漪、right 右下小弧、drag 流动虚线 + 端点圆、scroll 流动短弧、type 跳动的三点、
 *   wait 缓慢轨道点、ok 7 颗星点绽放、fail 水平抖动 ±6pt + 红色；
 * - presence.state：idle 呼吸 3.6s、waiting 更慢、thinking/working 外围虚线轨道环、done 短暂绽放、error 红 + 抖一次；
 * - 上方短标签胶囊（cursor.label 优先，回落 presence.label），随光标移动并避让窗口边缘；
 * - prefers-reduced-motion：不飞行（状态已瞬时到位）、不倾斜、不拖尾、不抖动、不绽放，手势只做静态淡入淡出。
 */
import type { CuaCursorMode, CuaOverlayState } from '@cpmo/protocol';
import {
  OVERLAY_ACCENT,
  OVERLAY_ACCENT_HI,
  OVERLAY_ACCENT_LO,
  OVERLAY_ERROR,
  OVERLAY_SUCCESS,
  clamp,
  clamp01,
  easeOutCubic,
  lerp,
  parseColor,
  rgbaString,
  type OverlayLayout,
  type Point,
  type Rgba,
} from './base';
import {
  GESTURE_DURATIONS,
  cursorFlightRawProgress,
  cursorLabel,
  cursorPointAt,
  cursorTiltRad,
  cursorTrail,
  presenceAlpha,
  type CursorState,
  type OverlayState,
} from './overlayState';
import { FONT_STACK, drawPill, wrapText } from './canvasText';

// 指针几何（本地坐标；尖端 = 光标锚点，轴沿右下 45°）
const AXIS = Math.SQRT1_2;
/** 指针整体放大倍数（尖端仍在锚点）。 */
const CURSOR_DRAW_SCALE = 1.25;
const SHOULDER_A: Point = { x: 5.374, y: 11.596 };
const SHOULDER_B: Point = { x: 11.596, y: 5.374 };
const TAIL: Point = { x: 14.849, y: 14.849 };

interface CursorPalette {
  hi: string;
  mid: string;
  lo: string;
  accent: Rgba;
}

const WARM_PALETTE: CursorPalette = {
  hi: OVERLAY_ACCENT_HI,
  mid: OVERLAY_ACCENT,
  lo: OVERLAY_ACCENT_LO,
  accent: parseColor(OVERLAY_ACCENT),
};

const ERROR_PALETTE: CursorPalette = {
  hi: '#FFC7C2',
  mid: OVERLAY_ERROR,
  lo: '#B3241B',
  accent: parseColor(OVERLAY_ERROR),
};

const STAR_COLORS: Rgba[] = [parseColor('#FFD166'), parseColor(OVERLAY_SUCCESS), parseColor(OVERLAY_ACCENT)];

interface PresenceLook {
  period: number;
  amp: number;
  glow: number;
  orbit: boolean;
}

function lookFor(state: CuaOverlayState): PresenceLook {
  switch (state) {
    case 'idle':
      return { period: 3600, amp: 0.04, glow: 0.9, orbit: false };
    case 'listening':
      return { period: 2600, amp: 0.035, glow: 0.85, orbit: false };
    case 'thinking':
    case 'working':
      return { period: 3400, amp: 0.035, glow: 0.95, orbit: true };
    case 'waiting':
      return { period: 5400, amp: 0.03, glow: 0.75, orbit: false };
    case 'done':
      return { period: 3600, amp: 0.04, glow: 1.05, orbit: false };
    case 'error':
      return { period: 3000, amp: 0.025, glow: 0.85, orbit: false };
  }
}

function sparklePath(ctx: CanvasRenderingContext2D, cx: number, cy: number, outer: number, rotation: number): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const radius = i % 2 === 0 ? outer : outer * 0.32;
    const angle = rotation + (i * Math.PI) / 4;
    const px = cx + Math.cos(angle) * radius;
    const py = cy + Math.sin(angle) * radius;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

/** ok / done 的星点绽放：6–8 颗四角星从半径 8 扩到 34、缩小并消失（0.6s）。 */
function drawStarBurst(ctx: CanvasRenderingContext2D, cx: number, cy: number, elapsed: number, duration: number, fade: number, count: number = 7): void {
  if (elapsed < 0 || elapsed > duration) return;
  const p = clamp01(elapsed / duration);
  const eased = easeOutCubic(p);
  const radius = lerp(9, 34, eased);
  const size = lerp(4.6, 0.8, eased);
  const alpha = (1 - p) * fade;
  if (alpha <= 0) return;
  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2 + 0.35 + eased * 0.25;
    const px = cx + Math.cos(angle) * radius;
    const py = cy + Math.sin(angle) * radius;
    const color = STAR_COLORS[i % STAR_COLORS.length] ?? WARM_PALETTE.accent;
    sparklePath(ctx, px, py, size, angle);
    ctx.fillStyle = rgbaString(color, alpha);
    ctx.fill();
  }
  // 中心一圈扩散细环
  ctx.beginPath();
  ctx.arc(cx, cy, lerp(4, 22, eased), 0, Math.PI * 2);
  ctx.strokeStyle = rgbaString(WARM_PALETTE.accent, alpha * 0.55);
  ctx.lineWidth = 1.6;
  ctx.stroke();
}

function drawRipple(ctx: CanvasRenderingContext2D, cx: number, cy: number, elapsed: number, duration: number, fade: number, reduce: boolean, color: Rgba): void {
  if (elapsed < 0 || elapsed > duration) return;
  const p = clamp01(elapsed / duration);
  if (reduce) {
    ctx.beginPath();
    ctx.arc(cx, cy, 14, 0, Math.PI * 2);
    ctx.strokeStyle = rgbaString(color, (1 - p) * 0.8 * fade);
    ctx.lineWidth = 2;
    ctx.stroke();
    return;
  }
  const eased = easeOutCubic(p);
  ctx.beginPath();
  ctx.arc(cx, cy, lerp(6, 30, eased), 0, Math.PI * 2);
  ctx.strokeStyle = rgbaString(color, (1 - p) * 0.88 * fade);
  ctx.lineWidth = lerp(2.8, 0.8, p);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(1, lerp(4, 16, eased)), 0, Math.PI * 2);
  ctx.strokeStyle = rgbaString(color, (1 - p) * 0.36 * fade);
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

function drawRightArc(ctx: CanvasRenderingContext2D, cx: number, cy: number, elapsed: number, fade: number, reduce: boolean, color: Rgba): void {
  const duration = GESTURE_DURATIONS.right;
  if (elapsed < 0 || elapsed > duration) return;
  const fadeOut = elapsed > 650 ? clamp01((duration - elapsed) / 300) : 1;
  const p = reduce ? 1 : easeOutCubic(clamp01(elapsed / 300));
  const start = 0.28;
  const end = start + 1.42 * p;
  ctx.beginPath();
  ctx.arc(cx, cy, 19, start, end);
  ctx.strokeStyle = rgbaString(color, 0.92 * fadeOut * fade);
  ctx.lineWidth = 2.6;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx + Math.cos(start) * 19, cy + Math.sin(start) * 19, 2.3, 0, Math.PI * 2);
  ctx.fillStyle = rgbaString(color, 0.95 * fadeOut * fade);
  ctx.fill();
}

function drawDrag(ctx: CanvasRenderingContext2D, cursor: CursorState, elapsed: number, fade: number, reduce: boolean, color: Rgba): void {
  const duration = GESTURE_DURATIONS.drag;
  if (elapsed < 0 || elapsed > duration) return;
  const start: Point = cursor.to;
  const end: Point = { x: cursor.x2 ?? start.x, y: cursor.y2 ?? start.y };
  const p = reduce ? 1 : easeOutCubic(clamp01(elapsed / 420));
  const fadeOut = elapsed > 1300 ? clamp01((duration - elapsed) / 300) : 1;
  const alpha = fadeOut * fade;
  if (alpha <= 0) return;
  const ex = lerp(start.x, end.x, p);
  const ey = lerp(start.y, end.y, p);
  ctx.save();
  ctx.setLineDash([9, 7]);
  ctx.lineDashOffset = reduce ? 0 : -((elapsed / 1000) * 42) % 16;
  ctx.strokeStyle = rgbaString(color, 0.92 * alpha);
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.lineTo(ex, ey);
  ctx.stroke();
  ctx.restore();
  // 起点小点
  ctx.beginPath();
  ctx.arc(start.x, start.y, 3, 0, Math.PI * 2);
  ctx.fillStyle = rgbaString(color, 0.85 * alpha);
  ctx.fill();
  // 端点小圆：到位后弹出
  if (p >= 1) {
    const pop = reduce ? 1 : easeOutCubic(clamp01((elapsed - 420) / 180));
    const r = 5.5 * (0.6 + 0.4 * pop);
    ctx.beginPath();
    ctx.arc(end.x, end.y, r, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(color, 0.95 * alpha);
    ctx.fill();
    ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.78 }, alpha);
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function drawScroll(ctx: CanvasRenderingContext2D, cursor: CursorState, elapsed: number, fade: number, reduce: boolean, color: Rgba): void {
  const duration = GESTURE_DURATIONS.scroll;
  if (elapsed < 0 || elapsed > duration) return;
  const dx = cursor.dx ?? 0;
  const dy = cursor.dy ?? 0;
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const magnitude = Math.max(Math.abs(dx), Math.abs(dy));
  const dir = vertical ? (dy < 0 ? -1 : 1) : dx < 0 ? -1 : 1;
  const amp = clamp(magnitude / 6, 10, 26);
  const alpha = fade * (elapsed > 800 ? clamp01((duration - elapsed) / 200) : 1);
  if (alpha <= 0) return;
  const cycle = reduce ? 0.5 : (elapsed % 800) / 800;
  const cx = cursor.to.x;
  const cy = cursor.to.y;
  for (let i = 0; i < 3; i += 1) {
    const phase = ((i / 3 + cycle) % 1 + 1) % 1;
    const offset = (phase - 0.5) * amp * 2;
    const edge = Math.sin(Math.PI * phase);
    const a = alpha * (0.25 + 0.75 * edge);
    ctx.beginPath();
    if (vertical) {
      const py = cy + dir * offset;
      ctx.moveTo(cx - 8, py - 2.5 * dir);
      ctx.quadraticCurveTo(cx, py + 4 * dir, cx + 8, py - 2.5 * dir);
    } else {
      const px = cx + dir * offset;
      ctx.moveTo(px - 2.5 * dir, cy - 8);
      ctx.quadraticCurveTo(px + 4 * dir, cy, px - 2.5 * dir, cy + 8);
    }
    ctx.strokeStyle = rgbaString(color, 0.9 * a);
    ctx.lineWidth = 2.4;
    ctx.stroke();
  }
}

function drawType(ctx: CanvasRenderingContext2D, cursor: CursorState, elapsed: number, fade: number, reduce: boolean, color: Rgba): void {
  const duration = GESTURE_DURATIONS.type;
  if (elapsed < 0 || elapsed > duration) return;
  const alpha = fade * (elapsed > 750 ? clamp01((duration - elapsed) / 200) : 1);
  if (alpha <= 0) return;
  for (let i = 0; i < 3; i += 1) {
    const bounce = reduce ? 0 : Math.abs(Math.sin((elapsed / 450 + i * 0.16) * Math.PI * 2)) * 4.5;
    const px = cursor.to.x + 24 + i * 9;
    const py = cursor.to.y + 3 - bounce;
    ctx.beginPath();
    ctx.arc(px, py, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(color, 0.92 * alpha);
    ctx.fill();
  }
}

function drawWaitOrbit(ctx: CanvasRenderingContext2D, cursor: CursorState, elapsed: number, fade: number, reduce: boolean, color: Rgba): void {
  const duration = GESTURE_DURATIONS.wait;
  if (elapsed < 0 || elapsed > duration) return;
  const appear = clamp01(elapsed / 250);
  const fadeOut = elapsed > duration - 300 ? clamp01((duration - elapsed) / 300) : 1;
  const alpha = appear * fadeOut * fade;
  if (alpha <= 0) return;
  const cx = cursor.to.x + 5;
  const cy = cursor.to.y + 5;
  const radius = 19;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = rgbaString(color, 0.2 * alpha);
  ctx.lineWidth = 1.2;
  ctx.stroke();
  const base = reduce ? 0 : (elapsed / duration) * Math.PI * 2;
  for (let i = 0; i < 3; i += 1) {
    const angle = base + (i * Math.PI * 2) / 3;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, 2.4, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(color, 0.9 * alpha);
    ctx.fill();
  }
}

function drawGestures(ctx: CanvasRenderingContext2D, cursor: CursorState, now: number, layout: OverlayLayout, fade: number, color: Rgba): void {
  const elapsed = now - cursor.gestureStart;
  if (elapsed < 0) return;
  const mode: CuaCursorMode = cursor.mode;
  const duration = GESTURE_DURATIONS[mode];
  if (duration <= 0 || elapsed > duration) return;
  const reduce = layout.reduceMotion;
  const cx = cursor.to.x;
  const cy = cursor.to.y;
  switch (mode) {
    case 'click':
      drawRipple(ctx, cx, cy, elapsed, GESTURE_DURATIONS.click, fade, reduce, color);
      break;
    case 'double':
      drawRipple(ctx, cx, cy, elapsed, 550, fade, reduce, color);
      drawRipple(ctx, cx, cy, elapsed - 150, 550, fade, reduce, color);
      break;
    case 'right':
      drawRightArc(ctx, cx, cy, elapsed, fade, reduce, color);
      break;
    case 'drag':
      drawDrag(ctx, cursor, elapsed, fade, reduce, color);
      break;
    case 'scroll':
      drawScroll(ctx, cursor, elapsed, fade, reduce, color);
      break;
    case 'type':
      drawType(ctx, cursor, elapsed, fade, reduce, color);
      break;
    case 'wait':
      drawWaitOrbit(ctx, cursor, elapsed, fade, reduce, color);
      break;
    case 'ok':
      if (reduce) {
        // reduce-motion：不做向外绽放，只画一圈静止星点并在时长内淡出
        const p = clamp01(elapsed / GESTURE_DURATIONS.ok);
        const alpha = (1 - p) * fade;
        if (alpha > 0) {
          for (let i = 0; i < 7; i += 1) {
            const angle = (i / 7) * Math.PI * 2 + 0.35;
            const color = STAR_COLORS[i % STAR_COLORS.length] ?? WARM_PALETTE.accent;
            sparklePath(ctx, cx + 4 + Math.cos(angle) * 24, cy + 4 + Math.sin(angle) * 24, 3.4, angle);
            ctx.fillStyle = rgbaString(color, alpha);
            ctx.fill();
          }
        }
      } else {
        drawStarBurst(ctx, cx + 4, cy + 4, elapsed, GESTURE_DURATIONS.ok, fade, 7);
      }
      break;
    case 'fail':
    default:
      break;
  }
}

function shakeOffset(elapsed: number, duration: number): number {
  if (elapsed < 0 || elapsed > duration) return 0;
  const t = elapsed / duration;
  return Math.sin(t * Math.PI * 8) * 6 * (1 - t);
}

function drawHalo(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, palette: CursorPalette, strength: number, fade: number): void {
  const cx = x + 6;
  const cy = y + 6;
  const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  gradient.addColorStop(0, rgbaString(palette.accent, 0.3 * strength * fade));
  gradient.addColorStop(0.55, rgbaString(palette.accent, 0.11 * strength * fade));
  gradient.addColorStop(1, rgbaString(palette.accent, 0));
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();
}

function drawOrbitRing(ctx: CanvasRenderingContext2D, x: number, y: number, now: number, reduce: boolean, palette: CursorPalette, fade: number): void {
  ctx.save();
  ctx.translate(x + 5, y + 5);
  if (!reduce) ctx.rotate((now / 3200) * Math.PI * 2);
  ctx.strokeStyle = rgbaString(palette.accent, 0.32 * fade);
  ctx.lineWidth = 1.6;
  ctx.setLineDash([3, 7]);
  ctx.beginPath();
  ctx.arc(0, 0, 25, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawTailDots(ctx: CanvasRenderingContext2D, x: number, y: number, palette: CursorPalette, fade: number): void {
  const dots = [
    { d: 31.25, r: 2.2, a: 0.42 },
    { d: 35.6, r: 1.6, a: 0.26 },
    { d: 40, r: 1.1, a: 0.13 },
  ];
  for (const dot of dots) {
    const px = x + dot.d * AXIS;
    const py = y + dot.d * AXIS;
    ctx.beginPath();
    ctx.arc(px, py, dot.r, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(palette.accent, dot.a * fade);
    ctx.fill();
  }
}

function drawKite(ctx: CanvasRenderingContext2D, x: number, y: number, rotation: number, scale: number, palette: CursorPalette, fade: number): void {
  ctx.save();
  ctx.translate(x, y);
  if (rotation !== 0) ctx.rotate(rotation);
  ctx.scale(scale * CURSOR_DRAW_SCALE, scale * CURSOR_DRAW_SCALE);
  ctx.lineJoin = 'round';

  // 上/右面（亮）
  const gradUpper = ctx.createLinearGradient(0, 0, TAIL.x, TAIL.y);
  gradUpper.addColorStop(0, palette.hi);
  gradUpper.addColorStop(0.55, palette.mid);
  gradUpper.addColorStop(1, palette.lo);
  ctx.shadowColor = rgbaString(palette.accent, 0.65 * fade);
  ctx.shadowBlur = 14;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(SHOULDER_B.x, SHOULDER_B.y);
  ctx.lineTo(TAIL.x, TAIL.y);
  ctx.closePath();
  ctx.fillStyle = gradUpper;
  ctx.fill();

  // 下/左面（深）
  const gradLower = ctx.createLinearGradient(0, 0, TAIL.x, TAIL.y);
  gradLower.addColorStop(0, palette.mid);
  gradLower.addColorStop(1, palette.lo);
  ctx.shadowColor = rgbaString(palette.accent, 0.5 * fade);
  ctx.shadowBlur = 11;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(TAIL.x, TAIL.y);
  ctx.lineTo(SHOULDER_A.x, SHOULDER_A.y);
  ctx.closePath();
  ctx.fillStyle = gradLower;
  ctx.fill();

  // 折痕（纸飞机/指南针中缝）
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.6 }, fade);
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(0.7, 0.7);
  ctx.lineTo(TAIL.x - 0.7, TAIL.y - 0.7);
  ctx.stroke();

  // 外轮廓微亮边
  ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.42 }, fade);
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(SHOULDER_B.x, SHOULDER_B.y);
  ctx.lineTo(TAIL.x, TAIL.y);
  ctx.lineTo(SHOULDER_A.x, SHOULDER_A.y);
  ctx.closePath();
  ctx.stroke();

  ctx.restore();
}

function drawLabel(ctx: CanvasRenderingContext2D, state: OverlayState, cursor: CursorState, pos: Point, now: number, layout: OverlayLayout, fade: number, palette: CursorPalette): void {
  if (!state.presence.on) return;
  const label = cursorLabel(state);
  if (label === undefined) return;
  const font = `600 12px ${FONT_STACK}`;
  ctx.save();
  ctx.font = font;
  const lines = wrapText(ctx, label, 220, font);
  let textW = 0;
  for (const line of lines) textW = Math.max(textW, ctx.measureText(line).width);
  const w = Math.ceil(textW + 20 + 12);
  const h = Math.ceil(lines.length * 16 + 10);
  const anchorX = pos.x + 7;
  const lx = clamp(anchorX - w / 2, 6, Math.max(6, layout.width - w - 6));
  const ly = clamp(pos.y - h - 24, 6, Math.max(6, layout.height - h - 6));
  const appear = clamp01((now - cursor.start) / 150);
  drawPill(ctx, label, lx, ly, {
    font,
    paddingX: 10,
    paddingY: 5,
    lineHeight: 16,
    maxWidth: 240,
    dotColor: rgbaString(palette.accent, 1),
    alpha: appear * fade,
  });
  ctx.restore();
}

/** 画整个伴侣光标层（数据来自 state；fade = 覆盖层整体显隐）。 */
export function drawCursor(ctx: CanvasRenderingContext2D, state: OverlayState, now: number, layout: OverlayLayout): void {
  const cursor = state.cursor;
  if (cursor === null) return;
  const fade = presenceAlpha(state.presence, now);
  if (fade <= 0) return;
  const reduce = layout.reduceMotion;
  const online = state.presence.on;

  const gestureElapsed = now - cursor.gestureStart;
  const gestureActive = gestureElapsed >= 0 && gestureElapsed <= GESTURE_DURATIONS[cursor.mode];
  const errorTint = (online && state.presence.state === 'error') || (cursor.mode === 'fail' && gestureActive);
  const palette = errorTint ? ERROR_PALETTE : WARM_PALETTE;

  const look = lookFor(state.presence.state);
  const phase = ((now % look.period) + look.period) % look.period / look.period;
  const breath = reduce || !online ? 1 : 1 + look.amp * Math.sin(phase * Math.PI * 2);
  const glowPulse = reduce || !online ? 1 : 1 + 0.25 * Math.sin(phase * Math.PI * 2);

  const raw = cursorFlightRawProgress(cursor, now);
  const flying = !reduce && cursor.duration > 0 && now >= cursor.start && now < cursor.start + cursor.duration;
  const flightScale = flying ? 1 + 0.12 * Math.sin(Math.PI * raw) : 1;
  const tilt = reduce ? 0 : cursorTiltRad(cursor, now);

  let shake = 0;
  if (!reduce) {
    if (cursor.mode === 'fail') shake += shakeOffset(gestureElapsed, GESTURE_DURATIONS.fail);
    if (online && state.presence.state === 'error') shake += shakeOffset(now - state.presence.since, 400);
  }

  let press = 1;
  if (!reduce && (cursor.mode === 'click' || cursor.mode === 'double') && gestureElapsed >= 0 && gestureElapsed < 160) {
    press = 1 - 0.14 * Math.sin((Math.PI * gestureElapsed) / 160);
  }

  const pos = cursorPointAt(cursor, now);
  const x = pos.x + shake;
  const y = pos.y;
  const scale = breath * flightScale * press;

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 飞行拖点（在光标下方）
  if (!reduce) {
    for (const pt of cursorTrail(cursor, now)) {
      if (pt.alpha <= 0.02) continue;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 1.2 + pt.alpha * 2.0, 0, Math.PI * 2);
      ctx.fillStyle = rgbaString(palette.accent, pt.alpha * 0.55 * fade);
      ctx.fill();
    }
  }

  // 静置时尾部三颗渐隐小点
  if (!flying && !reduce) drawTailDots(ctx, x, y, palette, fade);

  // 思考 / 工作：外围缓慢旋转的虚线轨道环
  if (online && look.orbit) drawOrbitRing(ctx, x, y, now, reduce, palette, fade);

  // 柔和光晕
  drawHalo(ctx, x, y, 34 * (0.95 + 0.08 * glowPulse), palette, glowPulse, fade);

  // presence=done：短暂绽放
  if (online && state.presence.state === 'done' && !reduce) {
    drawStarBurst(ctx, x + 4, y + 4, now - state.presence.since, 600, fade, 7);
  }

  // 手势
  drawGestures(ctx, cursor, now, layout, fade, palette.accent);

  // 光标本体
  drawKite(ctx, x, y, tilt, scale, palette, fade);

  // 标签胶囊
  drawLabel(ctx, state, cursor, pos, now, layout, fade, palette);

  ctx.restore();
}

