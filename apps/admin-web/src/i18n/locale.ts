/**
 * 界面语言（i18n）核心：支持的语言、系统语言探测、用户偏好（跟随系统 / 指定语言）与持久化。
 *
 * - 支持 zh-CN / en / fr / ru / ja / ko；偏好 'auto' = 跟随系统（navigator.languages，桌面客户端里即 macOS 系统语言），
 *   探测不到受支持的语言时回落英文；
 * - 偏好存 localStorage 键 `cpm-admin.locale`（值 'auto' 或语言码，可被演示台 / 脚本在首帧前预置）；URL `?lang=<码>` 同样写入；
 * - 文案对象按语言整包提供（messages/<locale>），以 zh-CN 的结构为类型基准，缺项在运行时回落 en → zh-CN；
 * - 配置字段标签 / 说明是服务端注册表给的中文，前端用 config/<locale> 覆盖层按 namespace.key 替换（见 config/index.ts）。
 */
import { create } from 'zustand';

export const LOCALES = ['zh-CN', 'en', 'fr', 'ru', 'ja', 'ko'] as const;
export type Locale = (typeof LOCALES)[number];
/** 用户偏好：跟随系统或指定语言。 */
export type LocalePreference = 'auto' | Locale;

export const LOCALE_STORAGE_KEY = 'cpm-admin.locale';
export const LOCALE_QUERY = 'lang';
/** 系统语言不在支持列表时的回落。 */
export const FALLBACK_LOCALE: Locale = 'en';
/** 文案结构与配置覆盖层的基准语言（服务端原文语言）。 */
export const SOURCE_LOCALE: Locale = 'zh-CN';

export interface LocaleMeta {
  /** 该语言自己的写法（切换器里展示）。 */
  native: string;
  /** 英文名（无障碍 / 日志）。 */
  english: string;
  /** HTML lang 属性。 */
  htmlLang: string;
  /** Intl / toLocaleString 用的 BCP 47 标签。 */
  intl: string;
}

export const LOCALE_META: Record<Locale, LocaleMeta> = {
  'zh-CN': { native: '简体中文', english: 'Chinese (Simplified)', htmlLang: 'zh-CN', intl: 'zh-CN' },
  en: { native: 'English', english: 'English', htmlLang: 'en', intl: 'en-US' },
  fr: { native: 'Français', english: 'French', htmlLang: 'fr', intl: 'fr-FR' },
  ru: { native: 'Русский', english: 'Russian', htmlLang: 'ru', intl: 'ru-RU' },
  ja: { native: '日本語', english: 'Japanese', htmlLang: 'ja', intl: 'ja-JP' },
  ko: { native: '한국어', english: 'Korean', htmlLang: 'ko', intl: 'ko-KR' },
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'auto' || isLocale(value);
}

/** 单个 BCP 47 标签 → 支持的语言（zh-* 一律简体中文；子标签忽略）；不认识回 undefined。 */
export function matchLocale(tag: string): Locale | undefined {
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  switch (primary) {
    case 'zh':
      return 'zh-CN';
    case 'en':
      return 'en';
    case 'fr':
      return 'fr';
    case 'ru':
      return 'ru';
    case 'ja':
      return 'ja';
    case 'ko':
      return 'ko';
    default:
      return undefined;
  }
}

/** 系统 / 浏览器语言列表（按优先级）→ 第一个受支持的语言；都不支持回落英文。 */
export function detectLocale(languages: readonly string[]): Locale {
  for (const tag of languages) {
    const hit = matchLocale(tag);
    if (hit !== undefined) return hit;
  }
  return FALLBACK_LOCALE;
}

function systemLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  const list = navigator.languages !== undefined && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
  return list.filter((tag): tag is string => typeof tag === 'string' && tag !== '');
}

/** 偏好 → 实际生效的语言。 */
export function resolveLocale(preference: LocalePreference, languages: readonly string[] = systemLanguages()): Locale {
  return preference === 'auto' ? detectLocale(languages) : preference;
}

export function readLocalePreference(): LocalePreference {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

function writeLocalePreference(preference: LocalePreference): void {
  try {
    if (preference === 'auto') window.localStorage.removeItem(LOCALE_STORAGE_KEY);
    else window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    // 写不进 localStorage（隐私模式）：本次会话内 store 仍生效
  }
}

interface LocaleState {
  preference: LocalePreference;
  /** 实际生效的语言（preference 为 auto 时按系统语言解析）。 */
  locale: Locale;
  setPreference(preference: LocalePreference): void;
}

export const useLocaleStore = create<LocaleState>()((set) => {
  const preference = readLocalePreference();
  return {
    preference,
    locale: resolveLocale(preference),
    setPreference: (next) => {
      writeLocalePreference(next);
      set({ preference: next, locale: resolveLocale(next) });
    },
  };
});

/** 当前生效语言（组件里用）。 */
export function useLocale(): Locale {
  return useLocaleStore((state) => state.locale);
}

/** URL 预置：`?lang=<语言码|auto>` → 写入偏好（演示台 / 截图脚本用）。返回是否处理了。 */
export function applyLocaleUrlPreset(search: string = window.location.search): boolean {
  const raw = new URLSearchParams(search).get(LOCALE_QUERY);
  if (raw === null) return false;
  const normalized = raw === 'auto' ? 'auto' : matchLocale(raw);
  if (normalized === undefined) return false;
  useLocaleStore.getState().setPreference(normalized);
  return true;
}

/** Intl 标签（toLocaleString / Intl.DateTimeFormat 用）。 */
export function intlTag(locale: Locale): string {
  return LOCALE_META[locale].intl;
}
