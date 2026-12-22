/**
 * 浏览器伴读的前台（O5）工具：page_read / page_highlight / page_tour（o5-adapter.readingCompanionEnabled，默认关）。
 * 设计说明 docs/reading-companion.md §4；扩展与本机 WS 服务在 plugins/reading-companion。
 *
 * - 工具面只加 3 个、参数尽量少：元素一律用 page_read 给的整数编号，不让小模型抄 CSS 选择器（v4 工具调用走 XML 反序列化，
 *   选择器里的 > " [ = 会被打回，同 open_url 的 & 教训）。
 * - 翻页闸门（讲到哪框到哪）：高亮 / 翻页前先等上一段口播播完。播放尾巴由服务端按下发的 audio.out 时长估算（PlaybackEstimator，
 *   每段口播先垫 prerollMs，与前端 PcmPlayer 同口径；打断即清零）——零协议改动，不依赖持有窗口在不在前台。等待在工具处理的
 *   异步链上，不碰音频时钟（红线 §14.1）；管道被放弃 / 会话结束即停。
 * - 用户点气泡「下一步 / 结束」：经前台通知器注入一句（只在通道可用时真发，绝不退化成 tool_result——红线 §14.8）；
 *   发不出去就走结果路径：模型下一次 page_tour next/prev 先问扩展导览在第几步，用户自己翻过就不再多翻，告诉模型讲那一步。
 *   「知道了」不注入（旧项目实测小模型把它当新指令、重新高亮同一块，死循环）。
 * - 本文件只有纯逻辑与给模型看的话；与会话的接线（audio.out 喂估算、打断清零、通知器、回填）在 index.ts。
 */
import type {
  ReadingCompanionAction,
  ReadingCompanionErrorCode,
  ReadingCompanionEvent,
  ReadingCompanionPageRead,
  ReadingCompanionTourState,
  ReadingCompanionTourStep,
  ToolDefinition,
} from '@cpmo/protocol';
import { isDisconnectedCode, readingCompanionErrorText } from '../reading-companion/model-text';

export const READING_COMPANION_FOREGROUND_TOOLS = ['page_read', 'page_highlight', 'page_tour'] as const;
export type ReadingCompanionForegroundTool = (typeof READING_COMPANION_FOREGROUND_TOOLS)[number];

export function isReadingCompanionForegroundTool(name: string): name is ReadingCompanionForegroundTool {
  return (READING_COMPANION_FOREGROUND_TOOLS as readonly string[]).includes(name);
}

export const PAGE_TOUR_ACTIONS = ['start', 'next', 'prev', 'end'] as const;
export type PageTourAction = (typeof PAGE_TOUR_ACTIONS)[number];

/** page_read 结果里最多列几块（结果压在 ~1.5 KB 内，大段走后台 page_section_read）。 */
export const PAGE_READ_MAX_BLOCKS = 12;
/** 每块的标签最多几个字。 */
export const PAGE_READ_LABEL_CHARS = 40;
/** page_read 结果的字节预算（超了从尾部丢块）。 */
export const PAGE_READ_MAX_BYTES = 1_800;
/** 导览最多几步（与扩展一致）。 */
export const PAGE_TOUR_MAX_STEPS = 12;
/** 气泡讲解一句话上限（字）。 */
export const PAGE_NOTE_MAX_CHARS = 200;
/** 用户点气泡的注入节流（同类事件这么久内只注入一次，防连点刷屏模型）。 */
export const USER_CLICK_INJECT_THROTTLE_MS = 1_200;
/** 翻页闸门：剩余播放这么短就算播完（躲开逐 unit 到达的间隙）。 */
export const SPEECH_IDLE_THRESHOLD_MS = 350;
/** 翻页闸门：确认空闲的复查间隔（连续两次空闲才放行）。 */
export const SPEECH_IDLE_CONFIRM_MS = 300;
/** 翻页闸门：单次睡眠上限。 */
export const SPEECH_POLL_CAP_MS = 1_500;
/** 翻页闸门最长等待的缺省（reading-companion.pageTurnWaitMaxMs）。 */
export const DEFAULT_PAGE_TURN_WAIT_MAX_MS = 45_000;
/** 前端「新一段口播」的空档判定（与 admin-web PLAYBACK_NEW_RUN_GAP_SEC 同口径）。 */
export const PLAYBACK_NEW_RUN_GAP_MS = 500;

