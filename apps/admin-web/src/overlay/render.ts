/**
 * 覆盖层每帧绘制编排：圈选（ring）→ 墨迹（ink）→ 提示气泡（hint）→ 伴侣光标（cursor，最上层）。
 * 圈选：暖橙系圆角选框——四角粗括号 + 流动虚线边 + 极淡填充；0.35s 展开（scale 0.96→1 + 淡入）；
 * 左上角圆形编号徽章（1–99）；标签胶囊在框下方（放不下自动翻到上方）；ttl 末 0.4s 淡出。
 * 提示：暗色玻璃气泡 + 指向锚点的三角 + 小图标（ok 绿勾 / warn 琥珀叹号 / info 中性），靠近窗口边缘自动翻到下方并横向收拢，
 * 0.25s 上浮淡入；ttl 末 0.3s 淡出。
 */
import {
  OVERLAY_ACCENT,
  OVERLAY_INFO,
  OVERLAY_SUCCESS,
  OVERLAY_WARN,
  clamp,
  clamp01,
  easeOutCubic,
  lerp,
  parseColor,
  rgbaString,
  type OverlayLayout,
  type Rgba,
} from './base';
import {
  HINT_APPEAR_MS,
  RING_APPEAR_MS,
  hintOpacity,
  presenceAlpha,
  ringOpacity,
  ringRectAt,
  type HintState,
  type HintTone,
  type OverlayState,
  type RingState,
  type RingTone,
} from './overlayState';
import { drawInk } from './renderInk';
import { drawCursor } from './renderCursor';
import { FONT_STACK, drawPill, roundRectPath, wrapText } from './canvasText';

const RING_TONES: Record<RingTone, Rgba> = {
  target: parseColor(OVERLAY_ACCENT),
  point: parseColor('#FFB454'),
  region: parseColor('#FF8F6B'),
};

const HINT_TONES: Record<HintTone, Rgba> = {
  info: parseColor(OVERLAY_INFO),
  ok: parseColor(OVERLAY_SUCCESS),
  warn: parseColor(OVERLAY_WARN),
};

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const HINT_TEXT: Rgba = { r: 245, g: 246, b: 250, a: 1 };

