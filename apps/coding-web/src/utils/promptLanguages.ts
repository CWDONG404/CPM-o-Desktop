/**
 * 前台提示词语种（前端侧纯函数；设置 › 系统提示词、开始页「语种」选项、session.start 共用）。
 *
 * 规则与 @cpmo/protocol prompt-language.ts 完全一致（类型从 protocol 来；值与函数在此镜像——admin-web 约定不对 @cpmo/protocol 做运行时依赖，
 * 同 store/interactionSession 的 INTERACTION_WS_PATH；test/prompt-languages.test.ts 逐条对照 protocol 的实现防漂移）：
 * - 内置两种：中文（zh-CN → interaction.taskPrompt / delegationContract）、English（en-US → taskPromptEn / delegationContractEn）；
 * - 自定义语种 = interaction.customPromptLanguages 数组项（留空的任务提示词 / 委派纪律沿用 base 内置语种那份，固定段始终沿用 base）；
 * - 会话 locale 解析：自定义同 tag → 内置主语言相同 → 自定义主语言相同 → English；空 = 中文。
 *
 * 前端自己的：readCustomPromptLanguages（配置值的防御性读取）、sessionPromptLocale（开始页偏好 → 发给会话的 locale）。
 */
import type { CustomPromptLanguage, PromptLanguageBase, PromptLanguageInfo } from '@cpmo/protocol';
import { intlTag, type Locale } from '../i18n/locale';

export type { CustomPromptLanguage, PromptLanguageBase, PromptLanguageInfo } from '@cpmo/protocol';

export const PROMPT_LANGUAGE_BASES: readonly PromptLanguageBase[] = ['zh-CN', 'en'];
export const PROMPT_LANGUAGE_ZH: PromptLanguageInfo = { locale: 'zh-CN', label: '中文', builtin: true, base: 'zh-CN' };
export const PROMPT_LANGUAGE_EN: PromptLanguageInfo = { locale: 'en-US', label: 'English', builtin: true, base: 'en' };
export const BUILTIN_PROMPT_LANGUAGES: readonly PromptLanguageInfo[] = [PROMPT_LANGUAGE_ZH, PROMPT_LANGUAGE_EN];
export const PROMPT_LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** 内置语种在 interaction 面里的两个键。 */
export const BUILTIN_PROMPT_LANGUAGE_KEYS: Readonly<Record<PromptLanguageBase, { taskPrompt: string; delegationContract: string }>> = {
  'zh-CN': { taskPrompt: 'taskPrompt', delegationContract: 'delegationContract' },
  en: { taskPrompt: 'taskPromptEn', delegationContract: 'delegationContractEn' },
};
export const CUSTOM_PROMPT_LANGUAGES_KEY = 'customPromptLanguages';

/** 开始页语种偏好：'auto' = 跟随界面语言；其余 = 语种 tag。 */
export type PromptLanguagePref = 'auto' | string;

export type PromptLanguageTagIssue = 'format' | 'builtin' | 'duplicate';