// ─────────────────────────────────────────────────────────────
// 工具定义
// ─────────────────────────────────────────────────────────────

export const PAGE_READ_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'page_read',
    description:
      '读取用户浏览器当前标签页的结构：标题、地址、内容模块清单（每块一个编号）和正文段落数。讲解网页前先调用；只读不改，' +
      '拿到的编号给 page_highlight / page_tour 用。要用户先在 Chrome 装好伴读扩展；返回失败就如实告诉用户，不要假装看到了网页。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};

export const PAGE_HIGHLIGHT_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'page_highlight',
    description:
      '在用户浏览器里高亮一块（其余区域变暗）并显示一句讲解气泡，成功后立刻口头讲这一块。block 用 page_read 返回的编号；' +
      '同一块只高亮一次，要按顺序讲好几块用 page_tour。',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'integer', description: '要高亮的块编号（page_read 返回的数字）。' },
        note: { type: 'string', description: '气泡里的一句话讲解（和你的口头讲解呼应，20 字以内，不要用 & < > 符号）。' },
      },
      required: ['block', 'note'],
    },
  },
};

export const PAGE_TOUR_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'page_tour',
    description:
      '在用户浏览器里分步导览：start 开始（blocks 填要讲的编号，逗号隔开如 2,5,7；不填就用后台备好的讲解剧本，或按页面模块自动排），' +
      'next / prev 翻一步，end 结束。每一步高亮后立刻讲这一步，讲完再 next，一次只翻一步；用户自己在网页上点了下一步，就直接讲那一步，不要再翻。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...PAGE_TOUR_ACTIONS], description: 'start 开始 / next 下一步 / prev 上一步 / end 结束。' },
        blocks: { type: 'string', description: 'start 时要讲的块编号，逗号隔开（如 2,5,7）；可省略。' },
      },
      required: ['action'],
    },
  },
};

export const READING_COMPANION_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  PAGE_READ_TOOL_DEFINITION,
  PAGE_HIGHLIGHT_TOOL_DEFINITION,
  PAGE_TOUR_TOOL_DEFINITION,
];

// ─────────────────────────────────────────────────────────────
// 参数解析（纯函数，导出供单测）
// ─────────────────────────────────────────────────────────────

/** 正整数编号（数字 / 数字串都认）；不合法 = undefined。 */
export function parseBlockId(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : NaN;
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** blocks 列表：「2,5, 7」/「2，5」/ [2,5] 都认；去重、丢坏值、最多 12 个。 */
export function parseBlockList(value: unknown): number[] {
  const parts: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、\s]+/) : typeof value === 'number' ? [value] : [];
  const out: number[] = [];
  for (const part of parts) {
    const block = parseBlockId(part);
    if (block !== undefined && !out.includes(block)) out.push(block);
    if (out.length >= PAGE_TOUR_MAX_STEPS) break;
  }
  return out;
}

