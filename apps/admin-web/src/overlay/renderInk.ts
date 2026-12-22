/**
 * 墨迹（ink）的 canvas 绘制：完整 draw 语法（box/highlight/circle/ellipse/line/arrow/stroke/step/label/card/text/pen/marker/answer）。
 * - 描边类形状按 inkProgress 做 draw-in（虚线偏移 / 折线按比例截取）；label/card/answer 淡入并轻微上浮；
 * - pen/marker 按 speed 逐段显露（pen 细线、marker 宽半透明荧光笔）；
 * - 生命周期透明度来自 inkOpacity（末 800ms 淡出）；颜色/线宽/参数已由 overlayState/ink 归一化；
 * - prefers-reduced-motion：跳过 draw-in，改为短暂淡入、直接显示完整形状。
 */
import {
  clamp,
  clamp01,
  easeOutCubic,
  partialPolyline,
  rgbaString,
  type OverlayLayout,
  type Point,
  type Rect,
  type Rgba,
} from './base';
import {
  inkArrowPathPoints,
  inkInkPoints,
  inkOpacity,
  inkProgress,
  inkStrokePathPoints,
  parseAnswerMarkdown,
  type InkItem,
} from './ink';
import { FONT_STACK, MONO_FONT_STACK, drawPill, roundRectPath, strokeFillText, wrapText } from './canvasText';

const WHITE_RGBA: Rgba = { r: 245, g: 246, b: 250, a: 1 };
const SOFT_TEXT_RGBA: Rgba = { r: 230, g: 233, b: 240, a: 1 };
const CODE_TEXT_RGBA: Rgba = { r: 215, g: 220, b: 230, a: 1 };
const GLASS_BG = 'rgba(20, 22, 28, 0.92)';
const GLASS_BG_STRONG = 'rgba(20, 22, 28, 0.94)';

function rectFromArgs(args: { x?: number; y?: number; w?: number; h?: number }): Rect | undefined {
  if (args.x === undefined || args.y === undefined || args.w === undefined || args.h === undefined) return undefined;
  const x = Math.min(args.x, args.x + args.w);
  const y = Math.min(args.y, args.y + args.h);
  return { x, y, w: Math.abs(args.w), h: Math.abs(args.h) };
}

function ellipsePerimeter(rx: number, ry: number): number {
  const a = Math.abs(rx);
  const b = Math.abs(ry);
  if (a === 0 && b === 0) return 0;
  return Math.PI * (3 * (a + b) - Math.sqrt(Math.max(0, (3 * a + b) * (a + 3 * b))));
}

