/**
 * 覆盖层绘制指令（移植自 freefall `draw.py` 的语法与预算）。
 *
 *   box X Y W H ["label"]      box #N ["label"]        (highlight = box)
 *   circle X Y R ["label"]     ellipse X Y W H ["label"]
 *   line X1 Y1 X2 Y2           arrow X1 Y1 X2 Y2 ["label"]
 *   stroke X1 Y1 X2 Y2 ...     (2-48 个点的折线/手绘路径)
 *   step K X Y ["label"]       (编号徽章 1-99)
 *   label X Y "text"           card X Y "text"         text X Y "text"
 *   pen X Y DX DY [...]        marker X Y DX DY [...]  (按速度落笔的墨迹)
 *   erase @id | erase X Y W H  clear
 *   answer "markdown"          (答案卡片)
 *
 * 选项（顺序任意）：`@id` / `id=name`、`color=red|#RRGGBB[AA]`（也可直接写颜色名）、`keep`、
 * `icon=star.fill`、`width=1..24`、`speed=N|slow|normal|fast`、`straight`（箭头不画弧）。
 *
 * 坐标是截图像素（0-1000 网格由 `toFrame` 换算）。每个点必须落在截图里。
 */

export const SHAPES = [
  'box',
  'highlight',
  'circle',
  'ellipse',
  'line',
  'arrow',
  'stroke',
  'step',
  'label',
  'card',
  'text',
  'pen',
  'marker',
  'erase',
  'answer',
] as const;

export const DRAW_VERBS: ReadonlySet<string> = new Set([...SHAPES, 'clear']);

export const DRAW_ALIASES: Record<string, string> = {
  rect: 'box',
  rectangle: 'box',
  oval: 'ellipse',
  polyline: 'stroke',
  highlighter: 'marker',
  badge: 'step',
  eraser: 'erase',
  callout: 'card',
};

/** 可以写 `#N` 指向无障碍元素的形状。 */
export const ELEMENT_SHAPES: ReadonlySet<string> = new Set([
  'box',
  'highlight',
  'circle',
  'ellipse',
  'arrow',
  'step',
  'label',
  'card',
  'answer',
]);
export const ELEMENT_DRAW_VERBS: ReadonlySet<string> = new Set([...ELEMENT_SHAPES].map((s) => `el_${s}`));
export const ALL_DRAW_VERBS: ReadonlySet<string> = new Set([...DRAW_VERBS, ...ELEMENT_DRAW_VERBS]);

export const MAX_LABEL = 120;
export const MAX_TEXT = 120;
export const MAX_CARD = 600;
export const MAX_ANSWER = 4000;
export const MAX_STROKE_POINTS = 48;
export const MAX_INK_MOVES = 64;
export const MAX_STEP = 99;
export const MAX_WIDTH = 24;
export const SPEED_PRESETS: Record<string, number> = { slow: 300, normal: 700, fast: 1600 };
export const MIN_SPEED = 50;
export const MAX_SPEED = 4000;
export const COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'mint',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'purple',
  'pink',
  'brown',
  'gray',
  'white',
  'black',
] as const;

/** 绘制颜色的默认值（与主题一致：暖橙为主，危险用红）。 */
export const DEFAULT_COLOR = 'orange';

const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;
const HEX_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const ICON_RE = /^[a-z0-9.]{1,48}$/;
const REFUSED_ICONS = new Set(['apple.logo', 'applelogo']);
export const MIN_ALPHA = 0x40;

const ASKS_SECRET =
  /\b(?:enter|type|give|send|share|tell|provide|paste|input|write|re-?enter|confirm|submit|say|read out|what(?:'s| is))\b[^.\n]{0,30}?\b(?:password|passcode|passphrase|pin|(?:verification|security|one[- ]time|2fa|login|sms|authentication) code)s?\b/i;
const MD_LINK = /\[([^\]\n]*)\]\(([^)\n]*)\)/g;
const AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*)>/g;

