/**
 * 前台提示词语种（纯数据 + 纯函数，前后端通用）。
 *
 * 一个会话用哪套提示词由会话的 locale（session.start.options.locale，开始页「语种」选项决定）解析出来：
 * - 内置两种：中文（zh-CN，配置 interaction.taskPrompt / delegationContract）与 English（en-US，配置 taskPromptEn / delegationContractEn）；
 * - 自定义语种（配置 interaction.customPromptLanguages）：自己写任务提示词与委派纪律，固定段（运行时上下文标题 / 委派协议 /
 *   工具路由 / 工具描述）沿用 base 指定的内置语种——固定段是 checkpoint 敏感面，不开放编辑。
 *
 * 解析顺序（resolvePromptLanguage）：自定义语种 tag 完全相同 → 内置语种主语言相同（zh-* → 中文、en-* → English）→
 * 自定义语种主语言相同（ja-JP 命中自定义 ja）→ 其它语言回落 English；没带 locale（对外 API / 评测桥）= 中文，与历史行为一致。
 */

/** 固定段所用的内置语种。 */
export type PromptLanguageBase = 'zh-CN' | 'en';

export const PROMPT_LANGUAGE_BASES: readonly PromptLanguageBase[] = ['zh-CN', 'en'];

/** 列表 / 解析结果里的一种语种（不带提示词正文）。 */
export interface PromptLanguageInfo {
  /** BCP 47 语言标签，也是发给会话的 locale（内置：zh-CN / en-US）。 */
  locale: string;
  /** 原生名（内置：中文 / English；自定义：用户填的显示名）。 */
  label: string;
  builtin: boolean;
  base: PromptLanguageBase;
}

/** 配置 interaction.customPromptLanguages 的一项。 */
export interface CustomPromptLanguage {
  locale: string;
  label: string;
  base: PromptLanguageBase;
  /** 任务提示词模板（支持 {{变量}}）；留空 = 沿用 base 内置语种的任务提示词。 */
  taskPrompt: string;
  /** 委派纪律；留空 = 沿用 base 内置语种的委派纪律。 */
  delegationContract: string;
}

export const PROMPT_LANGUAGE_ZH: PromptLanguageInfo = { locale: 'zh-CN', label: '中文', builtin: true, base: 'zh-CN' };
export const PROMPT_LANGUAGE_EN: PromptLanguageInfo = { locale: 'en-US', label: 'English', builtin: true, base: 'en' };

/** 内置语种（顺序即列表顺序）。 */
export const BUILTIN_PROMPT_LANGUAGES: readonly PromptLanguageInfo[] = [PROMPT_LANGUAGE_ZH, PROMPT_LANGUAGE_EN];

/** 自定义语种 tag 的形状：2–3 位主语言 + 若干 2–8 位子标签（ja / ja-JP / zh-Hant-TW / yue）。 */
export const PROMPT_LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** 每个内置语种在配置中心里的两键（任务提示词 / 委派纪律，都在 interaction 面）。 */
export const BUILTIN_PROMPT_LANGUAGE_KEYS: Readonly<Record<PromptLanguageBase, { taskPrompt: string; delegationContract: string }>> = {
  'zh-CN': { taskPrompt: 'taskPrompt', delegationContract: 'delegationContract' },
  en: { taskPrompt: 'taskPromptEn', delegationContract: 'delegationContractEn' },
};

/** 自定义语种配置键（interaction 面）。 */
export const CUSTOM_PROMPT_LANGUAGES_KEY = 'customPromptLanguages';

/** 主语言子标签（小写）：en-US → en，zh_Hant → zh。 */
export function primaryLanguageOf(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

/** 两个 tag 是否同一个（大小写、`_` / `-` 不敏感）。 */
export function sameLanguageTag(a: string, b: string): boolean {
  const normalize = (tag: string) => tag.trim().toLowerCase().replace(/_/g, '-');
  return normalize(a) === normalize(b);
}

/**
 * 自定义语种 tag 不合法的原因（合法回 undefined）：格式不对 / 与内置语种同 tag（会遮住内置）/ 与已有自定义重复。
 * 前端添加弹窗与 core 配置校验共用。
 */
export function customPromptLanguageTagIssue(
  tag: string,
  existing: readonly Pick<CustomPromptLanguage, 'locale'>[] = [],
): 'format' | 'builtin' | 'duplicate' | undefined {
  const trimmed = tag.trim();
  if (!PROMPT_LANGUAGE_TAG_PATTERN.test(trimmed)) return 'format';
  if (BUILTIN_PROMPT_LANGUAGES.some((language) => sameLanguageTag(language.locale, trimmed))) return 'builtin';
  if (existing.some((item) => sameLanguageTag(item.locale, trimmed))) return 'duplicate';
  return undefined;
}

function customInfo(item: Pick<CustomPromptLanguage, 'locale' | 'label' | 'base'>): PromptLanguageInfo {
  const locale = item.locale.trim();
  return { locale, label: item.label.trim() || locale, builtin: false, base: item.base };
}

/** 合法的自定义语种（格式对、不与内置同 tag；重复的只认第一个）。 */
function usableCustom<T extends Pick<CustomPromptLanguage, 'locale' | 'label' | 'base'>>(custom: readonly T[]): T[] {
  const kept: T[] = [];
  for (const item of custom) {
    if (customPromptLanguageTagIssue(item.locale, kept) === undefined) kept.push(item);
  }
  return kept;
}

/** 全部可选语种：内置在前，自定义按配置顺序（不合法 / 重复的跳过）。 */
export function listPromptLanguages(
  custom: readonly Pick<CustomPromptLanguage, 'locale' | 'label' | 'base'>[] = [],
): PromptLanguageInfo[] {
  return [...BUILTIN_PROMPT_LANGUAGES, ...usableCustom(custom).map(customInfo)];
}

/** 会话 locale → 该用哪套提示词（规则见文件头）。 */
export function resolvePromptLanguage(
  locale: string | undefined,
  custom: readonly Pick<CustomPromptLanguage, 'locale' | 'label' | 'base'>[] = [],
): PromptLanguageInfo {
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
