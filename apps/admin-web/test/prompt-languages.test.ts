/**
 * 提示词语种（前端侧）：
 * - utils/promptLanguages 与 @cpmo/protocol prompt-language 逐条一致（前端镜像实现，防漂移）；
 * - readCustomPromptLanguages 防御性读取；
 * - sessionPromptLocale：auto = 当前界面语言的 Intl 标签；指定语种发 tag；存的自定义语种已被删（known 里没有）→ 按 auto；列表未知 → 信偏好；
 * - 开始页下拉（startLanguageModel / startLanguageSummary）：第一项「跟随界面语言（解析出的语种）」、被删的偏好显示成 auto、列表未知时补一项；
 * - sessionPrefs.promptLanguage 默认 'auto'（随 zustand persist 存 localStorage 键 cpm-admin.session-prefs）；
 * - fetchPromptLanguages：老服务端 404 回落内置两种，其它错误照抛。
 * 注意：node 测试环境 navigator.languages=['en-US']，依赖语言的用例先 setPreference。
 */
import * as protocol from '@cpmo/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchPromptLanguages } from '../src/api/admin';
import { ApiError } from '../src/api/http';
import { autoPromptLanguage, startLanguageModel, startLanguageSummary } from '../src/components/start/startLanguage';
import { LOCALES, intlTag, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSessionPrefs } from '../src/store/sessionPrefs';
import * as local from '../src/utils/promptLanguages';
import type { CustomPromptLanguage, PromptLanguageInfo } from '../src/utils/promptLanguages';

const JA: CustomPromptLanguage = { locale: 'ja-JP', label: '日本語', base: 'en', taskPrompt: '', delegationContract: '' };
const FR: CustomPromptLanguage = { locale: 'fr', label: 'Français', base: 'en', taskPrompt: 'Bonjour', delegationContract: '' };
const CUSTOMS: CustomPromptLanguage[][] = [
  [],
  [JA],
  [JA, FR],
  // 不合法 / 与内置同 tag / 重复：跳过
  [{ ...JA, locale: 'bad tag!' }, { ...JA, locale: 'zh-CN' }, JA, { ...JA, locale: 'JA_jp', label: 'dup' }],
  [{ ...JA, label: '  ' }],
];
const TAGS = ['', '  ', 'zh-CN', 'zh-Hant-TW', 'zh', 'en', 'en-GB', 'EN_us', 'ja-JP', 'ja', 'JA-jp', 'fr-FR', 'fr', 'ko-KR', 'x', 'yue'];

describe('与 @cpmo/protocol 一致', () => {
  it('常量：内置语种 / 基准 / 两键 / 自定义键 / tag 形状', () => {
    expect(local.BUILTIN_PROMPT_LANGUAGES).toEqual(protocol.BUILTIN_PROMPT_LANGUAGES);
    expect(local.PROMPT_LANGUAGE_BASES).toEqual(protocol.PROMPT_LANGUAGE_BASES);
    expect(local.BUILTIN_PROMPT_LANGUAGE_KEYS).toEqual(protocol.BUILTIN_PROMPT_LANGUAGE_KEYS);
    expect(local.CUSTOM_PROMPT_LANGUAGES_KEY).toBe(protocol.CUSTOM_PROMPT_LANGUAGES_KEY);
    expect(local.PROMPT_LANGUAGE_TAG_PATTERN.source).toBe(protocol.PROMPT_LANGUAGE_TAG_PATTERN.source);
  });

  it('customPromptLanguageTagIssue / listPromptLanguages / resolvePromptLanguage 逐条同结果', () => {
    for (const custom of CUSTOMS) {
      expect(local.listPromptLanguages(custom)).toEqual(protocol.listPromptLanguages(custom));
      for (const tag of TAGS) {
        expect(local.customPromptLanguageTagIssue(tag, custom), `${tag} / ${custom.length}`).toBe(protocol.customPromptLanguageTagIssue(tag, custom));
        expect(local.resolvePromptLanguage(tag, custom), `${tag} / ${custom.length}`).toEqual(protocol.resolvePromptLanguage(tag, custom));
      }
    }
    expect(local.resolvePromptLanguage(undefined)).toEqual(protocol.resolvePromptLanguage(undefined));
  });
});

