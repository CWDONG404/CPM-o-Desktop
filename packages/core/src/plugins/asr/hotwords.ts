/**
 * 专有名词纠错（asr.hotwordCorrections）：把语音转写 / 前台转交原话里明确的误听改成正确写法（「cloud code」→「Claude Code」）。
 *
 * 匹配规则（非正则条目）：
 * - 不区分大小写；
 * - 空白可有可无：from 里有空白的地方、英文驼峰与字母 / 数字交界处、中文字之间与中英交界处都允许 0 到多个空白
 *   （「cloud code」认得「CloudCode」「Cloud  Code」，「CloudX」认得「cloud X」，「克劳德扣的」认得「克劳德 扣的」）；
 * - 英文边界：from 以字母 / 数字开头（结尾）时，前（后）一个字符不能是英文字母或数字——「cloud codes」「barcode x」不误伤；
 * - 一遍从左到右扫，同一位置长的条目优先，替换出来的文字不再参与匹配（不会连环替换）；匹配到的原文已经等于 to 的不算替换。
 * 正则条目（regex: true）：from 当 JS 正则源（不区分大小写、unicode），to 里可用 $1 / $<name> / $&；编译不过的条目跳过。
 * 默认表只收明确的多词组合或专有误听（单一来源 @cpmo/protocol 的 AGENT_PROFILE_ALIASES.hotwords），不收单独的 cloud / code。
 */
import { AGENT_PROFILE_ALIASES } from '@cpmo/protocol';

export interface HotwordCorrection {
  from: string;
  to: string;
  regex?: boolean;
}

export interface HotwordHit {
  /** 命中的条目（from 原样）。 */
  from: string;
  to: string;
  /** 原文里被替换的那一段。 */
  matched: string;
  regex: boolean;
}

export interface HotwordResult {
  text: string;
  hits: HotwordHit[];
}

/** 表的条目数上限（设置页 / 配置文件）。 */
export const HOTWORD_MAX_ENTRIES = 200;

/** 默认表：子智能体档位的专有误听（cloud code / CloudX / 扣得克斯 / open code / 格罗克 …）。 */
export const DEFAULT_HOTWORD_CORRECTIONS: HotwordCorrection[] = AGENT_PROFILE_ALIASES.flatMap((entry) => entry.hotwords.map((from) => ({ from, to: entry.label })));

const ASCII_ALNUM = /[A-Za-z0-9]/;
/** 中日韩文字（含扩展区常用块）与全角标点之外的「宽字符」：它们之间允许插空白。 */
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/u;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 两个相邻字符之间可以插空白（中文之间 / 中英交界 / 英文驼峰 / 字母数字交界）。 */
function softBoundary(prev: string, next: string): boolean {
  if (CJK.test(prev) || CJK.test(next)) return true;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(next)) return true;
  if ((/[A-Za-z]/.test(prev) && /[0-9]/.test(next)) || (/[0-9]/.test(prev) && /[A-Za-z]/.test(next))) return true;
  return false;
}

/** 非正则条目 → 正则源（空串 / 全是空白返回 undefined）。 */
export function literalPattern(from: string): string | undefined {
  const chars = Array.from(from.trim());
  if (chars.length === 0) return undefined;
  let source = '';
  let pendingSpace = false;
  let prev: string | undefined;
  for (const char of chars) {
    if (/\s/u.test(char)) {
      pendingSpace = true;
      continue;
    }
    if (prev !== undefined) source += pendingSpace || softBoundary(prev, char) ? '\\s*' : '';
    source += escapeRegex(char);
    pendingSpace = false;
    prev = char;
  }
  const first = chars.find((char) => !/\s/u.test(char)) ?? '';
  const last = [...chars].reverse().find((char) => !/\s/u.test(char)) ?? '';
  return `${ASCII_ALNUM.test(first) ? '(?<![A-Za-z0-9])' : ''}${source}${ASCII_ALNUM.test(last) ? '(?![A-Za-z0-9])' : ''}`;
}

