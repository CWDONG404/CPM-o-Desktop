/**
 * 浏览器伴读 · 后台工具（brain/page-tools.ts，docs/reading-companion.md §5）单测：
 * - 三个开关（pageReadEnabled / pageTranslateEnabled / pageActEnabled）默认关：工具从 ReAct 定义剔除、执行折叠「已停用」；打开即回；
 * - 可用性：插件缺席 / 总开关关 → unavailable 直达 reading-companion.enabled；开着但扩展不在线 → 另一句；在线 ok；
 * - page_section_read：不带 block 的第一页先 page_read 再 section_read，概览 + `[编号] tag: 文本` + 分页行 + short_page 提示；预算内少列几段、分页行如实；
 * - page_tour_prepare：normalizeTourSteps 归一化后存进中心（不发任何扩展命令），空剧本拒；
 * - page_translate：分批（15 段一批）调任务模型（围栏 JSON）、translate_apply 贴回、只回计数；clear；paragraph 缺 block 拒；取消一路传到底；
 * - page_act / page_tabs：参数校验、http(s) 校验；扩展机器码 → model-text 的失败说明；
 * - 授权：page_act / page_tabs 在标准档即使老的前缀清单也先问；放手档不问；会话级授权后不问；能力页探针同口径。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ReadingCompanionAction } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import { INHERENTLY_RISKY_TOOLS } from '../src/plugins/user-prompt';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import { BRAIN_TOOLS_NAMESPACE, BRAIN_TOOL_SWITCHES, brainToolsConfigSpec } from '../src/plugins/brain/tool-config';
import { PAGE_TOOL_TEXT, batchTranslateItems, defaultTargetLanguage, parseTranslations } from '../src/plugins/brain/page-tools';
import { ReadingCompanionError, type ReadingCompanionCenter } from '../src/plugins/reading-companion';
import { readingCompanionErrorText } from '../src/plugins/reading-companion/model-text';

const PAGE_TOOLS = ['page_section_read', 'page_tour_prepare', 'page_translate', 'page_act', 'page_tabs'] as const;
const ALL_ON = { pageReadEnabled: true, pageTranslateEnabled: true, pageActEnabled: true };
const TOOL_CONTEXT = { taskId: 'task_page_tools' };

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

type Handler = (args: Record<string, unknown>) => unknown;

/** 假伴读中心：记下每条命令、按 action 回放结果；状态位可改。 */
class FakeCenter {
  enabled = true;
  connected = true;
  recentlyAlive = true;
  readonly calls: Array<{ action: ReadingCompanionAction; args: Record<string, unknown> }> = [];
  readonly handlers: Partial<Record<ReadingCompanionAction, Handler>> = {};
  prepared: unknown;

  async request<T>(action: ReadingCompanionAction, args: Record<string, unknown> = {}, options: { signal?: AbortSignal } = {}): Promise<T> {
    this.calls.push({ action, args });
    if (!this.enabled) throw new ReadingCompanionError('disabled');
    if (options.signal?.aborted === true) throw new Error('aborted');
    const handler = this.handlers[action];
    if (handler === undefined) throw new ReadingCompanionError('unknown_action');
    return (await handler(args)) as T;
  }

  setPreparedTour(steps: unknown): void {
    this.prepared = steps;
  }

  actions(): ReadingCompanionAction[] {
    return this.calls.map((call) => call.action);
  }
}

async function buildCtx(options: { center?: FakeCenter; llm?: LlmClient; userPrompt?: boolean; switches?: Record<string, boolean> } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.center !== undefined) ctx.provide('readingCompanion', options.center as unknown as ReadingCompanionCenter);
  ctx.plugin(brainPlugin, options.llm !== undefined ? { llm: options.llm } : {});
  if (options.userPrompt === true) ctx.plugin(userPromptPlugin);
  await ctx.start();
  contexts.push(ctx);
  if (options.switches !== undefined) ctx.configCenter.setMany(BRAIN_TOOLS_NAMESPACE, options.switches);
  return ctx;
}

const run = (ctx: Context, name: string, args: Record<string, unknown>, extra: { signal?: AbortSignal } = {}) =>
  ctx.brain.toolExecutor.execute(name, JSON.stringify(args), { ...TOOL_CONTEXT, ...extra });

