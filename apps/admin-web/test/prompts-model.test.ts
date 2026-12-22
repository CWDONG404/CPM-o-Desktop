/**
 * 设置 › 系统提示词的纯函数（components/settings/prompts/promptsModel）：
 * - 语种列表：内置只列配置面里有两键的（老服务端没有英文两键 → 只有中文），自定义不合法 / 重复的跳过；
 * - 默认选中按界面语言解析（中文 → 中文、英文 → English、日文命中自定义 ja-JP、韩文回落 English；English 不可用时取第一个）；
 * - 添加语种：tag 实时校验 format / builtin / duplicate（空串不报错但不能提交），三种错误文案；草稿 → 数组项（可复制中英初始内容）；
 * - 增 / 改 / 删都返回新数组（按 tag 大小写不敏感定位）。
 */
import { describe, expect, it } from 'vitest';
import {
  EMPTY_LANGUAGE_DRAFT,
  addCustomLanguage,
  baseLabelOf,
  builtinAvailable,
  canSubmitDraft,
  customItemOf,
  customLanguageFromDraft,
  defaultPaneLocale,
  draftTagIssue,
  paneLanguages,
  removeCustomLanguage,
  selectedLanguageOf,
  tagIssueText,
  updateCustomLanguage,
} from '../src/components/settings/prompts/promptsModel';
import { getMessages } from '../src/i18n/messages';
import type { CustomPromptLanguage } from '../src/utils/promptLanguages';

const JA: CustomPromptLanguage = { locale: 'ja-JP', label: '日本語', base: 'en', taskPrompt: '', delegationContract: '' };
const YUE: CustomPromptLanguage = { locale: 'yue', label: '粵語', base: 'zh-CN', taskPrompt: '粵語提示', delegationContract: '' };
const ALL_KEYS = new Set(['taskPrompt', 'delegationContract', 'taskPromptEn', 'delegationContractEn', 'customPromptLanguages']);
const ZH_ONLY = new Set(['taskPrompt', 'delegationContract']);

describe('语种列表与默认选中', () => {
  it('内置按配置面是否有两键过滤；自定义追加在后，不合法 / 与内置同 tag / 重复的跳过', () => {
    expect(builtinAvailable('en', ALL_KEYS)).toBe(true);
    expect(builtinAvailable('en', ZH_ONLY)).toBe(false);
    expect(builtinAvailable('en', new Set(['taskPromptEn']))).toBe(false);
    expect(paneLanguages(ALL_KEYS, [JA, YUE]).map((language) => language.locale)).toEqual(['zh-CN', 'en-US', 'ja-JP', 'yue']);
    expect(paneLanguages(ZH_ONLY, []).map((language) => language.locale)).toEqual(['zh-CN']);
    expect(paneLanguages(ALL_KEYS, [{ ...JA, locale: 'en-us' }, { ...JA, locale: '日本' }, JA, { ...JA, locale: 'JA-jp' }]).map((language) => language.locale)).toEqual(['zh-CN', 'en-US', 'ja-JP']);
  });

  it('默认选中按界面语言解析；解析结果不在列表里时取第一个；selectedLanguageOf 找不到回第一个', () => {
    const languages = paneLanguages(ALL_KEYS, [JA]);
    expect(defaultPaneLocale('zh-CN', languages, [JA])).toBe('zh-CN');
    expect(defaultPaneLocale('en', languages, [JA])).toBe('en-US');
    expect(defaultPaneLocale('ja', languages, [JA])).toBe('ja-JP');
    expect(defaultPaneLocale('ko', languages, [JA])).toBe('en-US');
    // 老服务端没有英文两键：英文界面也只能落中文
    expect(defaultPaneLocale('en', paneLanguages(ZH_ONLY, []), [])).toBe('zh-CN');
    expect(selectedLanguageOf(languages, 'JA_jp').locale).toBe('ja-JP');
    expect(selectedLanguageOf(languages, 'ko-KR').locale).toBe('zh-CN');
    expect(selectedLanguageOf([], undefined).locale).toBe('zh-CN');
    expect(customItemOf([JA, YUE], 'YUE')).toBe(YUE);
    expect(baseLabelOf('zh-CN')).toBe('中文');
    expect(baseLabelOf('en')).toBe('English');
  });
});

