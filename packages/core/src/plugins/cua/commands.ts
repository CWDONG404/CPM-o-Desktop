/**
 * 指令操作的行命令语法（移植自 freefall `commands.py` / `Commands.swift` 的常用子集）。
 *
 *   move X Y            click X Y [left|right|middle] [xN]     double X Y
 *   drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
 *   press KEY[+KEY]     hold KEY | release KEY                  wait MS
 *   open "Safari"       say "short reply"                       done "summary"
 *   point X Y ["label"] point #N ["label"]                      focus #N
 *   press #N | click #N | type #N "text"                         note "..."
 *   inspect X Y W H
 *
 * 坐标是截图里的像素（point 同样）；draw 动词（box/circle/arrow/step/label/... 见 draw.ts）也在
 * ALL_DRAW_VERBS 里。解析宽松（列表符号、序号、反引号、`click(10, 20)`、中文引号都接受），
 * 认不出的行返回 notCommand（给上层报 `not a command`）。
 */
import { ALL_DRAW_VERBS, parseDrawLine, type DrawSpec } from './draw';

export type MouseButton = 'left' | 'right' | 'middle';

export interface CommandArgs {
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  dx?: number;
  dy?: number;
  button?: MouseButton;
  count?: number;
  text?: string;
  keys?: string[];
  key?: string;
  ms?: number;
  w?: number;
  h?: number;
  label?: string;
  n?: number;
}

export interface LineCommand {
  verb: string;
  args: CommandArgs;
  /** 规范化后的行（引号统一、坐标仍是原文）。 */
  raw: string;
  /** 原始输入行。 */
  source: string;
  /** 动词是 draw 动词时的解析结果（draw.ts）。 */
  draw?: DrawSpec;
}

export type ParseOutcome =
  | { ok: true; command: LineCommand }
  | { ok: false; reason: string; notCommand?: boolean };

export const MAX_WAIT_MS = 10_000;
export const MAX_TYPE_CHARS = 2_000;
export const MAX_SAY_CHARS = 300;
export const MAX_DONE_CHARS = 500;
export const MAX_NOTE_CHARS = 300;
export const MAX_OPEN_CHARS = 200;
export const MAX_LABEL_CHARS = 120;
export const MAX_KEY_SPEC_CHARS = 80;
export const MAX_ELEMENT_ID = 100_000;

/** 会改动外部世界的动词（用于安全/确认判断）。 */
export const MUTATING_VERBS = new Set(['click', 'double', 'drag', 'type', 'press', 'hold', 'release', 'scroll', 'open']);
/** 指针类动词：坐标必须来自 `@"target"` / `@tN`（或落在已解析目标附近）。 */
export const POINTER_VERBS = new Set(['move', 'click', 'double', 'drag', 'scroll', 'inspect']);
/** 需要解析 `@"target"` 的动词。 */
export const REF_VERBS = new Set([...POINTER_VERBS, 'point']);

const VERB_ALIASES: Record<string, string> = {
  tap: 'click',
  rightclick: 'click',
  'right-click': 'click',
  dblclick: 'double',
  'double-click': 'double',
  'double_click': 'double',
  enter: 'type',
  write: 'type',
  key: 'press',
  hotkey: 'press',
  combo: 'press',
  sleep: 'wait',
  pause: 'wait',
  launch: 'open',
  start: 'open',
  show: 'point',
  mark: 'point',
  ink: '__ink__',
  close_menu: 'release',
};

const DRAW_ALIASES: Record<string, string> = {
  rect: 'box',
  rectangle: 'box',
  oval: 'ellipse',
  polyline: 'stroke',
  highlighter: 'marker',
  badge: 'step',
  eraser: 'erase',
  callout: 'card',
};

