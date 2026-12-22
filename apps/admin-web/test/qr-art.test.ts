/**
 * 终端二维码字符画解析单测（qrArt.ts，纯函数）。
 *
 * 夹具是真实样本（test/fixtures/qr/）：
 * - valid-lark-example.txt：`lark-cli auth qrcode 'https://example.com/test-qr' --ascii` 原样输出；
 * - valid-lark-feishu.txt：同一授权链接的完整字符画；
 * - corrupt-lark-body.md：用户真实那张长文卡片正文——工具输出被截到 2KB，后几行是模型自己补的，码是坏的。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findHttpLinks, isQrArtLine, isValidQrMatrix, parseQrArt, pickFallbackLink, splitQrArt } from '../src/components/qrArt';

const fixture = (name: string): string => fs.readFileSync(path.resolve(__dirname, 'fixtures/qr', name), 'utf8');

const VALID_EXAMPLE = fixture('valid-lark-example.txt');
const VALID_FEISHU = fixture('valid-lark-feishu.txt');
const CORRUPT_BODY = fixture('corrupt-lark-body.md');
const AUTH_LINK = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=TESTFLOW_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx&user_code=TEST-0000';

/** 反极性：█↔空格、▀↔▄（qrencode -t UTF8i 一类工具的样子）。 */
const invert = (art: string): string => art.replace(/[█▀▄ ]/g, (ch) => ({ '█': ' ', ' ': '█', '▀': '▄', '▄': '▀' })[ch] ?? ch);

describe('parseQrArt', () => {
  it('lark 示例码：前景浅极性校验通过，29×29（version 3）', () => {
    const parsed = parseQrArt(VALID_EXAMPLE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.size).toBe(29);
    expect(parsed.lightForeground).toBe(true);
    expect(parsed.modules).toHaveLength(29);
    expect(parsed.modules.every((row) => row.length === 29)).toBe(true);
  });

  it('飞书授权码：45×45（version 7）', () => {
    const parsed = parseQrArt(VALID_FEISHU);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.size).toBe(45);
  });

  it('反极性（静区是空格）同样通过，且模块矩阵与原极性一致', () => {
    const original = parseQrArt(VALID_EXAMPLE);
    const flipped = parseQrArt(invert(VALID_EXAMPLE));
    expect(flipped.ok).toBe(true);
    if (!flipped.ok || !original.ok) return;
    expect(flipped.lightForeground).toBe(false);
    expect(flipped.modules).toEqual(original.modules);
  });

  it('反极性 + 行尾空格被裁掉（静区只剩左边）也能通过', () => {
    const trimmed = invert(VALID_FEISHU)
      .split('\n')
      .map((line) => line.replace(/ +$/, ''))
      .join('\n');
    const parsed = parseQrArt(trimmed);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.size).toBe(45);
  });

  it('真实坏码（模型补的几行宽度对不上）判为坏码', () => {
    const [art] = splitQrArt(CORRUPT_BODY).filter((seg) => seg.kind === 'qrArt');
    expect(art).toBeDefined();
    expect(parseQrArt(art.kind === 'qrArt' ? art.art : '').ok).toBe(false);
  });

  it('改坏一个定位图形模块即判坏（不做纠错）', () => {
    const parsed = parseQrArt(VALID_EXAMPLE);
    if (!parsed.ok) throw new Error('fixture should parse');
    const broken = parsed.modules.map((row) => [...row]);
    broken[3][3] = !broken[3][3];
    expect(isValidQrMatrix(broken)).toBe(false);
    expect(isValidQrMatrix(parsed.modules)).toBe(true);
  });

  it('含其它字符 / 空串 → 坏码', () => {
    expect(parseQrArt('').ok).toBe(false);
    expect(parseQrArt(`${VALID_EXAMPLE}x`).ok).toBe(false);
  });
});

