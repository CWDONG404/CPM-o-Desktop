/**
 * 终端二维码字符画（半块字符方案）的识别 / 解析 / 校验 + 正文裸链接提取——纯函数，不碰 DOM。
 *
 * 背景：后台任务常把 `lark-cli auth qrcode --ascii`、`qrencode -t UTF8` 一类的终端输出抄进长文卡片。
 * 每个字符 = 1 列 × 上下 2 个模块：`█` 上下都是前景、`▀` 上前景、`▄` 下前景、空格上下都是背景。
 * 按比例字体 + 1.5 行高排成段落，行间有缝、列不对齐，扫不出；更糟的是工具输出给模型时会被截断，
 * 模型看不到的后几行是它自己"补"的——码本身就是坏的。所以这里先解析成模块矩阵再严格校验，
 * 校验过了才交给渲染层原样画；校验不过交给调用方兜底（按正文里的链接重新生成 / 原样等宽显示）。
 *
 * 取舍：
 * - 极性两种都试：lark 是「前景 = 浅色」（静区是 █、暗模块是空格），qrencode UTF8i 一类反过来；
 * - 不重新编码、不纠错：只认工具原样给的码，校验只看尺寸 + 三个定位图形 + 时序图形 + 固定暗模块；
 * - ``` 围栏里的行不切（那是作者有意贴的代码，围栏渲染层自己决定要不要按二维码画）。
 */

/** 字符画行：只含半块字符与空格。 */
const ART_LINE = /^[█▀▄ ]+$/;
/** 至少一个块字符（全空格行不算，也用作整段文本的快速预检）。 */
const HAS_BLOCK = /[█▀▄]/;
/** 单行最短长度（再短不可能是 21 模块起步的二维码，挡掉零星的方块装饰）。 */
const MIN_LINE_LENGTH = 10;
/** 连续多少行才算一个字符画块。 */
const MIN_ART_ROWS = 6;
/** 围栏开 / 关（CommonMark：至多 3 空格缩进，3 个以上反引号或波浪号）。 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

export type QrTextSegment = { kind: 'text'; text: string } | { kind: 'qrArt'; art: string; start: number; end: number };

const stripCr = (line: string): string => (line.endsWith('\r') ? line.slice(0, -1) : line);
/** 模块矩阵取值（越界 = 浅）。 */
const cell = (m: boolean[][], r: number, c: number): boolean => m[r]?.[c] === true;

/** 单行是否像二维码字符画的一行。 */
export function isQrArtLine(line: string): boolean {
  const s = stripCr(line);
  return s.length >= MIN_LINE_LENGTH && ART_LINE.test(s) && HAS_BLOCK.test(s);
}

/** 文本里是否含块字符（围栏渲染层用来区分"贴的是字符画"还是"贴的是链接"）。 */
export function hasBlockChars(text: string): boolean {
  return HAS_BLOCK.test(text);
}

/** 去掉片段首尾的空白整行（字符画块自带外边距，紧挨着的空行留着只会多一截空白）。 */
function trimBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
}

/**
 * 按行切成 `text | qrArt` 片段序列。没有字符画时原样返回单个 text 片段（不动一个字节）。
 * qrArt 片段的 start / end 是它在原文里的字符偏移（给兜底链接定位用）。
 */
export function splitQrArt(text: string): QrTextSegment[] {
  if (!HAS_BLOCK.test(text)) return [{ kind: 'text', text }];
  const lines = text.split('\n');
  const offsets: number[] = [];
  let pos = 0;
  for (const line of lines) {
    offsets.push(pos);
    pos += line.length + 1;
  }
  const lineAt = (k: number): string => stripCr(lines[k] ?? '');
  const segments: QrTextSegment[] = [];
  let textFrom = 0;
  const pushText = (to: number): void => {
    const chunk = trimBlankLines(lines.slice(textFrom, to).join('\n'));
    if (chunk.trim() !== '') segments.push({ kind: 'text', text: chunk });
  };
  let fence: { char: string; len: number } | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lineAt(i);
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close.startsWith(fence.char) && close.length >= fence.len) fence = null;
      i += 1;
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open !== undefined) {
      fence = { char: open.slice(0, 1), len: open.length };
      i += 1;
      continue;
    }
    if (!isQrArtLine(line)) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < lines.length && isQrArtLine(lineAt(j))) j += 1;
    if (j - i >= MIN_ART_ROWS) {
      pushText(i);
      const art = lines.slice(i, j).map(stripCr).join('\n');
      const start = offsets[i] ?? 0;
      // end 只给兜底链接定位用：LF 文本里 slice(start, end) 恰是 art；CRLF 时略早于原文（字符画行里不会有链接，无碍）
      segments.push({ kind: 'qrArt', art, start, end: start + art.length });
      textFrom = j;
    }
    i = j;
  }
  if (segments.length === 0) return [{ kind: 'text', text }];
  pushText(lines.length);
  return segments;
}

export interface QrArtValid {
  ok: true;
  /** 模块边长 N（21 + 4k）。 */
  size: number;
  /** N×N，true = 暗模块。已去掉静区与终端背景。 */
  modules: boolean[][];
  /** 字符画的前景是不是浅色（lark 一类为 true）。 */
  lightForeground: boolean;
}
export type QrArtParse = QrArtValid | { ok: false };

