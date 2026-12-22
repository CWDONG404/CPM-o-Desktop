/**
 * 开始页「语种」下拉的纯函数（StartLanguageSelect / StartPage 摘要行 / 单测共用）。
 * - 第一项「跟随界面语言（<按界面语言解析出的语种名>）」，值 'auto'；其后是可选语种（内置显示原生名 中文 / English，自定义显示「名 · tag」）；
 * - 存的 tag 已不在列表里（自定义被删）→ 按 auto 显示（发送同样按 auto，见 utils/promptLanguages.sessionPromptLocale）；
 *   列表还没回来（known 未知）且存的是自定义 tag 时临时补一项它自己，不误判成已删。
 */
import { intlTag, type Locale } from '../../i18n/locale';
import type { Messages } from '../../i18n/messages';
import { effectivePromptLanguagePref, resolvePromptLanguage, sameLanguageTag, type PromptLanguageInfo, type PromptLanguagePref } from '../../utils/promptLanguages';

type StartOptionsText = Messages['start']['options'];

export interface StartLanguageOption {
  value: string;
  label: string;
}

/** 跟随界面语言时实际会用的语种（自定义语种按服务端同一规则参与解析）。 */
export function autoPromptLanguage(uiLocale: Locale, languages: readonly PromptLanguageInfo[]): PromptLanguageInfo {
  return resolvePromptLanguage(intlTag(uiLocale), languages.filter((language) => !language.builtin));
}

export function startLanguageLabel(language: PromptLanguageInfo, words: StartOptionsText): string {
  return language.builtin ? language.label : words.promptLanguageCustom(language.label, language.locale);
}

/** 下拉的值与选项。 */
export function startLanguageModel(
  pref: PromptLanguagePref,
  uiLocale: Locale,
  languages: readonly PromptLanguageInfo[],
  known: readonly PromptLanguageInfo[] | undefined,
  words: StartOptionsText,
): { value: string; options: StartLanguageOption[] } {
  const auto: StartLanguageOption = { value: 'auto', label: words.promptLanguageAuto(autoPromptLanguage(uiLocale, languages).label) };
  const options = [auto, ...languages.map((language) => ({ value: language.locale, label: startLanguageLabel(language, words) }))];
  const effective = effectivePromptLanguagePref(pref, known);
  if (effective === 'auto') return { value: 'auto', options };
  const hit = languages.find((language) => sameLanguageTag(language.locale, effective));
  if (hit !== undefined) return { value: hit.locale, options };
  // 列表未知（还在加载 / 接口出错）：保留存的 tag，补一项它自己
  return { value: effective, options: [...options, { value: effective, label: effective }] };
}

/** 摘要行里的语种名：跟随界面语言时不出（undefined），指定了语种才出它的名字。 */
export function startLanguageSummary(pref: PromptLanguagePref, languages: readonly PromptLanguageInfo[], known: readonly PromptLanguageInfo[] | undefined): string | undefined {
  const effective = effectivePromptLanguagePref(pref, known);
  if (effective === 'auto') return undefined;
  return languages.find((language) => sameLanguageTag(language.locale, effective))?.label ?? effective;
}
