/**
 * 宽容的 JSON 解析（粘贴 MCP 配置用；纯函数，单测直测）：
 * 在标准 JSON 之上容忍 `//` 与 `/* *\/` 注释、对象 / 数组尾逗号、单引号字串、未加引号的键名（JS 对象字面量写法），
 * 出错时给出原文里的行列（1 起算）和错误种类，界面据此提示「第 N 行第 M 列」。
 */

export type LooseJsonErrorCode =
  | 'unexpectedChar'
  | 'unexpectedEnd'
  | 'unterminatedString'
  | 'unterminatedComment'
  | 'badEscape'
  | 'badNumber'
  | 'trailingContent';

export interface LooseJsonError {
  code: LooseJsonErrorCode;
  /** 0 起算的字符偏移。 */
  offset: number;
  /** 1 起算。 */
  line: number;
  /** 1 起算。 */
  column: number;
  /** 出错位置的那个字符（到结尾时缺省）。 */
  found?: string;
}

export type LooseJsonResult = { ok: true; value: unknown } | { ok: false; error: LooseJsonError };

class LooseJsonFailure extends Error {
  constructor(
    readonly code: LooseJsonErrorCode,
    readonly offset: number,
  ) {
    super(code);
  }
}

/** 偏移 → 行列（1 起算）。 */
export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

const ESCAPES: Record<string, string> = { '"': '"', "'": "'", '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\uFEFF', '\u00A0']);
const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$-]/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;

export function parseLooseJson(text: string): LooseJsonResult {
  let index = 0;
  const fail = (code: LooseJsonErrorCode, at = index): never => {
    throw new LooseJsonFailure(at >= text.length && code === 'unexpectedChar' ? 'unexpectedEnd' : code, at);
  };

  const skip = (): void => {
    for (;;) {
      const char = text[index];
      if (char !== undefined && WHITESPACE.has(char)) index += 1;
      else if (char === '/' && text[index + 1] === '/') {
        while (index < text.length && text[index] !== '\n') index += 1;
      } else if (char === '/' && text[index + 1] === '*') {
        const end = text.indexOf('*/', index + 2);
        if (end === -1) fail('unterminatedComment');
        index = end + 2;
      } else return;
    }
  };

  const readString = (): string => {
    const quote = text[index];
    const start = index;
    index += 1;
    let out = '';
    for (;;) {
      const char = text[index];
      if (char === undefined || char === '\n') fail('unterminatedString', start);
      if (char === quote) {
        index += 1;
        return out;
      }
      if (char === '\\') {
        const next = text[index + 1];
        if (next === 'u') {
          const hex = text.slice(index + 2, index + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('badEscape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 6;
        } else if (next !== undefined && ESCAPES[next] !== undefined) {
          out += ESCAPES[next];
          index += 2;
        } else fail('badEscape');
      } else {
        out += char;
        index += 1;
      }
    }
  };

  const readIdentifier = (): string => {
    const start = index;
    if (!IDENT_START.test(text[index] ?? '')) fail('unexpectedChar');
    while (index < text.length && IDENT_PART.test(text[index] as string)) index += 1;
    return text.slice(start, index);
  };

  const readKey = (): string => (text[index] === '"' || text[index] === "'" ? readString() : readIdentifier());

  const readValue = (): unknown => {
    skip();
    const char = text[index];
    if (char === undefined) return fail('unexpectedEnd');
    if (char === '{') return readObject();
    if (char === '[') return readArray();
    if (char === '"' || char === "'") return readString();
    if (char === '-' || (char >= '0' && char <= '9')) {
      const match = NUMBER.exec(text.slice(index));
      if (match === null) return fail('badNumber');
      index += match[0].length;
      return Number(match[0]);
    }
    if (IDENT_START.test(char)) {
      const start = index;
      const word = readIdentifier();
      if (word === 'true') return true;
      if (word === 'false') return false;
      if (word === 'null') return null;
      return fail('unexpectedChar', start);
    }
    return fail('unexpectedChar');
  };

  const readObject = (): Record<string, unknown> => {
    index += 1;
    const out: Record<string, unknown> = {};
    for (;;) {
      skip();
      if (text[index] === '}') {
        index += 1;
        return out;
      }
      const key = readKey();
      skip();
      if (text[index] !== ':') fail('unexpectedChar');
      index += 1;
      // defineProperty：键名为 __proto__ 时也只是普通属性（与 JSON.parse 一致，不改原型）
      Object.defineProperty(out, key, { value: readValue(), enumerable: true, writable: true, configurable: true });
      skip();
      if (text[index] === ',') index += 1;
      else if (text[index] !== '}') fail('unexpectedChar');
    }
  };

  const readArray = (): unknown[] => {
    index += 1;
    const out: unknown[] = [];
    for (;;) {
      skip();
      if (text[index] === ']') {
        index += 1;
        return out;
      }
      out.push(readValue());
      skip();
      if (text[index] === ',') index += 1;
      else if (text[index] !== ']') fail('unexpectedChar');
    }
  };

  try {
    const value = readValue();
    skip();
    if (index < text.length) fail('trailingContent');
    return { ok: true, value };
  } catch (error) {
    if (!(error instanceof LooseJsonFailure)) throw error;
    const { line, column } = lineColumnAt(text, error.offset);
    const found = text[error.offset];
    return { ok: false, error: { code: error.code, offset: error.offset, line, column, ...(found !== undefined ? { found } : {}) } };
  }
}
