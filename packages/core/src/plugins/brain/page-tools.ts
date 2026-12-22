/**
 * 浏览器伴读 · 后台工具（任务模型 ReAct；设计说明 docs/reading-companion.md §5，协议 @cpmo/protocol reading-companion.ts）。
 *
 * RFC 前后台分工：后台读长文、备讲解剧本、翻译、代操作；前台（O5 的 page_read / page_highlight / page_tour）一段一段讲。
 *
 * | 开关（brain-tools，默认全关） | 工具 |
 * |---|---|
 * | pageReadEnabled      | page_section_read（段落清单，带整数编号）、page_tour_prepare（备剧本，只存不显示） |
 * | pageTranslateEnabled | page_translate（只在用户明确要求时；正文发给任务模型端点，译文插回页面） |
 * | pageActEnabled       | page_act（click / fill / scroll_to）、page_tabs（list / activate / open）——中风险，见 user-prompt 的 INHERENTLY_RISKY_TOOLS |
 *
 * - 全部经 `ctx.readingCompanion.request()` 驱动扩展；元素一律用整数编号（扩展打的 data-cpmo-block），不用 CSS 选择器。
 * - 失败一律是机器码：扩展 / 连接失败 → ReadingCompanionError.code → model-text.ts 的 readingCompanionErrorText；
 *   参数 / 翻译失败 → 本文件的 PageArgError / PageTranslateIssue 码。给模型看的话只在 PAGE_TOOL_TEXT 一处渲染。
 * - 取消（context.signal）：已触发就原样抛出，执行器折叠为 [已取消]，不报「失败」。
 * - 翻译走大脑自己的一次性调用（BrainCenter.completeOnce：任务模型端点与密钥，不进 ReAct 历史），分批 JSON 进出，
 *   结果只回计数（译文已经插进页面，不回填 ReAct 上下文）。
 * - 结果按字节预算渲染（段落 / 标签页 / 控件清单放不下就少列几条、分页行如实报到哪），不靠执行器截断砍掉分页行。
 */
import type { Context } from 'cordis';
import {
  READING_COMPANION_NAMESPACE,
  type BrainToolAvailability,
  type ReadingCompanionAction,
  type ReadingCompanionControl,
  type ReadingCompanionErrorCode,
  type ReadingCompanionPageRead,
  type ReadingCompanionSectionItem,
  type ReadingCompanionSectionRead,
  type ReadingCompanionTab,
  type ToolDefinition,
} from '@cpmo/protocol';
import {
  READING_COMPANION_PREPARED_TOUR_TTL_MS,
  isReadingCompanionError,
  normalizeTourSteps,
  type ReadingCompanionCenter,
} from '../reading-companion';
import { readingCompanionErrorText } from '../reading-companion/model-text';
import { extractJson, type CompleteOnceOptions } from './complete-once';
import type { LlmMessage } from './index';
import type { BrainTool, BrainToolContext, BrainToolResult } from './tools';

export const PAGE_SECTION_READ_TOOL_NAME = 'page_section_read';
export const PAGE_TOUR_PREPARE_TOOL_NAME = 'page_tour_prepare';
export const PAGE_TRANSLATE_TOOL_NAME = 'page_translate';
export const PAGE_ACT_TOOL_NAME = 'page_act';
export const PAGE_TABS_TOOL_NAME = 'page_tabs';

/** 读类工具结果上限（字节）：长文段落清单 / 标签页 / 控件清单；预算内渲染，不靠截断。 */
export const PAGE_READ_MAX_RESULT_BYTES = 6_144;
/** page_section_read 每次缺省列几段（扩展侧上限 80）。 */
export const PAGE_SECTION_DEFAULT_LIMIT = 20;
/** section_read 分页上限（与扩展 LIMITS.sectionLimitMax 一致）。 */
export const PAGE_SECTION_MAX_LIMIT = 80;
/** 一次翻译最多译几段（scope=all 的正文上限）。 */
export const PAGE_TRANSLATE_MAX_PARAGRAPHS = 60;
/** 每批最多几段。 */
export const PAGE_TRANSLATE_BATCH_ITEMS = 15;
/** 每批原文字符预算（控制单次模型调用时长；单段超预算自成一批）。 */
export const PAGE_TRANSLATE_BATCH_CHARS = 3_000;
/** 单批模型调用时限。 */
export const PAGE_TRANSLATE_BATCH_TIMEOUT_MS = 120_000;
/** 连续几批失败（模型出错 / 一段都没贴上）就停。 */
export const PAGE_TRANSLATE_MAX_FAILED_STREAK = 2;
/** fill 写入值上限（字符）。 */
const PAGE_ACT_VALUE_MAX_CHARS = 2_000;
/** 目标可见文字上限（与扩展 LIMITS.textMatch 一致）。 */
const PAGE_ACT_TEXT_MAX_CHARS = 400;
/** 自定义目标语言名上限。 */
const TARGET_LANGUAGE_MAX_CHARS = 40;

/** 结果渲染里各字段的截取长度（字符）。 */
const CLIP = { moduleLine: 40, tabTitle: 40, tabUrl: 80, control: 40, echo: 40, tourStep: 24 } as const;

/** 用户可见的翻页剧本有效期（分钟），给模型的提示用。 */
const PREPARED_TOUR_TTL_MINUTES = Math.round(READING_COMPANION_PREPARED_TOUR_TTL_MS / 60_000);

