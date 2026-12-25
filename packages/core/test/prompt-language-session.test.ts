/**
 * 提示词语种：protocol 纯函数（resolvePromptLanguage / listPromptLanguages / customPromptLanguageTagIssue）、
 * interaction.customPromptLanguages 配置校验，以及真实会话链路——session.init 的英文 task 段与工具、
 * 英文会话的回填口播指令、后台任务正文的回复语言一行。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from 'cordis';
import {
  customPromptLanguageTagIssue,
  listPromptLanguages,
  resolvePromptLanguage,
  type O5ClientEvent,
  type SessionRuntimeContext,
} from '@cpmo/protocol';
import { interactionConfigSpec } from '../src/plugins/interaction-bridge';
import { composeTaskUserContent, replyLanguageLine } from '../src/plugins/brain';
import { DEFAULT_TASK_PROMPT_EN } from '../src/plugins/interaction-bridge/prompts-en';
import { CONCLUSION, createLocaleHarness, descriptionsOf, hasCjkOutsideMarkers, startLocaleSession, waitFor } from './prompt-locale-harness';

const contexts: Context[] = [];
afterEach(async () => {
  for (const item of contexts.splice(0)) await item.stop();
});

const ja = { locale: 'ja-JP', label: '日本語', base: 'en' as const };

describe('protocol 提示词语种纯函数', () => {
  it('resolvePromptLanguage：自定义同 tag > 内置主语言 > 自定义主语言 > English；空 = 中文', () => {
    expect(resolvePromptLanguage(undefined).locale).toBe('zh-CN');
    expect(resolvePromptLanguage('  ').locale).toBe('zh-CN');
    expect(resolvePromptLanguage('zh_TW').locale).toBe('zh-CN');
    expect(resolvePromptLanguage('EN-au').locale).toBe('en-US');
    expect(resolvePromptLanguage('ja-JP').locale).toBe('en-US');
    expect(resolvePromptLanguage('ja', [ja])).toEqual({ locale: 'ja-JP', label: '日本語', builtin: false, base: 'en' });
    expect(resolvePromptLanguage('ja-jp', [ja]).locale).toBe('ja-JP');
    // 自定义同 tag 优先于内置主语言（zh-TW 单独一套）
    const zhTw = { locale: 'zh-TW', label: '繁體中文', base: 'zh-CN' as const };
    expect(resolvePromptLanguage('zh-TW', [zhTw]).locale).toBe('zh-TW');
    expect(resolvePromptLanguage('zh-HK', [zhTw]).locale).toBe('zh-CN');
  });

  it('listPromptLanguages：内置在前；格式错 / 与内置同 tag / 重复的跳过；显示名空回落 tag', () => {
    const list = listPromptLanguages([
      ja,
      { locale: 'en-US', label: 'Dup builtin', base: 'en' },
      { locale: 'not a tag', label: 'x', base: 'en' },
      { locale: 'JA-jp', label: 'dup', base: 'en' },
      { locale: ' ko-KR ', label: ' ', base: 'zh-CN' },
    ]);
    expect(list.map((item) => item.locale)).toEqual(['zh-CN', 'en-US', 'ja-JP', 'ko-KR']);
    expect(list[3]).toEqual({ locale: 'ko-KR', label: 'ko-KR', builtin: false, base: 'zh-CN' });
  });

  it('customPromptLanguageTagIssue：format / builtin / duplicate / 合法', () => {
    expect(customPromptLanguageTagIssue('ja_JP')).toBe('format');
    expect(customPromptLanguageTagIssue('j')).toBe('format');
    expect(customPromptLanguageTagIssue('zh-cn')).toBe('builtin');
    expect(customPromptLanguageTagIssue('ja-JP', [ja])).toBe('duplicate');
    expect(customPromptLanguageTagIssue('zh-Hant-TW')).toBeUndefined();
    expect(customPromptLanguageTagIssue('yue')).toBeUndefined();
  });
});

describe('interaction.customPromptLanguages 配置校验', () => {
  const parse = (customPromptLanguages: unknown) =>
    interactionConfigSpec.schema.safeParse({ ...interactionConfigSpec.defaults, customPromptLanguages });
  const item = (overrides: Record<string, unknown> = {}) => ({ ...ja, taskPrompt: '', delegationContract: '', ...overrides });

  it('默认值：两段英文默认 + 空自定义列表；uiHints 两个 En 键 common、自定义 advanced', () => {
    expect(interactionConfigSpec.defaults.taskPromptEn).toBe(DEFAULT_TASK_PROMPT_EN);
    expect(interactionConfigSpec.defaults.customPromptLanguages).toEqual([]);
    expect(interactionConfigSpec.uiHints.taskPromptEn?.tier).toBe('common');
    expect(interactionConfigSpec.uiHints.delegationContractEn?.tier).toBe('common');
    expect(interactionConfigSpec.uiHints.customPromptLanguages?.tier).toBe('advanced');
  });

  it('合法项通过；tag 格式错 / 与内置同 tag / 重复 / base 非法 / 显示名超长被拒并指到具体项', () => {
    expect(parse([item(), item({ locale: 'yue', base: 'zh-CN', taskPrompt: '粵語提示詞' })]).success).toBe(true);
    const cases: Array<[unknown, string]> = [
      [[item({ locale: 'ja JP' })], '格式不对'],
      [[item({ locale: 'EN-us' })], '内置语种'],
      [[item(), item({ locale: 'ja-jp' })], '重复'],
    ];
    for (const [value, message] of cases) {
      const result = parse(value);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toContain(message);
      expect(result.error?.issues[0]?.path.at(-1)).toBe('locale');
    }
    expect(parse([item({ base: 'ja' })]).success).toBe(false);
    expect(parse([item({ label: 'x'.repeat(65) })]).success).toBe(false);
  });
});

describe('真实会话链路', () => {
  it('session.start locale=en-US：init 任务段是英文、工具描述英文', async () => {
    const ctx = await createLocaleHarness(contexts);
    const { init, taskText, duplex } = await startLocaleSession(ctx, 'en-US');
    expect(taskText.startsWith(DEFAULT_TASK_PROMPT_EN)).toBe(true);
    expect(taskText).toContain('\n[Session runtime context]\n');
    expect(taskText).toContain('locale=en-US');
    expect(init.system.tools.length).toBeGreaterThan(0);
    expect(descriptionsOf(init.system.tools).filter((item) => hasCjkOutsideMarkers(item.text))).toEqual([]);
    duplex.stop();
  });

  // #9：无对应提示词语种的会话（pt-BR）固定段回落 English，但回复语言的缺省带会话 locale 原文——前台与 brain 同口径。
  it('session.start locale=pt-BR：init 任务段的回复语言缺省带 pt-BR 原文，不再回落 en-US', async () => {
    const ctx = await createLocaleHarness(contexts);
    const { taskText, duplex } = await startLocaleSession(ctx, 'pt-BR');
    expect(taskText.startsWith(DEFAULT_TASK_PROMPT_EN)).toBe(true);
    expect(taskText).toContain('locale=pt-BR');
    expect(taskText).toContain("use pt-BR only when the user's language is unclear");
    expect(taskText).not.toContain('use en-US');
    duplex.stop();
  });

  it('英文会话：委派结论回填包英文口播指令；用户改过的指令原样用；中文会话照旧', async () => {
    const run = async (locale: string, directive?: string) => {
      const ctx = await createLocaleHarness(contexts);
      if (directive !== undefined) ctx.configCenter.set('interaction', 'backfillSpeakDirective', directive);
      const { outbound, duplex } = await startLocaleSession(ctx, locale);
      ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_en', name: 'delegate_task', args_raw: '{"message":"Weather in Beijing tomorrow?"}' });
      await waitFor(() => outbound.some((event) => event.type === 'input.tool_result'));
      duplex.stop();
      return (outbound.find((event) => event.type === 'input.tool_result') as Extract<O5ClientEvent, { type: 'input.tool_result' }>).result;
    };
    expect(await run('en-US')).toBe(
      `The background replied as follows. Relay its meaning to the user in one sentence right away; do not stay silent: ${CONCLUSION}`,
    );
    expect(await run('en-US', 'Say this: {result}')).toBe(`Say this: ${CONCLUSION}`);
    expect(await run('zh-CN')).toBe(`后台回复如下，请立即用一句话原意转述给用户，不要沉默：${CONCLUSION}`);
  });
});

describe('后台任务正文的回复语言一行（brain composeTaskUserContent）', () => {
  const runtime = (locale: string): SessionRuntimeContext => ({
    sessionId: 'sess_1',
    timezone: 'Asia/Shanghai',
    locale,
    utcOffsetMinutes: 480,
    sessionStartedAt: '2026-10-14T00:00:00.000Z',
    currentTimeIso: '2026-10-14T00:00:01.000Z',
    enabledTools: [],
  });

  it('非中文会话：运行时上下文块（中文标题）之后追加一行；中文 / 无 locale 不加', () => {
    const en = composeTaskUserContent('查天气', '', runtime('en-US'));
    expect(
      en.endsWith(
        '\ncurrent_time_iso=2026-10-14T00:00:01.000Z\n' +
          "Reply language: reply in the language the user uses in this conversation; use en-US (this session's user locale) when the user's language is unclear. " +
          'Write the conclusions, questions and progress updates you give the user in that language (tool arguments stay as they are).',
      ),
    ).toBe(true);
    expect(en).toContain('[会话运行时上下文]');
    expect(composeTaskUserContent('查天气', '', runtime('zh-TW'))).not.toContain('Reply language');
    expect(replyLanguageLine('')).toBe('');
    expect(replyLanguageLine('ja-JP')).toContain('ja-JP');
  });

  // 0.2.62：这一行改用英文写（后台 system 段仍是中文、不按语种切——§14.12 缓存前缀纪律）。
  // 内置提示词只有中英两种，非中文会话在前台也一律回落英文，这里跟前台取同一个落点。
  it('指令本身用英文写，不再是「中文指令要求模型用英文回答」', () => {
    const line = replyLanguageLine('ja-JP');
    expect(line.startsWith('Reply language:')).toBe(true);
    expect(/[一-鿿]/.test(line)).toBe(false); // 整行无中文
    expect(line).toContain('ja-JP'); // locale 原样带上，模型照它写
  });
});
