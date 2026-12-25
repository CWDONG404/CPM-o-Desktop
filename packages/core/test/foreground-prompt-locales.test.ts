/**
 * 前台系统提示词多语种（interaction-bridge composeForegroundPrompt）：
 * - 中文会话：最终 task 段与工具定义与改动前**逐字节一致**（夹具 fixtures/foreground-prompt-zh-baseline.json 由改动前的 main 抓取）；
 * - 英文会话：task 段 = 英文任务提示词 + [Session runtime context] + 英文委派纪律 + 英文纪律 + 英文路由 + 英文固定协议
 *   （用户给的英文原文结构）+ 0.2.62 补上的语气风格 / 结构化卡片两段；工具描述英文、descriptionOverrides 仍优先；contextMaxChars 按 3 倍字符计；
 * - 回落 / 自定义语种 / 档位默认提示词换语种 / 预览字段。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import { runtimeContextPrompt } from '@cpmo/protocol';
import {
  DEFAULT_CARD_GUIDE_EN,
  DEFAULT_DELEGATION_CONTRACT_EN,
  DEFAULT_FRONTEND_ONLY_TASK_PROMPT_EN,
  DEFAULT_STYLE_GUIDE_EN,
  DEFAULT_TASK_PROMPT_EN,
  FOREGROUND_DELEGATION_PROTOCOL_EN,
  FOREGROUND_TOOL_HINTS_EN,
  FOREGROUND_TOOL_ROUTING_TITLE_EN,
  LOCAL_SHOW_CARD_HINT_EN,
  QUERY_PROGRESS_CONTRACT_EN,
  SEARCH_CONTRACT_EN,
} from '../src/plugins/interaction-bridge/prompts-en';
import { EXTRA_TOOL_SWITCHES, FIXED_NOW, createLocaleHarness, descriptionsOf, fixedRuntime, hasCjkOutsideMarkers } from './prompt-locale-harness';

const BASELINE = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'foreground-prompt-zh-baseline.json'), 'utf8'),
) as Record<string, { finalTaskPrompt: string; toolDefinitions: unknown[] }>;

const contexts: Context[] = [];
let ctx: Context;

beforeEach(async () => {
  ctx = await createLocaleHarness(contexts);
  // 逐字节基线抓取时的默认工具面（semantic-v5 新默认由 foreground-tools / training-doc 覆盖）：这里显式钉住基线场景
  for (const [key, value] of Object.entries({
    memoryRetrieveEnabled: true,
    contentBlockEnabled: false,
    timeEnabled: false,
    cardEventEnabled: false,
    queryTaskProgressEnabled: false,
  })) ctx.configCenter.set('o5-adapter', key, value);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FIXED_NOW));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const item of contexts.splice(0)) await item.stop();
});

const compose = (locale: string, extras: Parameters<Context['interactionBridge']['composeForegroundPrompt']>[1] = {}) =>
  ctx.interactionBridge.composeForegroundPrompt(fixedRuntime(locale), extras);
const pick = (composed: ReturnType<typeof compose>) => ({ finalTaskPrompt: composed.finalTaskPrompt, toolDefinitions: composed.toolDefinitions });
const enableAllTools = () => {
  for (const key of EXTRA_TOOL_SWITCHES) ctx.configCenter.set('o5-adapter', key, true);
};
const profile = (name: string) => ctx.interactionBridge.resolveProfile(name)!;

describe('中文会话：与改动前逐字节一致', () => {
  it('默认 / 全部工具 / frontend-only / duplex-only 四个场景的 task 段与工具定义都等于夹具', () => {
    expect(JSON.stringify(pick(compose('zh-CN')))).toBe(JSON.stringify(BASELINE.defaults));
    enableAllTools();
    expect(JSON.stringify(pick(compose('zh-CN')))).toBe(JSON.stringify(BASELINE.allTools));
    expect(JSON.stringify(pick(compose('zh-CN', { profile: profile('frontend-only') })))).toBe(JSON.stringify(BASELINE.frontendOnly));
    expect(JSON.stringify(pick(compose('zh-CN', { profile: profile('duplex-only') })))).toBe(JSON.stringify(BASELINE.duplexOnly));
  });

  it('其它中文 tag（zh-TW / zh-Hant-HK）也走中文；只是 locale= 一行不同', () => {
    for (const locale of ['zh-TW', 'zh-Hant-HK']) {
      const composed = compose(locale);
      expect(composed.promptLanguage).toMatchObject({ locale: 'zh-CN', builtin: true, base: 'zh-CN' });
      expect(composed.finalTaskPrompt).toBe(BASELINE.defaults.finalTaskPrompt.replace('locale=zh-CN', `locale=${locale}`));
      expect(JSON.stringify(composed.toolDefinitions)).toBe(JSON.stringify(BASELINE.defaults.toolDefinitions));
    }
  });
});

describe('英文会话', () => {
  it('task 段按用户给的英文结构逐段拼装（任务提示词 → 运行时上下文 → 委派纪律 → 搜索纪律 → 工具路由 → 固定协议）', () => {
    const composed = compose('en-US');
    expect(composed.promptLanguage).toEqual({ locale: 'en-US', label: 'English', builtin: true, base: 'en' });
    expect(composed.enabledTools).toEqual(['show_card', 'web_search', 'calculate', 'delegate_task', 'retrieve_memory', 'open_url']);
    const routing = [FOREGROUND_TOOL_ROUTING_TITLE_EN, ...composed.enabledTools.map((name) => FOREGROUND_TOOL_HINTS_EN[name]!)].join('\n');
    const runtime = [
      runtimeContextPrompt({ ...fixedRuntime('en-US'), currentTimeIso: FIXED_NOW }, 'en'),
      "Reply language: reply in the language the user speaks in this conversation; use en-US only when the user's language is unclear (tool arguments stay as they are).",
    ].join('\n');
    expect(runtime.startsWith('[Session runtime context]\nsession_id=sess_00000000\ntimezone=Asia/Shanghai\nlocale=en-US\n')).toBe(true);
    expect(composed.finalTaskPrompt).toBe(
      [
        DEFAULT_TASK_PROMPT_EN,
        runtime,
        DEFAULT_DELEGATION_CONTRACT_EN,
        SEARCH_CONTRACT_EN,
        routing,
        FOREGROUND_DELEGATION_PROTOCOL_EN,
        // 0.2.62 补：此前英文默认是空串，这两段在英文会话里直接不拼
        DEFAULT_STYLE_GUIDE_EN,
        DEFAULT_CARD_GUIDE_EN,
      ].join('\n'),
    );
    expect(composed.renderedTaskPrompt).toBe(DEFAULT_TASK_PROMPT_EN);
    expect(composed.runtimeContext).toBe(runtime);
    expect(composed.generatedToolHints).toBe(routing);
    expect(hasCjkOutsideMarkers(composed.finalTaskPrompt)).toBe(false);
  });

  it('全部工具 + 进度纪律：英文按 3 倍字符预算，不截断（中文 4000 字的红线下英文会被拦腰截断）', () => {
    enableAllTools();
    const composed = compose('en-GB');
    expect(composed.promptLanguage.locale).toBe('en-US');
    expect(composed.policySegments).toEqual([DEFAULT_DELEGATION_CONTRACT_EN, QUERY_PROGRESS_CONTRACT_EN, SEARCH_CONTRACT_EN]);
    expect(composed.finalTaskPrompt.length).toBeGreaterThan(4_000);
    for (const name of composed.enabledTools) expect(composed.finalTaskPrompt).toContain(FOREGROUND_TOOL_HINTS_EN[name]!);
    expect(composed.finalTaskPrompt.endsWith(`\n${DEFAULT_CARD_GUIDE_EN}`)).toBe(true); // 固定协议之后还有语气风格 / 结构化卡片
    expect(composed.finalTaskPrompt).toContain(FOREGROUND_DELEGATION_PROTOCOL_EN);
    expect(hasCjkOutsideMarkers(composed.finalTaskPrompt)).toBe(false);
    // 预算仍然生效：调小后截断可选段、固定协议保留
    ctx.configCenter.set('interaction', 'contextMaxChars', 1_000);
    const squeezed = compose('en-US').finalTaskPrompt;
    expect(squeezed.length).toBeLessThanOrEqual(3_000);
    expect(squeezed.endsWith(FOREGROUND_DELEGATION_PROTOCOL_EN)).toBe(true);
  });

  it('工具描述全是英文（只允许引用的中文标记）；结构与中文定义一致', () => {
    enableAllTools();
    const zh = compose('zh-CN').toolDefinitions;
    const en = compose('en-US').toolDefinitions;
    expect(en.map((tool) => tool.function.name)).toEqual(zh.map((tool) => tool.function.name));
    const offenders = descriptionsOf(en).filter((item) => hasCjkOutsideMarkers(item.text));
    expect(offenders).toEqual([]);
    // 只换 description：抹掉描述后两边逐字节相同
    const strip = (value: unknown) => JSON.stringify(value, (key, inner: unknown) => (key === 'description' ? '' : inner));
    expect(strip(en)).toBe(strip(zh));
  });

  it('tools.descriptionOverrides 在本地化之后套，仍然优先；动态/未知工具不动', () => {
    ctx.configCenter.set('tools', 'descriptionOverrides', { web_search: 'Custom web search wording.' });
    const composed = compose('en-US');
    expect(composed.toolDefinitions.find((tool) => tool.function.name === 'web_search')?.function.description).toBe('Custom web search wording.');
    expect(composed.toolDescriptions.find((tool) => tool.name === 'calculate')?.description).toMatch(/^Use a restricted Python expression/);
  });

  it('无对应提示词的语言回落 English；没带 locale 的预览 = 中文', () => {
    for (const locale of ['fr-FR', 'ja-JP', 'de']) expect(compose(locale).promptLanguage.locale).toBe('en-US');
    expect(ctx.interactionBridge.previewForegroundPrompt({}).promptLanguage.locale).toBe('zh-CN');
    expect(ctx.interactionBridge.previewForegroundPrompt({ locale: 'en-US' }).finalTaskPrompt).toContain('[Session runtime context]');
  });

  it('无对应提示词语种的回复语言缺省带会话 locale 原文：pt-BR 不再写成 en-US（#9）', () => {
    const pt = compose('pt-BR');
    expect(pt.promptLanguage.locale).toBe('en-US'); // 固定段仍回落 English，只是缺省语种不带它走
    const runtime = [
      runtimeContextPrompt({ ...fixedRuntime('pt-BR'), currentTimeIso: FIXED_NOW }, 'en'),
      "Reply language: reply in the language the user speaks in this conversation; use pt-BR only when the user's language is unclear (tool arguments stay as they are).",
    ].join('\n');
    const routing = [FOREGROUND_TOOL_ROUTING_TITLE_EN, ...pt.enabledTools.map((name) => FOREGROUND_TOOL_HINTS_EN[name]!)].join('\n');
    expect(pt.finalTaskPrompt).toBe(
      [
        DEFAULT_TASK_PROMPT_EN,
        runtime,
        DEFAULT_DELEGATION_CONTRACT_EN,
        SEARCH_CONTRACT_EN,
        routing,
        FOREGROUND_DELEGATION_PROTOCOL_EN,
        DEFAULT_STYLE_GUIDE_EN,
        DEFAULT_CARD_GUIDE_EN,
      ].join('\n'),
    );
    // 整段与 en-US 会话只差 locale= 一行与「语种不明」的缺省，不再冒出 en-US 缺省
    expect(pt.finalTaskPrompt).toBe(compose('en-US').finalTaskPrompt.replaceAll('locale=en-US', 'locale=pt-BR').replaceAll('use en-US', 'use pt-BR'));
    expect(pt.finalTaskPrompt).not.toContain('use en-US');
    // ja-JP（未配自定义语种）同样带原文
    const ja = compose('ja-JP');
    expect(ja.finalTaskPrompt).toContain('use ja-JP only when the user\'s language is unclear');
    expect(ja.finalTaskPrompt).not.toContain('use en-US');
    // 中文 tag 仍不加这一行（基线逐字节不变）
    expect(compose('zh-TW').finalTaskPrompt).not.toContain('Reply language');
    expect(compose('zh-TW').finalTaskPrompt).toBe(BASELINE.defaults.finalTaskPrompt.replace('locale=zh-CN', 'locale=zh-TW'));
  });

  it('改 taskPromptEn / delegationContractEn 只影响英文会话', () => {
    ctx.configCenter.set('interaction', 'taskPromptEn', 'Custom English task prompt for {{locale}}.');
    ctx.configCenter.set('interaction', 'delegationContractEn', 'Custom English delegation rules.');
    const en = compose('en-US');
    expect(en.renderedTaskPrompt).toBe('Custom English task prompt for en-US.');
    expect(en.policySegments[0]).toBe('Custom English delegation rules.');
    expect(JSON.stringify(pick(compose('zh-CN')))).toBe(JSON.stringify(BASELINE.defaults));
  });

  it('frontend-only 档位：内置中文默认档位提示词换英文、show_card 用英文本地提示；配置里自写的档位提示词原样', () => {
    const composed = compose('en-US', { profile: profile('frontend-only') });
    expect(composed.renderedTaskPrompt).toBe(DEFAULT_FRONTEND_ONLY_TASK_PROMPT_EN);
    expect(composed.generatedToolHints).toContain(LOCAL_SHOW_CARD_HINT_EN);
    expect(composed.generatedToolHints).not.toContain('tool_call_id');
    expect(composed.finalTaskPrompt).not.toContain('[Delegation protocol');
    ctx.configCenter.set('interaction', 'profiles', [{ name: 'frontend-only', mode: 'frontend-only', taskPrompt: '自写的档位提示词' }]);
    expect(compose('en-US', { profile: profile('frontend-only') }).renderedTaskPrompt).toBe('自写的档位提示词');
    // 会话级覆盖（eval-bridge 下发的 system_prompt）始终原样
    expect(compose('en-US', { taskPrompt: 'Session override.' }).renderedTaskPrompt).toBe('Session override.');
  });
});

describe('自定义语种', () => {
  const custom = (overrides: Record<string, unknown> = {}) => ({
    locale: 'ja-JP',
    label: '日本語',
    base: 'en',
    taskPrompt: 'あなたは音声アシスタントです。（{{locale}}）',
    delegationContract: '',
    ...overrides,
  });

  it('ja-JP（base en）：自定义任务提示词；委派纪律留空回落 taskPromptEn 那份；固定段英文', () => {
    ctx.configCenter.set('interaction', 'customPromptLanguages', [custom()]);
    for (const locale of ['ja-JP', 'ja']) {
      const composed = compose(locale);
      expect(composed.promptLanguage).toEqual({ locale: 'ja-JP', label: '日本語', builtin: false, base: 'en' });
      expect(composed.renderedTaskPrompt).toBe(`あなたは音声アシスタントです。（${locale}）`);
      expect(composed.policySegments[0]).toBe(DEFAULT_DELEGATION_CONTRACT_EN);
      expect(composed.runtimeContext.startsWith('[Session runtime context]')).toBe(true);
      expect(composed.finalTaskPrompt).toContain(FOREGROUND_DELEGATION_PROTOCOL_EN);
      expect(composed.finalTaskPrompt.endsWith(DEFAULT_CARD_GUIDE_EN)).toBe(true); // base en 的固定段跟着英文走
    }
    expect(ctx.interactionBridge.listPromptLanguages().map((item) => item.locale)).toEqual(['zh-CN', 'en-US', 'ja-JP']);
  });

  it('任务提示词留空（只有空白）回落 base 内置那份；base zh-CN 的自定义语种用中文固定段', () => {
    ctx.configCenter.set('interaction', 'customPromptLanguages', [
      custom({ taskPrompt: '  ' }),
      { locale: 'yue', label: '粵語', base: 'zh-CN', taskPrompt: '', delegationContract: '粵語委派紀律' },
    ]);
    expect(compose('ja-JP').renderedTaskPrompt).toBe(DEFAULT_TASK_PROMPT_EN);
    const yue = compose('yue-HK');
    expect(yue.promptLanguage).toMatchObject({ locale: 'yue', base: 'zh-CN', builtin: false });
    expect(yue.renderedTaskPrompt).toBe(compose('zh-CN').renderedTaskPrompt);
    expect(yue.policySegments[0]).toBe('粵語委派紀律');
    expect(yue.runtimeContext.startsWith('[会话运行时上下文]')).toBe(true);
    expect(JSON.stringify(yue.toolDefinitions)).toBe(JSON.stringify(BASELINE.defaults.toolDefinitions));
  });

  it('预览：promptLanguage 与 toolDescriptions（最终下发的 name + description，顺序同 enabledTools）', () => {
    ctx.configCenter.set('interaction', 'customPromptLanguages', [custom()]);
    const preview = ctx.interactionBridge.previewForegroundPrompt({ locale: 'ja-JP', timezone: 'Asia/Tokyo', utcOffsetMinutes: 540 });
    expect(preview.promptLanguage.locale).toBe('ja-JP');
    expect(preview.toolDescriptions.map((tool) => tool.name)).toEqual(preview.enabledTools);
    expect(preview.toolDescriptions.every((tool) => !hasCjkOutsideMarkers(tool.description))).toBe(true);
    expect('toolDefinitions' in preview).toBe(false);
  });
});