describe('readCustomPromptLanguages', () => {
  it('非数组 → 空；缺字段补空串；base 不认识按 English；非对象项跳过', () => {
    expect(local.readCustomPromptLanguages(undefined)).toEqual([]);
    expect(local.readCustomPromptLanguages('[]')).toEqual([]);
    expect(local.readCustomPromptLanguages([JA, null, 3, { locale: 'de', base: 'xx' }, { locale: 'yue', label: '粵語', base: 'zh-CN', taskPrompt: 't' }])).toEqual([
      JA,
      { locale: 'de', label: '', base: 'en', taskPrompt: '', delegationContract: '' },
      { locale: 'yue', label: '粵語', base: 'zh-CN', taskPrompt: 't', delegationContract: '' },
    ]);
  });
});

const KNOWN: PromptLanguageInfo[] = local.listPromptLanguages([JA]);

describe('sessionPromptLocale（发给 session.start.locale）', () => {
  it('auto：六种界面语言各发自己的 Intl 标签（服务端据此解析：zh → 中文、en → English、其它命中自定义或回落 English）', () => {
    for (const locale of LOCALES) expect(local.sessionPromptLocale('auto', locale), locale).toBe(intlTag(locale));
    expect(local.sessionPromptLocale('auto', 'zh-CN')).toBe('zh-CN');
    expect(local.sessionPromptLocale('auto', 'en')).toBe('en-US');
    expect(local.sessionPromptLocale('auto', 'ja')).toBe('ja-JP');
  });

  it('指定语种发 tag（与界面语言无关）；存的自定义语种已被删 → 按 auto；列表未知 → 照发；空串 → auto', () => {
    expect(local.sessionPromptLocale('en-US', 'zh-CN', KNOWN)).toBe('en-US');
    expect(local.sessionPromptLocale('zh-CN', 'en', KNOWN)).toBe('zh-CN');
    expect(local.sessionPromptLocale('ja-JP', 'zh-CN', KNOWN)).toBe('ja-JP');
    // 大小写 / 分隔符不敏感地判断「还在不在」
    expect(local.sessionPromptLocale('JA_jp', 'zh-CN', KNOWN)).toBe('JA_jp');
    expect(local.sessionPromptLocale('ko-KR', 'zh-CN', KNOWN)).toBe('zh-CN');
    expect(local.sessionPromptLocale('ko-KR', 'en', KNOWN)).toBe('en-US');
    expect(local.sessionPromptLocale('ko-KR', 'en')).toBe('ko-KR');
    expect(local.sessionPromptLocale('  ', 'ja')).toBe('ja-JP');
    expect(local.effectivePromptLanguagePref('ko-KR', KNOWN)).toBe('auto');
    expect(local.effectivePromptLanguagePref('ja-JP', KNOWN)).toBe('ja-JP');
  });
});

