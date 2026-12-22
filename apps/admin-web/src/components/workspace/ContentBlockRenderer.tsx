/**
 * 大段内容卡片渲染器（大段代码 / 文件编辑 / 长文）。
 *
 * 与 CardRenderer 的关系：**两套并列**，互不引用（飞书需求红线「不改动原有收 card 逻辑」）。
 * CardRenderer 管 show_card 六型轻卡片；本文件只管 content.block 三型——
 * 都是"一眼扫过"的富内容，共用同一套站内 token 与卡片壳式样，
 * 但类型、归一化、状态全是各自独立的，改这边不影响那边。
 *
 * 三种形态的渲染取舍：
 * - code：等宽 + 行号 + 高亮（轻量正则着色，不引 highlight.js——包体积红线）；
 *   超过 COLLAPSE_LINES 行折叠，头部给「展开全文」与行数摘要。
 * - diff：按 hunk 分节，增行绿 / 删行红 / 上下文灰；头部给 +N/−M 统计。
 * - markdown：走现成的 MarkdownText（GFM 表格/列表/引用全都有）。
 */
import { useMemo, useState } from 'react';
import { Button, Tag, Typography } from 'antd';
import type { ContentBlockLike } from '@cpmo/protocol';
import {
  ACCENT,
  BORDER_SUBTLE,
  BG_CONTAINER,
  FONT_UTILITY,
  STATUS_CRITICAL,
  STATUS_CRITICAL_BG,
  STATUS_OK,
  STATUS_OK_BG,
  SURFACE_SUBTLE,
  TEXT_PRIMARY,
  TEXT_SECONDARY,
} from '../../theme/tokens';
import { MarkdownText } from '../MarkdownText';

/** 折叠阈值（行）：超过即先折叠，头部给展开按钮。 */
const COLLAPSE_LINES = 24;

const shellStyle: React.CSSProperties = {
  border: `1px solid ${BORDER_SUBTLE}`,
  borderRadius: 8,
  background: BG_CONTAINER,
  overflow: 'hidden',
  maxWidth: '100%',
};

const headStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '6px 10px',
  borderBottom: `1px solid ${BORDER_SUBTLE}`,
  background: SURFACE_SUBTLE,
  fontSize: 12,
};

const codeStyle: React.CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  overflowX: 'auto',
  fontFamily: FONT_UTILITY,
  fontSize: 12,
  lineHeight: 1.55,
  color: TEXT_PRIMARY,
  background: BG_CONTAINER,
};

const KIND_LABEL: Record<ContentBlockLike['kind'], string> = {
  code: '代码',
  diff: '文件改动',
  markdown: '长文',
};

/** 轻量语法着色（关键字/字符串/注释/数字四类；不做完整词法分析——够读即可）。 */
const LANGUAGE_KEYWORDS: Record<string, RegExp> = {
  python: /\b(def|class|return|if|elif|else|for|while|import|from|as|try|except|finally|with|lambda|yield|async|await|pass|raise|in|not|and|or|is|None|True|False)\b/g,
  typescript: /\b(const|let|var|function|class|interface|type|enum|return|if|else|for|while|import|from|export|new|await|async|try|catch|finally|throw|extends|implements|public|private|readonly|as|typeof|instanceof)\b/g,
  javascript: /\b(const|let|var|function|class|return|if|else|for|while|import|from|export|new|await|async|try|catch|finally|throw|extends|typeof|instanceof)\b/g,
  go: /\b(func|package|import|return|if|else|for|range|struct|interface|type|var|const|defer|go|chan|map|nil|true|false)\b/g,
  bash: /(^|\s)(if|then|else|fi|for|do|done|while|case|esac|function|export|local|return|echo|cd)(\s|$)/g,
  shell: /(^|\s)(if|then|else|fi|for|do|done|while|case|esac|function|export|local|return|echo|cd)(\s|$)/g,
};

type Token = { text: string; color?: string };

/**
 * 把一行源码切成着色片段。
 * 刻意只认三类记号（注释/字符串/关键字+数字）——足以让长代码"看得出结构"，
 * 又不必为高亮引一个几百 KB 的依赖（前端包体积是硬约束）。
 */