/** 正则条目编译检查（undefined = 可用）。 */
export function hotwordRegexError(source: string): string | undefined {
  try {
    const probe = new RegExp(source, 'iuy');
    probe.lastIndex = 0;
    if (probe.test('')) return '正则能匹配空串（会在每个位置命中）';
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

interface CompiledRule {
  entry: HotwordCorrection;
  pattern: RegExp;
  /** 排序用：同一位置长的优先。 */
  weight: number;
}

/** 正则条目的替换串展开：$1 / $<name> / $& / $$。 */
function expand(to: string, match: RegExpExecArray): string {
  return to.replace(/\$(\$|&|\d{1,2}|<[^>]+>)/g, (whole, token: string) => {
    if (token === '$') return '$';
    if (token === '&') return match[0];
    if (token.startsWith('<')) return match.groups?.[token.slice(1, -1)] ?? '';
    const index = Number(token);
    return index < match.length ? (match[index] ?? '') : whole;
  });
}

export class HotwordTable {
  private readonly rules: CompiledRule[] = [];

  constructor(entries: readonly HotwordCorrection[]) {
    const seen = new Set<string>();
    for (const entry of entries.slice(0, HOTWORD_MAX_ENTRIES)) {
      // 配置文件写坏的条目（缺 from / to、不是字符串）跳过，不连累整张表
      if (typeof entry !== 'object' || entry === null || typeof entry.from !== 'string' || typeof entry.to !== 'string') continue;
      const source = entry.regex === true ? (hotwordRegexError(entry.from) === undefined ? entry.from : undefined) : literalPattern(entry.from);
      if (source === undefined) continue;
      // 不区分大小写：「cloud code」与「CloudCode」编出来只差大小写，算同一条（先写的生效）
      const key = `${entry.regex === true ? 're' : 'lit'}:${source.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.rules.push({ entry, pattern: new RegExp(source, 'iuy'), weight: entry.regex === true ? 0 : Array.from(entry.from.replace(/\s+/g, '')).length });
    }
    // 字面条目长的在前；正则条目垫在字面条目之后、保持原顺序（sort 是稳定的）
    const isRegex = (rule: CompiledRule): number => (rule.entry.regex === true ? 1 : 0);
    this.rules.sort((a, b) => isRegex(a) - isRegex(b) || (isRegex(a) === 1 ? 0 : b.weight - a.weight));
  }

  get size(): number {
    return this.rules.length;
  }

  apply(text: string): HotwordResult {
    if (this.rules.length === 0 || text === '') return { text, hits: [] };
    let out = '';
    const hits: HotwordHit[] = [];
    let index = 0;
    while (index < text.length) {
      let matched = false;
      for (const rule of this.rules) {
        rule.pattern.lastIndex = index;
        const match = rule.pattern.exec(text);
        if (match === null || match[0] === '') continue;
        const replacement = rule.entry.regex === true ? expand(rule.entry.to, match) : rule.entry.to;
        out += replacement;
        if (replacement !== match[0]) hits.push({ from: rule.entry.from, to: replacement, matched: match[0], regex: rule.entry.regex === true });
        index += match[0].length;
        matched = true;
        break;
      }
      if (!matched) {
        const codePoint = text.codePointAt(index) ?? 0;
        const width = codePoint > 0xffff ? 2 : 1;
        out += text.slice(index, index + width);
        index += width;
      }
    }
    return { text: out, hits };
  }
}

/** 按表内容缓存编译结果（设置页改了就换新表）。 */
let cached: { key: string; table: HotwordTable } | undefined;

export function hotwordTable(entries: readonly HotwordCorrection[] | undefined): HotwordTable {
  const list = Array.isArray(entries) ? entries : DEFAULT_HOTWORD_CORRECTIONS;
  const key = JSON.stringify(list);
  if (cached?.key !== key) cached = { key, table: new HotwordTable(list) };
  return cached.table;
}

/** 一句话纠错（entries 缺省用默认表）。 */
export function correctHotwords(text: string, entries?: readonly HotwordCorrection[]): HotwordResult {
  return hotwordTable(entries).apply(text);
}

/** 命中的一句话说明：「cloud code」→「Claude Code」、「CloudX」→「Codex」。 */
export function describeHotwordHits(hits: readonly HotwordHit[]): string {
  return [...new Map(hits.map((hit) => [`${hit.matched}\u0000${hit.to}`, `「${hit.matched}」→「${hit.to}」`])).values()].join('、');
}