describe('splitQrArt', () => {
  it('没有块字符：原样返回单个 text 片段', () => {
    const text = '普通文本 https://a.com\n第二行';
    expect(splitQrArt(text)).toEqual([{ kind: 'text', text }]);
  });

  it('坏码正文：text / qrArt / text 三段，字符画 22 行，偏移指回原文', () => {
    const segments = splitQrArt(CORRUPT_BODY);
    expect(segments.map((seg) => seg.kind)).toEqual(['text', 'qrArt', 'text']);
    const art = segments[1];
    if (art.kind !== 'qrArt') throw new Error('expected qrArt');
    expect(art.art.split('\n')).toHaveLength(22);
    expect(CORRUPT_BODY.slice(art.start, art.end)).toBe(art.art);
    // 字符画前后的空行被收掉，正文不丢
    expect(segments[0]).toMatchObject({ kind: 'text' });
    if (segments[0].kind === 'text') expect(segments[0].text.endsWith('或用手机飞书扫描以下二维码:')).toBe(true);
    if (segments[2].kind === 'text') expect(segments[2].text).toBe('授权完成后请告诉我「已完成授权」,我会继续创建会议。');
  });

  it('``` 围栏里的字符画不切（波浪号围栏同理）', () => {
    for (const fence of ['```', '~~~~']) {
      const text = `前文\n${fence}\n${VALID_EXAMPLE.trimEnd()}\n${fence}\n后文`;
      expect(splitQrArt(text)).toEqual([{ kind: 'text', text }]);
    }
  });

  it('围栏关闭后的字符画照切', () => {
    const text = `\`\`\`ts\nconst a = 1;\n\`\`\`\n${VALID_EXAMPLE}`;
    expect(splitQrArt(text).map((seg) => seg.kind)).toEqual(['text', 'qrArt']);
  });

  it('不足 6 行 / 太短的方块行不算字符画', () => {
    const fiveRows = VALID_EXAMPLE.split('\n').slice(0, 5).join('\n');
    expect(splitQrArt(`a\n${fiveRows}\nb`)).toHaveLength(1);
    expect(isQrArtLine('█▀▄')).toBe(false);
    expect(isQrArtLine('          ')).toBe(false);
    expect(isQrArtLine('████ ▄▄▄▄▄ █\r')).toBe(true);
  });
});

describe('findHttpLinks / pickFallbackLink', () => {
  it('去掉尾随中英文标点；中文紧贴链接不吞进去；括号配对时保留', () => {
    const urls = findHttpLinks('见 https://a.com/x。再看(https://b.com/y)，或https://c.com/z完成；https://en.wikipedia.org/wiki/Foo_(bar)!').map((l) => l.url);
    expect(urls).toEqual(['https://a.com/x', 'https://b.com/y', 'https://c.com/z', 'https://en.wikipedia.org/wiki/Foo_(bar)']);
  });

  it("只认 http/https；shell 引号包着的链接去掉引号", () => {
    expect(findHttpLinks("ftp://x.com mailto:a@b.com lark-cli auth qrcode 'https://example.com/test-qr' --ascii").map((l) => l.url)).toEqual(['https://example.com/test-qr']);
    expect(findHttpLinks('https:// 空的')).toEqual([]);
  });

  it('坏码兜底：字符画之前最近的那条授权链接', () => {
    const art = splitQrArt(CORRUPT_BODY).find((seg) => seg.kind === 'qrArt');
    if (art?.kind !== 'qrArt') throw new Error('expected qrArt');
    expect(pickFallbackLink(CORRUPT_BODY, art.start, art.end)).toBe(AUTH_LINK);
  });

  it('之前没有链接就取之后第一个；都没有 = null', () => {
    const text = `扫码：\n${VALID_EXAMPLE}\n备用 https://x.com/1 和 https://x.com/2`;
    const art = splitQrArt(text).find((seg) => seg.kind === 'qrArt');
    if (art?.kind !== 'qrArt') throw new Error('expected qrArt');
    expect(pickFallbackLink(text, art.start, art.end)).toBe('https://x.com/1');
    expect(pickFallbackLink('没有链接', 0, 4)).toBeNull();
  });
});