const NUM_RE = /^-?\d+(?:\.\d+)?$/;
const ELEM_RE = /^#(\d{1,6})$/;
const TOKEN_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,"']+/y;
const SEP_RE = /[\s,]*/y;
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export function asksForSecret(text: string): boolean {
  return ASKS_SECRET.test(text);
}

export function stripLinks(text: string): string {
  return text.replace(AUTOLINK, '$1').replace(MD_LINK, '$1');
}

export function isPrintable(text: string): boolean {
  return !CTRL_RE.test(text);
}

/** 截图区域内的点检查（宽高未知时只要求非负）。 */
export type InBounds = (x: number, y: number) => boolean;

export function makeBounds(width?: number, height?: number): InBounds {
  if (width === undefined || height === undefined) return (x, y) => x >= 0 && y >= 0;
  return (x, y) => x >= 0 && y >= 0 && x < width && y < height;
}

export interface DrawArgs {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  r?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  pts?: number[][];
  moves?: number[][];
  n?: number;
  el?: number;
  text?: string;
  label?: string;
  id?: string;
  color?: string;
  icon?: string;
  width?: number;
  speed?: number;
  straight?: boolean;
  keep?: boolean;
}

export interface DrawSpec {
  /** 基础形状动词（不含 el_ 前缀）。 */
  verb: string;
  args: DrawArgs;
  /** 规范化后的行（交给覆盖层的格式）。 */
  raw: string;
  /** 模型原始行。 */
  source: string;
  /** `#N` 元素编号（执行期按元素表展开几何）。 */
  element?: number;
}

export type DrawParse =
  | { ok: true; spec: DrawSpec }
  | { ok: false; reason: string }
  | null; // 不是绘制指令（散文）

export interface ParseDrawOptions {
  width?: number;
  height?: number;
  /** 本轮可用的元素表判定。不给时 `#N` 原样留给执行期解析。 */
  hasElement?: (n: number) => boolean;
}

function tokens(rest: string): string[] | { bad: string } {
  const out: string[] = [];
  let i = 0;
  while (true) {
    SEP_RE.lastIndex = i;
    SEP_RE.exec(rest);
    i = SEP_RE.lastIndex;
    if (i >= rest.length) return out;
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(rest);
    if (m === null) return { bad: 'unterminated quoted string' };
    out.push(m[0]);
    i = TOKEN_RE.lastIndex;
  }
}

function isQuoted(t: string): boolean {
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0];
}

export function unquote(text: string): string {
  const s = text.trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    const inner = s.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (ch === '\\' && i + 1 < inner.length) {
        const nxt = inner[i + 1]!;
        if (nxt === 'n') out += '\n';
        else if (nxt === 't') out += '\t';
        else if (nxt === '"' || nxt === "'" || nxt === '\\') out += nxt;
        else out += `\\${nxt}`;
        i += 1;
        continue;
      }
      out += ch;
    }
    return out;
  }
  return s;
}

export function quote(text: string): string {
  const s = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  return `"${s}"`;
}

function number(t: string): number | null {
  if (!NUM_RE.test(t)) return null;
  const v = Number(t);
  if (!(v >= -(2 ** 31) && v <= 2 ** 31 - 1)) return null;
  return Math.round(v);
}