const definitionNames = (ctx: Context): string[] => ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name);

/** 假任务模型：把 user 消息里的 [{block,text}] 译成 `译:<text>`，用 ```json 围栏包起来。 */
function translatingLlm(): { llm: LlmClient; requests: LlmMessage[][] } {
  const requests: LlmMessage[][] = [];
  const llm: LlmClient = {
    async chat(messages): Promise<LlmChatResponse> {
      requests.push(messages);
      const batch = JSON.parse(messages[messages.length - 1]!.content) as Array<{ block: number; text: string }>;
      const body = JSON.stringify(batch.map((item) => ({ block: item.block, translation: `译:${item.text}` })));
      return { content: `好的：\n\`\`\`json\n${body}\n\`\`\``, toolCalls: [] };
    },
  };
  return { llm, requests };
}

function paragraphs(count: number, start = 100, text = (index: number) => `Paragraph number ${index} has enough words to count as prose.`) {
  return Array.from({ length: count }, (_, index) => ({ block: start + index, tag: 'p', text: text(index) }));
}

describe('开关：三个 page* 开关默认关', () => {
  it('spec 默认 false、映射一一对应；关着时从定义剔除且执行折叠；打开即回', async () => {
    expect(brainToolsConfigSpec.defaults).toMatchObject({ pageReadEnabled: false, pageTranslateEnabled: false, pageActEnabled: false });
    expect(BRAIN_TOOL_SWITCHES).toMatchObject({
      page_section_read: 'pageReadEnabled',
      page_tour_prepare: 'pageReadEnabled',
      page_translate: 'pageTranslateEnabled',
      page_act: 'pageActEnabled',
      page_tabs: 'pageActEnabled',
    });
    const center = new FakeCenter();
    const ctx = await buildCtx({ center });
    for (const name of PAGE_TOOLS) expect(definitionNames(ctx)).not.toContain(name);
    const infos = ctx.brain.toolExecutor.listTools().filter((info) => (PAGE_TOOLS as readonly string[]).includes(info.name));
    expect(infos).toHaveLength(PAGE_TOOLS.length);
    for (const info of infos) {
      expect(info).toMatchObject({ source: 'builtin', enabled: false, availability: { status: 'disabled' } });
      expect(ctx.brain.toolExecutor.isDeferred(info.name)).toBe(false);
    }
    expect((await run(ctx, 'page_act', { action: 'click', block: 3 })).spoken).toContain('[已停用]');
    expect(center.calls).toHaveLength(0);

    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'pageReadEnabled', true);
    expect(definitionNames(ctx)).toEqual(expect.arrayContaining(['page_section_read', 'page_tour_prepare']));
    expect(definitionNames(ctx)).not.toContain('page_translate');
    expect(definitionNames(ctx)).not.toContain('page_act');
    ctx.configCenter.setMany(BRAIN_TOOLS_NAMESPACE, ALL_ON);
    for (const name of PAGE_TOOLS) expect(definitionNames(ctx)).toContain(name);
  });
});

describe('可用性', () => {
  it('插件缺席：unavailable，直达 reading-companion.enabled；执行回「未启用」', async () => {
    const ctx = await buildCtx({ switches: ALL_ON });
    expect(ctx.brain.toolExecutor.runtimeAvailability('page_section_read')).toMatchObject({
      status: 'unavailable',
      config: { namespace: 'reading-companion', key: 'enabled' },
    });
    expect((await run(ctx, 'page_section_read', {})).spoken).toBe(PAGE_TOOL_TEXT.failed('page_section_read', readingCompanionErrorText('disabled')));
  });

  it('总开关关 / 扩展不在线 / 在线 三态', async () => {
    const center = new FakeCenter();
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const availability = () => ctx.brain.toolExecutor.runtimeAvailability('page_act');
    center.enabled = false;
    expect(availability()).toEqual({ status: 'unavailable', detail: PAGE_TOOL_TEXT.availability.disabled, config: { namespace: 'reading-companion', key: 'enabled' } });
    center.enabled = true;
    center.connected = false;
    center.recentlyAlive = false;
    expect(availability()).toMatchObject({ status: 'unavailable', detail: PAGE_TOOL_TEXT.availability.notConnected });
    center.recentlyAlive = true;
    expect(availability()).toEqual({ status: 'ok', detail: PAGE_TOOL_TEXT.availability.reconnecting });
    center.connected = true;
    expect(availability()).toEqual({ status: 'ok', detail: PAGE_TOOL_TEXT.availability.connected });
  });
});