const PUNCT_STRIP = /^(?:[-*•>]+\s+|\d+[.)]\s+|`+)/;

export function cleanLine(line: string): string {
  let s = line.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
  // 列表符号 / 编号 / 反引号可能叠加（如 "- `click 10 20`"），反复剥到稳定
  for (let i = 0; i < 3; i += 1) {
    const before = s;
    s = s.replace(PUNCT_STRIP, '').replace(/^`+/, '').replace(/`+$/, '').trim();
    if (s === before) break;
  }
  // verb(a, b) → verb a, b（只处理简单括号写法，不碰引号里的括号）
  const call = /^([A-Za-z_]+)\s*\((.*)\)\s*$/.exec(s);
  if (call !== null && !call[2]!.includes('"') && !call[2]!.includes("'")) s = `${call[1]} ${call[2]}`;
  return s;
}

/** 转义后放进行命令引号里的字符串。 */
export function quote(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    const inner = t.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const c = inner[i]!;
      if (c === '\\' && i + 1 < inner.length) {
        out += inner[i + 1]!;
        i += 1;
      } else {
        out += c;
      }
    }
    return out;
  }
  return t;
}

interface Token {
  raw: string;
  quoted: boolean;
}

/** 按空白和逗号切词（引号里的内容保持一个词）。 */
export function tokenize(rest: string): Token[] | null {
  const out: Token[] = [];
  let i = 0;
  const s = rest;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i]!)) i += 1;
    if (i >= s.length) break;
    const ch = s[i]!;
    if (ch === '"' || ch === "'") {
      const quoteChar = ch;
      let j = i + 1;
      let closed = false;
      while (j < s.length) {
        if (s[j] === '\\') {
          j += 2;
          continue;
        }
        if (s[j] === quoteChar) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) return null;
      out.push({ raw: s.slice(i, j), quoted: true });
      i = j;
      continue;
    }
    let j = i;
    while (j < s.length && !/[\s,]/.test(s[j]!)) j += 1;
    out.push({ raw: s.slice(i, j), quoted: false });
    i = j;
  }
  return out;
}

function num(token: Token): number | null {
  if (token.quoted) return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(token.raw)) return null;
  const v = Number(token.raw);
  if (!Number.isFinite(v)) return null;
  return Math.round(v);
}

function boundsError(x: number, y: number, width?: number, height?: number): string | null {
  if (width === undefined || height === undefined) return null;
  if (x < 0 || y < 0 || x >= width || y >= height) return `(${x}, ${y}) 不在截图 ${width}×${height} 内`;
  return null;
}

function parseKeySpec(raw: string): { keys: string[] } | { reason: string } {
  const spec = raw.trim();
  if (spec === '') return { reason: 'press 需要按键名' };
  if (spec.length > MAX_KEY_SPEC_CHARS) return { reason: '按键组合太长' };
  const parts = spec
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
  if (parts.length === 0) return { reason: 'press 需要按键名' };
  const ok = /^[a-z0-9=+\-_.,;'`[\]\\/]+$/;
  for (const part of parts) {
    if (!ok.test(part)) return { reason: `不认识的按键：${part}` };
  }
  const keys = parts.map((part) => {
    if (part === 'control') return 'ctrl';
    if (part === 'option' || part === 'opt') return 'alt';
    if (part === 'command' || part === 'meta' || part === 'super') return 'cmd';
    if (part === 'esc') return 'escape';
    if (part === 'ret') return 'return';
    if (part === 'backspace' || part === 'bs') return 'delete';
    if (part === 'del') return 'forwarddelete';
    if (part === 'spacebar') return 'space';
    if (part === 'arrowup') return 'up';
    if (part === 'arrowdown') return 'down';
    if (part === 'arrowleft') return 'left';
    if (part === 'arrowright') return 'right';
    return part;
  });
  return { keys };
}

function textArg(rest: string, verb: string, max: number): { text: string } | { reason: string } | null {
  let t = rest.trim();
  if (t === '') return { text: '' };
  // `say: "..."` / `say: ...` 的冒号写法
  if (t.startsWith(':')) t = t.slice(1).trim();
  if (t.startsWith('"') || t.startsWith("'")) {
    const toks = tokenize(t);
    if (toks === null || toks.length === 0) return { reason: `${verb} 的引号没有闭合` };
    // 引号后面还有词时，把它们也当文本（模型偶尔多写）
    const first = toks[0]!;
    const text = unquote(first.raw) + t.slice(first.raw.length).trimEnd();
    const s = text.trim();
    if (s.length > max) return { reason: `${verb} 文本超过 ${max} 字` };
    if (!isPrintableText(s)) return { reason: `${verb} 文本含有不可打印字符` };
    return { text: s };
  }
  // 不带引号：整段都算文本
  if (t.length > max) return { reason: `${verb} 文本超过 ${max} 字` };
  return { text: t };
}