export function tokenizeCodeLine(line: string, language: string): Token[] {
  const tokens: Token[] = [];
  const commentIndex = findCommentStart(line, language);
  const head = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const tail = commentIndex >= 0 ? line.slice(commentIndex) : '';
  // 字符串先切分（避免把字符串里的关键字着色）
  const stringPattern = /(['"`])(?:\\.|(?!\1)[^\\])*\1/g;
  let cursor = 0;
  for (const match of head.matchAll(stringPattern)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push(...tokenizePlain(head.slice(cursor, index), language));
    tokens.push({ text: match[0], color: '#0a7d55' });
    cursor = index + match[0].length;
  }
  if (cursor < head.length) tokens.push(...tokenizePlain(head.slice(cursor), language));
  if (tail !== '') tokens.push({ text: tail, color: TEXT_SECONDARY });
  return tokens;
}

/** 注释起始位置（认 # 与 //，且不在字符串里——字符串已在切分时剥离，这里只做粗判）。 */
function findCommentStart(line: string, language: string): number {
  const hash = language === 'python' || language === 'bash' || language === 'shell' || language === 'ruby' || language === 'yaml';
  if (hash) {
    const index = line.indexOf('#');
    return index;
  }
  const slash = line.indexOf('//');
  return slash;
}

/** 关键字与数字着色。 */
function tokenizePlain(text: string, language: string): Token[] {
  const keyword = LANGUAGE_KEYWORDS[language] ?? LANGUAGE_KEYWORDS.typescript!;
  const pattern = new RegExp(`${keyword.source}|\\b\\d+(?:\\.\\d+)?\\b`, 'g');
  const tokens: Token[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push({ text: text.slice(cursor, index) });
    const isNumber = /^\d/.test(match[0]);
    tokens.push({ text: match[0], color: isNumber ? '#b5560a' : ACCENT });
    cursor = index + match[0].length;
  }
  if (cursor < text.length) tokens.push({ text: text.slice(cursor) });
  return tokens;
}

/** 代码正文（行号 + 着色；folding 由外层控制）。 */
function CodeBody({ body, language }: { body: string; language: string }) {
  const lines = useMemo(() => body.split('\n'), [body]);
  return (
    <pre style={codeStyle}>
      {lines.map((line, index) => (
        <div key={index} style={{ display: 'flex' }}>
          <span
            style={{
              flex: 'none',
              width: 34,
              textAlign: 'right',
              paddingRight: 10,
              color: TEXT_SECONDARY,
              opacity: 0.6,
              userSelect: 'none',
            }}
          >
            {index + 1}
          </span>
          <span style={{ whiteSpace: 'pre', flex: 1 }}>
            {tokenizeCodeLine(line, language).map((token, tokenIndex) => (
              <span key={tokenIndex} style={token.color !== undefined ? { color: token.color } : undefined}>
                {token.text}
              </span>
            ))}
          </span>
        </div>
      ))}
    </pre>
  );
}

/** diff 正文：按 hunk 分节，增/删/上下文三色。 */
function DiffBody({ block }: { block: Extract<ContentBlockLike, { kind: 'diff' }> }) {
  const hunks = block.hunks.length > 0 ? block.hunks : [{ header: null, lines: block.body.split('\n') }];
  return (
    <div style={{ fontFamily: FONT_UTILITY, fontSize: 12, lineHeight: 1.55, overflowX: 'auto' }}>
      {hunks.map((hunk, hunkIndex) => (
        <div key={hunkIndex}>
          {hunk.header !== null ? (
            <div style={{ padding: '2px 10px', color: TEXT_SECONDARY, background: SURFACE_SUBTLE }}>{hunk.header}</div>
          ) : null}
          {hunk.lines.map((line, lineIndex) => {
            const added = line.startsWith('+') && !line.startsWith('+++');
            const removed = line.startsWith('-') && !line.startsWith('---');
            return (
              <div
                key={lineIndex}
                style={{
                  padding: '0 10px',
                  whiteSpace: 'pre',
                  background: added ? STATUS_OK_BG : removed ? STATUS_CRITICAL_BG : 'transparent',
                  color: added ? STATUS_OK : removed ? STATUS_CRITICAL : TEXT_SECONDARY,
                }}
              >
                {line}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** 内容卡片（code / diff / markdown）。 */
export function ContentBlockRenderer({ block }: { block: ContentBlockLike }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = block.kind !== 'markdown' && block.lineCount > COLLAPSE_LINES;
  const body = block.body.split('\n');
  const shownBody = collapsible && !expanded ? body.slice(0, COLLAPSE_LINES).join('\n') : block.body;

  return (
    <div style={shellStyle}>
      <div style={headStyle}>
        <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px' }}>{KIND_LABEL[block.kind]}</Tag>
        <Typography.Text strong style={{ fontSize: 12, flex: 1, minWidth: 0 }} ellipsis>
          {block.title}
        </Typography.Text>
        {block.kind === 'diff' ? (
          <span style={{ flex: 'none', fontFamily: FONT_UTILITY, fontSize: 11 }}>
            <span style={{ color: STATUS_OK }}>+{block.addedLines}</span>{' '}
            <span style={{ color: STATUS_CRITICAL }}>−{block.removedLines}</span>
          </span>
        ) : null}
        <span style={{ flex: 'none', fontSize: 11, color: TEXT_SECONDARY }}>
          {block.language !== 'plain' && block.kind === 'code' ? `${block.language} · ` : ''}
          {block.lineCount} 行
        </span>
      </div>
      {block.subtitle !== null ? (
        <div style={{ padding: '4px 10px', fontSize: 11, color: TEXT_SECONDARY }}>{block.subtitle}</div>
      ) : null}
      {block.kind === 'code' ? (
        <CodeBody body={shownBody} language={block.language} />
      ) : block.kind === 'diff' ? (
        <DiffBody block={block} />
      ) : (
        <div style={{ padding: '8px 10px', fontSize: 12.5 }}>
          <MarkdownText text={block.body} />
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', borderTop: `1px solid ${BORDER_SUBTLE}` }}>
        {collapsible ? (
          <Button size="small" type="link" style={{ fontSize: 11, padding: 0 }} onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起' : `展开全文（共 ${block.lineCount} 行）`}
          </Button>
        ) : null}
        {block.truncated ? (
          <Typography.Text type="warning" style={{ fontSize: 11 }}>
            内容超上限，已截断尾部
          </Typography.Text>
        ) : null}
        {block.kind === 'code' && 'filePath' in block && block.filePath !== null ? (
          <Typography.Text type="secondary" style={{ fontSize: 11, marginInlineStart: 'auto' }} ellipsis>
            {block.filePath}
          </Typography.Text>
        ) : null}
      </div>
    </div>
  );
}
