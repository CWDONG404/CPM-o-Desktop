/**
 * MarkdownText 的自动链接 + 二维码渲染单测（离线静态渲染，断言直接落在 DOM 结构上）。
 *
 * 刻意不用 toMatchSnapshot：本仓库的 show_card 快照键与 vitest 生成的键名已失配（既有问题），新通路不重蹈。
 *
 * 用户真实反馈的两个问题：长文卡片里的授权链接点不了（纯文本快速路径没做自动链接）；
 * 终端二维码字符画按段落排、且本身被截断成坏码，扫不了。夹具同 qr-art.test.ts。
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ContentBlockLike } from '@cpmo/protocol';
import { MarkdownText } from '../src/components/MarkdownText';
import { parseQrArt } from '../src/components/qrArt';
import { ContentBlockRenderer } from '../src/components/workspace/ContentBlockRenderer';

const fixture = (name: string): string => fs.readFileSync(path.resolve(__dirname, 'fixtures/qr', name), 'utf8');
const VALID_EXAMPLE = fixture('valid-lark-example.txt');
const CORRUPT_BODY = fixture('corrupt-lark-body.md');
const AUTH_LINK_HTML = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=TESTFLOW_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx&amp;user_code=TEST-0000';

const render = (text: string): string => renderToStaticMarkup(<MarkdownText text={text} />);
const count = (html: string, needle: string): number => html.split(needle).length - 1;

/** 从矩阵 SVG 的 path 里数回暗模块数（每段 `M x y h w v1 h-w z`）。 */
function darkModulesInPath(html: string): number {
  const d = /<path d="([^"]+)"/.exec(html)?.[1] ?? '';
  return [...d.matchAll(/h(\d+)v1/g)].reduce((sum, m) => sum + Number(m[1]), 0);
}

describe('MarkdownText 快速路径自动链接', () => {
  it('纯文本里的裸链接变成新开窗口的 a，尾随中文标点不进链接', () => {
    const html = render('打开 https://a.com/x?y=1，完成授权');
    expect(html).toContain('<a href="https://a.com/x?y=1" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('>https://a.com/x?y=1</a>，完成授权');
    expect(html).toContain('white-space:pre-wrap');
  });

  it('没有链接的纯文本输出与原先一致（不多包元素）', () => {
    expect(render('你好\n第二行')).toBe('<div style="white-space:pre-wrap;word-break:break-word">你好\n第二行</div>');
  });

  it('只认 http/https', () => {
    const html = render('ftp://x.com 与 javascript:alert(1)');
    expect(html).not.toContain('<a ');
  });
});

describe('MarkdownText 二维码字符画', () => {
  it('真实坏码样本：按授权链接重新生成二维码 + 说明文字，链接可点，坏字符画不再输出', () => {
    const html = render(CORRUPT_BODY);
    expect(html).toContain('ant-qrcode');
    expect(count(html, '<svg')).toBe(1);
    expect(html).toContain('原二维码字符画不完整');
    expect(html).toContain(`<a href="${AUTH_LINK_HTML}" target="_blank"`);
    expect(html).not.toContain('████');
    // 前后正文都还在
    expect(html).toContain('或用手机飞书扫描以下二维码');
    expect(html).toContain('已完成授权');
  });

  it('完好字符画：画成矩阵 SVG（一个底色 rect + 一条 path），暗模块数与解析结果一致', () => {
    const html = render(`扫码：\n\n${VALID_EXAMPLE}\n扫完告诉我`);
    expect(count(html, '<svg')).toBe(1);
    expect(count(html, '<rect')).toBe(1);
    expect(count(html, '<path')).toBe(1);
    expect(html).toContain('shape-rendering="crispEdges"');
    // 29 模块 + 两侧各 4 模块静区 = 37；单模块 6px
    expect(html).toContain('viewBox="0 0 37 37"');
    expect(html).toContain('width="222"');
    expect(html).not.toContain('ant-qrcode');
    const parsed = parseQrArt(VALID_EXAMPLE);
    if (!parsed.ok) throw new Error('fixture should parse');
    expect(darkModulesInPath(html)).toBe(parsed.modules.flat().filter(Boolean).length);
    expect(html).toContain('扫码：');
    expect(html).toContain('扫完告诉我');
  });

  it('坏码且全文没有链接：等宽行高 1 原样显示 + 提示', () => {
    const art = CORRUPT_BODY.split('\n').filter((line) => line.includes('█')).join('\n');
    const html = render(`扫码：\n${art}`);
    expect(html).not.toContain('<svg');
    expect(html).toContain('line-height:1;letter-spacing:0;white-space:pre');
    expect(html).toContain('二维码字符画不完整，可能扫不出来');
  });

  it('Markdown 正文里的字符画同样切出来（其余部分照走解析器）', () => {
    const html = render(`## 授权\n\n**请扫码**\n\n${VALID_EXAMPLE}`);
    expect(html).toContain('<h3');
    expect(html).toContain('<strong>请扫码</strong>');
    expect(html).toContain('viewBox="0 0 37 37"');
  });
});

describe('MarkdownText 围栏代码块', () => {
  it('```qr：按块内文本生成 antd QRCode，下面附上可点链接，不再包 pre', () => {
    const html = render('扫这个：\n\n```qr\nhttps://example.com/test-qr\n```\n');
    expect(html).toContain('ant-qrcode');
    expect(count(html, '<svg')).toBe(1);
    expect(html).toContain('<a href="https://example.com/test-qr" target="_blank"');
    expect(html).not.toContain('<pre');
  });

  it('普通围栏里的完好字符画按矩阵画；普通代码照常是 pre', () => {
    const art = render(`\`\`\`text\n${VALID_EXAMPLE}\`\`\``);
    expect(art).toContain('viewBox="0 0 37 37"');
    expect(art).not.toContain('<pre');
    const code = render('```ts\nconst a = 1;\n```');
    expect(code).toContain('<pre');
    expect(code).not.toContain('<svg');
  });

  it('```qr 里是坏字符画：原样等宽显示 + 提示（不拿字符画当文本去编码）', () => {
    const art = CORRUPT_BODY.split('\n').filter((line) => line.includes('█')).join('\n');
    const html = render(`\`\`\`qr\n${art}\n\`\`\``);
    expect(html).not.toContain('ant-qrcode');
    expect(html).toContain('二维码字符画不完整，可能扫不出来');
  });
});

describe('ContentBlockRenderer 长文卡片', () => {
  it('用户那张卡片：授权链接可点 + 兜底二维码', () => {
    const block: ContentBlockLike = {
      kind: 'markdown',
      blockId: 'blk_qr',
      title: '飞书日历授权',
      subtitle: null,
      language: 'markdown',
      body: CORRUPT_BODY,
      lineCount: CORRUPT_BODY.split('\n').length,
      charCount: CORRUPT_BODY.length,
      truncated: false,
    };
    const html = renderToStaticMarkup(<ContentBlockRenderer block={block} />);
    expect(html).toContain('飞书日历授权');
    expect(html).toContain(`<a href="${AUTH_LINK_HTML}"`);
    expect(html).toContain('ant-qrcode');
  });
});
