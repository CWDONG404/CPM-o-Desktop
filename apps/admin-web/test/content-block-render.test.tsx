/**
 * 内容卡片渲染器单测（离线静态渲染，不发网络请求、不写快照文件）。
 *
 * 刻意不用 toMatchSnapshot：本仓库的 show_card 快照键与 vitest 生成的键名已失配
 * （既有问题，跑测试会把 .snap 写脏），新通路不重蹈——断言直接落在 DOM 结构上。
 *
 * 覆盖三型各自的签名元素：code 的行号+着色、diff 的增删色、markdown 的正文渲染。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ContentBlockLike } from '@cpmo/protocol';
import { ContentBlockRenderer, tokenizeCodeLine } from '../src/components/workspace/ContentBlockRenderer';

function render(block: ContentBlockLike): string {
  return renderToStaticMarkup(<ContentBlockRenderer block={block} />);
}

const CODE: ContentBlockLike = {
  kind: 'code',
  blockId: 'blk_1',
  title: '排序实现',
  subtitle: '来自 file_write',
  language: 'python',
  body: 'def f(xs):\n    # 返回排序结果\n    return sorted(xs)',
  lineCount: 3,
  charCount: 55,
  truncated: false,
  filePath: 'sort.py',
};

const DIFF: ContentBlockLike = {
  kind: 'diff',
  blockId: 'blk_2',
  title: '改排序',
  subtitle: null,
  language: 'diff',
  body: '@@ -1 +1,2 @@\n-a\n+b\n+c',
  lineCount: 4,
  charCount: 22,
  truncated: false,
  filePath: 'sort.py',
  hunks: [{ header: '@@ -1 +1,2 @@', lines: ['-a', '+b', '+c'] }],
  addedLines: 2,
  removedLines: 1,
};

const MARKDOWN: ContentBlockLike = {
  kind: 'markdown',
  blockId: 'blk_3',
  title: '调研结论',
  subtitle: null,
  language: 'markdown',
  body: '# 标题\n\n正文段落。',
  lineCount: 3,
  charCount: 12,
  truncated: false,
};

describe('ContentBlockRenderer', () => {
  it('code：行号 + 标题 + 文件路径 + 语言标注', () => {
    const html = render(CODE);
    expect(html).toContain('排序实现');
    expect(html).toContain('来自 file_write');
    expect(html).toContain('sort.py');
    expect(html).toContain('python');
    expect(html).toContain('3 行');
    // 行号 1/2/3 都在（逐行渲染）
    for (const n of ['1', '2', '3']) expect(html).toContain(`>${n}<`);
    expect(html).toContain('返回排序结果');
  });

  it('code：超过折叠阈值时给展开按钮', () => {
    const long: ContentBlockLike = { ...CODE, body: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'), lineCount: 40 };
    const html = render(long);
    expect(html).toContain('展开全文（共 40 行）');
    // 折叠态只渲染前 24 行
    expect(html).not.toContain('line 39');
  });

  it('diff：增删统计 + hunk 头 + 三色行都在', () => {
    const html = render(DIFF);
    expect(html).toContain('+2');
    expect(html).toContain('−1');
    expect(html).toContain('@@ -1 +1,2 @@');
    for (const line of ['-a', '+b', '+c']) expect(html).toContain(line);
  });

  it('markdown：正文交给 MarkdownText 渲染（标题成为元素，不是裸井号）', () => {
    const html = render(MARKDOWN);
    expect(html).toContain('调研结论');
    expect(html).toContain('标题');
    expect(html).not.toContain('# 标题');
  });

  it('截断块给出提示（用户知道不是全文）', () => {
    const html = render({ ...CODE, truncated: true });
    expect(html).toContain('已截断尾部');
  });
});

describe('tokenizeCodeLine（轻量着色）', () => {
  it('关键字与字符串分别着色，注释整段灰', () => {
    const tokens = tokenizeCodeLine("def f(x):  # 注释", 'python');
    const joined = tokens.map((t) => t.text).join('');
    expect(joined).toBe('def f(x):  # 注释');
    expect(tokens.some((t) => t.text === 'def' && t.color !== undefined)).toBe(true);
    expect(tokens.some((t) => t.text.startsWith('#') && t.color !== undefined)).toBe(true);
  });

  it('字符串里的关键字不单独着色（先切字符串）', () => {
    const tokens = tokenizeCodeLine('x = "def return"', 'python');
    expect(tokens.some((t) => t.text === '"def return"')).toBe(true);
    expect(tokens.some((t) => t.text === 'def')).toBe(false);
  });

  it('任何输入都不丢字符（着色绝不改动原文）', () => {
    for (const line of ['', 'plain text', 'a+b*c', 'x = 1 // 2']) {
      expect(tokenizeCodeLine(line, 'typescript').map((t) => t.text).join('')).toBe(line);
    }
  });
});