export function primaryLanguageOf(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

export function sameLanguageTag(a: string, b: string): boolean {
  const normalize = (tag: string) => tag.trim().toLowerCase().replace(/_/g, '-');
  return normalize(a) === normalize(b);
}

/** 自定义语种 tag 不合法的原因（合法回 undefined）：格式 / 与内置同 tag / 与已有自定义重复。 */
export function customPromptLanguageTagIssue(tag: string, existing: readonly Pick<CustomPromptLanguage, 'locale'>[] = []): PromptLanguageTagIssue | undefined {
  const trimmed = tag.trim();
  if (!PROMPT_LANGUAGE_TAG_PATTERN.test(trimmed)) return 'format';
  if (BUILTIN_PROMPT_LANGUAGES.some((language) => sameLanguageTag(language.locale, trimmed))) return 'builtin';
  if (existing.some((item) => sameLanguageTag(item.locale, trimmed))) return 'duplicate';
  return undefined;
}

type CustomLike = Pick<CustomPromptLanguage, 'locale' | 'label' | 'base'>;

function customInfo(item: CustomLike): PromptLanguageInfo {
  const locale = item.locale.trim();
  return { locale, label: item.label.trim() || locale, builtin: false, base: item.base };
}

function usableCustom<T extends CustomLike>(custom: readonly T[]): T[] {
  const kept: T[] = [];
  for (const item of custom) if (customPromptLanguageTagIssue(item.locale, kept) === undefined) kept.push(item);
  return kept;
}

/** 全部可选语种：内置在前，自定义按配置顺序（不合法 / 重复的跳过）。 */
export function listPromptLanguages(custom: readonly CustomLike[] = []): PromptLanguageInfo[] {
  return [...BUILTIN_PROMPT_LANGUAGES, ...usableCustom(custom).map(customInfo)];
}

/** 会话 locale → 该用哪套提示词。 */
export function resolvePromptLanguage(locale: string | undefined, custom: readonly CustomLike[] = []): PromptLanguageInfo {
  const tag = (locale ?? '').trim();
  if (tag === '') return PROMPT_LANGUAGE_ZH;
  const customs = usableCustom(custom);
  const exact = customs.find((item) => sameLanguageTag(item.locale, tag));
  if (exact !== undefined) return customInfo(exact);
  const primary = primaryLanguageOf(tag);
  const builtin = BUILTIN_PROMPT_LANGUAGES.find((language) => primaryLanguageOf(language.locale) === primary);
  if (builtin !== undefined) return builtin;
  const loose = customs.find((item) => primaryLanguageOf(item.locale) === primary);
  if (loose !== undefined) return customInfo(loose);
  return PROMPT_LANGUAGE_EN;
}

function isBase(value: unknown): value is PromptLanguageBase {
  return value === 'zh-CN' || value === 'en';
}

/** 配置值 interaction.customPromptLanguages → 数组（防御性读取：非数组 / 缺字段的项按空串补齐，base 不认识按 English）。 */
export function readCustomPromptLanguages(value: unknown): CustomPromptLanguage[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => ({
      locale: typeof item.locale === 'string' ? item.locale : '',
      label: typeof item.label === 'string' ? item.label : '',
      base: isBase(item.base) ? item.base : 'en',
      taskPrompt: typeof item.taskPrompt === 'string' ? item.taskPrompt : '',
      delegationContract: typeof item.delegationContract === 'string' ? item.delegationContract : '',
    }));
}

/** 内置语种（按 base）。 */
export function builtinPromptLanguageOf(base: PromptLanguageBase): PromptLanguageInfo {
  return base === 'zh-CN' ? PROMPT_LANGUAGE_ZH : PROMPT_LANGUAGE_EN;
}

/** 偏好在列表里有没有（known 没给 = 还不知道，按有处理）。 */
export function promptLanguagePrefKnown(pref: PromptLanguagePref, known: readonly PromptLanguageInfo[] | undefined): boolean {
  if (pref === 'auto') return true;
  if (known === undefined) return true;
  return known.some((language) => sameLanguageTag(language.locale, pref));
}

/** 实际生效的偏好：存的 tag 已不在列表里（自定义被删）→ 'auto'。 */
export function effectivePromptLanguagePref(pref: PromptLanguagePref, known: readonly PromptLanguageInfo[] | undefined): PromptLanguagePref {
  return pref !== 'auto' && pref.trim() !== '' && promptLanguagePrefKnown(pref, known) ? pref : 'auto';
}

/**
 * 发给会话的 locale（session.start.options.locale）：'auto'（跟随界面语言）= 当前界面语言的 Intl 标签（zh-CN / en-US / ja-JP…，
 * 由服务端 resolvePromptLanguage 解析）；指定语种 = 它的 tag；存的 tag 已不在 known 列表里 → 按 auto。
 */
export function sessionPromptLocale(pref: PromptLanguagePref, uiLocale: Locale, known?: readonly PromptLanguageInfo[]): string {
  const effective = effectivePromptLanguagePref(pref, known);
  return effective === 'auto' ? intlTag(uiLocale) : effective.trim();
}

/**
 * 语种列表 / 提示词预览的 TanStack Query 键：挂在 'config' 前缀下——任何配置保存（useConfigMutation 失效整个 'config'）后自动重取，
 * 加删自定义语种、改提示词后列表与预览不用另行失效。session.start 时从缓存现取列表（store 不依赖 React hooks）。
 */
export const PROMPT_LANGUAGES_QUERY_KEY = ['config', 'interaction', 'prompt-languages'] as const;

export function promptPreviewQueryKey(locale: string): readonly unknown[] {
  return ['config', 'interaction', 'prompt-preview', locale];
}