function parseElementId(tok: Token): number | null {
  const m = /^#(\d{1,6})$/.exec(tok.raw);
  if (m === null) return null;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_ELEMENT_ID) return null;
  return n;
}

function result(verb: string, args: CommandArgs, raw: string, source: string, draw?: DrawSpec): ParseOutcome {
  return { ok: true, command: { verb, args, raw, source, ...(draw !== undefined ? { draw } : {}) } };
}

function reject(reason: string, notCommand = false): ParseOutcome {
  return notCommand ? { ok: false, reason, notCommand: true } : { ok: false, reason };
}

/** 规范后的动词 + 剩余参数（给 runner 的 @ 引用替换用）。 */
export function lineVerb(line: string): { verb: string; rest: string; cleaned: string } | null {
  const cleaned = cleanLine(line);
  if (cleaned === '') return null;
  const m = /^([A-Za-z_][A-Za-z0-9_-]*)\b([\s\S]*)$/.exec(cleaned);
  if (m === null) return null;
  let verb = m[1]!.toLowerCase();
  let rest = m[2]!.trim();
  if (verb === 'ink') {
    const sub = /^([A-Za-z_][A-Za-z0-9_-]*)\b([\s\S]*)$/.exec(rest);
    if (sub === null) return { verb: 'ink', rest, cleaned };
    verb = sub[1]!.toLowerCase();
    rest = sub[2]!.trim();
  }
  return { verb: VERB_ALIASES[verb] ?? verb, rest, cleaned };
}

