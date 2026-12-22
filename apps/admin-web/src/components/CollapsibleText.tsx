/**
 * 长文本折叠：超过阈值（字数或行数）先给一段摘要预览 + 「展开全文」；点开才渲染全量
 * （Markdown 走 MarkdownText，纯文本原样保留换行）。短文本不折叠、不出按钮。
 * 折叠态预览用轻度去 Markdown 记号的纯文本（避免半截表格/标题在预览里破相），
 * -webkit-line-clamp 收成 N 行，尾部渐隐提示还有更多。
 */
import { useState, type ReactNode } from 'react';
import { DownOutlined, UpOutlined } from '@ant-design/icons';
import { ACCENT, BG_CONTAINER, TEXT_SECONDARY } from '../theme/tokens';
import { MarkdownText } from './MarkdownText';

/** 缺省折叠阈值（字数 / 行数）——聊天流里一屏内看得完的量。 */
export const COLLAPSE_DEFAULT_CHARS = 280;
export const COLLAPSE_DEFAULT_LINES = 6;

/** 折叠预览用：去掉标题井号、列表点、表格竖线、粗体星号、引用尖括号、围栏。 */
export function stripMarkdownForPreview(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    // 表格分隔行（纯竖线+短横）：先整体删掉；再处理数据行（竖线 → 「 · 」相接）。
    // 注意：$ 锚点在 \n 前匹配会把行尾换行一并吞掉导致行粘连，故捕获换行原样放回。
    .replace(/^\s*\|?\s*:?-{2,}:?(\s*\|\s*:?-{2,}:?)+\|?\s*$/gm, '')
    .replace(/^(\s*\|.+\|)(\s*)$/gm, (_m, row, eol) => `${row.replace(/^\s*\||\|\s*$/g, '').replace(/\|/g, ' · ')}${eol}`)
    .replace(/\|/g, ' · ')
    .replace(/^\s*---+\s*$/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$)/g, '$1$2')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    // 归一化「·」两侧空格并逐行去首尾空格（保留空行：段落分隔仍可见）
    .replace(/[ \t]*·[ \t]*/g, ' · ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim();
}

export function shouldCollapse(text: string, chars = COLLAPSE_DEFAULT_CHARS, lines = COLLAPSE_DEFAULT_LINES): boolean {
  if (text.length > chars) return true;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      count += 1;
      if (count > lines) return true;
    }
  }
  return false;
}

function formatChars(count: number): string {
  return count >= 1_000 ? `${(count / 1_000).toFixed(1)}k 字` : `${count} 字`;
}

export function CollapsibleText({
  text,
  chars = COLLAPSE_DEFAULT_CHARS,
  lines = COLLAPSE_DEFAULT_LINES,
  markdown = true,
  defaultOpen = false,
  fontSize,
  color,
  expandLabel = '展开全文',
  collapseLabel = '收起',
  fadeTo = BG_CONTAINER,
}: {
  /** 折叠态尾部渐隐的目标色（应等于所在容器底色）。 */
  fadeTo?: string;
  text: string;
  /** 超过多少字折叠。 */
  chars?: number;
  /** 超过多少行折叠（折叠态预览也收成这么多行）。 */
  lines?: number;
  /** 展开态是否按 Markdown 渲染（false=纯文本保留换行）。 */
  markdown?: boolean;
  defaultOpen?: boolean;
  fontSize?: number;
  color?: string;
  expandLabel?: string;
  collapseLabel?: string;
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen);
  const collapsible = shouldCollapse(text, chars, lines);
  const baseStyle: React.CSSProperties = { fontSize, color, lineHeight: 1.6 };

  if (!collapsible) {
    return markdown ? <MarkdownText text={text} style={baseStyle} /> : <div style={{ ...baseStyle, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</div>;
  }

  const toggle = (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen((prev) => !prev)}
      // font 简写放在 fontSize 之前：放后面会把字号重置成继承值
      style={{ font: 'inherit', border: 0, background: 'transparent', padding: 0, marginTop: 4, cursor: 'pointer', color: ACCENT, fontSize: fontSize !== undefined ? Math.max(fontSize - 1, 11) : 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
    >
      {open ? (
        <>
          <UpOutlined style={{ fontSize: 10 }} /> {collapseLabel}
        </>
      ) : (
        <>
          <DownOutlined style={{ fontSize: 10 }} /> {expandLabel}
          <span style={{ color: TEXT_SECONDARY }}>（{formatChars(text.length)}）</span>
        </>
      )}
    </button>
  );

  if (open) {
    return (
      <div>
        {markdown ? <MarkdownText text={text} style={baseStyle} /> : <div style={{ ...baseStyle, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</div>}
        {toggle}
      </div>
    );
  }

  const preview = markdown ? stripMarkdownForPreview(text) : text;
  return (
    <div>
      <div style={{ position: 'relative' }}>
        <div
          className="cpm-fade-text"
          style={{
            ...baseStyle,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            display: '-webkit-box',
            WebkitBoxOrient: 'vertical',
            WebkitLineClamp: lines,
            overflow: 'hidden',
          }}
        >
          {preview}
        </div>
        <div aria-hidden className="cpm-fade-cover" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: '1.6em', background: `linear-gradient(to bottom, transparent, ${fadeTo})`, pointerEvents: 'none' }} />
      </div>
      {toggle}
    </div>
  );
}