/** 翻译目标语言：缺省按页面语言挑；用户点名的语言原样传给模型。 */
type TargetLanguage = { kind: 'zh-Hans' } | { kind: 'en' } | { kind: 'custom'; name: string };

/** 参数错误（机器码；文案见 PAGE_TOOL_TEXT.argError）。 */
export type PageArgError =
  | 'block_not_integer'
  | 'offset_not_integer'
  | 'limit_out_of_range'
  | 'steps_missing'
  | 'steps_empty'
  | 'scope_invalid'
  | 'paragraph_needs_block'
  | 'target_language_invalid'
  | 'act_action_invalid'
  | 'act_target_missing'
  | 'act_text_invalid'
  | 'act_value_missing'
  | 'tabs_action_invalid'
  | 'tab_id_missing'
  | 'url_not_http';

/** 翻译批次失败的机器码（结果里只报第一种原因）。 */
export type PageTranslateIssue = 'model_failed' | 'bad_output' | 'not_applied';

// ─────────────────────────────────────────────────────────────
// 给模型 / 能力页看的话（只在这里；业务逻辑只用机器码与数字）
// ─────────────────────────────────────────────────────────────

const ARG_ERROR_TEXT: Readonly<Record<PageArgError, string>> = {
  block_not_integer: 'block 要是页面读取结果里的整数编号（如 12），不要传选择器或文字。',
  offset_not_integer: 'offset 要是不小于 0 的整数。',
  limit_out_of_range: `limit 要是 1–${PAGE_SECTION_MAX_LIMIT} 的整数。`,
  steps_missing: 'steps 要是数组：[{block: 段落编号, note: 一两句讲解}]。',
  steps_empty: '剧本里没有有效的一步：每步要有 page_section_read 给的整数编号 block 和一两句 note。',
  scope_invalid: 'scope 只能是 paragraph / all / clear。',
  paragraph_needs_block: 'scope=paragraph 要给 block（page_section_read 里的段落编号）；要译整页用 scope=all。',
  target_language_invalid: `target_language 要是不超过 ${TARGET_LANGUAGE_MAX_CHARS} 字的语言名（如「日语」「English」）。`,
  act_action_invalid: 'action 只能是 click / fill / scroll_to。',
  act_target_missing: '要给 block（page_section_read 的编号，按钮 / 输入框用 controls=true 列出的编号）或 text（目标的可见文字）。',
  act_text_invalid: `text 要是不超过 ${PAGE_ACT_TEXT_MAX_CHARS} 字的可见文字。`,
  act_value_missing: `fill 要给 value（要填入的文字，不超过 ${PAGE_ACT_VALUE_MAX_CHARS} 字）。`,
  tabs_action_invalid: 'action 只能是 list / activate / open。',
  tab_id_missing: 'activate 要给 tab_id（page_tabs list 列出的整数 id）。',
  url_not_http: 'open 只能打开 http:// 或 https:// 网址。',
};

const TRANSLATE_ISSUE_TEXT: Readonly<Record<PageTranslateIssue, string>> = {
  model_failed: '任务模型调用失败',
  bad_output: '任务模型没按格式回译文',
  not_applied: '译文贴不回页面（页面可能已刷新或跳转）',
};

const LANGUAGE_NAME = { 'zh-Hans': '简体中文', en: 'English' } as const;

const TAG_LABEL: Readonly<Record<string, string>> = { li: '列表', blockquote: '引用', pre: '代码', figcaption: '图注' };