/** 解析一行命令。width/height 是截图尺寸（用于坐标范围校验；不知道时传 undefined）。 */
export function parseLine(line: string, width?: number, height?: number): ParseOutcome {
  const source = line;
  const cleaned = cleanLine(line);
  if (cleaned === '') return reject('空行', true);
  const m = /^([A-Za-z_][A-Za-z0-9_-]*)\b([\s\S]*)$/.exec(cleaned);
  if (m === null) return reject('not a command', true);
  const rawVerb = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  const alias = DRAW_ALIASES[rawVerb] ?? VERB_ALIASES[rawVerb] ?? rawVerb;

  // ink 前缀：ink circle ... → 按 draw 解析
  if (alias === '__ink__' || ALL_DRAW_VERBS.has(alias)) {
    const drawLine = alias === '__ink__' ? rest : `${rawVerb}${rest === '' ? '' : ` ${rest}`}`;
    const normalizedVerb = DRAW_ALIASES[rawVerb] ?? rawVerb;
    const parsed = parseDrawLine(
      alias === '__ink__' ? drawLine : `${normalizedVerb}${rest === '' ? '' : ` ${rest}`}`,
      { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) },
    );
    if (parsed === null) return reject('not a command', true);
    if (!parsed.ok) return reject(parsed.reason);
    return result(parsed.spec.verb, {}, cleaned, source, parsed.spec);
  }

  const verb = DRAW_ALIASES[alias] ?? alias;

  // 元素行：#N 开头的目标（focus #N / press #N / click #N / type #N "text" / point #N "label"）
  if (['focus', 'press', 'click', 'type', 'point'].includes(verb)) {
    const first = tokenize(rest);
    if (first !== null && first.length > 0 && first[0]!.raw.startsWith('#')) {
      const n = parseElementId(first[0]!);
      if (n === null) return reject(`元素编号不合法：${first[0]!.raw}`);
      if (verb === 'type') {
        const text = textArg(rest.slice(first[0]!.raw.length), 'type', MAX_TYPE_CHARS);
        if (text === null || 'reason' in text) return reject(text === null ? 'type 的文本不合法' : text.reason);
        return result('type', { n, text: text.text }, cleaned, source);
      }
      if (verb === 'point') {
        const label = textArg(rest.slice(first[0]!.raw.length), 'point', MAX_LABEL_CHARS);
        if (label === null || 'reason' in label) return reject(label === null ? 'point 的标签不合法' : label.reason);
        return result('point', { n, ...(label.text !== '' ? { label: label.text } : {}) }, cleaned, source);
      }
      if (verb === 'focus') {
        if (rest.slice(first[0]!.raw.length).trim() !== '') return reject('focus 只需要 #N');
        return result('focus', { n }, cleaned, source);
      }
      if (verb === 'press') {
        if (rest.slice(first[0]!.raw.length).trim() !== '') return reject('press #N 后面不能再有参数');
        return result('press', { n }, cleaned, source);
      }
      if (verb === 'click') {
        if (rest.slice(first[0]!.raw.length).trim() !== '') return reject('click #N 后面不能再有参数');
        return result('click', { n }, cleaned, source);
      }
    }
  }

  switch (verb) {
    case 'move':
    case 'double': {
      const toks = tokenize(rest);
      if (toks === null) return reject(`${verb} 的引号没有闭合`);
      if (toks.length < 2) return reject(`${verb} 需要 X Y`);
      const x = num(toks[0]!);
      const y = num(toks[1]!);
      if (x === null || y === null) return reject(`${verb} 需要数字坐标 X Y`);
      const oob = boundsError(x, y, width, height);
      if (oob !== null) return reject(oob);
      return result(verb, { x, y }, cleaned, source);
    }
    case 'click': {
      const toks = tokenize(rest);
      if (toks === null) return reject('click 的引号没有闭合');
      if (toks.length < 2) return reject('click 需要 X Y');
      const x = num(toks[0]!);
      const y = num(toks[1]!);
      if (x === null || y === null) return reject('click 需要数字坐标 X Y');
      const oob = boundsError(x, y, width, height);
      if (oob !== null) return reject(oob);
      const args: CommandArgs = { x, y, button: 'left', count: 1 };
      for (const tok of toks.slice(2)) {
        const raw = tok.raw.toLowerCase();
        if (raw === 'left' || raw === 'right' || raw === 'middle') args.button = raw;
        else if (/^x\d+$/.test(raw)) args.count = Math.max(1, Math.min(3, Number(raw.slice(1))));
        else if (raw === 'double' || raw === '2x') args.count = 2;
        else return reject(`click 不认识的参数：${tok.raw}`);
      }
      return result('click', args, cleaned, source);
    }
    case 'drag': {
      const toks = tokenize(rest);
      if (toks === null) return reject('drag 的引号没有闭合');
      if (toks.length < 4) return reject('drag 需要 X1 Y1 X2 Y2');
      const [x1, y1, x2, y2] = [num(toks[0]!), num(toks[1]!), num(toks[2]!), num(toks[3]!)];
      if (x1 === null || y1 === null || x2 === null || y2 === null) return reject('drag 需要四个数字坐标');
      const oob = boundsError(x2, y2, width, height) ?? boundsError(x1, y1, width, height);
      if (oob !== null) return reject(oob);
      return result('drag', { x1, y1, x2, y2 }, cleaned, source);
    }
    case 'scroll': {
      const toks = tokenize(rest);
      if (toks === null) return reject('scroll 的引号没有闭合');
      if (toks.length < 4) return reject('scroll 需要 X Y DX DY');
      const [x, y, dx, dy] = [num(toks[0]!), num(toks[1]!), num(toks[2]!), num(toks[3]!)];
      if (x === null || y === null || dx === null || dy === null) return reject('scroll 需要四个数字');
      const oob = boundsError(x, y, width, height);
      if (oob !== null) return reject(oob);
      return result('scroll', { x, y, dx, dy }, cleaned, source);
    }
    case 'inspect': {
      const toks = tokenize(rest);
      if (toks === null) return reject('inspect 的引号没有闭合');
      if (toks.length < 4) return reject('inspect 需要 X Y W H');
      const [x, y, w, h] = [num(toks[0]!), num(toks[1]!), num(toks[2]!), num(toks[3]!)];
      if (x === null || y === null || w === null || h === null) return reject('inspect 需要四个数字');
      if (w <= 0 || h <= 0) return reject('inspect 的宽高必须为正');
      const oob = boundsError(x, y, width, height);
      if (oob !== null) return reject(oob);
      return result('inspect', { x, y, w, h }, cleaned, source);
    }
    case 'type': {
      const text = textArg(rest, 'type', MAX_TYPE_CHARS);
      if (text === null) return reject('type 需要文字');
      if ('reason' in text) return reject(text.reason);
      if (text.text === '') return reject('type 需要非空文字');
      return result('type', { text: text.text }, cleaned, source);
    }
    case 'say':
    case 'done':
    case 'note': {
      const max = verb === 'say' ? MAX_SAY_CHARS : verb === 'done' ? MAX_DONE_CHARS : MAX_NOTE_CHARS;
      const text = textArg(rest, verb, max);
      if (text === null) return reject(`${verb} 的引号没有闭合`);
      if ('reason' in text) return reject(text.reason);
      if (verb !== 'done' && text.text === '') return reject(`${verb} 需要文字`);
      return result(verb, { text: text.text }, cleaned, source);
    }
    case 'open': {
      const text = textArg(rest, 'open', MAX_OPEN_CHARS);
      if (text === null) return reject('open 的引号没有闭合');
      if ('reason' in text) return reject(text.reason);
      if (text.text === '') return reject('open 需要应用名或链接');
      return result('open', { text: text.text }, cleaned, source);
    }
    case 'press': {
      let toks = tokenize(rest);
      if (toks === null) return reject('press 的引号没有闭合');
      if (toks.length === 0) return reject('press 需要按键名');
      // press "cmd+a" 也接受
      const spec = toks[0]!.quoted ? unquote(toks[0]!.raw) : toks.map((t) => t.raw).join('');
      const parsed = parseKeySpec(spec);
      if ('reason' in parsed) return reject(parsed.reason);
      return result('press', { keys: parsed.keys }, cleaned, source);
    }
    case 'hold':
    case 'release': {
      const toks = tokenize(rest);
      if (toks === null || toks.length === 0) return reject(`${verb} 需要按键或 mouse`);
      const key = unquote(toks[0]!.raw).toLowerCase();
      if (key === 'mouse' || key === 'left' || key === 'right' || key === 'middle') return result(verb, { key: key === 'mouse' ? 'mouse' : 'mouse' }, cleaned, source);
      if (verb === 'release' && key === 'all') return result(verb, { key: 'all' }, cleaned, source);
      const parsed = parseKeySpec(key);
      if ('reason' in parsed) return reject(parsed.reason);
      return result(verb, { key: parsed.keys.join('+'), keys: parsed.keys }, cleaned, source);
    }
    case 'wait': {
      const toks = tokenize(rest);
      if (toks === null || toks.length === 0) return reject('wait 需要毫秒数');
      let ms = num(toks[0]!);
      if (ms === null) return reject('wait 需要数字毫秒');
      if (ms <= 30) ms = ms * 1000; // 模型偶尔写 wait 1 表示 1 秒
      ms = Math.max(0, Math.min(MAX_WAIT_MS, ms));
      return result('wait', { ms }, cleaned, source);
    }
    case 'point': {
      const toks = tokenize(rest);
      if (toks === null) return reject('point 的引号没有闭合');
      if (toks.length < 2) return reject('point 需要 X Y [标签]');
      const x = num(toks[0]!);
      const y = num(toks[1]!);
      if (x === null || y === null) return reject('point 需要数字坐标 X Y');
      const oob = boundsError(x, y, width, height);
      if (oob !== null) return reject(oob);
      const labelTok = toks[2];
      let label: string | undefined;
      if (labelTok !== undefined) {
        label = unquote(labelTok.quoted ? labelTok.raw : toks.slice(2).map((t) => t.raw).join(' '));
        if (label.length > MAX_LABEL_CHARS) return reject(`point 标签超过 ${MAX_LABEL_CHARS} 字`);
        if (!isPrintableText(label)) return reject('point 标签含有不可打印字符');
      }
      return result('point', { x, y, ...(label !== undefined ? { label } : {}) }, cleaned, source);
    }
    default:
      return reject('not a command', true);
  }
}

export function isPrintableText(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 && ch !== '\n' && ch !== '\t' && ch !== '\r') return false;
    if (code === 0x7f) return false;
  }
  return true;
}