/** 反复去掉四周整行 / 整列同色的边（静区、终端背景、半块补出来的那半行都在这一步去掉）。 */
function trimUniformEdges(grid: boolean[][], width: number): boolean[][] {
  let top = 0;
  let bottom = grid.length - 1;
  let left = 0;
  let right = width - 1;
  const rowUniform = (r: number): boolean => {
    for (let c = left + 1; c <= right; c += 1) if (cell(grid, r, c) !== cell(grid, r, left)) return false;
    return true;
  };
  const colUniform = (c: number): boolean => {
    for (let r = top + 1; r <= bottom; r += 1) if (cell(grid, r, c) !== cell(grid, top, c)) return false;
    return true;
  };
  while (top <= bottom && left <= right) {
    if (rowUniform(top)) top += 1;
    else if (rowUniform(bottom)) bottom -= 1;
    else if (colUniform(left)) left += 1;
    else if (colUniform(right)) right -= 1;
    else break;
  }
  return grid.slice(top, bottom + 1).map((row) => row.slice(left, right + 1));
}

/** 定位图形 7×7：外圈暗、次外圈浅、中心 3×3 暗（切比雪夫距离 3 / 2 / ≤1）。 */
const finderDark = (i: number, j: number): boolean => Math.max(Math.abs(i - 3), Math.abs(j - 3)) !== 2;

/** 结构校验：N×N 且 N = 21+4k；三个定位图形全中；两条时序图形暗浅交替；左下固定暗模块。 */
export function isValidQrMatrix(m: boolean[][]): boolean {
  const n = m.length;
  if (n < 21 || n > 177 || (n - 21) % 4 !== 0) return false;
  if (m.some((row) => row.length !== n)) return false;
  const corners = [
    [0, 0],
    [0, n - 7],
    [n - 7, 0],
  ] as const;
  for (const [r0, c0] of corners) {
    for (let i = 0; i < 7; i += 1) {
      for (let j = 0; j < 7; j += 1) {
        if (cell(m, r0 + i, c0 + j) !== finderDark(i, j)) return false;
      }
    }
  }
  for (let k = 8; k <= n - 9; k += 1) {
    if (cell(m, 6, k) !== (k % 2 === 0) || cell(m, k, 6) !== (k % 2 === 0)) return false;
  }
  return cell(m, n - 8, 8);
}

/** 解析一段字符画：补齐行宽 → 半块展开 → 两种极性分别裁边 + 校验，哪个过用哪个；都不过 = 坏码。 */
export function parseQrArt(art: string): QrArtParse {
  const lines = art.split('\n').map(stripCr);
  while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift();
  while (lines.length > 0 && (lines.at(-1) ?? '').trim() === '') lines.pop();
  if (lines.length === 0 || lines.some((line) => line !== '' && !ART_LINE.test(line))) return { ok: false };
  const width = Math.max(...lines.map((line) => line.length));
  // 前景矩阵（行数 = 2 × 字符行数）；行尾不足的补空格（= 背景）
  const fg: boolean[][] = [];
  for (const line of lines) {
    const top: boolean[] = [];
    const bottom: boolean[] = [];
    for (let c = 0; c < width; c += 1) {
      const ch = line[c] ?? ' ';
      top.push(ch === '█' || ch === '▀');
      bottom.push(ch === '█' || ch === '▄');
    }
    fg.push(top, bottom);
  }
  for (const lightForeground of [true, false]) {
    const modules = trimUniformEdges(fg.map((row) => row.map((isFg) => isFg !== lightForeground)), width);
    if (isValidQrMatrix(modules)) return { ok: true, size: modules.length, modules, lightForeground };
  }
  return { ok: false };
}

/**
 * 裸链接：只认 http / https；只收 ASCII URL 字符（中文正文常紧贴链接不留空格，收非 ASCII 会把后文吞进去）。
 * 尾随标点去掉；右括号类只在不配对时去（`…/Foo_(bar)` 这种保留）。
 */
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;
const TRAILING_PUNCT = '.,;:!?)]}\'"。，；：！？）】」』';
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

const countChar = (s: string, ch: string): number => s.split(ch).length - 1;

function trimTrailingPunct(url: string): string {
  let out = url;
  for (let last = out.slice(-1); last !== '' && TRAILING_PUNCT.includes(last); last = out.slice(-1)) {
    const opener = OPENER[last];
    if (opener !== undefined && countChar(out, opener) >= countChar(out, last)) break;
    out = out.slice(0, -1);
  }
  return out;
}

export interface FoundLink {
  url: string;
  start: number;
  end: number;
}

export function findHttpLinks(text: string): FoundLink[] {
  const out: FoundLink[] = [];
  for (const match of text.matchAll(URL_RE)) {
    const url = trimTrailingPunct(match[0]);
    // 至少要有主机名（光秃秃的 `https://` 不算）
    if (!/^https?:\/\/[A-Za-z0-9]/.test(url)) continue;
    const start = match.index ?? 0;
    out.push({ url, start, end: start + url.length });
  }
  return out;
}

/** 坏码兜底用的链接：字符画之前最近的一个；之前没有就取之后第一个；都没有 = null。 */
export function pickFallbackLink(text: string, artStart: number, artEnd: number): string | null {
  const links = findHttpLinks(text);
  const before = links.filter((link) => link.end <= artStart);
  const nearest = before.at(-1);
  if (nearest !== undefined) return nearest.url;
  return links.find((link) => link.start >= artEnd)?.url ?? null;
}