function parseArgs(argsRaw: string): Record<string, unknown> | undefined {
  if (argsRaw.trim() === '') return {};
  try {
    const parsed = JSON.parse(argsRaw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function clipChars(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

// ─────────────────────────────────────────────────────────────
// 结果格式化（给模型看的话都在这里）
// ─────────────────────────────────────────────────────────────

export interface ToolOutcome {
  /** 回填正文（JSON 串）。 */
  result: string;
  status: 'done' | 'failed';
}

function outcome(status: 'done' | 'failed', body: Record<string, unknown>): ToolOutcome {
  return { status, result: JSON.stringify(body) };
}

export function failureOutcome(code: ReadingCompanionErrorCode): ToolOutcome {
  return outcome('failed', { status: 'failed', reason: code, message: readingCompanionErrorText(code) });
}

const PAGE_CHANGED_NOTE = '页面刚跳转过，之前读到的编号已经失效，需要时先重新 page_read。';

/** page_read 结果压成 ≤PAGE_READ_MAX_BYTES 的 JSON：标题、地址、≤12 块「编号. 标题：开头」、段落数、一句用法。导出供单测。 */
export function formatPageRead(raw: unknown): ToolOutcome {
  const data = (raw ?? {}) as Partial<ReadingCompanionPageRead>;
  const blocks = Array.isArray(data.blocks) ? data.blocks : [];
  const labels: string[] = [];
  for (const item of blocks) {
    if (labels.length >= PAGE_READ_MAX_BLOCKS) break;
    const block = parseBlockId((item as { block?: unknown } | null)?.block);
    if (block === undefined) continue;
    const heading = typeof item.heading === 'string' ? item.heading.replace(/\s+/g, ' ').trim() : '';
    const text = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : '';
    // 正文本身以标题开头（扩展取的是整块文字）就只用正文，免得「引言：引言：…」
    const label = heading === '' || text.startsWith(heading) ? text || heading : text === '' ? heading : `${heading}：${text}`;
    labels.push(`${block}. ${clipChars(label, PAGE_READ_LABEL_CHARS)}`);
  }
  const paragraphs = typeof data.paragraphs === 'number' && Number.isFinite(data.paragraphs) ? Math.max(0, Math.floor(data.paragraphs)) : 0;
  const body = (list: string[]): Record<string, unknown> => ({
    status: 'ok',
    title: clipChars(typeof data.title === 'string' ? data.title : '', 60),
    url: typeof data.url === 'string' ? data.url.slice(0, 200) : '',
    blocks: list,
    paragraphs,
    note:
      list.length > 0
        ? '用块编号调 page_highlight 讲一块，或 page_tour start 按顺序讲；只讲原文，用户没要求不要翻译。'
        : '页面上没认出内容模块；可以用 page_tour start 不带编号试试，或请用户换个页面。',
  });
  let kept = labels;
  let text = JSON.stringify(body(kept));
  while (byteLength(text) > PAGE_READ_MAX_BYTES && kept.length > 0) {
    kept = kept.slice(0, -1);
    text = JSON.stringify(body(kept));
  }
  return { status: 'done', result: text };
}

/** 高亮成功。导出供单测。 */
export function formatHighlight(block: number): ToolOutcome {
  return outcome('done', { status: 'highlighted', block, note: `已高亮第 ${block} 块，现在立刻口头讲这一块；讲完正常对话，不要重复高亮同一块。` });
}

function stepLabel(state: ReadingCompanionTourState): string {
  return clipChars(typeof state.note === 'string' ? state.note : '', 60);
}

/** 导览开始 / 翻页 / 结束 / 用户自己翻过。导出供单测。 */
export function formatTour(kind: 'started' | 'moved' | 'last_step' | 'first_step' | 'user_moved' | 'ended', state: ReadingCompanionTourState): ToolOutcome {
  const step = (state.index ?? 0) + 1;
  const total = state.total ?? 0;
  const label = stepLabel(state);
  const where = `第 ${step}/${total} 步${label !== '' ? `：${label}` : ''}`;
  switch (kind) {
    case 'started':
      return outcome('done', { status: 'started', step, total, note: `导览开始，${where}，已高亮。现在讲这一步，讲完再 page_tour next。` });
    case 'moved':
      return outcome('done', { status: 'moved', step, total, note: `已翻到${where}。现在讲这一步，讲完再 next。` });
    case 'last_step':
      return outcome('done', { status: 'last_step', step, total, note: `已经是最后一步（${where}）。讲完就 page_tour end 收尾。` });
    case 'first_step':
      return outcome('done', { status: 'first_step', step, total, note: `已经是第一步（${where}）。` });
    case 'user_moved':
      return outcome('done', { status: 'user_moved', step, total, note: `用户已经自己翻到${where}。直接讲这一步，不要再翻页。` });
    case 'ended':
      return outcome('done', { status: 'ended', note: '导览已结束，用一句话自然收尾。' });
  }
}

/** 用户点气泡翻到某步的注入句（经前台通知器，≤60 字）。导出供单测。 */
export function userTourStepNotice(index: number, total: number, note: string): string {
  const label = clipChars(note, 16);
  return `【伴读】用户在网页上翻到第 ${index + 1}/${total} 步${label !== '' ? `「${label}」` : ''}，直接讲这一步，不要再翻页。`;
}

export const USER_TOUR_END_NOTICE = '【伴读】用户关掉了网页导览。用一句话自然收尾；用户没再要求就不要再高亮。';
export const EXTENSION_RECONNECTED_NOTICE = '【伴读】浏览器伴读扩展已经连上了，之前说的「没连上」已过期，伴读工具现在能正常用。';

// ─────────────────────────────────────────────────────────────
// 播放尾巴估算 + 翻页闸门
// ─────────────────────────────────────────────────────────────

/**
 * 浏览器播放尾巴的服务端估算：每下发一块 audio.out 就把它接在排程尾巴上；队列空了（尾巴已过）开新一段时先垫 prerollMs
 * （前端 PcmPlayer：清空后首块 / 空档超过 0.5 s 的新一段才垫，同一段里的短断流立即续播）。打断时浏览器清空播放队列，这里同步清零。
 */
export class PlaybackEstimator {
  /** 排程尾巴（epoch ms）；0 = 空（刚建 / 刚清）。 */
  private endAt = 0;

  constructor(
    private readonly prerollMs: number,
    private readonly newRunGapMs: number = PLAYBACK_NEW_RUN_GAP_MS,
  ) {}

  noteAudio(samples: number, sampleRate: number, now: number): void {
    if (!(samples > 0) || !(sampleRate > 0)) return;
    const durationMs = (samples / sampleRate) * 1_000;
    let start: number;
    if (this.endAt > now) start = this.endAt;
    else if (this.endAt === 0 || now - this.endAt > this.newRunGapMs) start = now + this.prerollMs;
    else start = now;
    this.endAt = start + durationMs;
  }

  /** 打断 / 会话结束：浏览器清空了播放队列。 */
  clear(): void {
    this.endAt = 0;
  }

  remainingMs(now: number): number {
    return Math.max(0, this.endAt - now);
  }
}

export type SpeechDrainOutcome = 'drained' | 'timeout' | 'skipped' | 'aborted';

export interface SpeechDrainOptions {
  /** 最长等多久（0 = 不等）。 */
  maxWaitMs: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * 翻页闸门：等上一段口播播完再放行（剩余 ≤350 ms 连续两次、间隔 300 ms；没播完就睡 min(剩余, 1.5 s) 再看），最多等 maxWaitMs。
 * 外部取消（管道被放弃 / 会话结束）立即返回 aborted。
 */
export async function waitForSpeechDrained(remainingMs: () => number, options: SpeechDrainOptions): Promise<SpeechDrainOutcome> {
  if (options.maxWaitMs <= 0) return 'skipped';
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + options.maxWaitMs;
  let idleStreak = 0;
  while (now() < deadline) {
    if (options.signal?.aborted === true) return 'aborted';
    const remaining = remainingMs();
    if (remaining <= SPEECH_IDLE_THRESHOLD_MS) {
      idleStreak += 1;
      if (idleStreak >= 2) return 'drained';
      await sleep(Math.min(SPEECH_IDLE_CONFIRM_MS, Math.max(0, deadline - now())));
      continue;
    }
    idleStreak = 0;
    await sleep(Math.min(remaining, SPEECH_POLL_CAP_MS, Math.max(0, deadline - now())));
  }
  return options.signal?.aborted === true ? 'aborted' : 'timeout';
}

// ─────────────────────────────────────────────────────────────
// 每会话一份的前台伴读状态
// ─────────────────────────────────────────────────────────────

/** 本模块用到的插件面（ctx.readingCompanion 的子集；测试可给假的）。 */
export interface ReadingCompanionServiceLike {
  readonly enabled: boolean;
  readonly config: { pageTurnWaitMaxMs: number };
  request<T = unknown>(action: ReadingCompanionAction, args?: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  onEvent(listener: (event: ReadingCompanionEvent) => void): () => void;
  takePreparedTour(): ReadingCompanionTourStep[] | undefined;
}

export interface ReadingCompanionForegroundOptions {
  /** 插件（未装载 = undefined）。 */
  service: () => ReadingCompanionServiceLike | undefined;
  /** 经前台通知器注入一句（origin=notice）；返回是否已发 / 已排队（通道不可用 = false）。 */
  notify: (text: string, dedupeKey: string) => boolean;
  /** 前端开播垫量（interaction.playbackPrerollEnabled ? playbackPrerollMs : 0）。 */
  prerollMs: number;
  /** 落一行 wire note（排障）。 */
  note?: (kind: string, detail: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** 读机器码（插件抛的 ReadingCompanionError 带 code；别的错误按 script_error）。 */
function errorCodeOf(error: unknown): ReadingCompanionErrorCode | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (code as ReadingCompanionErrorCode) : undefined;
}

export class ReadingCompanionForeground {
  readonly playback: PlaybackEstimator;
  private readonly now: () => number;
  /** 模型已知的导览位置（模型上次调用后 / 用户点击已成功注入后）；undefined = 没有导览或不知道。 */
  private knownTourIndex: number | undefined;
  /** 本会话给模型回过「扩展没连上」类失败（扩展重连后补一句纠正）。 */
  private toldDisconnected = false;
  /** 页面跳转过（下一次结果附一句提示）。 */
  private pageChanged = false;
  private lastInjectAt = 0;
  private clickSeq = 0;

  constructor(private readonly options: ReadingCompanionForegroundOptions) {
    this.now = options.now ?? Date.now;
    this.playback = new PlaybackEstimator(Math.max(0, options.prerollMs));
  }

  /** 订阅扩展事件（会话开始时挂，返回退订）。 */
  attach(): () => void {
    const service = this.options.service();
    if (service === undefined) return () => undefined;
    return service.onEvent((event) => this.onEvent(event));
  }

  noteAudio(samples: number, sampleRate: number): void {
    this.playback.noteAudio(samples, sampleRate, this.now());
  }

  clearPlayback(): void {
    this.playback.clear();
  }

  private onEvent(event: ReadingCompanionEvent): void {
    switch (event.name) {
      case 'tour_step':
      case 'tour_end': {
        // 节流：连点只注入第一下；没注入的翻页由结果路径兜底（模型下次 next 先核对导览位置）
        const now = this.now();
        if (now - this.lastInjectAt < USER_CLICK_INJECT_THROTTLE_MS) {
          this.options.note?.('reading_companion_click_throttled', { event: event.name });
          return;
        }
        this.lastInjectAt = now;
        this.clickSeq += 1;
        if (event.name === 'tour_end') {
          const sent = this.options.notify(USER_TOUR_END_NOTICE, `rc:tour_end:${this.clickSeq}`);
          this.knownTourIndex = undefined;
          this.options.note?.('reading_companion_user_click', { event: 'tour_end', injected: sent });
          return;
        }
        const sent = this.options.notify(userTourStepNotice(event.index, event.total, event.note), `rc:tour_step:${this.clickSeq}`);
        // 注入成功 = 模型已知道用户翻到哪了；否则保持旧位置，模型下次 next 会被告知「用户已经翻到第 N 步」
        if (sent) this.knownTourIndex = event.index;
        this.options.note?.('reading_companion_user_click', { event: 'tour_step', index: event.index, injected: sent });
        return;
      }
      case 'highlight_ack':
        // 「知道了」不注入（防小模型把它当新指令重复高亮的死循环）
        return;
      case 'page_changed':
        this.pageChanged = true;
        this.knownTourIndex = undefined;
        return;
      case 'connected':
        if (!this.toldDisconnected) return;
        this.toldDisconnected = false;
        this.options.note?.('reading_companion_reconnected', { injected: this.options.notify(EXTENSION_RECONNECTED_NOTICE, 'rc:connected') });
        return;
    }
  }

  /** 执行一次前台 page_* 调用；signal = 本调用管道的取消信号（模型放弃 / 会话结束）。 */
  async execute(name: ReadingCompanionForegroundTool, argsRaw: string, signal?: AbortSignal): Promise<ToolOutcome> {
    const service = this.options.service();
    if (service === undefined || !service.enabled) return failureOutcome('disabled');
    const args = parseArgs(argsRaw);
    if (args === undefined) return outcome('failed', { status: 'failed', reason: 'bad_args', message: `参数不是合法 JSON。${readingCompanionErrorText('bad_args')}` });
    try {
      const result = await this.run(service, name, args, signal);
      return this.withPageChangedNote(result, name);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === undefined) throw error; // 外部取消等：交给调用方（管道已放弃就不回填）
      if (isDisconnectedCode(code)) this.toldDisconnected = true;
      return failureOutcome(code);
    }
  }

  private withPageChangedNote(result: ToolOutcome, name: ReadingCompanionForegroundTool): ToolOutcome {
    if (!this.pageChanged) return result;
    // page_read 本身就是重新读：清掉提示
    if (name === 'page_read' && result.status === 'done') {
      this.pageChanged = false;
      return result;
    }
    try {
      const body = JSON.parse(result.result) as Record<string, unknown>;
      return { ...result, result: JSON.stringify({ ...body, page_changed: PAGE_CHANGED_NOTE }) };
    } catch {
      return result;
    }
  }

  private async gate(service: ReadingCompanionServiceLike, signal: AbortSignal | undefined): Promise<void> {
    const maxWaitMs = Number.isFinite(service.config.pageTurnWaitMaxMs) ? service.config.pageTurnWaitMaxMs : DEFAULT_PAGE_TURN_WAIT_MAX_MS;
    const outcomeOfWait = await waitForSpeechDrained(() => this.playback.remainingMs(this.now()), {
      maxWaitMs,
      ...(signal !== undefined ? { signal } : {}),
      now: this.now,
      ...(this.options.sleep !== undefined ? { sleep: this.options.sleep } : {}),
    });
    if (outcomeOfWait === 'aborted') throw signal?.reason instanceof Error ? signal.reason : new Error('aborted');
    if (outcomeOfWait === 'timeout') this.options.note?.('reading_companion_gate_timeout', { maxWaitMs });
  }

  private async run(
    service: ReadingCompanionServiceLike,
    name: ReadingCompanionForegroundTool,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<ToolOutcome> {
    const request = <T>(action: ReadingCompanionAction, payload: Record<string, unknown> = {}): Promise<T> =>
      service.request<T>(action, payload, signal !== undefined ? { signal } : {});
    switch (name) {
      case 'page_read':
        return formatPageRead(await request<ReadingCompanionPageRead>('page_read'));
      case 'page_highlight': {
        const block = parseBlockId(args.block);
        if (block === undefined) {
          return outcome('failed', { status: 'failed', reason: 'bad_args', message: `page_highlight 要 block（page_read 返回的编号）。${readingCompanionErrorText('bad_args')}` });
        }
        const note = typeof args.note === 'string' ? clipChars(args.note, PAGE_NOTE_MAX_CHARS) : '';
        await this.gate(service, signal);
        const result = await request<{ block?: unknown }>('highlight', { block, ...(note !== '' ? { note } : {}) });
        // 单块高亮会结束进行中的导览
        this.knownTourIndex = undefined;
        return formatHighlight(parseBlockId(result?.block) ?? block);
      }
      case 'page_tour':
        return this.runTour(service, args, request, signal);
    }
  }

  private async runTour(
    service: ReadingCompanionServiceLike,
    args: Record<string, unknown>,
    request: <T>(action: ReadingCompanionAction, payload?: Record<string, unknown>) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<ToolOutcome> {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (!(PAGE_TOUR_ACTIONS as readonly string[]).includes(action)) {
      return outcome('failed', { status: 'failed', reason: 'bad_args', message: 'page_tour 的 action 只能是 start / next / prev / end。' });
    }
    if (action === 'end') {
      // 收尾要即时：不等口播
      await request<ReadingCompanionTourState>('tour_control', { action: 'end' });
      this.knownTourIndex = undefined;
      return formatTour('ended', { active: false });
    }
    if (action === 'start') {
      const blocks = parseBlockList(args.blocks);
      const steps: ReadingCompanionTourStep[] = blocks.length > 0 ? blocks.map((block) => ({ block })) : (service.takePreparedTour() ?? []);
      await this.gate(service, signal);
      const state = await request<ReadingCompanionTourState>('tour', { steps, start: 0 });
      this.knownTourIndex = state.index ?? 0;
      return formatTour('started', state);
    }
    // next / prev：先核对导览位置——用户自己翻过（注入没送达）就不再多翻，告诉模型讲那一步
    const current = await request<ReadingCompanionTourState>('tour_state');
    if (current.active !== true) return failureOutcome('no_tour');
    if (this.knownTourIndex !== undefined && current.index !== undefined && current.index !== this.knownTourIndex) {
      this.knownTourIndex = current.index;
      return formatTour('user_moved', current);
    }
    await this.gate(service, signal);
    const state = await request<ReadingCompanionTourState>('tour_control', { action });
    if (state.active !== true) {
      this.knownTourIndex = undefined;
      return formatTour('ended', state);
    }
    const moved = state.index !== current.index;
    this.knownTourIndex = state.index;
    if (!moved) return formatTour(action === 'next' ? 'last_step' : 'first_step', state);
    return formatTour('moved', state);
  }
}