describe('page_section_read', () => {
  it('不带 block 的第一页：先 page_read 概览，再段落清单 + 分页行 + short_page 提示 + 指引', async () => {
    const center = new FakeCenter();
    center.handlers.page_read = () => ({
      title: 'Attention Is All You Need',
      url: 'https://arxiv.org/html/1706.03762',
      lang: 'en',
      paragraphs: 3,
      blocks: [
        { block: 2, heading: 'Abstract', text: 'The dominant sequence transduction models' },
        { block: 5, heading: '', text: 'Introduction text without heading' },
      ],
    });
    center.handlers.section_read = () => ({
      offset: 0,
      total: 3,
      note: 'short_page',
      items: [
        { block: 11, tag: 'h2', text: 'Introduction' },
        { block: 12, tag: 'p', text: 'Recurrent neural networks have been firmly established.' },
        { block: 13, tag: 'li', text: 'Item text that is long enough.' },
      ],
    });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_section_read', {});
    expect(center.actions()).toEqual(['page_read', 'section_read']);
    expect(center.calls[1]!.args).toEqual({ offset: 0, limit: 20 });
    const lines = spoken.split('\n');
    expect(lines[0]).toBe('页面：Attention Is All You Need');
    expect(spoken).toContain('地址：https://arxiv.org/html/1706.03762');
    expect(spoken).toContain('[2] Abstract');
    expect(spoken).toContain('[5] Introduction text without heading');
    expect(spoken).toContain('[11] h2: Introduction');
    expect(spoken).toContain('[12] p: Recurrent neural networks have been firmly established.');
    expect(spoken).toContain('[13] 列表: Item text that is long enough.');
    expect(spoken).toContain('第 1–3 段 / 共 3 段');
    expect(spoken).not.toContain('offset=');
    expect(spoken).toContain(PAGE_TOOL_TEXT.shortPage);
    expect(spoken).toContain('page_tour_prepare');
    expect(spoken.indexOf('页面：')).toBeLessThan(spoken.indexOf('[12]'));
  });

  it('带 block / 接着读：只发 section_read（参数按整数、字符串数字也认）；坏编号拒', async () => {
    const center = new FakeCenter();
    center.handlers.section_read = (args) => ({ root: args.block, offset: args.offset, total: 50, items: paragraphs(2, 40) });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_section_read', { block: '7', offset: 20, limit: 2 });
    expect(center.actions()).toEqual(['section_read']);
    expect(center.calls[0]!.args).toEqual({ block: 7, offset: 20, limit: 2 });
    expect(spoken).toContain('区块 [7] 的段落：');
    expect(spoken).toContain('第 21–22 段 / 共 50 段（后面还有：offset=22 接着读）');
    expect((await run(ctx, 'page_section_read', { block: 'div > p' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_section_read', 'block_not_integer'));
    expect((await run(ctx, 'page_section_read', { limit: 500 })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_section_read', 'limit_out_of_range'));
    expect(center.calls).toHaveLength(1);
  });

  it('超出字节预算：少列几段，分页行按实际列出的段数报 offset', async () => {
    const center = new FakeCenter();
    const long = '这是一个很长的中文段落，用来把结果撑到超过字节预算。'.repeat(4).slice(0, 90);
    center.handlers.section_read = () => ({ root: 3, offset: 0, total: 80, items: paragraphs(80, 200, () => long) });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_section_read', { block: 3, limit: 80 });
    expect(Buffer.byteLength(spoken, 'utf8')).toBeLessThanOrEqual(6_144);
    const shown = spoken.split('\n').filter((line) => /^\[\d+\] p: /.test(line)).length;
    expect(shown).toBeGreaterThan(5);
    expect(shown).toBeLessThan(80);
    expect(spoken).toContain(`第 1–${shown} 段 / 共 80 段（后面还有：offset=${shown} 接着读）`);
  });

  it('controls=true：列可操作元素给 page_act', async () => {
    const center = new FakeCenter();
    center.handlers.page_read = (args) => ({
      title: 't',
      url: 'https://example.com',
      blocks: [],
      paragraphs: 0,
      ...(args.interactive === true ? { interactive: [{ block: 31, tag: 'input', type: 'search', text: '' }, { block: 32, tag: 'button', type: '', text: '搜索' }] } : {}),
    });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_section_read', { controls: true });
    expect(center.calls).toEqual([{ action: 'page_read', args: { interactive: true } }]);
    expect(spoken).toContain('[31] input/search');
    expect(spoken).toContain('[32] button 搜索');
  });
});

describe('page_tour_prepare', () => {
  it('归一化后存进中心、不发扩展命令；结果让模型叫用户说「开始讲」', async () => {
    const center = new FakeCenter();
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_tour_prepare', {
      steps: [
        { block: '12', note: '  第一段讲\n背景。 ' },
        { block: 0, note: '坏编号' },
        { block: 15, note: '第二段讲方法。' },
      ],
    });
    expect(center.prepared).toEqual([
      { block: 12, note: '第一段讲 背景。' },
      { block: 15, note: '第二段讲方法。' },
    ]);
    expect(center.calls).toHaveLength(0);
    expect(spoken).toContain('2 步');
    expect(spoken).toContain('1 步无效已丢弃');
    expect(spoken).toContain('开始讲');
    expect(spoken).toContain('page_tour start');
  });

  it('JSON 字符串形式的 steps 也认；空剧本 / 全是坏步 / 缺 steps 拒；总开关关回「未启用」', async () => {
    const center = new FakeCenter();
    const ctx = await buildCtx({ center, switches: ALL_ON });
    expect((await run(ctx, 'page_tour_prepare', { steps: JSON.stringify([{ block: 3, note: 'x' }]) })).spoken).toContain('1 步');
    expect(center.prepared).toEqual([{ block: 3, note: 'x' }]);
    center.prepared = undefined;
    expect((await run(ctx, 'page_tour_prepare', { steps: [] })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_tour_prepare', 'steps_empty'));
    expect((await run(ctx, 'page_tour_prepare', { steps: [{ block: -1, note: 'x' }] })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_tour_prepare', 'steps_empty'));
    expect((await run(ctx, 'page_tour_prepare', {})).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_tour_prepare', 'steps_missing'));
    expect(center.prepared).toBeUndefined();
    center.enabled = false;
    expect((await run(ctx, 'page_tour_prepare', { steps: [{ block: 3, note: 'x' }] })).spoken).toBe(
      PAGE_TOOL_TEXT.failed('page_tour_prepare', readingCompanionErrorText('disabled')),
    );
    expect(center.prepared).toBeUndefined();
  });
});

describe('page_translate', () => {
  it('scope=all：取全文、跳过标题、15 段一批调任务模型（围栏 JSON）、逐批贴回；只回计数不回译文', async () => {
    const center = new FakeCenter();
    const items = [{ block: 99, tag: 'h2', text: 'Heading' }, ...paragraphs(20)];
    center.handlers.section_read = () => ({ offset: 0, total: items.length, items });
    center.handlers.page_read = () => ({ title: 't', url: 'https://example.com', lang: 'en-US', blocks: [], paragraphs: 21 });
    center.handlers.translate_apply = (args) => ({ applied: (args.items as unknown[]).length });
    const { llm, requests } = translatingLlm();
    const ctx = await buildCtx({ center, llm, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_translate', { scope: 'all' });
    expect(center.calls[0]).toEqual({ action: 'section_read', args: { full: true, offset: 0, limit: 60 } });
    expect(requests).toHaveLength(2);
    expect(requests[0]![0]!.content).toContain('简体中文');
    expect((JSON.parse(requests[0]![1]!.content) as unknown[]).length).toBe(15);
    expect((JSON.parse(requests[1]![1]!.content) as unknown[]).length).toBe(5);
    const applies = center.calls.filter((call) => call.action === 'translate_apply');
    expect(applies).toHaveLength(2);
    expect((applies[0]!.args.items as Array<{ block: number; translation: string }>)[0]).toEqual({ block: 100, translation: `译:${items[1]!.text}` });
    expect(applies.flatMap((call) => call.args.items as Array<{ block: number }>).map((item) => item.block)).not.toContain(99);
    expect(spoken).toContain('已译 20/20 段');
    expect(spoken).toContain('简体中文');
    expect(spoken).not.toContain('译:');
  });

  it('缺省目标语言：中文页译成英文；点名语言照用且不再读页面', async () => {
    const center = new FakeCenter();
    center.handlers.section_read = () => ({ offset: 0, total: 1, items: [{ block: 8, tag: 'p', text: '这是一段足够长的中文正文，用来测试默认目标语言。' }] });
    center.handlers.page_read = () => ({ title: 't', url: 'https://example.com', lang: 'zh-CN', blocks: [], paragraphs: 1 });
    center.handlers.translate_apply = () => ({ applied: 1 });
    const { llm, requests } = translatingLlm();
    const ctx = await buildCtx({ center, llm, switches: ALL_ON });
    const first = await run(ctx, 'page_translate', { scope: 'paragraph', block: 8 });
    expect(center.calls[0]!.args).toEqual({ block: 8, full: true, offset: 0, limit: 60 });
    expect(requests[0]![0]!.content).toContain('English');
    expect(first.spoken).toContain('已译 1/1 段（译成English）');
    center.calls.length = 0;
    const second = await run(ctx, 'page_translate', { scope: 'paragraph', block: 8, target_language: '日语' });
    expect(center.actions()).toEqual(['section_read', 'translate_apply']);
    expect(requests[1]![0]!.content).toContain('日语');
    expect(second.spoken).toContain('译成日语');
  });

  it('全文超上限：结果说明只译了前 60 段', async () => {
    const center = new FakeCenter();
    center.handlers.section_read = () => ({ offset: 0, total: 140, items: paragraphs(60) });
    center.handlers.translate_apply = (args) => ({ applied: (args.items as unknown[]).length });
    const { llm, requests } = translatingLlm();
    const ctx = await buildCtx({ center, llm, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_translate', { scope: 'all', target_language: 'English' });
    expect(requests).toHaveLength(4);
    expect(spoken).toContain('已译 60/60 段');
    expect(spoken).toContain('正文共 140 段，一次最多译 60 段');
  });

  it('clear 清译文；paragraph 缺 block 拒、不发命令；坏 scope 拒', async () => {
    const center = new FakeCenter();
    center.handlers.translate_clear = () => ({ removed: 3 });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    expect((await run(ctx, 'page_translate', { scope: 'clear' })).spoken).toBe(PAGE_TOOL_TEXT.translateCleared(3));
    expect(center.actions()).toEqual(['translate_clear']);
    expect((await run(ctx, 'page_translate', { scope: 'paragraph' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_translate', 'paragraph_needs_block'));
    expect((await run(ctx, 'page_translate', { scope: 'everything' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_translate', 'scope_invalid'));
    expect(center.calls).toHaveLength(1);
  });

  it('任务模型一直出错：连续两批失败即停，[工具失败] 带原因、不贴任何东西', async () => {
    const center = new FakeCenter();
    center.handlers.section_read = () => ({ offset: 0, total: 40, items: paragraphs(40) });
    center.handlers.translate_apply = () => ({ applied: 0 });
    let calls = 0;
    const llm: LlmClient = {
      async chat() {
        calls += 1;
        throw new Error('任务模型未配置');
      },
    };
    const ctx = await buildCtx({ center, llm, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_translate', { scope: 'all', target_language: 'English' });
    expect(calls).toBe(2);
    expect(spoken.startsWith('[工具失败] page_translate：')).toBe(true);
    expect(spoken).toContain('任务模型未配置');
    expect(center.actions()).not.toContain('translate_apply');
  });

  it('取消：模型调用途中任务被停 → 执行器折叠为 [已取消]，不再贴译文', async () => {
    const center = new FakeCenter();
    center.handlers.section_read = () => ({ offset: 0, total: 30, items: paragraphs(30) });
    center.handlers.translate_apply = () => ({ applied: 15 });
    const controller = new AbortController();
    const llm: LlmClient = {
      chat() {
        controller.abort();
        return new Promise<LlmChatResponse>(() => undefined);
      },
    };
    const ctx = await buildCtx({ center, llm, switches: ALL_ON });
    const { spoken } = await run(ctx, 'page_translate', { scope: 'all', target_language: 'English' }, { signal: controller.signal });
    expect(spoken).toContain('[已取消]');
    expect(center.actions()).not.toContain('translate_apply');
  });

  it('纯函数：切批 / 解析 / 缺省语言', () => {
    const items = Array.from({ length: 4 }, (_, index) => ({ block: index + 1, text: 'x'.repeat(1_000) }));
    expect(batchTranslateItems(items).map((batch) => batch.length)).toEqual([3, 1]);
    expect(batchTranslateItems([{ block: 1, text: 'y'.repeat(5_000) }, { block: 2, text: 'z' }]).map((batch) => batch.length)).toEqual([1, 1]);
    const batch = [{ block: 4, text: 'a' }, { block: 5, text: 'b' }];
    expect(parseTranslations('```json\n[{"block":4,"translation":"甲"},{"block":9,"translation":"外"}]\n```', batch)).toEqual([{ block: 4, translation: '甲' }]);
    expect(parseTranslations('{"items":[{"block":"5","translation":"乙"}]}', batch)).toEqual([{ block: 5, translation: '乙' }]);
    expect(parseTranslations('["甲","乙"]', batch)).toEqual([
      { block: 4, translation: '甲' },
      { block: 5, translation: '乙' },
    ]);
    expect(parseTranslations('not json at all', batch)).toEqual([]);
    expect(defaultTargetLanguage('zh-Hans', '')).toEqual({ kind: 'en' });
    expect(defaultTargetLanguage('ja', '')).toEqual({ kind: 'zh-Hans' });
    expect(defaultTargetLanguage('', '没有写语言的中文页面正文')).toEqual({ kind: 'en' });
    expect(defaultTargetLanguage(undefined, 'An English page without lang')).toEqual({ kind: 'zh-Hans' });
  });
});

describe('page_act / page_tabs', () => {
  it('page_act：参数校验；click 带编号；fill 带 value；扩展机器码 → 失败说明', async () => {
    const center = new FakeCenter();
    center.handlers.act = (args) => ({ done: args.action, block: args.block ?? 77 });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    expect((await run(ctx, 'page_act', { action: 'hover', block: 3 })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_act', 'act_action_invalid'));
    expect((await run(ctx, 'page_act', { action: 'click' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_act', 'act_target_missing'));
    expect((await run(ctx, 'page_act', { action: 'fill', block: 4 })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_act', 'act_value_missing'));
    expect((await run(ctx, 'page_act', { action: 'click', block: 'button.primary' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_act', 'block_not_integer'));
    expect(center.calls).toHaveLength(0);

    expect((await run(ctx, 'page_act', { action: 'click', block: 12 })).spoken).toBe(PAGE_TOOL_TEXT.actDone('click', 12, undefined));
    expect(center.calls[0]!.args).toEqual({ action: 'click', block: 12 });
    expect((await run(ctx, 'page_act', { action: 'fill', text: '搜索框', value: 'transformer' })).spoken).toContain('已在 [77] 填入「transformer」');
    expect(center.calls[1]!.args).toEqual({ action: 'fill', text: '搜索框', value: 'transformer' });

    center.handlers.act = () => {
      throw new ReadingCompanionError('block_not_found', 'block=12');
    };
    expect((await run(ctx, 'page_act', { action: 'scroll_to', block: 12 })).spoken).toBe(
      PAGE_TOOL_TEXT.failed('page_act', readingCompanionErrorText('block_not_found')),
    );
    center.enabled = false;
    expect((await run(ctx, 'page_act', { action: 'scroll_to', block: 12 })).spoken).toBe(PAGE_TOOL_TEXT.failed('page_act', readingCompanionErrorText('disabled')));
  });

  it('page_tabs：list 渲染；activate 要 tab_id；open 只认 http(s)', async () => {
    const center = new FakeCenter();
    center.handlers.tabs_list = () => [
      { id: 3, title: '论文', url: 'https://arxiv.org/abs/1', active: true },
      { id: 9, title: '', url: 'https://example.com', active: false },
    ];
    center.handlers.tab_activate = (args) => ({ ok: true, tabId: args.tabId });
    center.handlers.goto = () => ({ tabId: 5 });
    const ctx = await buildCtx({ center, switches: ALL_ON });
    const list = (await run(ctx, 'page_tabs', { action: 'list' })).spoken;
    expect(list).toContain('[3] * 论文 — https://arxiv.org/abs/1');
    expect(list).toContain('[9] （无标题） — https://example.com');
    expect((await run(ctx, 'page_tabs', { action: 'activate' })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_tabs', 'tab_id_missing'));
    expect((await run(ctx, 'page_tabs', { action: 'activate', tab_id: 9 })).spoken).toBe(PAGE_TOOL_TEXT.tabActivated(9));
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'example.com']) {
      expect((await run(ctx, 'page_tabs', { action: 'open', url })).spoken).toBe(PAGE_TOOL_TEXT.badArgs('page_tabs', 'url_not_http'));
    }
    expect((await run(ctx, 'page_tabs', { action: 'open', url: 'https://example.com/a?b=1&c=2', new_tab: true })).spoken).toContain('已在新标签页打开');
    expect(center.calls.map((call) => [call.action, call.args])).toEqual([
      ['tabs_list', {}],
      ['tab_activate', { tabId: 9 }],
      ['goto', { url: 'https://example.com/a?b=1&c=2', newTab: true }],
    ]);
    center.handlers.goto = () => {
      throw new ReadingCompanionError('timeout', 'goto');
    };
    expect((await run(ctx, 'page_tabs', { action: 'open', url: 'https://example.com' })).spoken).toBe(
      PAGE_TOOL_TEXT.failed('page_tabs', readingCompanionErrorText('timeout')),
    );
  });
});

describe('授权：page_act / page_tabs 天生中风险', () => {
  it('标准档即使是老的前缀清单 / 空清单也先问；放手档不问；会话级授权后不问；能力页探针同口径', async () => {
    const ctx = await buildCtx({ center: new FakeCenter(), userPrompt: true, switches: ALL_ON });
    const gate = ctx.userPrompt;
    expect([...INHERENTLY_RISKY_TOOLS].sort()).toEqual(['page_act', 'page_tabs']);
    // 老库存着的旧清单（不含 page_*）
    ctx.configCenter.set('permission', 'riskyToolPrefixes', ['shell', 'file_write', 'run_agent', 'mcp_']);
    expect(gate.tier).toBe('standard');
    expect(gate.shouldConfirm('page_act', 's1')).toBe(true);
    expect(gate.shouldConfirm('page_tabs', 's1')).toBe(true);
    expect(gate.shouldConfirm('page_section_read', 's1')).toBe(false);
    expect(gate.shouldConfirm('page_translate', 's1')).toBe(false);
    ctx.configCenter.set('permission', 'riskyToolPrefixes', []);
    expect(gate.shouldConfirm('page_act', 's1')).toBe(true);
    // 能力页「需授权」与前台直调拒收走同一个探针
    expect(ctx.brain.toolExecutor.needsAuthorization('page_act')).toBe(true);
    expect(ctx.brain.toolExecutor.listTools().find((info) => info.name === 'page_tabs')?.needsAuthorization).toBe(true);
    expect(ctx.brain.toolExecutor.listTools().find((info) => info.name === 'page_section_read')?.needsAuthorization).toBe(false);

    ctx.configCenter.set('permission', 'tier', 'hands-off');
    expect(gate.shouldConfirm('page_act', 's1')).toBe(false);
    ctx.configCenter.set('permission', 'tier', 'cautious');
    expect(gate.shouldConfirm('page_section_read', 's1')).toBe(true);
    ctx.configCenter.set('permission', 'tier', 'standard');

    const pending = gate.requestAuthorization({ taskId: 't1', sessionId: 's1', toolName: 'page_act', argsRaw: '{"action":"click","block":12}' });
    const [prompt] = gate.list('s1');
    expect(prompt?.kind).toBe('authorize');
    expect(gate.respond(prompt!.id, { decision: 'session' })).toBe(true);
    expect(await pending).toBe('session');
    expect(gate.shouldConfirm('page_act', 's1')).toBe(false);
    expect(gate.shouldConfirm('page_act', 's2')).toBe(true);
  });
});
