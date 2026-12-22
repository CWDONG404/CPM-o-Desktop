/**
 * 文本 token 估算与相对时间格式（计量、事件选择、渲染共用的纯函数）。
 * token 公式：中文字数 ÷ estimatorZhCharsPerToken + 其余字符 ÷ 4，向上取整（宁可高估：写满是无声失忆）。
 */
import { ASCII_CHARS_PER_TOKEN } from './constants';

const CJK_RE = /[㐀-鿿豈-﫿　-〿＀-￯]/u;

/** 统计中文（含全角标点）字符数与其余字符数。 */
export function countChars(text: string): { zh: number; other: number } {
  let zh = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) zh += 1;
    else if (!/\s/.test(ch)) other += 1;
  }
  return { zh, other };
}

export function estimateTextTokens(text: string, zhCharsPerToken: number): number {
  if (text === '') return 0;
  const { zh, other } = countChars(text);
  return Math.ceil(zh / zhCharsPerToken + other / ASCII_CHARS_PER_TOKEN);
}

/** 相对秒 → `MM:SS`；≥ 60 分钟 → `H:MM:SS`。负数按 0。 */
export function formatRelative(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** `MM:SS` / `H:MM:SS` → 秒；解析不了返回 undefined。 */
export function parseRelative(text: string): number | undefined {
  const parts = text.trim().split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d{1,2}$/.test(p))) return undefined;
  const nums = parts.map((p) => Number(p));
  return parts.length === 3 ? nums[0]! * 3600 + nums[1]! * 60 + nums[2]! : nums[0]! * 60 + nums[1]!;
}

/** 按字数截断，超出以「…」结尾（总长不超过 max）。 */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (flat.length <= max) return flat;
  return max === 1 ? '…' : `${flat.slice(0, max - 1)}…`;
}