function strokePolyline(ctx: CanvasRenderingContext2D, points: readonly Point[], color: Rgba, width: number, alpha: number, glow: boolean = false): void {
  if (points.length === 0) return;
  const first = points[0];
  if (first === undefined) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = width;
  ctx.strokeStyle = rgbaString(color, alpha);
  if (glow) {
    ctx.shadowColor = rgbaString(color, 0.38 * alpha);
    ctx.shadowBlur = 8;
  }
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  if (points.length === 1) {
    ctx.lineTo(first.x + 0.01, first.y);
  } else {
    for (let i = 1; i < points.length; i += 1) {
      const pt = points[i];
      if (pt !== undefined) ctx.lineTo(pt.x, pt.y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawArrowHead(ctx: CanvasRenderingContext2D, tip: Point, prev: Point, color: Rgba, alpha: number, size: number): void {
  if (alpha <= 0) return;
  const dx = tip.x - prev.x;
  const dy = tip.y - prev.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const baseX = tip.x - ux * size;
  const baseY = tip.y - uy * size;
  const half = size * 0.46;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(baseX + px * half, baseY + py * half);
  ctx.lineTo(baseX - px * half, baseY - py * half);
  ctx.closePath();
  ctx.fillStyle = rgbaString(color, alpha);
  ctx.fill();
  ctx.restore();
}

function drawPillAt(ctx: CanvasRenderingContext2D, text: string, anchorX: number, anchorY: number, color: Rgba, alpha: number, layout: OverlayLayout, centered: boolean): void {
  if (alpha <= 0) return;
  const font = `600 12px ${FONT_STACK}`;
  ctx.save();
  ctx.font = font;
  const lines = wrapText(ctx, text, 220, font);
  let textW = 0;
  for (const line of lines) textW = Math.max(textW, ctx.measureText(line).width);
  const w = Math.ceil(textW + 20 + 12);
  const h = Math.ceil(lines.length * 16 + 10);
  let x = centered ? anchorX - w / 2 : anchorX;
  x = clamp(x, 4, Math.max(4, layout.width - w - 4));
  const y = clamp(anchorY, 4, Math.max(4, layout.height - h - 4));
  drawPill(ctx, text, x, y, {
    font,
    maxWidth: 240,
    paddingX: 10,
    paddingY: 5,
    lineHeight: 16,
    dotColor: rgbaString(color, 1),
    alpha,
  });
  ctx.restore();
}

function drawStepBadge(ctx: CanvasRenderingContext2D, n: number, x: number, y: number, color: Rgba, alpha: number, scale: number): void {
  if (alpha <= 0) return;
  const radius = 15 * scale;
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = rgbaString(color, 0.5 * alpha);
  ctx.shadowBlur = 10;
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = rgbaString(color, alpha);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.85 }, alpha);
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = rgbaString({ r: 255, g: 255, b: 255, a: 1 }, alpha);
  ctx.font = `700 ${Math.round(clamp(radius * 0.95, 9, 15))}px ${FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(clamp(Math.round(n), 1, 99)), 0, 1);
  ctx.restore();
}

function drawBoxLikeWithLayout(ctx: CanvasRenderingContext2D, item: InkItem, now: number, progress: number, alphaTotal: number, reduce: boolean, layout: OverlayLayout): void {
  const rect = rectFromArgs(item.args);
  if (rect === undefined || rect.w <= 0 || rect.h <= 0) return;
  const color = item.color;
  const highlight = item.verb === 'highlight';
  const radius = highlight ? 6 : Math.min(10, Math.min(rect.w, rect.h) * 0.18);
  const len = 2 * (rect.w + rect.h);
  ctx.save();
  if (highlight) {
    const fillP = reduce ? 1 : clamp01(progress * 1.8);
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, radius);
    ctx.fillStyle = rgbaString(color, 0.28 * alphaTotal * fillP);
    ctx.fill();
  }
  ctx.strokeStyle = rgbaString(color, alphaTotal);
  ctx.lineWidth = item.width;
  ctx.shadowColor = rgbaString(color, 0.36 * alphaTotal);
  ctx.shadowBlur = 8;
  if (!reduce && progress < 1) {
    ctx.setLineDash([len, len]);
    ctx.lineDashOffset = len * (1 - progress);
  }
  roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, radius);
  ctx.stroke();
  ctx.restore();
  const label = item.args.label;
  if (label !== undefined && label !== '') {
    drawPillAt(ctx, label, rect.x + rect.w / 2, rect.y + rect.h + 8, color, alphaTotal, layout, true);
  }
}

function drawEllipseOrCircle(ctx: CanvasRenderingContext2D, item: InkItem, progress: number, alphaTotal: number, reduce: boolean, layout: OverlayLayout): void {
  const a = item.args;
  const color = item.color;
  if (item.verb === 'circle') {
    if (a.x === undefined || a.y === undefined || a.r === undefined) return;
    const r = Math.abs(a.r);
    if (r <= 0) return;
    const len = 2 * Math.PI * r;
    ctx.save();
    ctx.strokeStyle = rgbaString(color, alphaTotal);
    ctx.lineWidth = item.width;
    ctx.shadowColor = rgbaString(color, 0.36 * alphaTotal);
    ctx.shadowBlur = 8;
    if (!reduce && progress < 1) {
      ctx.setLineDash([len, len]);
      ctx.lineDashOffset = len * (1 - progress);
    }
    ctx.beginPath();
    ctx.arc(a.x, a.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    if (a.label !== undefined && a.label !== '') drawPillAt(ctx, a.label, a.x, a.y + r + 8, color, alphaTotal, layout, true);
    return;
  }
  if (a.x === undefined || a.y === undefined || a.w === undefined || a.h === undefined) return;
  const rx = Math.abs(a.w) / 2;
  const ry = Math.abs(a.h) / 2;
  if (rx <= 0 || ry <= 0) return;
  const cx = a.x + a.w / 2;
  const cy = a.y + a.h / 2;
  const len = ellipsePerimeter(rx, ry);
  ctx.save();
  ctx.strokeStyle = rgbaString(color, alphaTotal);
  ctx.lineWidth = item.width;
  ctx.shadowColor = rgbaString(color, 0.36 * alphaTotal);
  ctx.shadowBlur = 8;
  if (!reduce && progress < 1) {
    ctx.setLineDash([len, len]);
    ctx.lineDashOffset = len * (1 - progress);
  }
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  if (a.label !== undefined && a.label !== '') drawPillAt(ctx, a.label, cx, cy + ry + 8, color, alphaTotal, layout, true);
}

function drawAnswer(ctx: CanvasRenderingContext2D, item: InkItem, now: number, layout: OverlayLayout, alphaTotal: number, reduce: boolean): void {
  const text = item.args.text ?? '';
  if (text.trim() === '') return;
  const appear = reduce ? clamp01((now - item.createdAt) / 150) : easeOutCubic(clamp01((now - item.createdAt) / Math.max(1, item.drawMs)));
  const alpha = alphaTotal * appear;
  if (alpha <= 0) return;
  const blocks = parseAnswerMarkdown(text);
  const cardW = Math.min(540, Math.max(260, layout.width - 32));
  const padX = 20;
  const padTop = 16;
  const padBottom = 16;
  const innerW = cardW - padX * 2;

  interface LineOp {
    text: string;
    x: number;
    y: number;
    font: string;
    height: number;
    color: Rgba;
    kind: 'heading' | 'bullet' | 'code' | 'text';
    marker?: string;
    codeBg?: boolean;
  }
  const ops: LineOp[] = [];
  let cursorY = padTop;
  const addWrapped = (content: string, font: string, color: Rgba, kind: LineOp['kind'], x: number, maxWidth: number, height: number, marker?: string, codeBg?: boolean): void => {
    const lines = wrapText(ctx, content, maxWidth, font);
    ctx.font = font;
    for (let i = 0; i < lines.length; i += 1) {
      ops.push({
        text: lines[i] ?? '',
        x,
        y: cursorY,
        font,
        height,
        color,
        kind,
        ...(i === 0 && marker !== undefined ? { marker } : {}),
        ...(codeBg === true ? { codeBg: true } : {}),
      });
      cursorY += height;
    }
  };
  for (const block of blocks) {
    if (block.kind === 'gap') {
      cursorY += 8;
      continue;
    }
    if (block.kind === 'heading') {
      const level = block.depth ?? 1;
      const size = level <= 1 ? 18 : level === 2 ? 16 : 15;
      const font = `700 ${size}px ${FONT_STACK}`;
      const height = size + 7;
      addWrapped(block.text, font, WHITE_RGBA, 'heading', padX, innerW, height);
      cursorY += 4;
      continue;
    }
    if (block.kind === 'bullet') {
      const depth = block.depth ?? 0;
      const indent = depth * 14;
      const marker = block.marker ?? '•';
      const textX = padX + indent + 18;
      addWrapped(block.text, `400 13.5px ${FONT_STACK}`, SOFT_TEXT_RGBA, 'bullet', textX, innerW - indent - 18, 20, marker);
      continue;
    }
    if (block.kind === 'code') {
      addWrapped(block.text === '' ? ' ' : block.text, `500 12.5px ${MONO_FONT_STACK}`, CODE_TEXT_RGBA, 'code', padX + 10, innerW - 20, 18, undefined, true);
      continue;
    }
    addWrapped(block.text, `400 13.5px ${FONT_STACK}`, SOFT_TEXT_RGBA, 'text', padX, innerW, 20);
  }
  const cardH = Math.max(64, cursorY + padBottom);
  const a = item.args;
  const slide = reduce ? 0 : (1 - appear) * 8;
  let cardX: number;
  if (a.x !== undefined) cardX = clamp(a.x, 8, Math.max(8, layout.width - cardW - 8));
  else cardX = Math.max(8, (layout.width - cardW) / 2);
  let cardY: number;
  if (a.y !== undefined) cardY = clamp(a.y + slide, 8, Math.max(8, layout.height - cardH - 8));
  else cardY = clamp((layout.height - cardH) * 0.34 + slide, 12, Math.max(12, layout.height - cardH - 12));

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 6;
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 14);
  ctx.fillStyle = GLASS_BG_STRONG;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowColor = 'transparent';
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 14);
  ctx.strokeStyle = rgbaString({ r: 255, g: 255, b: 255, a: 0.16 }, alpha);
  ctx.lineWidth = 1;
  ctx.stroke();
  // 左侧暖色饰条
  roundRectPath(ctx, cardX + 1, cardY + 14, 3, Math.max(0, cardH - 28), 1.5);
  ctx.fillStyle = rgbaString(item.color, 0.9 * alpha);
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const op of ops) {
    const px = cardX + op.x;
    const py = cardY + op.y + op.height / 2;
    if (op.codeBg === true) {
      ctx.fillStyle = `rgba(255, 255, 255, ${(0.06 * alpha).toFixed(3)})`;
      ctx.fillRect(cardX + padX - 4, cardY + op.y - 1, cardW - padX * 2 + 8, op.height + 2);
    }
    if (op.marker !== undefined) {
      ctx.font = `600 13px ${FONT_STACK}`;
      ctx.fillStyle = rgbaString(item.color, alpha);
      ctx.fillText(op.marker, cardX + padX + (op.x - padX - 18), py);
    }
    ctx.font = op.font;
    ctx.fillStyle = rgbaString(op.color, alpha);
    ctx.fillText(op.text, px, py);
  }
  ctx.restore();
}

function drawTextInk(ctx: CanvasRenderingContext2D, item: InkItem, now: number, alphaTotal: number, reduce: boolean): void {
  const a = item.args;
  const text = a.text ?? '';
  if (text === '' || a.x === undefined || a.y === undefined) return;
  const appear = reduce ? clamp01((now - item.createdAt) / 150) : easeOutCubic(clamp01((now - item.createdAt) / Math.max(1, item.drawMs)));
  const alpha = alphaTotal * appear;
  if (alpha <= 0) return;
  const font = `600 15px ${FONT_STACK}`;
  const slide = reduce ? 0 : (1 - appear) * 4;
  ctx.save();
  ctx.font = font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  const lines = wrapText(ctx, text, 360, font);
  ctx.font = font;
  for (let i = 0; i < lines.length; i += 1) {
    ctx.textBaseline = 'top';
    strokeFillText(ctx, lines[i] ?? '', a.x, a.y + slide + i * 21, item.color, alpha);
  }
  ctx.restore();
}

function drawCardInk(ctx: CanvasRenderingContext2D, item: InkItem, now: number, layout: OverlayLayout, alphaTotal: number, reduce: boolean): void {
  const a = item.args;
  const text = a.text ?? '';
  if (text === '' || a.x === undefined || a.y === undefined) return;
  const appear = reduce ? clamp01((now - item.createdAt) / 150) : easeOutCubic(clamp01((now - item.createdAt) / Math.max(1, item.drawMs)));
  const alpha = alphaTotal * appear;
  if (alpha <= 0) return;
  const font = `500 13px ${FONT_STACK}`;
  const maxWrap = Math.min(280, Math.max(120, layout.width - 64));
  ctx.save();
  ctx.font = font;
  const lines = wrapText(ctx, text, maxWrap, font);
  ctx.font = font;
  let maxW = 0;
  for (const line of lines) maxW = Math.max(maxW, ctx.measureText(line).width);
  const cardW = clamp(Math.ceil(maxW + 30), 160, Math.min(320, Math.max(120, layout.width - 24)));
  const lineH = 19;
  const cardH = Math.ceil(lines.length * lineH + 24);
  const slide = reduce ? 0 : (1 - appear) * 6;
  const cx = clamp(a.x, 8, Math.max(8, layout.width - cardW - 8));
  const cy = clamp(a.y + slide, 8, Math.max(8, layout.height - cardH - 8));
  ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 5;
  roundRectPath(ctx, cx, cy, cardW, cardH, 12);
  ctx.fillStyle = GLASS_BG;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowColor = 'transparent';
  roundRectPath(ctx, cx, cy, cardW, cardH, 12);
  ctx.strokeStyle = rgbaString(item.color, 0.55 * alpha);
  ctx.lineWidth = 1.5;
  ctx.stroke();
  roundRectPath(ctx, cx + 1, cy + 10, 3, Math.max(0, cardH - 20), 1.5);
  ctx.fillStyle = rgbaString(item.color, 0.9 * alpha);
  ctx.fill();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = rgbaString(WHITE_RGBA, alpha);
  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i] ?? '', cx + 18, cy + 12 + lineH * (i + 0.5));
  }
  ctx.restore();
}

/** 画一笔墨迹（数据来自 item；alphaTotal 已含生命周期淡出）。 */
export function drawInk(ctx: CanvasRenderingContext2D, item: InkItem, now: number, layout: OverlayLayout): void {
  const alphaTotal = inkOpacity(item, now);
  if (alphaTotal <= 0) return;
  const reduce = layout.reduceMotion;
  const progress = reduce ? 1 : inkProgress(item, now);
  const appear = reduce ? clamp01((now - item.createdAt) / 150) : easeOutCubic(clamp01((now - item.createdAt) / Math.max(1, item.drawMs)));
  const color = item.color;

  ctx.save();
  ctx.globalAlpha = 1;
  switch (item.verb) {
    case 'box':
    case 'highlight':
      drawBoxLikeWithLayout(ctx, item, now, progress, alphaTotal, reduce, layout);
      break;
    case 'circle':
    case 'ellipse':
      drawEllipseOrCircle(ctx, item, progress, alphaTotal, reduce, layout);
      break;
    case 'line': {
      const a = item.args;
      if (a.x1 === undefined || a.y1 === undefined || a.x2 === undefined || a.y2 === undefined) break;
      const pts = partialPolyline([{ x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 }], reduce ? 1 : progress);
      strokePolyline(ctx, pts, color, item.width, alphaTotal, true);
      break;
    }
    case 'stroke': {
      const pts = inkStrokePathPoints(item.args);
      if (pts.length < 2) break;
      strokePolyline(ctx, partialPolyline(pts, reduce ? 1 : progress), color, item.width, alphaTotal, true);
      break;
    }
    case 'arrow': {
      const pts = inkArrowPathPoints(item.args);
      if (pts.length < 2) break;
      const p = reduce ? 1 : progress;
      strokePolyline(ctx, partialPolyline(pts, p), color, item.width, alphaTotal, true);
      const tip = pts[pts.length - 1];
      const prev = pts[pts.length - 2];
      if (tip !== undefined && prev !== undefined && p > 0.82) {
        const headAlpha = easeOutCubic(clamp01((p - 0.82) / 0.18));
        drawArrowHead(ctx, tip, prev, color, alphaTotal * headAlpha, clamp(10 + item.width * 0.9, 10, 17));
      }
      if (item.args.label !== undefined && item.args.label !== '') {
        const start = pts[0];
        if (start !== undefined) drawPillAt(ctx, item.args.label, start.x, start.y + 10, color, alphaTotal * appear, layout, false);
      }
      break;
    }
    case 'step': {
      const a = item.args;
      if (a.x === undefined || a.y === undefined) break;
      const n = a.n ?? 1;
      const pop = reduce ? 1 : easeOutCubic(clamp01(progress / 0.7));
      const badgeAlpha = alphaTotal * appear;
      drawStepBadge(ctx, n, a.x, a.y, color, badgeAlpha, 0.82 + 0.18 * pop);
      if (a.label !== undefined && a.label !== '') drawPillAt(ctx, a.label, a.x + 22, a.y - 10, color, badgeAlpha, layout, false);
      break;
    }
    case 'label': {
      const a = item.args;
      const text = a.text ?? a.label ?? '';
      if (text === '' || a.x === undefined || a.y === undefined) break;
      const slide = reduce ? 0 : (1 - appear) * 4;
      drawPillAt(ctx, text, a.x, a.y + slide, color, alphaTotal * appear, layout, false);
      break;
    }
    case 'text':
      drawTextInk(ctx, item, now, alphaTotal, reduce);
      break;
    case 'card':
      drawCardInk(ctx, item, now, layout, alphaTotal, reduce);
      break;
    case 'answer':
      drawAnswer(ctx, item, now, layout, alphaTotal, reduce);
      break;
    case 'pen':
    case 'marker': {
      const pts = inkInkPoints(item.args);
      const first = pts[0];
      if (first === undefined) break;
      const isMarker = item.verb === 'marker';
      const alpha = isMarker ? alphaTotal * 0.42 : alphaTotal;
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(first.x, first.y, Math.max(1, item.width / 2), 0, Math.PI * 2);
        ctx.fillStyle = rgbaString(color, alpha);
        ctx.fill();
        break;
      }
      const partial = partialPolyline(pts, reduce ? 1 : progress);
      strokePolyline(ctx, partial, color, item.width, alpha, !isMarker);
      break;
    }
    default:
      break;
  }
  ctx.restore();
}