export const PAGE_TOOL_TEXT = {
  failed: (tool: string, reason: string): string => `[工具失败] ${tool}：${reason}`,
  badArgs: (tool: string, code: PageArgError): string => `[参数错误] ${tool}：${ARG_ERROR_TEXT[code]}`,
  availability: {
    missing: '浏览器伴读插件未装配',
    disabled: '浏览器伴读未启用（「设置 › 浏览器伴读」里的「启用浏览器伴读」开关）',
    notConnected: '浏览器伴读已启用，但 Chrome 扩展没连上（到「设置 › 浏览器伴读」导出扩展，再到 chrome://extensions 加载）',
    connected: '浏览器扩展已连接',
    reconnecting: '浏览器扩展近期在线（正在自动重连）',
  },
  overview: (page: ReadingCompanionPageRead): string[] => [
    `页面：${page.title || '（无标题）'}`,
    `地址：${page.url}`,
    ...(page.lang !== undefined && page.lang !== '' ? [`语言：${page.lang}`] : []),
    ...(page.blocks.length > 0 ? [`模块（${page.blocks.length} 个，编号 标题）：`] : []),
  ],
  moduleLine: (block: number, label: string): string => `[${block}] ${label}`,
  paragraphHeader: (rootBlock: number | undefined): string => (rootBlock !== undefined ? `区块 [${rootBlock}] 的段落：` : '正文段落：'),
  paragraphLine: (item: ReadingCompanionSectionItem): string => `[${item.block}] ${TAG_LABEL[item.tag] ?? item.tag}: ${item.text}`,
  noParagraphs: '这里没有读到正文段落（页面可能还没加载完，或内容在图片 / 画布里）。',
  pager: (from: number, to: number, total: number): string =>
    total === 0 ? '共 0 段' : `第 ${from}–${to} 段 / 共 ${total} 段${to < total ? `（后面还有：offset=${to} 接着读）` : ''}`,
  pastEnd: (total: number): string => `已经读到最后了（共 ${total} 段）。`,
  shortPage: '注意：整页正文段落很少，页面可能只加载或转换了开头部分（如 arXiv 的 HTML 版）；如实告诉用户。',
  sectionGuide: '编号用于 page_tour_prepare 的 steps.block；只有用户明确要求才用 page_translate。',
  controlsHeader: (count: number): string => `可操作元素（${count} 个，编号 类型 文字），给 page_act 用：`,
  controlLine: (control: ReadingCompanionControl): string =>
    `[${control.block}] ${control.tag}${control.type !== '' ? `/${control.type}` : ''}${control.text !== '' ? ` ${control.text}` : ''}`,
  noControls: '页面上没有读到可操作的元素。',
  listedOf: (shown: number, total: number): string => (shown < total ? `（只列了前 ${shown} 个，共 ${total} 个）` : ''),
  tourPrepared: (steps: Array<{ block?: number; note?: string }>, dropped: number): string =>
    `讲解剧本已备好（${steps.length} 步：${steps
      .map((step) => `[${step.block ?? '?'}]${step.note !== undefined ? ` ${clipText(step.note, CLIP.tourStep)}` : ''}`)
      .join('；')}）${dropped > 0 ? `；另有 ${dropped} 步无效已丢弃` : ''}。没有在网页上显示任何东西。` +
    `结论里告诉用户：说「开始讲」，语音助手就会用 page_tour start 按这个剧本一段段边讲边高亮（不用报编号）。剧本 ${PREPARED_TOUR_TTL_MINUTES} 分钟内有效。`,
  translateSystem: (language: string): string =>
    `你是专业译者。把输入数组里每一段的 text 翻译成${language}：术语准确，人名、专有名词、缩写、代码、公式保留原文，不增不删。` +
    '只输出 JSON 数组，每个元素是 {"block": 原编号, "translation": "译文"}，一段一个、编号照抄输入；不要输出数组以外的任何内容。',
  languageName: (target: TargetLanguage): string => (target.kind === 'custom' ? target.name : LANGUAGE_NAME[target.kind]),
  translateNothing: '这里没有可翻译的正文段落（标题和很短的段落不译）。',
  translateDone: (input: {
    applied: number;
    selected: number;
    total: number;
    language: string;
    capped: boolean;
    issue?: PageTranslateIssue;
    issueDetail?: string;
    stopped: boolean;
  }): string =>
    [
      `已译 ${input.applied}/${input.selected} 段（译成${input.language}），译文插在原文下面，用户可以对照着看。`,
      input.capped ? `正文共 ${input.total} 段，一次最多译 ${PAGE_TRANSLATE_MAX_PARAGRAPHS} 段，后面的没译。` : '',
      input.issue !== undefined
        ? `有些段落没译成：${TRANSLATE_ISSUE_TEXT[input.issue]}${input.issueDetail !== undefined ? `（${input.issueDetail}）` : ''}${input.stopped ? '，已停止' : ''}。`
        : '',
      '结论里一句话说清译了多少段即可，不要复述译文。',
    ]
      .filter((line) => line !== '')
      .join(''),
  translateFailed: (issue: PageTranslateIssue, detail: string | undefined): string =>
    `${TRANSLATE_ISSUE_TEXT[issue]}${detail !== undefined ? `（${detail}）` : ''}，一段也没译成。`,
  translateCleared: (removed: number): string => (removed > 0 ? `已清掉页面上 ${removed} 段译文。` : '页面上没有译文要清。'),
  actDone: (action: 'click' | 'fill' | 'scroll_to', block: number | undefined, value: string | undefined): string => {
    const where = block !== undefined ? `[${block}]` : '目标';
    switch (action) {
      case 'click':
        return `已点击 ${where}。页面可能变了：接着操作前先重新读页面拿新编号。`;
      case 'fill':
        return `已在 ${where} 填入「${clipText(value ?? '', CLIP.echo)}」。`;
      default:
        return `已滚动到 ${where}。`;
    }
  },
  tabsHeader: (count: number): string => `浏览器标签页（${count} 个，id 标题 地址；* = 当前页）：`,
  tabLine: (tab: ReadingCompanionTab): string =>
    `[${tab.id}]${tab.active ? ' *' : ''} ${clipText(tab.title, CLIP.tabTitle) || '（无标题）'} — ${clipText(tab.url, CLIP.tabUrl)}`,
  noTabs: '没有读到标签页。',
  tabActivated: (tabId: number): string => `已切到标签页 ${tabId}。`,
  tabOpened: (url: string, newTab: boolean): string => `已${newTab ? '在新标签页' : '在当前标签页'}打开 ${clipText(url, CLIP.tabUrl)}。`,
} as const;

// ─────────────────────────────────────────────────────────────
// 依赖与通用件
// ─────────────────────────────────────────────────────────────

export interface PageToolDeps {
  /** 一次性调任务模型（BrainCenter.completeOnce：任务模型端点与密钥，不进 ReAct、不进任务列表）。 */
  complete(messages: LlmMessage[], options: CompleteOnceOptions): Promise<string>;
}