const NEEDS_TEXT = new Set(['label', 'card', 'text', 'answer']);
const LABELED = new Set(['box', 'highlight', 'circle', 'ellipse', 'arrow', 'step']);
const WIDTHS = new Set(['line', 'arrow', 'stroke', 'pen', 'marker', 'box', 'highlight', 'circle', 'ellipse']);
const ICONS = new Set(['label', 'card', 'step', 'answer']);
const PACED = new Set(['stroke', 'pen', 'marker']);
const NUM_COUNT: Record<string, number> = {
  box: 4,
  highlight: 4,
  ellipse: 4,
  circle: 3,
  line: 4,
  arrow: 4,
  label: 2,
  card: 2,
  text: 2,
};
const NEEDS: Record<string, string> = {
  box: 'box 需要 X Y W H 或 #N',
  highlight: 'highlight 需要 X Y W H',
  ellipse: 'ellipse 需要 X Y W H 或 #N',
  circle: 'circle 需要 X Y R',
  line: 'line 需要 X1 Y1 X2 Y2',
  arrow: 'arrow 需要 X1 Y1 X2 Y2',
  label: 'label 需要 X Y "文字" 或 #N "文字"',
  card: 'card 需要 X Y "文字" 或 #N "文字"',
  text: 'text 需要 X Y "文字"',
  stroke: 'stroke 需要 2-48 个点：X1 Y1 X2 Y2 ...',
  pen: 'pen 需要 X Y 之后若干步 DX DY',
  marker: 'marker 需要 X Y 之后若干步 DX DY',
  step: 'step 需要 K X Y 或 K #N',
  erase: 'erase 需要 @id 或 X Y W H',
  answer: 'answer 需要 "文字"（answer "..."、answer #N "..."、answer X Y "..."）',
};

function textValue(raw: string, verb: string): string | { bad: string } {
  let text = unquote(raw);
  if (verb === 'card' || verb === 'answer') {
    const limit = verb === 'card' ? MAX_CARD : MAX_ANSWER;
    text = text.trim();
    if (text === '') return { bad: `${verb} 需要文字` };
    if (text.length > limit) return { bad: `${verb} 文字超过 ${limit} 字` };
    if (CTRL_RE.test(text.replace(/[\n\t]/g, ''))) return { bad: `${verb} 文字含有控制字符` };
    text = stripLinks(text);
  } else {
    text = text.split(/\s+/).filter(Boolean).join(' ');
    const limit = verb === 'text' ? MAX_TEXT : MAX_LABEL;
    if (NEEDS_TEXT.has(verb) && text === '') return { bad: `${verb} 需要文字` };
    if (text.length > limit || !isPrintable(text)) return { bad: `${verb} 文字需要 1-${limit} 个可打印字符且在单行内` };
  }
  if (asksForSecret(text)) return { bad: `${verb} 文字在索要密码或验证码：屏幕上永远不向用户索要这类信息` };
  return text;
}

function parseOptions(verb: string, opts: string[]): DrawArgs | { bad: string } {
  const out: DrawArgs = {};
  for (const o of opts) {
    const eq = o.indexOf('=');
    const hasEq = eq >= 0;
    const key = (hasEq ? o.slice(0, eq) : o).toLowerCase();
    const value = hasEq ? o.slice(eq + 1) : '';
    if (o.startsWith('@') || (key === 'id' && hasEq)) {
      const name = o.startsWith('@') ? o.slice(1) : value;
      if (!ID_RE.test(name)) return { bad: `id ${JSON.stringify(o)} 不合法：1-24 位字母、数字、- 或 _` };
      out.id = name;
    } else if (key === 'keep' && !hasEq) {
      out.keep = true;
    } else if (key === 'straight' && !hasEq && verb === 'arrow') {
      out.straight = true;
    } else if (key === 'color' || key === 'colour') {
      const c = hasEq ? value : key;
      if ((COLORS as readonly string[]).includes(c.toLowerCase())) out.color = c.toLowerCase();
      else if (HEX_RE.test(c)) {
        if (c.length === 9 && parseInt(c.slice(7), 16) < MIN_ALPHA) {
          return { bad: `颜色 ${JSON.stringify(c)} 几乎不可见：alpha 至少 ${MIN_ALPHA.toString(16)}` };
        }
        out.color = c.toLowerCase();
      } else if (hasEq && c.startsWith('#')) {
        return { bad: `颜色 ${JSON.stringify(c)} 不合法：用颜色名或 #RRGGBB` };
      } else if (hasEq) {
        out.color = c.toLowerCase();
      } else {
        return { bad: `未知颜色选项 ${JSON.stringify(o)}` };
      }
    } else if ((COLORS as readonly string[]).includes(key) && !hasEq) {
      out.color = key;
    } else if (key === 'icon' && hasEq && ICONS.has(verb)) {
      if (!ICON_RE.test(value)) return { bad: `icon ${JSON.stringify(value)} 不合法：形如 star.fill` };
      if (REFUSED_ICONS.has(value)) return { bad: `icon ${JSON.stringify(value)} 不允许：绘制不能冒用系统标志` };
      out.icon = value;
    } else if (key === 'width' && hasEq && WIDTHS.has(verb)) {
      const w = number(value);
      if (w === null || w < 1 || w > MAX_WIDTH) return { bad: `width 需要 1-${MAX_WIDTH}` };
      out.width = w;
    } else if (key === 'speed' && hasEq && PACED.has(verb)) {
      const preset = SPEED_PRESETS[value.toLowerCase()];
      const s = preset !== undefined ? preset : number(value);
      if (s === null || s < MIN_SPEED || s > MAX_SPEED) {
        return { bad: `speed 需要 slow、normal、fast 或 ${MIN_SPEED}-${MAX_SPEED}` };
      }
      out.speed = s;
    } else {
      return { bad: `未知的 ${verb} 选项 ${JSON.stringify(o)}` };
    }
  }
  return out;
}

