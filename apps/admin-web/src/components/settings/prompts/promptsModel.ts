/**
 * 设置 › 系统提示词（PromptsPane）的纯函数层（无 React；组件与单测共用）。
 *
 * - 语种列表：内置语种只列配置面里真有那两个键的（老服务端没有 taskPromptEn 时不出 English），自定义语种来自
 *   interaction.customPromptLanguages（不合法 / 重复的跳过，同服务端口径）；
 * - 默认选中 = 按当前界面语言解析出的语种（与「新会话默认按界面语言」同一规则）；
 * - 自定义语种的增 / 改 / 删都是「整个数组写回」（PUT interaction { customPromptLanguages: next }），这里只算 next；
 * - 添加弹窗：tag 校验（format / builtin / duplicate）、可选「从 中文 / English 复制初始内容」。
 */
import { intlTag, type Locale } from '../../../i18n/locale';
import type { Messages } from '../../../i18n/messages';
import {
  BUILTIN_PROMPT_LANGUAGES,
  BUILTIN_PROMPT_LANGUAGE_KEYS,
  builtinPromptLanguageOf,
  customPromptLanguageTagIssue,
  listPromptLanguages,
  resolvePromptLanguage,
  sameLanguageTag,
  type CustomPromptLanguage,
  type PromptLanguageBase,
  type PromptLanguageInfo,
  type PromptLanguageTagIssue,
} from '../../../utils/promptLanguages';

type PromptsText = Messages['settings']['prompts'];

/** 某内置语种的两个键是否都在配置面里（老服务端只有中文两键）。 */
export function builtinAvailable(base: PromptLanguageBase, fieldKeys: ReadonlySet<string>): boolean {
  const keys = BUILTIN_PROMPT_LANGUAGE_KEYS[base];
  return fieldKeys.has(keys.taskPrompt) && fieldKeys.has(keys.delegationContract);
}

/** 语种切换要列的语种：可用的内置 + 合法自定义（配置面没有 customPromptLanguages 键时只有内置）。 */
export function paneLanguages(fieldKeys: ReadonlySet<string>, custom: readonly CustomPromptLanguage[]): PromptLanguageInfo[] {
  const all = listPromptLanguages(custom);
  return all.filter((language) => !language.builtin || builtinAvailable(language.base, fieldKeys));
}

/** 默认选中：按当前界面语言解析（中文界面 → 中文；英文界面 → English；其它命中自定义用自定义，否则 English）；不在列表里时取第一个。 */
export function defaultPaneLocale(uiLocale: Locale, languages: readonly PromptLanguageInfo[], custom: readonly CustomPromptLanguage[]): string {
  const resolved = resolvePromptLanguage(intlTag(uiLocale), custom);
  const hit = languages.find((language) => sameLanguageTag(language.locale, resolved.locale));
  return (hit ?? languages[0] ?? BUILTIN_PROMPT_LANGUAGES[0]!).locale;
}

/** 选中 tag → 语种（找不到回第一个，列表空时回中文）。 */
export function selectedLanguageOf(languages: readonly PromptLanguageInfo[], selected: string | undefined): PromptLanguageInfo {
  const hit = selected === undefined ? undefined : languages.find((language) => sameLanguageTag(language.locale, selected));
  return hit ?? languages[0] ?? BUILTIN_PROMPT_LANGUAGES[0]!;
}

/** 自定义语种在数组里的那一项。 */
export function customItemOf(custom: readonly CustomPromptLanguage[], locale: string): CustomPromptLanguage | undefined {
  return custom.find((item) => sameLanguageTag(item.locale, locale));
}

/** 基准语种的显示名（中文 / English）。 */
export function baseLabelOf(base: PromptLanguageBase): string {
  return builtinPromptLanguageOf(base).label;
}

/** 改一项（按 tag 定位；locale 本身不改）。 */
export function updateCustomLanguage(custom: readonly CustomPromptLanguage[], locale: string, patch: Partial<Omit<CustomPromptLanguage, 'locale'>>): CustomPromptLanguage[] {
  return custom.map((item) => (sameLanguageTag(item.locale, locale) ? { ...item, ...patch } : item));
}

export function removeCustomLanguage(custom: readonly CustomPromptLanguage[], locale: string): CustomPromptLanguage[] {
  return custom.filter((item) => !sameLanguageTag(item.locale, locale));
}

/** 添加弹窗的草稿。 */
export interface NewLanguageDraft {
  locale: string;
  label: string;
  base: PromptLanguageBase;
  /** 从哪个内置语种复制当前的任务提示词与委派纪律；none = 留空（沿用基准）。 */
  copyFrom: PromptLanguageBase | 'none';
}

export const EMPTY_LANGUAGE_DRAFT: NewLanguageDraft = { locale: '', label: '', base: 'en', copyFrom: 'none' };

/** 草稿的 tag 问题（空串不报错，只是不能提交）。 */
export function draftTagIssue(draft: Pick<NewLanguageDraft, 'locale'>, custom: readonly CustomPromptLanguage[]): PromptLanguageTagIssue | undefined {
  if (draft.locale.trim() === '') return undefined;
  return customPromptLanguageTagIssue(draft.locale, custom);
}

export function canSubmitDraft(draft: NewLanguageDraft, custom: readonly CustomPromptLanguage[]): boolean {
  return draft.locale.trim() !== '' && customPromptLanguageTagIssue(draft.locale, custom) === undefined;
}

export function tagIssueText(issue: PromptLanguageTagIssue, t: PromptsText): string {
  return t.dialog.issues[issue];
}

/** 草稿 → 数组项（values = interaction 面当前值表，复制初始内容时取内置语种那两键的现值）。 */
export function customLanguageFromDraft(draft: NewLanguageDraft, values: Readonly<Record<string, unknown>>): CustomPromptLanguage {
  const text = (key: string): string => {
    const value = values[key];
    return typeof value === 'string' ? value : '';
  };
  const source = draft.copyFrom === 'none' ? undefined : BUILTIN_PROMPT_LANGUAGE_KEYS[draft.copyFrom];
  return {
    locale: draft.locale.trim(),
    label: draft.label.trim(),
    base: draft.base,
    taskPrompt: source === undefined ? '' : text(source.taskPrompt),
    delegationContract: source === undefined ? '' : text(source.delegationContract),
  };
}

export function addCustomLanguage(custom: readonly CustomPromptLanguage[], item: CustomPromptLanguage): CustomPromptLanguage[] {
  return [...custom, item];
}