function centerOf(ctx: Context): ReadingCompanionCenter | undefined {
  return ctx.readingCompanion as ReadingCompanionCenter | undefined;
}

/** 可用性：插件缺席 / 总开关关 → unavailable（直达 reading-companion.enabled）；开着但扩展不在线 → unavailable（另一句话）。 */
export function pageToolAvailability(ctx: Context): BrainToolAvailability {
  const center = centerOf(ctx);
  const config = { namespace: READING_COMPANION_NAMESPACE, key: 'enabled' };
  if (center === undefined) return { status: 'unavailable', detail: PAGE_TOOL_TEXT.availability.missing, config };
  if (!center.enabled) return { status: 'unavailable', detail: PAGE_TOOL_TEXT.availability.disabled, config };
  if (!center.recentlyAlive) {
    return { status: 'unavailable', detail: PAGE_TOOL_TEXT.availability.notConnected, config: { namespace: READING_COMPANION_NAMESPACE } };
  }
  return { status: 'ok', detail: center.connected ? PAGE_TOOL_TEXT.availability.connected : PAGE_TOOL_TEXT.availability.reconnecting };
}

function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

/** 整数入参（模型常把数字写成字符串 "12"）：缺省 → undefined；非整数 → null。 */
function intArg(value: unknown, min: number): number | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+\s*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null;
}