describe('开始页「语种」下拉', () => {
  const zh = getMessages('zh-CN').start.options;
  const en = getMessages('en').start.options;

  it('第一项跟随界面语言（按界面语言解析出的语种名），其后内置原生名、自定义「名 · tag」', () => {
    const model = startLanguageModel('auto', 'zh-CN', KNOWN, KNOWN, zh);
    expect(model.value).toBe('auto');
    expect(model.options).toEqual([
      { value: 'auto', label: '跟随界面语言（中文）' },
      { value: 'zh-CN', label: '中文' },
      { value: 'en-US', label: 'English' },
      { value: 'ja-JP', label: '日本語 · ja-JP' },
    ]);
    expect(startLanguageModel('auto', 'en', KNOWN, KNOWN, en).options[0]!.label).toBe('Follow interface language (English)');
    // 日文界面：命中自定义 ja-JP；没有自定义时回落 English
    expect(autoPromptLanguage('ja', KNOWN).label).toBe('日本語');
    expect(autoPromptLanguage('ja', local.BUILTIN_PROMPT_LANGUAGES).label).toBe('English');
    expect(autoPromptLanguage('ko', KNOWN).label).toBe('English');
  });

  it('选中值按列表里的写法；被删的自定义显示成 auto；列表未知时保留存的 tag 并补一项', () => {
    expect(startLanguageModel('ja_jp', 'zh-CN', KNOWN, KNOWN, zh).value).toBe('ja-JP');
    expect(startLanguageModel('ko-KR', 'zh-CN', KNOWN, KNOWN, zh).value).toBe('auto');
    const loading = startLanguageModel('ja-JP', 'zh-CN', local.BUILTIN_PROMPT_LANGUAGES, undefined, zh);
    expect(loading.value).toBe('ja-JP');
    expect(loading.options.at(-1)).toEqual({ value: 'ja-JP', label: 'ja-JP' });
  });

  it('摘要行：跟随界面语言时不出；指定了出语种名；被删的不出', () => {
    expect(startLanguageSummary('auto', KNOWN, KNOWN)).toBeUndefined();
    expect(startLanguageSummary('en-US', KNOWN, KNOWN)).toBe('English');
    expect(startLanguageSummary('ja-JP', KNOWN, KNOWN)).toBe('日本語');
    expect(startLanguageSummary('ko-KR', KNOWN, KNOWN)).toBeUndefined();
  });

  it('六语都有下拉文案（标签 / 跟随 / 自定义项 / 悬停说明）', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).start.options;
      expect(words.promptLanguage, locale).not.toBe('');
      expect(words.promptLanguageAuto('X'), locale).toContain('X');
      expect(words.promptLanguageCustom('A', 'b-C'), locale).toContain('b-C');
      expect(words.promptLanguageHint, locale).not.toBe('');
    }
  });
});

describe('sessionPrefs.promptLanguage', () => {
  beforeEach(() => useLocaleStore.getState().setPreference('zh-CN'));

  it('默认 auto；set 后可读，按偏好算出发给会话的 locale（node 下没有 localStorage，持久化本身不在这里测）', () => {
    expect(useSessionPrefs.getInitialState().promptLanguage).toBe('auto');
    useSessionPrefs.getState().set('promptLanguage', 'en-US');
    expect(useSessionPrefs.getState().promptLanguage).toBe('en-US');
    expect(local.sessionPromptLocale(useSessionPrefs.getState().promptLanguage, useLocaleStore.getState().locale)).toBe('en-US');
    useSessionPrefs.getState().set('promptLanguage', 'auto');
    expect(local.sessionPromptLocale(useSessionPrefs.getState().promptLanguage, useLocaleStore.getState().locale)).toBe('zh-CN');
  });
});

describe('fetchPromptLanguages', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

  it('有接口：原样返回；老服务端 404：回落内置中文 / English；其它错误照抛', async () => {
    globalThis.fetch = respond(200, { code: 0, msg: 'ok', data: KNOWN }) as unknown as typeof fetch;
    await expect(fetchPromptLanguages()).resolves.toEqual(KNOWN);
    globalThis.fetch = respond(404, { code: 404, msg: 'not found', data: null }) as unknown as typeof fetch;
    await expect(fetchPromptLanguages()).resolves.toEqual(local.BUILTIN_PROMPT_LANGUAGES);
    globalThis.fetch = respond(500, { code: 500, msg: 'boom', data: null }) as unknown as typeof fetch;
    await expect(fetchPromptLanguages()).rejects.toBeInstanceOf(ApiError);
  });
});
