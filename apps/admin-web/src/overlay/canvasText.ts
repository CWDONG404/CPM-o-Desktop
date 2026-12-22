/** 覆盖层画布的通用绘制小件：圆角矩形路径、中英文换行、暗色玻璃小胶囊。 */
import { rgbaString, type Rgba } from './base';

export const FONT_STACK = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
export const MONO_FONT_STACK = "ui-monospace, 'SF Mono', Menlo, Consolas, 'PingFang SC', monospace";

export const PILL_BG = 'rgba(20, 22, 28, 0.9)';
export const PILL_BORDER = 'rgba(255, 255, 255, 0.14)';
export const PILL_TEXT = '#F5F6FA';

export function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const CJK_CHAR_RE = /[⺀-鿿豈-﫿＀-￯]/;

function hardBreak(ctx: CanvasRenderingContext2D, token: string, maxWidth: number, lines: string[]): string {
  let piece = '';
  for (const ch of token) {
    if (piece !== '' && ctx.measureText(piece + ch).width > maxWidth) {
      lines.push(piece);
      piece = ch;
    } else {
      piece += ch;
    }
  }
  return piece;
}

/**
 * 中英文混排换行：CJK 逐字可断、拉丁按词断、保留显式换行；空行保留为空行。
 * 调用前须保证 ctx.font 已设为目标字体（函数内也会再设一次）。
 */
export function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, font: string): string[] {
  ctx.font = font;
  const lines: string[] = [];
  const limit = Math.max(24, maxWidth);
  const paragraphs = text.split('\n');
  for (const paragraph of paragraphs) {
    if (paragraph === '') {
      lines.push('');
      continue;
    }
    const tokens: string[] = [];
    let buf = '';
    for (const ch of paragraph) {
      if (CJK_CHAR_RE.test(ch)) {
        if (buf !== '') {
          tokens.push(buf);
          buf = '';
        }
        tokens.push(ch);
      } else if (ch === ' ' || ch === '\t') {
        if (buf !== '') {
          tokens.push(buf);
          buf = '';
        }
        tokens.push(' ');
      } else {
        buf += ch;
      }
    }
    if (buf !== '') tokens.push(buf);

    let line = '';
    for (const token of tokens) {
      if (token === ' ') {
        if (line !== '' && !line.endsWith(' ')) line += ' ';
        continue;
      }
      const candidate = line + token;
      if (ctx.measureText(candidate).width <= limit) {
        line = candidate;
        continue;
      }
      if (line.trim() !== '') {
        lines.push(line.trimEnd());
        line = '';
      }
      if (ctx.measureText(token).width <= limit) {
        line = token;
      } else {
        line = hardBreak(ctx, token, limit, lines);
      }
    }
    lines.push(line.trimEnd());
  }
  return lines.length > 0 ? lines : [''];
}

export interface PillOptions {
  font?: string;
  paddingX?: number;
  paddingY?: number;
  lineHeight?: number;
  bg?: string;
  border?: string;
  textColor?: string;
  alpha?: number;
  /** 左侧小圆点颜色（不给就不画）。 */
  dotColor?: string;
  dotRadius?: number;
  maxWidth?: number;
  radius?: number;
}

export interface PillBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 暗色玻璃小胶囊（光标标签 / 圈选标签 / 墨迹标签共用）；x,y 是左上角，(x,y) 不为空时按测量结果画。 */
export function drawPill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, options: PillOptions = {}): PillBounds {
  const font = options.font ?? `600 12px ${FONT_STACK}`;
  const padX = options.paddingX ?? 10;
  const padY = options.paddingY ?? 5;
  const lineHeight = options.lineHeight ?? 16;
  const radius = options.radius ?? 9;
  const maxWidth = options.maxWidth ?? 280;
  const dotRadius = options.dotRadius ?? 3;
  const hasDot = options.dotColor !== undefined;
  const dotSpace = hasDot ? dotRadius * 2 + 6 : 0;
  const alpha = options.alpha ?? 1;
  ctx.save();
  ctx.globalAlpha = ctx.globalAlpha * Math.max(0, Math.min(1, alpha));
  ctx.font = font;
  const lines = wrapText(ctx, text, maxWidth - padX * 2 - dotSpace, font);
  ctx.font = font;
  let textW = 0;
  for (const line of lines) textW = Math.max(textW, ctx.measureText(line).width);
  const w = Math.ceil(textW + padX * 2 + dotSpace);
  const h = Math.ceil(lines.length * lineHeight + padY * 2);
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = options.bg ?? PILL_BG;
  ctx.fill();
  if (options.border !== undefined) {
    ctx.strokeStyle = options.border;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  if (hasDot && options.dotColor !== undefined) {
    ctx.beginPath();
    ctx.arc(x + padX + dotRadius, y + h / 2, dotRadius, 0, Math.PI * 2);
    ctx.fillStyle = options.dotColor;
    ctx.fill();
  }
  ctx.fillStyle = options.textColor ?? PILL_TEXT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i] ?? '', x + padX + dotSpace, y + padY + lineHeight * (i + 0.5));
  }
  ctx.restore();
  return { x, y, w, h };
}

/** 用颜色画一段细描边文字（先深色描边提对比度，再填色），用于墨迹 text / label 落在任意背景上也清楚。 */
export function strokeFillText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: Rgba, alpha: number): void {
  ctx.save();
  ctx.globalAlpha = ctx.globalAlpha * Math.max(0, Math.min(1, alpha));
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = rgbaString(color, 1);
  ctx.fillText(text, x, y);
  ctx.restore();
}