function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function boolArg(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * 按字节预算拼结果：head / tail 必留，body 能放几行放几行（按顺序，放不下的丢弃）。返回正文与实际放进去的行数。
 * 让分页行如实报「列到第几段」，而不是被执行器的截断砍掉。
 */
function fitLines(head: string[], body: string[], tail: (shown: number) => string[], budgetBytes: number): { text: string; shown: number } {
  const bytes = (lines: string[]): number => Buffer.byteLength(lines.join('\n'), 'utf8');
  let shown = body.length;
  for (;;) {
    const lines = [...head, ...body.slice(0, shown), ...tail(shown)];
    if (shown === 0 || bytes(lines) <= budgetBytes) return { text: lines.join('\n'), shown };
    shown -= 1;
  }
}

/** 请求扩展；结果只做形状兜底。 */
async function call<T>(center: ReadingCompanionCenter, action: ReadingCompanionAction, args: Record<string, unknown>, context: BrainToolContext): Promise<T> {
  return center.request<T>(action, args, context.signal !== undefined ? { signal: context.signal } : {});
}

/**
 * 统一收口：插件缺席按「未启用」答；ReadingCompanionError → 机器码的说明；取消原样抛（执行器折叠为 [已取消]）；
 * 其它异常也原样抛（执行器折叠为 [工具失败] + 原文）。
 */
async function guarded(
  ctx: Context,
  name: string,
  context: BrainToolContext,
  run: (center: ReadingCompanionCenter) => Promise<BrainToolResult>,
): Promise<BrainToolResult> {
  const center = centerOf(ctx);
  if (center === undefined) return { spoken: PAGE_TOOL_TEXT.failed(name, readingCompanionErrorText('disabled')) };
  try {
    return await run(center);
  } catch (error) {
    if (isAborted(context.signal)) throw error;
    if (isReadingCompanionError(error)) return { spoken: failedFor(name, error.code) };
    throw error;
  }
}

/** 单独成函数：await 之后 TS 仍按之前的收窄判断 signal.aborted。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason as unknown;
  return reason instanceof Error ? reason : new Error('aborted');
}

function failedFor(name: string, code: ReadingCompanionErrorCode): string {
  return PAGE_TOOL_TEXT.failed(name, readingCompanionErrorText(code));
}

function sectionItems(raw: unknown): ReadingCompanionSectionRead {
  const record = raw !== null && typeof raw === 'object' ? (raw as Partial<ReadingCompanionSectionRead>) : {};
  const items = Array.isArray(record.items)
    ? record.items.filter(
        (item): item is ReadingCompanionSectionItem =>
          item !== null && typeof item === 'object' && Number.isInteger(item.block) && typeof item.text === 'string' && typeof item.tag === 'string',
      )
    : [];
  return {
    ...(typeof record.root === 'number' ? { root: record.root } : {}),
    offset: typeof record.offset === 'number' ? record.offset : 0,
    total: typeof record.total === 'number' ? record.total : items.length,
    items,
    ...(record.note === 'short_page' ? { note: 'short_page' as const } : {}),
  };
}

function pageShape(raw: unknown): ReadingCompanionPageRead {
  const record = raw !== null && typeof raw === 'object' ? (raw as Partial<ReadingCompanionPageRead>) : {};
  return {
    title: typeof record.title === 'string' ? record.title : '',
    url: typeof record.url === 'string' ? record.url : '',
    blocks: Array.isArray(record.blocks)
      ? record.blocks
          .filter((item) => item !== null && typeof item === 'object' && Number.isInteger(item.block))
          .map((item) => ({ block: item.block, heading: typeof item.heading === 'string' ? item.heading : '', text: typeof item.text === 'string' ? item.text : '' }))
      : [],
    paragraphs: typeof record.paragraphs === 'number' ? record.paragraphs : 0,
    ...(typeof record.lang === 'string' ? { lang: record.lang } : {}),
    ...(Array.isArray(record.interactive)
      ? {
          interactive: record.interactive
            .filter((control) => control !== null && typeof control === 'object' && Number.isInteger(control.block))
            .map((control) => ({
              block: control.block,
              tag: typeof control.tag === 'string' ? control.tag : '',
              type: typeof control.type === 'string' ? control.type : '',
              text: typeof control.text === 'string' ? control.text : '',
            })),
        }
      : {}),
  };
}

// ─────────────────────────────────────────────────────────────
// page_section_read
// ─────────────────────────────────────────────────────────────

export const PAGE_SECTION_READ_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: PAGE_SECTION_READ_TOOL_NAME,
    description:
      '浏览器伴读：列出用户当前网页某区域的段落，每段一个整数编号（缺省 = 正文；不带 block 的第一页还附标题、地址和模块清单）。' +
      '长文伴读、备讲解剧本前先用它拿编号；controls=true 改列可操作元素（按钮 / 输入框 / 链接）的编号，给 page_act 用。',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'integer', description: '只看这个区块（模块清单里的编号）；缺省 = 正文' },
        offset: { type: 'integer', description: '从第几段起（0 起；接着读用上次给的 offset）' },
        limit: { type: 'integer', description: `列几段（缺省 ${PAGE_SECTION_DEFAULT_LIMIT}，最多 ${PAGE_SECTION_MAX_LIMIT}）` },
        controls: { type: 'boolean', description: 'true = 列可操作元素而不是段落' },
      },
    },
  },
} as const satisfies ToolDefinition;

function createSectionReadTool(ctx: Context): BrainTool {
  const name = PAGE_SECTION_READ_TOOL_NAME;
  return {
    definition: PAGE_SECTION_READ_TOOL_DEFINITION,
    maxResultBytes: PAGE_READ_MAX_RESULT_BYTES,
    availability: () => pageToolAvailability(ctx),
    async execute(args, context) {
      const block = intArg(args.block, 1);
      if (block === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'block_not_integer') };
      const offset = intArg(args.offset, 0);
      if (offset === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'offset_not_integer') };
      const limit = intArg(args.limit, 1);
      if (limit === null || (limit !== undefined && limit > PAGE_SECTION_MAX_LIMIT)) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'limit_out_of_range') };
      return guarded(ctx, name, context, async (center) => {
        if (boolArg(args.controls)) {
          const page = pageShape(await call(center, 'page_read', { interactive: true }, context));
          const controls = page.interactive ?? [];
          if (controls.length === 0) return { spoken: PAGE_TOOL_TEXT.noControls };
          const lines = controls.map((control) => PAGE_TOOL_TEXT.controlLine({ ...control, text: clipText(control.text, CLIP.control) }));
          const { text } = fitLines([PAGE_TOOL_TEXT.controlsHeader(controls.length)], lines, (shown) => [PAGE_TOOL_TEXT.listedOf(shown, controls.length)].filter(Boolean), PAGE_READ_MAX_RESULT_BYTES);
          return { spoken: text };
        }
        const head: string[] = [];
        // 不带 block 的第一页：顺带页面概览（一次调用拿到全貌）
        if (block === undefined && (offset ?? 0) === 0) {
          const page = pageShape(await call(center, 'page_read', {}, context));
          head.push(...PAGE_TOOL_TEXT.overview(page));
          for (const item of page.blocks) {
            const label = clipText(item.heading !== '' ? item.heading : item.text, CLIP.moduleLine);
            head.push(PAGE_TOOL_TEXT.moduleLine(item.block, label));
          }
        }
        const section = sectionItems(
          await call(
            center,
            'section_read',
            {
              ...(block !== undefined ? { block } : {}),
              offset: offset ?? 0,
              limit: limit ?? PAGE_SECTION_DEFAULT_LIMIT,
            },
            context,
          ),
        );
        if (section.total === 0 || section.items.length === 0) {
          const tail = [section.total === 0 ? PAGE_TOOL_TEXT.noParagraphs : PAGE_TOOL_TEXT.pastEnd(section.total)];
          if (section.note === 'short_page') tail.push(PAGE_TOOL_TEXT.shortPage);
          return { spoken: [...head, ...tail].join('\n') };
        }
        head.push(PAGE_TOOL_TEXT.paragraphHeader(section.root));
        const lines = section.items.map((item) => PAGE_TOOL_TEXT.paragraphLine(item));
        const { text } = fitLines(
          head,
          lines,
          (shown) => [
            PAGE_TOOL_TEXT.pager(section.offset + 1, section.offset + shown, section.total),
            ...(section.note === 'short_page' ? [PAGE_TOOL_TEXT.shortPage] : []),
            PAGE_TOOL_TEXT.sectionGuide,
          ],
          PAGE_READ_MAX_RESULT_BYTES,
        );
        return { spoken: text };
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────
// page_tour_prepare
// ─────────────────────────────────────────────────────────────

export const PAGE_TOUR_PREPARE_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: PAGE_TOUR_PREPARE_TOOL_NAME,
    description:
      '浏览器伴读：给前台语音助手备好讲解剧本（2–12 步，每步 block = page_section_read 的编号、note = 一两句要念出来的讲解），只存剧本、不改网页。' +
      '备好后在结论里告诉用户：说「开始讲」，语音助手就按剧本一段段边讲边高亮。',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: '按讲解顺序排列',
          items: {
            type: 'object',
            properties: {
              block: { type: 'integer', description: '段落 / 模块编号' },
              note: { type: 'string', description: '这一步要念的讲解（一两句，口语）' },
            },
            required: ['block', 'note'],
          },
        },
      },
      required: ['steps'],
    },
  },
} as const satisfies ToolDefinition;

function createTourPrepareTool(ctx: Context): BrainTool {
  const name = PAGE_TOUR_PREPARE_TOOL_NAME;
  return {
    definition: PAGE_TOUR_PREPARE_TOOL_DEFINITION,
    availability: () => pageToolAvailability(ctx),
    async execute(args, context) {
      let raw: unknown = args.steps;
      // 小模型常把数组写成 JSON 字符串
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw) as unknown;
        } catch {
          return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'steps_missing') };
        }
      }
      if (!Array.isArray(raw)) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'steps_missing') };
      const steps = normalizeTourSteps(raw);
      if (steps.length === 0) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'steps_empty') };
      // 坏步丢弃、超 12 步截断（normalizeTourSteps）：如实告诉模型丢了几步
      const dropped = raw.length - steps.length;
      return guarded(ctx, name, context, async (center) => {
        if (!center.enabled) return { spoken: failedFor(name, 'disabled') };
        center.setPreparedTour(steps);
        return { spoken: PAGE_TOOL_TEXT.tourPrepared(steps, dropped) };
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────
// page_translate
// ─────────────────────────────────────────────────────────────

export const PAGE_TRANSLATE_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: PAGE_TRANSLATE_TOOL_NAME,
    description:
      '浏览器伴读：把用户当前网页的段落译好、译文插在原文下面。只在用户明确要求翻译时用，不要主动翻译。' +
      `scope=paragraph 只译 block 那段（page_section_read 的编号）；all 译正文（或 block 区块）前 ${PAGE_TRANSLATE_MAX_PARAGRAPHS} 段；clear 清掉译文。` +
      'target_language 缺省：中文页译成英文，其它译成简体中文。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['paragraph', 'all', 'clear'] },
        block: { type: 'integer', description: '段落编号（paragraph 必填）；all 时可选，限定区块' },
        target_language: { type: 'string', description: '用户点名的目标语言（如「日语」）；缺省自动' },
      },
      required: ['scope'],
    },
  },
} as const satisfies ToolDefinition;

interface TranslateItem {
  block: number;
  text: string;
}

/** 缺省目标语言：页面 lang 是中文 → 英文；有别的 lang → 简体中文；没写 lang 按正文里汉字多不多判。 */
export function defaultTargetLanguage(lang: string | undefined, sample: string): TargetLanguage {
  const normalized = (lang ?? '').trim().toLowerCase();
  if (normalized.startsWith('zh')) return { kind: 'en' };
  if (normalized !== '') return { kind: 'zh-Hans' };
  const han = (sample.match(/\p{Script=Han}/gu) ?? []).length;
  const letters = (sample.match(/\p{L}/gu) ?? []).length;
  return letters > 0 && han / letters > 0.3 ? { kind: 'en' } : { kind: 'zh-Hans' };
}

/** 按条数 + 字符预算切批（单段超预算自成一批）。 */
export function batchTranslateItems(items: TranslateItem[], maxItems = PAGE_TRANSLATE_BATCH_ITEMS, maxChars = PAGE_TRANSLATE_BATCH_CHARS): TranslateItem[][] {
  const batches: TranslateItem[][] = [];
  let current: TranslateItem[] = [];
  let chars = 0;
  for (const item of items) {
    const size = Array.from(item.text).length;
    if (current.length > 0 && (current.length >= maxItems || chars + size > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * 模型产物 → [{block, translation}]（容忍围栏、{items:[…]} 外壳、按位置的字符串数组）；只认本批的编号。
 * 解析不了 / 一条都对不上 = 空数组（调用方记 bad_output）。
 */
export function parseTranslations(content: string, batch: TranslateItem[]): Array<{ block: number; translation: string }> {
  let parsed: unknown;
  try {
    parsed = extractJson(content);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object'
      ? ((parsed as Record<string, unknown>).items ?? (parsed as Record<string, unknown>).translations)
      : undefined;
  if (!Array.isArray(list)) return [];
  const wanted = new Set(batch.map((item) => item.block));
  const out = new Map<number, string>();
  list.forEach((entry, index) => {
    let block: number | undefined;
    let translation: string | undefined;
    if (typeof entry === 'string') {
      block = list.length === batch.length ? batch[index]?.block : undefined;
      translation = entry;
    } else if (entry !== null && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const id = typeof record.block === 'number' ? record.block : typeof record.block === 'string' ? Number(record.block) : NaN;
      block = Number.isInteger(id) ? id : undefined;
      translation = typeof record.translation === 'string' ? record.translation : undefined;
    }
    const text = translation?.trim() ?? '';
    if (block === undefined || !wanted.has(block) || text === '' || out.has(block)) return;
    out.set(block, text);
  });
  return [...out].map(([block, translation]) => ({ block, translation }));
}

function translateLanguage(args: Record<string, unknown>): TargetLanguage | undefined | null {
  const raw = args.target_language;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name === '' || Array.from(name).length > TARGET_LANGUAGE_MAX_CHARS || /[{}[\]<>]/.test(name)) return null;
  return { kind: 'custom', name };
}

function createTranslateTool(ctx: Context, deps: PageToolDeps): BrainTool {
  const name = PAGE_TRANSLATE_TOOL_NAME;
  return {
    definition: PAGE_TRANSLATE_TOOL_DEFINITION,
    availability: () => pageToolAvailability(ctx),
    async execute(args, context) {
      const scope = args.scope;
      if (scope !== 'paragraph' && scope !== 'all' && scope !== 'clear') return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'scope_invalid') };
      if (scope === 'clear') {
        return guarded(ctx, name, context, async (center) => {
          const result = await call<{ removed?: unknown }>(center, 'translate_clear', {}, context);
          const removed = typeof result?.removed === 'number' ? result.removed : 0;
          return { spoken: PAGE_TOOL_TEXT.translateCleared(removed) };
        });
      }
      const block = intArg(args.block, 1);
      if (block === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'block_not_integer') };
      if (scope === 'paragraph' && block === undefined) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'paragraph_needs_block') };
      const requested = translateLanguage(args);
      if (requested === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'target_language_invalid') };
      return guarded(ctx, name, context, async (center) => {
        const section = sectionItems(
          await call(
            center,
            'section_read',
            { ...(block !== undefined ? { block } : {}), full: true, offset: 0, limit: PAGE_TRANSLATE_MAX_PARAGRAPHS },
            context,
          ),
        );
        // paragraph 点名的那段照译（哪怕是标题）；all 跳过标题（插在标题下面破坏版式，信息量也低）
        const items: TranslateItem[] = section.items
          .filter((item) => item.text.trim() !== '' && (scope === 'paragraph' || !/^h[1-6]$/.test(item.tag)))
          .map((item) => ({ block: item.block, text: item.text }));
        if (items.length === 0) return { spoken: PAGE_TOOL_TEXT.translateNothing };
        let language = requested;
        if (language === undefined) {
          const page = pageShape(await call(center, 'page_read', {}, context));
          language = defaultTargetLanguage(page.lang, items.map((item) => item.text).join(' ').slice(0, 2_000));
        }
        const languageName = PAGE_TOOL_TEXT.languageName(language);
        const system = PAGE_TOOL_TEXT.translateSystem(languageName);
        let applied = 0;
        let streak = 0;
        let issue: PageTranslateIssue | undefined;
        let issueDetail: string | undefined;
        let stopped = false;
        const note = (kind: PageTranslateIssue, detail?: string): void => {
          if (issue !== undefined) return;
          issue = kind;
          if (detail !== undefined && detail !== '') issueDetail = clipText(detail, 120);
        };
        for (const batch of batchTranslateItems(items)) {
          if (isAborted(context.signal)) throw abortReason(context.signal);
          let content: string;
          try {
            content = await deps.complete(
              [
                { role: 'system', content: system },
                { role: 'user', content: JSON.stringify(batch) },
              ],
              { timeoutMs: PAGE_TRANSLATE_BATCH_TIMEOUT_MS, ...(context.signal !== undefined ? { signal: context.signal } : {}) },
            );
          } catch (error) {
            if (isAborted(context.signal)) throw error;
            note('model_failed', error instanceof Error ? error.message : String(error));
            if (++streak >= PAGE_TRANSLATE_MAX_FAILED_STREAK) {
              stopped = true;
              break;
            }
            continue;
          }
          const translations = parseTranslations(content, batch);
          if (translations.length === 0) {
            note('bad_output');
            if (++streak >= PAGE_TRANSLATE_MAX_FAILED_STREAK) {
              stopped = true;
              break;
            }
            continue;
          }
          const result = await call<{ applied?: unknown }>(center, 'translate_apply', { items: translations }, context);
          const count = typeof result?.applied === 'number' ? result.applied : 0;
          applied += count;
          if (count === 0) {
            note('not_applied');
            if (++streak >= PAGE_TRANSLATE_MAX_FAILED_STREAK) {
              stopped = true;
              break;
            }
          } else {
            streak = 0;
          }
        }
        if (applied === 0) return { spoken: PAGE_TOOL_TEXT.failed(name, PAGE_TOOL_TEXT.translateFailed(issue ?? 'bad_output', issueDetail)) };
        return {
          spoken: PAGE_TOOL_TEXT.translateDone({
            applied,
            selected: items.length,
            total: section.total,
            language: languageName,
            capped: section.total > section.offset + section.items.length,
            ...(issue !== undefined ? { issue } : {}),
            ...(issueDetail !== undefined ? { issueDetail } : {}),
            stopped,
          }),
        };
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────
// page_act / page_tabs（中风险：标准档也先弹授权卡，见 user-prompt INHERENTLY_RISKY_TOOLS）
// ─────────────────────────────────────────────────────────────

export const PAGE_ACT_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: PAGE_ACT_TOOL_NAME,
    description:
      '浏览器伴读：在用户当前网页上代操作——click 点击、fill 往输入框填 value、scroll_to 滚动到那里。' +
      '目标给 block（page_section_read 的编号；按钮 / 输入框用 controls=true 列出的编号）或 text（目标的可见文字）。执行前可能先弹授权卡；用户没要求就别动他的页面。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'fill', 'scroll_to'] },
        block: { type: 'integer', description: '目标编号' },
        text: { type: 'string', description: '没有编号时：目标的可见文字' },
        value: { type: 'string', description: 'fill 要填入的文字' },
      },
      required: ['action'],
    },
  },
} as const satisfies ToolDefinition;

