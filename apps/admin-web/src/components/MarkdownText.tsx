/**
 * Markdown 渲染（GFM：表格 / 任务列表 / 删除线 / 自动链接）——任务模型的结论与中间消息
 * 常以 Markdown 出现（## 标题、| 表格 |、**粗体**、> 引用）。走站内 token 色，不引入外部样式表；
 * 链接一律新开窗口；不渲染原始 HTML（react-markdown 缺省即转义，防注入）。
 * 纯文本（无任何 Markdown 记号）走快速路径：保留换行原样输出，不进解析器；裸 http(s) 链接照样包成可点链接。
 * 终端二维码字符画（半块字符 █▀▄）先按行切出来交给 QrArtBlock（校验过原样画、坏码按正文链接重新生成），
 * 其余片段再各自判定走快速路径还是解析器；```qr 围栏按块内文本生成二维码（见 QrArtBlock.renderQrFence）。
 */
import { Children, isValidElement, memo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ACCENT, BORDER_SUBTLE, FONT_UTILITY, SURFACE_SUBTLE, TEXT_SECONDARY } from '../theme/tokens';
import { QrArtBlock, renderQrFence } from './QrArtBlock';
import { findHttpLinks, pickFallbackLink, splitQrArt } from './qrArt';

/** 粗略判定是否含 Markdown 记号（命中任一即走解析器；纯句子直接原样输出）。 */
const MD_HINT = /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|.*\||```|---+\s*$)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|~~[^~]+~~/;

export function looksLikeMarkdown(text: string): boolean {
  return MD_HINT.test(text);
}

const linkStyle: React.CSSProperties = { color: ACCENT, wordBreak: 'break-all' };

/** 快速路径的自动链接：只认 http/https，其余原样；没有链接时原串返回（不多包一层）。 */
function linkify(text: string): ReactNode {
  const links = findHttpLinks(text);
  if (links.length === 0) return text;
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const link of links) {
    if (link.start > cursor) out.push(text.slice(cursor, link.start));
    out.push(
      <a key={link.start} href={link.url} target="_blank" rel="noopener noreferrer" style={linkStyle}>
        {link.url}
      </a>,
    );
    cursor = link.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

/** 围栏代码块（pre > code）是不是要按二维码画：取 code 子元素的语言类名与原文交给 renderQrFence。 */
function qrFromPre(children: ReactNode): ReactNode | null {
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return null;
  return renderQrFence(child.props.className, String(child.props.children ?? '').replace(/\n$/, ''));
}

const cellStyle: React.CSSProperties = { border: `1px solid ${BORDER_SUBTLE}`, padding: '4px 8px', textAlign: 'left', verticalAlign: 'top', minWidth: '5em', wordBreak: 'break-word' };

const components: Components = {
  h1: ({ children }) => <h3 style={{ fontSize: '1.15em', margin: '0.6em 0 0.3em', fontWeight: 600 }}>{children}</h3>,
  h2: ({ children }) => <h3 style={{ fontSize: '1.1em', margin: '0.6em 0 0.3em', fontWeight: 600 }}>{children}</h3>,
  h3: ({ children }) => <h4 style={{ fontSize: '1.05em', margin: '0.6em 0 0.25em', fontWeight: 600 }}>{children}</h4>,
  h4: ({ children }) => <h5 style={{ fontSize: '1em', margin: '0.5em 0 0.2em', fontWeight: 600 }}>{children}</h5>,
  h5: ({ children }) => <h6 style={{ fontSize: '1em', margin: '0.5em 0 0.2em', fontWeight: 600 }}>{children}</h6>,
  h6: ({ children }) => <h6 style={{ fontSize: '1em', margin: '0.5em 0 0.2em', fontWeight: 600, color: TEXT_SECONDARY }}>{children}</h6>,
  p: ({ children }) => <p style={{ margin: '0.35em 0' }}>{children}</p>,
  ul: ({ children }) => <ul style={{ margin: '0.3em 0', paddingLeft: '1.4em' }}>{children}</ul>,
  ol: ({ children }) => <ol style={{ margin: '0.3em 0', paddingLeft: '1.4em' }}>{children}</ol>,
  li: ({ children }) => <li style={{ margin: '0.15em 0' }}>{children}</li>,
  blockquote: ({ children }) => (
    <blockquote style={{ margin: '0.4em 0', padding: '2px 10px', borderLeft: `3px solid ${ACCENT}`, color: TEXT_SECONDARY, background: SURFACE_SUBTLE, borderRadius: 4 }}>{children}</blockquote>
  ),
  hr: () => <hr style={{ border: 0, borderTop: `1px solid ${BORDER_SUBTLE}`, margin: '0.6em 0' }} />,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" style={linkStyle}>
      {children}
    </a>
  ),
  code: ({ className, children }) => {
    // 围栏代码块（有 language-xxx 类名或含换行）与行内代码分开处理
    const text = String(children);
    const block = (className !== undefined && className !== '') || text.includes('\n');
    if (block) {
      return (
        <code style={{ display: 'block', fontFamily: FONT_UTILITY, fontSize: '0.92em', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{children}</code>
      );
    }
    return <code style={{ fontFamily: FONT_UTILITY, fontSize: '0.92em', background: SURFACE_SUBTLE, padding: '0 4px', borderRadius: 4 }}>{children}</code>;
  },
  pre: ({ children }) => qrFromPre(children) ?? <pre style={{ margin: '0.4em 0', padding: '8px 10px', background: SURFACE_SUBTLE, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 6, overflowX: 'auto' }}>{children}</pre>,
  table: ({ children }) => (
    <div style={{ overflowX: 'auto', margin: '0.4em 0' }}>
      <table style={{ borderCollapse: 'collapse', fontSize: '0.95em', minWidth: 240, wordBreak: 'normal' }}>{children}</table>
    </div>
  ),
  th: ({ children }) => <th style={{ ...cellStyle, background: SURFACE_SUBTLE, fontWeight: 600 }}>{children}</th>,
  td: ({ children }) => <td style={cellStyle}>{children}</td>,
  img: ({ alt }) => <span style={{ color: TEXT_SECONDARY }}>[图片{alt !== undefined && alt !== '' ? `：${alt}` : ''}]</span>,
};

/** 一段不含字符画的文本：有 Markdown 记号进解析器，否则快速路径（保留换行 + 自动链接）。 */
function TextChunk({ text, style, className }: { text: string; style?: React.CSSProperties; className?: string }): ReactNode {
  if (!looksLikeMarkdown(text)) {
    return (
      <div className={className} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }}>
        {linkify(text)}
      </div>
    );
  }
  return (
    <div className={className} style={{ wordBreak: 'break-word', ...style }}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

export const MarkdownText = memo(function MarkdownText({ text, style, className }: { text: string; style?: React.CSSProperties; className?: string }): ReactNode {
  const segments = splitQrArt(text);
  if (!segments.some((seg) => seg.kind === 'qrArt')) return <TextChunk text={text} style={style} className={className} />;
  // 含二维码字符画：外层一个容器承接样式，各片段各渲各的（兜底链接按整段原文定位）
  return (
    <div className={className} style={{ wordBreak: 'break-word', ...style }}>
      {segments.map((seg, i) =>
        seg.kind === 'qrArt' ? <QrArtBlock key={i} art={seg.art} fallbackLink={pickFallbackLink(text, seg.start, seg.end)} /> : <TextChunk key={i} text={seg.text} />,
      )}
    </div>
  );
});