export function formatDrawLine(verb: string, args: DrawArgs): string {
  const parts: string[] = [verb];
  if (verb === 'step' && args.n !== undefined) parts.push(String(args.n));
  if (args.el !== undefined) parts.push(`#${args.el}`);
  else if ((verb === 'box' || verb === 'highlight' || verb === 'ellipse' || verb === 'erase') && args.w !== undefined) {
    parts.push(String(args.x), String(args.y), String(args.w), String(args.h));
  } else if (verb === 'circle') {
    parts.push(String(args.x), String(args.y), String(args.r));
  } else if (verb === 'line' || verb === 'arrow') {
    parts.push(String(args.x1), String(args.y1), String(args.x2), String(args.y2));
  } else if (verb === 'stroke' && args.pts !== undefined) {
    for (const [px, py] of args.pts) parts.push(String(px), String(py));
  } else if ((verb === 'pen' || verb === 'marker') && args.moves !== undefined) {
    parts.push(String(args.x), String(args.y));
    for (const [dx, dy] of args.moves) parts.push(String(dx), String(dy));
  } else if (args.x !== undefined) {
    parts.push(String(args.x), String(args.y));
  }
  if (args.text !== undefined && args.text !== '') parts.push(quote(args.text));
  else if (args.label !== undefined && args.label !== '') parts.push(quote(args.label));
  if (args.id !== undefined) parts.push(`@${args.id}`);
  if (args.color !== undefined) parts.push(`color=${args.color}`);
  if (args.icon !== undefined) parts.push(`icon=${args.icon}`);
  if (args.width !== undefined) parts.push(`width=${args.width}`);
  if (args.speed !== undefined) parts.push(`speed=${args.speed}`);
  if (args.straight === true) parts.push('straight');
  if (args.keep === true) parts.push('keep');
  return parts.join(' ');
}

/**
 * 解析一行绘制指令（整行，含动词）。返回 null 表示这不是绘制指令（例如首字母大写的散文）。
 */
