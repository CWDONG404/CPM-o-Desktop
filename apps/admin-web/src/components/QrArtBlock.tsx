/**
 * 二维码渲染（长文卡片 / Markdown 正文里的终端二维码字符画、```qr 围栏）。
 *
 * 三种结果（解析与校验见 qrArt.ts）：
 * - 字符画校验通过 → 按模块矩阵画 SVG：原样画工具给的码，不重新编码；
 * - 坏码但正文里有链接 → antd QRCode 按链接重新生成，下面一行小字说明原图不完整；
 * - 坏码且没链接 → 等宽、行高 1 原样显示，提示可能扫不出来。
 *
 * 一律白底黑码、不随深浅色主题反色（扫码器要深码浅底），四周留 4 模块静区；
 * 不引新依赖（包体积红线）——antd 自带 QRCode 足够。
 */
import { useMemo, type ReactNode } from 'react';
import { QRCode } from 'antd';
import { ACCENT, FONT_UTILITY, TEXT_SECONDARY } from '../theme/tokens';
import { hasBlockChars, parseQrArt } from './qrArt';

/** 静区（模块）：规范要求 4。 */
const QUIET = 4;
/** 目标总宽（px）：单模块取整后 200–240 左右，不撑破卡片。 */
const TARGET_PX = 224;
/** 重新生成的码：边长 + 白边（约 4 模块）。 */
const REGEN_SIZE = 200;
const REGEN_PAD = 18;
/** ```qr 围栏的内容上限（UTF-8 字节）：再长 version 40 也装不下，交回普通代码块。 */
const QR_VALUE_MAX_BYTES = 1000;

const wrapStyle: React.CSSProperties = { margin: '0.5em 0' };
const captionStyle: React.CSSProperties = { marginTop: 4, fontSize: 11, lineHeight: 1.5, color: TEXT_SECONDARY, wordBreak: 'break-all' };

/** 暗模块按行合并成矩形段，拼成一条 path（模块再多也只有一个节点）。 */
function matrixPath(modules: boolean[][]): string {
  const parts: string[] = [];
  modules.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let w = 1;
      while (x + w < row.length && row[x + w]) w += 1;
      parts.push(`M${x + QUIET} ${y + QUIET}h${w}v1h-${w}z`);
      x += w;
    }
  });
  return parts.join('');
}

/** 模块矩阵 → SVG（crispEdges 防抗锯齿糊边）。 */
export function QrMatrixSvg({ modules }: { modules: boolean[][] }): ReactNode {
  const d = useMemo(() => matrixPath(modules), [modules]);
  const total = modules.length + QUIET * 2;
  const px = Math.max(2, Math.min(6, Math.floor(TARGET_PX / total)));
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${total} ${total}`}
      width={total * px}
      height={total * px}
      shapeRendering="crispEdges"
      role="img"
      aria-label="二维码"
      style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
    >
      <rect width={total} height={total} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** 按文本重新生成二维码（antd QRCode，svg 输出；白底容器补静区）。 */
export function QrFromValue({ value }: { value: string }): ReactNode {
  return (
    <div style={{ display: 'inline-block', padding: REGEN_PAD, background: '#fff', lineHeight: 0 }}>
      {/* borderless 仍留 1px 透明边框（border-box 下把 svg 挤成 198 宽），直接去掉 */}
      <QRCode value={value} type="svg" size={REGEN_SIZE} color="#000" bgColor="#fff" bordered={false} style={{ border: 0 }} />
    </div>
  );
}

/** 正文里切出来的一段字符画：校验通过画矩阵；坏码按兜底链接重新生成，没链接原样等宽显示。 */
export function QrArtBlock({ art, fallbackLink }: { art: string; fallbackLink: string | null }): ReactNode {
  const parsed = useMemo(() => parseQrArt(art), [art]);
  if (parsed.ok) {
    return (
      <div style={wrapStyle}>
        <QrMatrixSvg modules={parsed.modules} />
      </div>
    );
  }
  if (fallbackLink !== null) {
    return (
      <div style={wrapStyle}>
        <QrFromValue value={fallbackLink} />
        <div style={captionStyle}>原二维码字符画不完整（工具输出被截断），已按正文里的链接重新生成</div>
      </div>
    );
  }
  return (
    <div style={wrapStyle}>
      <pre style={{ margin: 0, fontFamily: FONT_UTILITY, fontSize: 12, lineHeight: 1, letterSpacing: 0, whiteSpace: 'pre', overflowX: 'auto' }}>{art}</pre>
      <div style={captionStyle}>二维码字符画不完整，可能扫不出来</div>
    </div>
  );
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/**
 * 围栏代码块要不要按二维码画（MarkdownText 的 pre 组件调用；返回 null = 照常按代码块渲染）。
 * - ```qr：内容是字符画就按字符画处理；否则按块内文本（trim）生成二维码，下面附上原文（链接可点）；
 * - 其它语言：内容恰好是校验通过的字符画也按矩阵画（作者把终端输出原样包进了围栏）。
 */
export function renderQrFence(className: string | undefined, raw: string): ReactNode | null {
  const isQrFence = /(^|\s)language-qr(\s|$)/i.test(className ?? '');
  if (hasBlockChars(raw)) {
    if (isQrFence) return <QrArtBlock art={raw} fallbackLink={null} />;
    const parsed = parseQrArt(raw);
    return parsed.ok ? (
      <div style={wrapStyle}>
        <QrMatrixSvg modules={parsed.modules} />
      </div>
    ) : null;
  }
  if (!isQrFence) return null;
  const value = raw.trim();
  if (value === '' || utf8Bytes(value) > QR_VALUE_MAX_BYTES) return null;
  return (
    <div style={wrapStyle}>
      <QrFromValue value={value} />
      <div style={captionStyle}>
        {/^https?:\/\/\S+$/.test(value) ? (
          <a href={value} target="_blank" rel="noopener noreferrer" style={{ color: ACCENT }}>
            {value}
          </a>
        ) : (
          value
        )}
      </div>
    </div>
  );
}
