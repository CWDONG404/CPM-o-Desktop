/**
 * 应用名匹配（移植自 freefall `live/app_names.py` / `contacts.valid_app_name`）：
 * 只做名字规范化与合法性校验，不启动任何应用。
 */
import { isPrintable } from './draw';

/** 口语名里 bundle 名字给不出的别称（不带版本号、不做子串兜底）。 */
const ALIASES: Record<string, string> = {
  谷歌浏览器: 'Google Chrome',
  google浏览器: 'Google Chrome',
  谷歌chrome: 'Google Chrome',
  微软edge: 'Microsoft Edge',
  火狐浏览器: 'Firefox',
  飞书: '飞书',
  wechat: 'WeChat',
  微信: 'WeChat',
};

const BROWSER_WORDS = ['chrome', 'chromium', 'safari', 'firefox', 'edge', 'microsoft edge', 'google chrome', 'arc', 'brave', 'opera', 'vivaldi'];

function isBrowserName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return BROWSER_WORDS.includes(n) || BROWSER_WORDS.some((word) => n === `${word} browser` || n === `${word}浏览器`);
}

/** 写进 `open "..."` 的应用名是否合法：1–128 可打印字符、含字母数字、不含路径/引号/分隔符等。 */
export function validAppName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > 128) return false;
  if (!isPrintable(name)) return false;
  if (!/[A-Za-z0-9À-￿]/.test(name)) return false;
  if (/[/\\:"@;|<>`]/.test(name)) return false;
  const lower = name.trim().toLowerCase();
  if (lower === 'app name' || lower === '应用名' || lower === '应用名称') return false;
  return true;
}

/** 规范化应用名：NFKC + 合并空白 + 别称 + 「浏览器」后缀收口。 */
export function normalizeAppName(name: string): string {
  const normalized = name.normalize('NFKC').split(/\s+/).filter(Boolean).join(' ');
  const compact = normalized.toLowerCase().replace(/\s+/g, '');
  if (ALIASES[compact] !== undefined) return ALIASES[compact]!;
  const stem = normalized.replace(/浏览器$/, '').trim();
  if (stem !== normalized && isBrowserName(stem)) return stem;
  return normalized;
}

/** 比较两个应用名用的键：规范化、去 .app、小写；飞书各叫法归一。 */
export function appKey(name: string): string {
  const key = normalizeAppName(name)
    .toLowerCase()
    .replace(/\.app$/, '')
    .trim();
  return ['飞书', 'feishu', 'lark', 'lark suite', 'larksuite'].includes(key) ? 'feishu' : key;
}

export function sameAppIdentity(first: string, second: string): boolean {
  return appKey(first) === appKey(second);
}