function drawRingBadge(ctx: CanvasRenderingContext2D, x: number, y: number, step: number, color: Rgba, alpha: number): void {
  const n = clamp(Math.round(step), 1, 99);
  ctx.save();
  ctx.shadowColor = rgbaString(color, 0.55 * alpha);
  ctx.shadowBlur = 10;
  ctx.beginPath();
  ctx.arc(x, y, 12, 0, Math.PI * 2);
  ctx.fillStyle = rgbaString(color, alpha);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = rgbaString(WHITE, 0.9 * alpha);
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.fillStyle = rgbaString(WHITE, alpha);
  ctx.font = `700 12px ${FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(n), x, y + 0.5);
  ctx.restore();
}

function drawRingLabel(ctx: CanvasRenderingContext2D, ring: RingState, rect: { x: number; y: number; w: number; h: number }, color: Rgba, alpha: number, layout: OverlayLayout): void {
  const label = ring.label;
  if (label === undefined || label.trim() === '') return;
  const font = `600 12px ${FONT_STACK}`;
  ctx.save();
  ctx.font = font;
  const lines = wrapText(ctx, label, 240, font);
  let textW = 0;
  for (const line of lines) textW = Math.max(textW, ctx.measureText(line).width);
  const w = Math.ceil(textW + 20 + 12);
  const h = Math.ceil(lines.length * 16 + 10);
  const cx = rect.x + rect.w / 2;
  let y = rect.y + rect.h + 8;
  if (y + h > layout.height - 6) y = rect.y - h - 8;
  const x = clamp(cx - w / 2, 6, Math.max(6, layout.width - w - 6));
  const safeY = clamp(y, 6, Math.max(6, layout.height - h - 6));
  drawPill(ctx, label, x, safeY, {
    font,
    maxWidth: 260,
    paddingX: 10,
    paddingY: 5,
    lineHeight: 16,
    border: rgbaString(color, 0.5 * alpha),
    dotColor: rgbaString(color, alpha),
    alpha,
  });
  ctx.restore();
}

function drawRing(ctx: CanvasRenderingContext2D, ring: RingState, now: number, layout: OverlayLayout): void {
  const alpha = ringOpacity(ring, now);
  if (alpha <= 0) return;
  const rect = ringRectAt(ring, now);
  const palette = RING_TONES[ring.tone];
  const appearRaw = clamp01((now - ring.createdAt) / RING_APPEAR_MS);
  const scale = layout.reduceMotion ? 1 : lerp(0.96, 1, easeOutCubic(appearRaw));
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);
  ctx.translate(-cx, -cy);
  const r = Math.min(12, Math.max(4, Math.min(rect.w, rect.h) * 0.14));

  // 极淡填充 + 外发光
  ctx.save();
  ctx.shadowColor = rgbaString(palette, 0.5 * alpha);
  ctx.shadowBlur = 14;
  roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, r);
  ctx.fillStyle = rgbaString(palette, 0.07 * alpha);
  ctx.fill();
  ctx.restore();

  // 流动虚线边
  ctx.save();
  ctx.strokeStyle = rgbaString(palette, 0.72 * alpha);
  ctx.lineWidth = 1.5;
  ctx.setLineDash([9, 7]);
  ctx.lineDashOffset = layout.reduceMotion ? 0 : -((now / 28) % 16);
  roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, r);
  ctx.stroke();
  ctx.restore();

  // 四角粗括号（沿圆角内收）
  const arm = Math.min(22, Math.max(10, Math.min(rect.w, rect.h) * 0.28));
  const { x, y, w, h } = rect;
  ctx.save();
  ctx.strokeStyle = rgbaString(palette, 0.98 * alpha);
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  // 左上
  ctx.moveTo(x + r + arm, y);
  ctx.lineTo(x + r, y);
  ctx.arcTo(x, y, x, y + r, r);
  ctx.lineTo(x, y + r + arm);
  // 右上
  ctx.moveTo(x + w - r - arm, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + r + arm);
  // 右下
  ctx.moveTo(x + w, y + h - r - arm);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + w - r - arm, y + h);
  // 左下
  ctx.moveTo(x + r + arm, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + h - r - arm);
  ctx.stroke();
  ctx.restore();

  // 左上角编号徽章
  if (ring.step !== undefined) drawRingBadge(ctx, x, y, ring.step, palette, alpha);

  // 标签胶囊
  drawRingLabel(ctx, ring, rect, palette, alpha, layout);
  ctx.restore();
}

function drawHintIcon(ctx: CanvasRenderingContext2D, tone: HintTone, cx: number, cy: number, alpha: number): void {
  const color = HINT_TONES[tone];
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, 8, 0, Math.PI * 2);
  ctx.fillStyle = rgbaString(color, 0.95 * alpha);
  ctx.fill();
  ctx.strokeStyle = rgbaString(WHITE, alpha);
  ctx.lineWidth = 1.8;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (tone === 'ok') {
    ctx.beginPath();
    ctx.moveTo(cx - 3.6, cy + 0.4);
    ctx.lineTo(cx - 1.1, cy + 3);
    ctx.lineTo(cx + 3.8, cy - 2.8);
    ctx.stroke();
  } else if (tone === 'warn') {
    ctx.beginPath();
    ctx.moveTo(cx, cy - 4);
    ctx.lineTo(cx, cy + 0.8);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy + 3.4, 1.05, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(WHITE, alpha);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(cx, cy - 3.4, 1.05, 0, Math.PI * 2);
    ctx.fillStyle = rgbaString(WHITE, alpha);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx, cy - 1.2);
    ctx.lineTo(cx, cy + 4);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHint(ctx: CanvasRenderingContext2D, hint: HintState, now: number, layout: OverlayLayout): void {
  const alpha = hintOpacity(hint, now);
  if (alpha <= 0) return;
  const appearRaw = clamp01((now - hint.createdAt) / HINT_APPEAR_MS);
  const appear = easeOutCubic(appearRaw);
  const offsetY = layout.reduceMotion ? 0 : (1 - appear) * 6;
  const font = `500 13px ${FONT_STACK}`;
  ctx.save();
  ctx.font = font;
  const maxTextW = Math.min(280, Math.max(120, layout.width - 84));
  const lines = wrapText(ctx, hint.text, maxTextW, font);
  ctx.font = font;
  let textW = 0;
  for (const line of lines) textW = Math.max(textW, ctx.measureText(line).width);
  const padX = 12;
  const padY = 8;
  const lineHeight = 18;
  const iconSize = 16;
  const bubbleW = Math.ceil(iconSize + 8 + textW + padX * 2);
  const bubbleH = Math.max(34, Math.ceil(lines.length * lineHeight + padY * 2));
  const gap = 14;
  let bx = hint.x - bubbleW / 2;
  let by = hint.y - gap - bubbleH;
  let above = true;
  if (by < 8) {
    by = hint.y + gap;
    above = false;
  }
  bx = clamp(bx, 8, Math.max(8, layout.width - bubbleW - 8));
  by = clamp(by, 8, Math.max(8, layout.height - bubbleH - 8));
  const tx = clamp(hint.x - bx, 16, Math.max(16, bubbleW - 16));
  const bg = rgbaString({ r: 20, g: 22, b: 28, a: 0.88 }, alpha);

  ctx.save();
  ctx.translate(0, offsetY);

  // 气泡 + 指向三角（同一阴影）
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 4;
  roundRectPath(ctx, bx, by, bubbleW, bubbleH, 12);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.beginPath();
  if (above) {
    ctx.moveTo(bx + tx - 7, by + bubbleH - 0.5);
    ctx.lineTo(bx + tx, by + bubbleH + 7);
    ctx.lineTo(bx + tx + 7, by + bubbleH - 0.5);
  } else {
    ctx.moveTo(bx + tx - 7, by + 0.5);
    ctx.lineTo(bx + tx, by - 7);
    ctx.lineTo(bx + tx + 7, by + 0.5);
  }
  ctx.closePath();
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.restore();

  // 边框
  roundRectPath(ctx, bx, by, bubbleW, bubbleH, 12);
  ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.12 }, alpha);
  ctx.lineWidth = 1;
  ctx.stroke();

  // 图标
  drawHintIcon(ctx, hint.tone, bx + padX + iconSize / 2, by + bubbleH / 2, alpha);

  // 文字
  ctx.font = font;
  ctx.fillStyle = rgbaString(HINT_TEXT, alpha);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const textTop = by + (bubbleH - lines.length * lineHeight) / 2;
  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i] ?? '', bx + padX + iconSize + 8, textTop + lineHeight * (i + 0.5));
  }
  ctx.restore();
  ctx.restore();
}

/** 画一帧覆盖层（清屏由调用方负责；ctx 已按 devicePixelRatio 缩放，单位 = CSS 像素 = 点）。 */
export function drawOverlayFrame(ctx: CanvasRenderingContext2D, state: OverlayState, now: number, layout: OverlayLayout): void {
  const fade = presenceAlpha(state.presence, now);
  if (!state.presence.on && fade <= 0 && state.cursor === null) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const ring of state.rings) drawRing(ctx, ring, now, layout);
  for (const ink of state.inks) drawInk(ctx, ink, now, layout);
  for (const hint of state.hints) drawHint(ctx, hint, now, layout);
  drawCursor(ctx, state, now, layout);
  ctx.restore();
}