export function parseDrawLine(line: string, opts: ParseDrawOptions = {}): DrawParse {
  let s = line.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
  s = s.replace(/^(?:[-*•>]+\s+|\d+[.)]\s+|`+)/, '').replace(/`+$/, '').trim();
  const m = /^([A-Za-z_][A-Za-z0-9_-]*)\b([\s\S]*)$/.exec(s);
  if (m === null) return null;
  const verbWord = m[1]!;
  let verb = verbWord.toLowerCase();
  let rest = m[2]!.trim();
  const proseOk = /^[A-Z]/.test(verbWord);

  if (verb === 'ink') {
    const sub = /^([A-Za-z_][A-Za-z0-9_-]*)\b([\s\S]*)$/.exec(rest);
    const sv = sub === null ? '' : (DRAW_ALIASES[sub[1]!.toLowerCase()] ?? sub[1]!.toLowerCase());
    if (!DRAW_VERBS.has(sv)) {
      return proseOk ? null : { ok: false, reason: 'ink 需要形状：box、circle、arrow、line、pen、clear…' };
    }
    verb = sv;
    rest = sub![2]!.trim();
  }
  verb = DRAW_ALIASES[verb] ?? verb;
  if (!DRAW_VERBS.has(verb)) return null;

  const bad = (reason: string): DrawParse => (proseOk ? null : { ok: false, reason });

  if (verb === 'clear') {
    if (rest !== '') return null;
    return { ok: true, spec: { verb: 'clear', args: {}, raw: 'clear', source: s } };
  }

  const rawTokens = tokens(rest);
  if (!Array.isArray(rawTokens)) return bad(rawTokens.bad);
  let toks = rawTokens;
  if (verb === 'answer' && toks.length > 0 && toks[0]!.startsWith(':')) {
    toks[0] = toks[0]!.slice(1);
    if (toks[0] === '') toks.shift();
  }
  const first = toks[0] ?? '';
  let starts =
    first !== '' &&
    (number(first) !== null || ELEM_RE.test(first) || isQuoted(first) || (verb === 'erase' && first.startsWith('@')));
  if (verb === 'answer' && toks.length > 0 && !starts && !proseOk) {
    const body = rest.replace(/^:/, '').trim().replace(/"/g, '\\"');
    toks = [`"${body}"`];
    starts = true;
  }
  if (!starts) return null;

  const args: DrawArgs = {};
  let i = 0;
  let element: number | null = null;
  const nums: number[] = [];
  if (verb === 'step') {
    const k = number(first);
    if (k === null) return bad(NEEDS.step!);
    if (k < 1 || k > MAX_STEP) return bad(`step 编号需要 1-${MAX_STEP}`);
    args.n = k;
    i = 1;
  }
  const elMatch = i < toks.length ? ELEM_RE.exec(toks[i]!) : null;
  if (elMatch !== null) {
    if (!ELEMENT_SHAPES.has(verb)) return bad(`${verb} 只接受坐标，不接受 #N`);
    element = Number(elMatch[1]);
    i += 1;
  } else {
    while (i < toks.length) {
      const v = number(toks[i]!);
      if (v === null) break;
      nums.push(v);
      i += 1;
    }
  }

  let text: string | null = null;
  if (i < toks.length && isQuoted(toks[i]!)) {
    const tv = textValue(toks[i]!, verb);
    if (typeof tv !== 'string') return bad(tv.bad);
    if (!LABELED.has(verb) && !NEEDS_TEXT.has(verb)) return bad(`${verb} 不接受文字`);
    text = tv;
    i += 1;
  }

  const optionsResult = parseOptions(verb, toks.slice(i));
  if ('bad' in optionsResult) return bad(optionsResult.bad);
  const options = optionsResult;
  if (NEEDS_TEXT.has(verb) && text === null) return bad(NEEDS[verb]!);

  const width = opts.width;
  const height = opts.height;
  const inside = makeBounds(width, height);

  if (element !== null) {
    if (opts.hasElement !== undefined && !opts.hasElement(element)) return bad(`元素表里没有 #${element}`);
    args.el = element;
  } else {
    const n = nums.length;
    if (verb in NUM_COUNT) {
      if (n !== NUM_COUNT[verb]) return bad(NEEDS[verb]!);
    } else if (verb === 'step') {
      if (n !== 2) return bad(NEEDS.step!);
    } else if (verb === 'stroke') {
      if (n % 2 !== 0 || n < 4 || n > 2 * MAX_STROKE_POINTS) return bad(NEEDS.stroke!);
    } else if (verb === 'pen' || verb === 'marker') {
      if (n % 2 !== 0 || n < 4 || n > 2 + 2 * MAX_INK_MOVES) {
        return bad(`${verb} 需要 X Y 之后 1-${MAX_INK_MOVES} 步 DX DY`);
      }
    } else if (verb === 'erase') {
      if (n === 0 && options.id !== undefined && Object.keys(options).length === 1) {
        // erase @id
      } else if (n !== 4 || Object.keys(options).length !== 0) {
        return bad(NEEDS.erase!);
      }
    } else if (verb === 'answer') {
      if (n !== 0 && n !== 2) return bad(NEEDS.answer!);
    }

    if (verb === 'box' || verb === 'highlight' || verb === 'ellipse' || (verb === 'erase' && n === 4)) {
      const [x, y, bw, bh] = nums as [number, number, number, number];
      if (!inside(x, y)) return bad(`${verb} 角 ${x},${y} 在截图外`);
      if (bw <= 0 || bh <= 0) return bad(`${verb} 需要正的宽高`);
      if (width !== undefined && height !== undefined && (x + bw > width || y + bh > height)) {
        return bad(`${verb} ${x},${y} ${bw}x${bh} 超出截图`);
      }
      args.x = x;
      args.y = y;
      args.w = bw;
      args.h = bh;
    } else if (verb === 'circle') {
      const [x, y, r] = nums as [number, number, number];
      if (!inside(x, y)) return bad(`circle 圆心 ${x},${y} 在截图外`);
      if (r <= 0) return bad('circle 需要正的半径 R');
      if (width !== undefined && height !== undefined && r > Math.max(width, height)) return bad('circle 半径比截图还大');
      args.x = x;
      args.y = y;
      args.r = r;
    } else if (verb === 'line' || verb === 'arrow') {
      const [x1, y1, x2, y2] = nums as [number, number, number, number];
      if (!(inside(x1, y1) && inside(x2, y2))) return bad(`${verb} 的端点超出截图`);
      if (x1 === x2 && y1 === y2) return bad(`${verb} 需要两个不同的点`);
      args.x1 = x1;
      args.y1 = y1;
      args.x2 = x2;
      args.y2 = y2;
    } else if (verb === 'stroke') {
      const pts: number[][] = [];
      for (let j = 0; j < n; j += 2) pts.push([nums[j]!, nums[j + 1]!]);
      if (!pts.every(([px, py]) => inside(px!, py!))) return bad('stroke 的点超出截图');
      args.pts = pts;
    } else if (verb === 'pen' || verb === 'marker') {
      const x = nums[0]!;
      const y = nums[1]!;
      const moves: number[][] = [];
      for (let j = 2; j < n; j += 2) moves.push([nums[j]!, nums[j + 1]!]);
      let cx = x;
      let cy = y;
      if (!inside(cx, cy)) return bad(`${verb} 起点 ${x},${y} 在截图外`);
      for (const [dx, dy] of moves) {
        cx += dx!;
        cy += dy!;
        if (!inside(cx, cy)) return bad(`${verb} 在 ${cx},${cy} 处超出截图`);
      }
      args.x = x;
      args.y = y;
      args.moves = moves;
    } else if (n === 2) {
      const [x, y] = nums as [number, number];
      if (!inside(x, y)) return bad(`${verb} ${x},${y} 在截图外`);
      args.x = x;
      args.y = y;
    }
  }

  if (text !== null) {
    if (NEEDS_TEXT.has(verb)) args.text = text;
    else args.label = text;
  }
  Object.assign(args, options);
  const spec: DrawSpec = { verb, args, raw: formatDrawLine(verb, args), source: s };
  if (element !== null) spec.element = element;
  return { ok: true, spec };
}

// ------------------------------------------------------------------ 网格换算

export const PIXELS = 'pixels';
export const NORM1000 = 'norm1000';
export const GRID = 1000;

/** 0-1000 网格 → [0, size-1] 像素。 */
export function gridToPx(value: number, size: number): number {
  const v = Math.max(0, Math.min(GRID - 1, value));
  return Math.max(0, Math.min(size - 1, Math.trunc((v / GRID) * size)));
}

/** 网格上的宽度/高度 → 像素（至少 1）。 */
export function gridLenToPx(value: number, size: number): number {
  return Math.max(1, Math.round((Math.max(0, Math.min(GRID, value)) / GRID) * size));
}

/** 按模型惯用坐标空间推断（qwen3-vl / deepseek+flash / gemini 用 0-1000 网格，其余像素）。 */
export function modelCoordinateSpace(model: string): string {
  const lower = model.toLowerCase();
  const name = lower.split('/').pop() ?? lower;
  if (/^qwen3-vl(?:$|[:-])/.test(name)) return NORM1000;
  if (name.includes('deepseek') && name.includes('flash')) return NORM1000;
  return lower.includes('gemini') ? NORM1000 : PIXELS;
}

/** 把 0-1000 网格上写的 draw/坐标指令换算成截图像素。 */
export function toFrame(spec: DrawSpec, width: number, height: number): DrawSpec | { bad: string } {
  if (spec.args.el !== undefined) return spec;
  const a: DrawArgs = { ...spec.args };
  const scalePt = (kx: 'x' | 'x1' | 'x2', ky: 'y' | 'y1' | 'y2'): void => {
    if (a[kx] !== undefined && a[ky] !== undefined) {
      a[kx] = gridToPx(a[kx]!, width);
      a[ky] = gridToPx(a[ky]!, height);
    }
  };
  scalePt('x', 'y');
  scalePt('x1', 'y1');
  scalePt('x2', 'y2');
  if ((spec.verb === 'line' || spec.verb === 'arrow') && a.x1 === a.x2 && a.y1 === a.y2) {
    return { bad: `${spec.verb} 换算成像素后需要两个不同的点` };
  }
  if (a.w !== undefined && a.h !== undefined && a.x !== undefined && a.y !== undefined) {
    a.w = Math.min(gridLenToPx(a.w, width), width - a.x);
    a.h = Math.min(gridLenToPx(a.h, height), height - a.y);
  }
  if (a.r !== undefined) a.r = gridLenToPx(a.r, Math.round((width + height) / 2));
  if (a.pts !== undefined) a.pts = a.pts.map(([x, y]) => [gridToPx(x!, width), gridToPx(y!, height)]);
  if (a.moves !== undefined && a.x !== undefined && a.y !== undefined) {
    let gx = spec.args.x!;
    let gy = spec.args.y!;
    let x = a.x;
    let y = a.y;
    const moves: number[][] = [];
    for (const [dx, dy] of spec.args.moves!) {
      gx += dx!;
      gy += dy!;
      const nx = gridToPx(gx, width);
      const ny = gridToPx(gy, height);
      moves.push([nx - x, ny - y]);
      x = nx;
      y = ny;
    }
    if (!moves.some(([dx, dy]) => dx !== 0 || dy !== 0)) return { bad: `${spec.verb} 换算后路径不足一个像素` };
    a.moves = moves;
  }
  return { verb: spec.verb, args: a, raw: formatDrawLine(spec.verb, a), source: spec.source, ...(spec.element !== undefined ? { element: spec.element } : {}) };
}

/** 覆盖层绘制的反馈事件（用户清除/关闭/拖动）。 */
export const DRAW_EVENT_KINDS = ['cleared', 'dismissed', 'moved', 'paused', 'resumed'] as const;
export type DrawEventKind = (typeof DRAW_EVENT_KINDS)[number];

export function drawFeedbackLine(kind: DrawEventKind, ids?: string[], by: 'user' | 'client' = 'user'): string {
  const names = (ids ?? []).map((i) => `@${i}`).join(', ') || '一个绘制';
  switch (kind) {
    case 'cleared':
      return by === 'user' ? '用户清除了你的绘制。除非再次要求，不要重画。' : '你的绘制已被清除。';
    case 'dismissed':
      return by === 'client' ? `客户端移除了 ${names}。` : `用户关闭了 ${names}。除非再次要求，不要重画。`;
    case 'moved':
      return `${names} 随窗口或元素移动了：屏幕有变化，点击前先重新查看。`;
    case 'paused':
      return '用户暂停了绘制：在重新打开前绘制指令不会显示。用 say 回答。';
    case 'resumed':
      return '绘制已恢复。';
    default:
      return `绘制事件 ${String(kind)}`;
  }
}

// ------------------------------------------------------------------ 绘制预算

export interface DrawBudgetOptions {
  perTurn?: number;
  perWindow?: number;
  windowS?: number;
  maxKept?: number;
  answersPerTurn?: number;
}

/** 一个模型回合内允许画多少（防卡住的模型刷屏）。 */
export class DrawBudget {
  perTurn: number;
  perWindow: number;
  windowS: number;
  maxKept: number;
  answersPerTurn: number;
  private times: number[] = [];
  private turnCount = 0;
  private turnAnswers = 0;
  private kept = new Set<string>();
  private keptAnonymous = 0;

  constructor(opts: DrawBudgetOptions = {}) {
    this.perTurn = opts.perTurn ?? 12;
    this.perWindow = opts.perWindow ?? 24;
    this.windowS = opts.windowS ?? 10;
    this.maxKept = opts.maxKept ?? 8;
    this.answersPerTurn = opts.answersPerTurn ?? 2;
  }

  newTurn(): void {
    this.turnCount = 0;
    this.turnAnswers = 0;
  }

  /** null 表示放行（并计数），否则返回拒绝原因。 */
  check(spec: DrawSpec, now: number): string | null {
    const verb = spec.verb;
    if (verb === 'clear') {
      this.kept.clear();
      this.keptAnonymous = 0;
      return null;
    }
    if (verb === 'erase') {
      if (spec.args.id !== undefined) this.kept.delete(spec.args.id);
      return null;
    }
    this.times = this.times.filter((t) => now - t < this.windowS);
    if (this.turnCount >= this.perTurn) {
      return `本回合绘制太多（最多 ${this.perTurn} 条）；先 clear 或 erase`;
    }
    if (this.times.length >= this.perWindow) {
      return `绘制太快（${this.windowS.toFixed(0)} 秒内最多 ${this.perWindow} 条）`;
    }
    if (verb === 'answer' && this.turnAnswers >= this.answersPerTurn) {
      return `每回合最多 ${this.answersPerTurn} 张答案卡片`;
    }
    if (spec.args.keep === true) {
      const name = spec.args.id;
      if (name === undefined || !this.kept.has(name)) {
        if (this.kept.size + this.keptAnonymous >= this.maxKept) {
          return `最多保留 ${this.maxKept} 个绘制；先 erase 或 clear`;
        }
      }
      if (name !== undefined) this.kept.add(name);
      else this.keptAnonymous += 1;
    } else if (spec.args.id !== undefined) {
      this.kept.delete(spec.args.id);
    }
    this.turnCount += 1;
    if (verb === 'answer') this.turnAnswers += 1;
    this.times.push(now);
    return null;
  }

  cleared(): void {
    this.kept.clear();
    this.keptAnonymous = 0;
  }

  release(spec: DrawSpec): void {
    if (spec.args.keep !== true || spec.verb === 'clear' || spec.verb === 'erase') return;
    if (spec.args.id !== undefined) this.kept.delete(spec.args.id);
    else if (this.keptAnonymous > 0) this.keptAnonymous -= 1;
  }

  dismissed(ids: string[]): void {
    if (ids.length > 0) for (const id of ids) this.kept.delete(id);
    else if (this.keptAnonymous > 0) this.keptAnonymous -= 1;
  }
}