function createActTool(ctx: Context): BrainTool {
  const name = PAGE_ACT_TOOL_NAME;
  return {
    definition: PAGE_ACT_TOOL_DEFINITION,
    availability: () => pageToolAvailability(ctx),
    async execute(args, context) {
      const action = args.action;
      if (action !== 'click' && action !== 'fill' && action !== 'scroll_to') return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'act_action_invalid') };
      const block = intArg(args.block, 1);
      if (block === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'block_not_integer') };
      const rawText = args.text;
      if (rawText !== undefined && rawText !== null && typeof rawText !== 'string') return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'act_text_invalid') };
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (Array.from(text).length > PAGE_ACT_TEXT_MAX_CHARS) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'act_text_invalid') };
      if (block === undefined && text === '') return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'act_target_missing') };
      const value = stringArg(args.value) ?? (typeof args.value === 'number' ? String(args.value) : undefined);
      if (action === 'fill' && (value === undefined || Array.from(value).length > PAGE_ACT_VALUE_MAX_CHARS)) {
        return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'act_value_missing') };
      }
      return guarded(ctx, name, context, async (center) => {
        const result = await call<{ block?: unknown }>(
          center,
          'act',
          { action, ...(block !== undefined ? { block } : {}), ...(text !== '' ? { text } : {}), ...(action === 'fill' ? { value } : {}) },
          context,
        );
        const acted = typeof result?.block === 'number' && Number.isInteger(result.block) ? result.block : block;
        return { spoken: PAGE_TOOL_TEXT.actDone(action, acted, value) };
      });
    },
  };
}

