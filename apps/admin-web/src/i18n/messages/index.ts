/**
 * 文案包入口：按当前语言取整包，缺项深度回落 en → zh-CN（类型上要求同构，运行时再兜一层保险）。
 */
import { useMemo } from 'react';
import { SOURCE_LOCALE, useLocale, type Locale } from '../locale';
import { en } from './en';
import { fr } from './fr';
import { ja } from './ja';
import { ko } from './ko';
import { ru } from './ru';
import { zhCN, type Messages } from './zh-CN';

export type { Messages } from './zh-CN';

const PACKS: Record<Locale, Messages> = { 'zh-CN': zhCN, en, fr, ru, ja, ko };

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深度合并：primary 缺的键用 fallback 补（对象递归，叶子按 primary 优先）。 */
export function withFallback<T extends Dict>(primary: Dict, fallback: T): T {
  const out: Dict = { ...fallback };
  for (const [key, value] of Object.entries(primary)) {
    const base = fallback[key];
    out[key] = isDict(value) && isDict(base) ? withFallback(value, base) : value;
  }
  return out as T;
}

const RESOLVED = new Map<Locale, Messages>();

/** 某语言的完整文案（缺项回落 en，再回落 zh-CN）。 */
export function getMessages(locale: Locale): Messages {
  const cached = RESOLVED.get(locale);
  if (cached !== undefined) return cached;
  const base = withFallback(en as unknown as Dict, zhCN as unknown as Dict) as Messages;
  const resolved = locale === SOURCE_LOCALE ? zhCN : locale === 'en' ? base : (withFallback(PACKS[locale] as unknown as Dict, base as unknown as Dict) as Messages);
  RESOLVED.set(locale, resolved);
  return resolved;
}

/** 当前语言的文案（组件里用：`const m = useMessages(); m.shell.newSession`）。 */
export function useMessages(): Messages {
  const locale = useLocale();
  return useMemo(() => getMessages(locale), [locale]);
}

/** 递归列出叶子键路径（同构校验用）。 */
export function leafPaths(value: unknown, prefix = ''): string[] {
  if (!isDict(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix === '' ? key : `${prefix}.${key}`));
}