describe('添加语种：校验与草稿', () => {
  const zh = getMessages('zh-CN').settings.prompts;
  const en = getMessages('en').settings.prompts;

  it('空串不报错但不能提交；格式错（含下划线写法）/ 与内置同 tag（大小写不敏感）/ 与已有重复各报一种；合法可提交', () => {
    const draft = (locale: string) => ({ ...EMPTY_LANGUAGE_DRAFT, locale });
    expect(draftTagIssue(draft('  '), [])).toBeUndefined();
    expect(canSubmitDraft(draft(''), [])).toBe(false);
    for (const bad of ['j', 'japanese', 'ja-', 'ja JP', 'ja_JP', '日本', 'ja-JP!']) expect(draftTagIssue(draft(bad), []), bad).toBe('format');
    for (const builtin of ['zh-CN', 'zh-cn', ' en-US ', 'EN-us']) expect(draftTagIssue(draft(builtin), []), builtin).toBe('builtin');
    // 只有完全同 tag 才算内置（zh / en / zh-TW 可以自定义）
    for (const ok of ['zh', 'en', 'zh-TW', 'ja', 'ja-JP', 'zh-Hant-TW', 'yue']) expect(draftTagIssue(draft(ok), []), ok).toBeUndefined();
    expect(draftTagIssue(draft('JA-jp'), [JA])).toBe('duplicate');
    expect(canSubmitDraft(draft(' ko-KR '), [JA])).toBe(true);
    expect(canSubmitDraft(draft('ja-JP'), [JA])).toBe(false);
  });

  it('三种错误各有一句（中英）', () => {
    expect(tagIssueText('format', zh)).toContain('ja-JP');
    expect(tagIssueText('builtin', zh)).toContain('内置');
    expect(tagIssueText('duplicate', zh)).toContain('已经添加');
    expect(tagIssueText('builtin', en)).toContain('built-in');
    expect(tagIssueText('duplicate', en)).toContain('already');
  });

  it('草稿 → 数组项：trim；默认留空（沿用基准）；复制 中文 / English 当前两段', () => {
    const values = { taskPrompt: '中文任务', delegationContract: '中文纪律', taskPromptEn: 'EN task', delegationContractEn: 'EN rules' };
    expect(customLanguageFromDraft({ locale: ' ko-KR ', label: ' 한국어 ', base: 'en', copyFrom: 'none' }, values)).toEqual({ locale: 'ko-KR', label: '한국어', base: 'en', taskPrompt: '', delegationContract: '' });
    expect(customLanguageFromDraft({ locale: 'ko', label: '', base: 'zh-CN', copyFrom: 'en' }, values)).toEqual({ locale: 'ko', label: '', base: 'zh-CN', taskPrompt: 'EN task', delegationContract: 'EN rules' });
    expect(customLanguageFromDraft({ locale: 'yue', label: '粵語', base: 'zh-CN', copyFrom: 'zh-CN' }, values)).toMatchObject({ taskPrompt: '中文任务', delegationContract: '中文纪律' });
    // 值不是字符串（老服务端没有英文两键）→ 空串
    expect(customLanguageFromDraft({ locale: 'ko', label: '', base: 'en', copyFrom: 'en' }, {})).toMatchObject({ taskPrompt: '', delegationContract: '' });
    expect(EMPTY_LANGUAGE_DRAFT).toEqual({ locale: '', label: '', base: 'en', copyFrom: 'none' });
  });
});

describe('增 / 改 / 删（整个数组写回）', () => {
  it('add 追加在末尾；update 按 tag（大小写不敏感）只改那一项、不动 locale；remove 去掉那一项；都不改原数组', () => {
    const list = [JA];
    const added = addCustomLanguage(list, YUE);
    expect(added).toEqual([JA, YUE]);
    expect(list).toEqual([JA]);
    const updated = updateCustomLanguage(added, 'JA-jp', { label: 'にほんご', base: 'zh-CN', taskPrompt: 'こんにちは' });
    expect(updated[0]).toEqual({ locale: 'ja-JP', label: 'にほんご', base: 'zh-CN', taskPrompt: 'こんにちは', delegationContract: '' });
    expect(updated[1]).toBe(YUE);
    expect(removeCustomLanguage(updated, 'ja_JP')).toEqual([YUE]);
    expect(removeCustomLanguage(updated, 'ko')).toEqual(updated);
  });
});