export const PAGE_TABS_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: PAGE_TABS_TOOL_NAME,
    description:
      '浏览器伴读：list 列出用户浏览器的标签页；activate 切到 tab_id 那页；open 打开 http(s) 网址（new_tab=true 新开，缺省在当前页跳转）。执行前可能先弹授权卡。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'activate', 'open'] },
        tab_id: { type: 'integer', description: 'activate：list 给的 id' },
        url: { type: 'string', description: 'open：http(s) 网址' },
        new_tab: { type: 'boolean', description: 'open：true = 新开标签页' },
      },
      required: ['action'],
    },
  },
} as const satisfies ToolDefinition;

function tabsShape(raw: unknown): ReadingCompanionTab[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (tab): tab is ReadingCompanionTab => tab !== null && typeof tab === 'object' && Number.isInteger((tab as ReadingCompanionTab).id),
  ).map((tab) => ({ id: tab.id, title: typeof tab.title === 'string' ? tab.title : '', url: typeof tab.url === 'string' ? tab.url : '', active: tab.active === true }));
}

function createTabsTool(ctx: Context): BrainTool {
  const name = PAGE_TABS_TOOL_NAME;
  return {
    definition: PAGE_TABS_TOOL_DEFINITION,
    maxResultBytes: PAGE_READ_MAX_RESULT_BYTES,
    availability: () => pageToolAvailability(ctx),
    async execute(args, context) {
      const action = args.action;
      if (action !== 'list' && action !== 'activate' && action !== 'open') return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'tabs_action_invalid') };
      if (action === 'activate') {
        const tabId = intArg(args.tab_id, 0);
        if (tabId === undefined || tabId === null) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'tab_id_missing') };
        return guarded(ctx, name, context, async (center) => {
          await call(center, 'tab_activate', { tabId }, context);
          return { spoken: PAGE_TOOL_TEXT.tabActivated(tabId) };
        });
      }
      if (action === 'open') {
        const url = (stringArg(args.url) ?? '').trim();
        if (!isHttpUrl(url)) return { spoken: PAGE_TOOL_TEXT.badArgs(name, 'url_not_http') };
        const newTab = boolArg(args.new_tab);
        return guarded(ctx, name, context, async (center) => {
          await call(center, 'goto', { url, newTab }, context);
          return { spoken: PAGE_TOOL_TEXT.tabOpened(url, newTab) };
        });
      }
      return guarded(ctx, name, context, async (center) => {
        const tabs = tabsShape(await call(center, 'tabs_list', {}, context));
        if (tabs.length === 0) return { spoken: PAGE_TOOL_TEXT.noTabs };
        const { text } = fitLines(
          [PAGE_TOOL_TEXT.tabsHeader(tabs.length)],
          tabs.map((tab) => PAGE_TOOL_TEXT.tabLine(tab)),
          (shown) => [PAGE_TOOL_TEXT.listedOf(shown, tabs.length)].filter(Boolean),
          PAGE_READ_MAX_RESULT_BYTES,
        );
        return { spoken: text };
      });
    },
  };
}

/** 五个后台伴读工具（注册为 builtin；开关 brain-tools.pageReadEnabled / pageTranslateEnabled / pageActEnabled，默认关）。 */
export function createPageTools(ctx: Context, deps: PageToolDeps): BrainTool[] {
  return [createSectionReadTool(ctx), createTourPrepareTool(ctx), createTranslateTool(ctx, deps), createActTool(ctx), createTabsTool(ctx)];
}
