/**
 * 有信息量的进度汇报（纯函数）：主动进度、delegate_task 查询形态、路由 query、问进度补报四处共用同一套句子。
 *
 * 为什么有这个模块（2026-10-15「cpm-harness 构造场景体验反馈」+ 本机 10-04~10-14 台账）：旧进度句只由结构化字段拼成
 * 「还在办：第3轮，同时做4件事，已完成4件，已用25秒」——15 次进度回填前台基本逐字照念（连「第六轮」都念），
 * 用户听不出查到了什么、卡在哪（「为什么会这么久」「你刚才就说30秒」）。真信息其实一直在任务中间消息里：
 * - 正在做什么：工具调用的关键参数（web_search 的搜索词、map_search 的地点）；
 * - 已经拿到什么：最近一条工具结果的要点（读完的网页标题、搜到几条、哪一步没成功）、后台模型这一步的前导文本；
 * - 做了多少：按类别计数（搜了几次、看了几个网页、执行了几条命令）。
 * 这里把它们抽成 ProgressActivity（progressActivityOf），再按预算拼成一句能直接念的话（describeRunningTask）。
 *
 * 口播纪律（红线 §14.4 回填 ≤2048B / §14.6 后台消息克制）：
 * - 短句、无 Markdown、无网址 / 路径 / JSON；不出现轮次、阶段名、英文工具名；
 * - 工具参数只取白名单里的自然语言字段（搜索词、地点），结果只取结构化要点（标题 / 条数 / 成败），一律经 toSpokenText 净化、限长；
 * - 推理内容（kind=thinking）、追加指令、shell 命令行、文件路径、子智能体的工具调用一律不念；
 * - 中文为主；英文会话（locale=en）有一套对应句式（句子骨架是英文，搜索词 / 标题保留原文）。
 */
import type { BrainTaskMessage, BrainTaskProgress } from '@cpmo/protocol';
import { toSpokenText } from './spoken-text';

/** 进度句的语言（会话语种 base：en → en，其余 → zh）。 */
export type ProgressLocale = 'zh' | 'en';

/** 已完成步骤的口播类别。 */
export type StepCategory = 'search' | 'read' | 'command' | 'write' | 'other';

/** 一次正在执行的工具调用（口播视图）。 */
export interface ProgressStep {
  tool: string;
  /** 口播用的关键参数（已净化、限长；只有搜索词 / 地点这类自然语言参数，其余工具没有）。 */
  target?: string;
  /** map_search 查路线时的起终点（已净化、限长）。 */
  route?: { from: string; to: string };
  /** file_write 的文件种类（按扩展名；不念文件名与路径）。 */
  fileKind?: FileKind;
}

export type FileKind = 'web' | 'doc' | 'file';

/** 最近一条有信息量的工具结果（结构化要点，口播时再按语种成句）。 */
export type ProgressFinding =
  | { kind: 'searched'; query?: string; count?: number; title?: string }
  | { kind: 'search_empty' }
  | { kind: 'read'; title?: string }
  | { kind: 'read_empty' }
  | { kind: 'places'; count?: number }
  | { kind: 'route' }
  | { kind: 'wrote'; file: FileKind }
  | { kind: 'opened' }
  | { kind: 'canvas'; title?: string }
  | { kind: 'block'; title?: string }
  | { kind: 'agent_done' }
  | { kind: 'failed'; category: StepCategory };

/** 从任务中间消息里抽出来的进度事实（progressActivityOf）。 */
export interface ProgressActivity {
  /**
   * 按消息校正后的阶段：快照落后于消息时为 'thinking'——快照还停在「工具执行 / 等授权」，但那一步之后已经有了工具结果、
   * 这一轮也没有还在跑的调用（brain 每轮开始只把心跳状态切成推理、不立即发进度，要等 30 秒心跳快照才变）。
   * 缺省 = 以快照为准。成句（describeRunningTask / briefStage）与主动进度的「此刻宜不宜报」都先看它。
   */
  phase?: BrainTaskProgress['phase'];
  /** 正在执行（已发起、还没有结果）的调用；只在进度阶段是工具执行 / 等授权时有。 */
  running: ProgressStep[];
  /** 已有结果的调用计数（按类别；消息环之外更早的步骤不计——数的是「至少」）。 */
  done: Record<StepCategory, number>;
  /** 最近一条有要点可说的工具结果。 */
  finding?: ProgressFinding;
  /** 后台模型这一步的前导文本（已净化成一句、限长；没有 / 太短 / 不是本语种为 undefined）。 */
  note?: string;
  /** 当前这一步开始的时刻（最近一条 tool_call 的 ts）。 */
  stepStartedAt?: number;
  /** 子智能体最近一句自述（kind=subagent 的「说：…」/「计划：…」；工具调用不算）。 */
  subagentNote?: string;
}

/** 搜索词 / 网页标题 / 地点的口播上限（字）。 */
export const PROGRESS_TARGET_MAX_CHARS = 16;
/** 后台前导文本 / 子智能体自述的口播上限（字）。 */
export const PROGRESS_NOTE_MAX_CHARS = 24;

const EMPTY_DONE: Readonly<Record<StepCategory, number>> = { search: 0, read: 0, command: 0, write: 0, other: 0 };

/** 工具结果里表示失败 / 拒绝 / 不可用的前缀（brain 执行器与各工具的约定写法）。 */
const FAILURE_PREFIX = /^\[(?:工具失败|工具超时|参数错误|已拒绝|已取消|已停用|未知工具|执行器缺席|agent-runner 缺席|不可用|画布失败|内容块登记失败|未配置|搜索中心已停用)\]/u;

/** brain 并行批次里「某工具已完成」的占位 note（不是模型前导，不念）。 */
const BATCH_DONE_NOTE = /^[A-Za-z0-9_.:-]+ 已完成$/u;

/** 前导文本里的寒暄 / 空话（念了也没信息量）。 */
const FILLER_NOTE = /^(?:好的?|嗯+|行|收到|明白了?|ok|okay|sure|alright)[，,。.!！]*$/iu;

function chars(text: string): string[] {
  return Array.from(text);
}

/** 按字数截断（超出加「…」）。 */
export function clipChars(text: string, max: number): string {
  const list = chars(text);
  return list.length <= max ? text : `${list.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** 念的时候占多长：汉字 / 全角算 1，字母数字等半角算 0.5（「All Nobel Prizes 2026」与七八个汉字差不多长）。 */
function spokenWidth(text: string): number {
  let width = 0;
  for (const char of text) width += /[\u0000-\u00ff]/u.test(char) ? 0.5 : 1;
  return width;
}

/** 按念的长度截断（超出加「…」）：英文标题 / 搜索词不至于被截成半个单词就停。 */
function clipWidth(text: string, maxWidth: number): string {
  if (spokenWidth(text) <= maxWidth) return text;
  let out = '';
  let width = 0;
  for (const char of text) {
    const cost = /[\u0000-\u00ff]/u.test(char) ? 0.5 : 1;
    if (width + cost > maxWidth - 1) break;
    width += cost;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

/** 汉字个数（判断一段文字是不是中文）。 */
function cjkCount(text: string): number {
  return (text.match(/[㐀-鿿]/gu) ?? []).length;
}

function latinCount(text: string): number {
  return (text.match(/[A-Za-z]/gu) ?? []).length;
}

/**
 * 一段自然语言 → 能直接念的片段：去 Markdown / 网址 / 域名（toSpokenText）、压空白、去句末标点与引号、限长。
 * 带代码 / JSON / 路径痕迹的（花括号、方括号、尖括号、反斜杠、`a/b/c`、`=`）整段不要——念出来就是噪声。
 */
export function spokenFragment(text: unknown, max: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const flat = toSpokenText(text).replace(/\s+/gu, ' ').trim();
  if (flat === '' || /[{}[\]<>\\=]|[\w.-]+\/[\w.-]+\/|`/u.test(flat)) return undefined;
  const cleaned = flat.replace(/[「」『』“”"]/gu, '').replace(/[。！？!?；;，,、:：….\s]+$/u, '').trim();
  return cleaned === '' ? undefined : clipWidth(cleaned, max);
}

/**
 * 后台模型 / 子智能体的一句话 → 口播用的一句：取第一句（太短再接第二句），过滤空话；
 * 中文会话里几乎没有汉字的（英文前导）不念，英文会话里没有字母的同理。
 */
export function spokenNote(text: unknown, locale: ProgressLocale, max: number = PROGRESS_NOTE_MAX_CHARS): string | undefined {
  if (typeof text !== 'string') return undefined;
  const spoken = toSpokenText(text).replace(/\s+/gu, ' ').trim();
  const sentences = spoken.split(/(?<=[。！？!?\n])|(?<=\.)\s/u).map((part) => part.trim()).filter((part) => part !== '');
  // 开头的寒暄句（「好的。」）跳过，从有内容的那句说起
  while (sentences.length > 1 && FILLER_NOTE.test(sentences[0]!)) sentences.shift();
  let sentence = sentences[0] ?? '';
  if (chars(sentence).length < 6 && sentences[1] !== undefined) sentence = `${sentence}${sentences[1]}`;
  if (FILLER_NOTE.test(sentence)) return undefined;
  const fragment = spokenFragment(sentence, max);
  if (fragment === undefined || chars(fragment).length < 4) return undefined;
  const cjk = cjkCount(fragment);
  const latin = latinCount(fragment);
  // 中文会话：英文前导（「I'll have Codex build…」）不念；英文会话：中文前导不念
  if (locale === 'zh' && (cjk === 0 || cjk * 2 < latin)) return undefined;
  if (locale === 'en' && (latin === 0 || latin < cjk)) return undefined;
  return fragment;
}

/** 消息对应的工具名：tool_call 优先读结构化标识，tool_result 读约定前缀 `[工具名] …`。 */
function toolNameOf(message: BrainTaskMessage): string | undefined {
  if (message.kind === 'tool_call') return message.tool?.name ?? /^([A-Za-z0-9_.:-]+)/u.exec(message.content)?.[1];
  return /^\[([A-Za-z0-9_.:-]+)\]/u.exec(message.content)?.[1];
}

/** tool_call 的参数（content=「工具名 参数 JSON」，参数可能被截断——解析失败回 undefined，调用方再按字段正则兜底）。 */
function callArgsOf(message: BrainTaskMessage, tool: string): { args?: Record<string, unknown>; raw: string } {
  const raw = message.content.startsWith(tool) ? message.content.slice(tool.length).trim() : '';
  if (raw === '') return { raw };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed as Record<string, unknown>, raw };
  } catch {
    // 截断的长参数（file_write 的正文）：下面按字段兜底
  }
  return { raw };
}

/** 按扩展名分文件种类（只说「网页 / 文档 / 文件」，不念文件名）。 */
export function fileKindOf(path: string | undefined): FileKind {
  const ext = /\.([A-Za-z0-9]+)$/u.exec(path ?? '')?.[1]?.toLowerCase();
  if (ext === 'html' || ext === 'htm') return 'web';
  if (ext === 'md' || ext === 'txt' || ext === 'doc' || ext === 'docx' || ext === 'pdf') return 'doc';
  return 'file';
}

/** 一次调用的口播视图：只有搜索词 / 地点会带出来，文件只给种类。 */
function stepOf(tool: string, message: BrainTaskMessage): ProgressStep {
  const { args, raw } = callArgsOf(message, tool);
  if (tool === 'web_search') {
    const target = spokenFragment(args?.query, PROGRESS_TARGET_MAX_CHARS);
    return target !== undefined ? { tool, target } : { tool };
  }
  if (tool === 'map_search') {
    const query = spokenFragment(args?.query, PROGRESS_TARGET_MAX_CHARS);
    const origin = spokenFragment(args?.origin, 8);
    const destination = spokenFragment(args?.destination, 8);
    if (origin !== undefined && destination !== undefined) return { tool, route: { from: origin, to: destination } };
    return query !== undefined ? { tool, target: query } : { tool };
  }
  if (tool === 'file_write') {
    const path = typeof args?.path === 'string' ? args.path : /"path"\s*:\s*"([^"]{1,300})"/u.exec(raw)?.[1];
    return { tool, fileKind: fileKindOf(path) };
  }
  return { tool };
}

/** 类别（计数用）。 */
export function categoryOf(tool: string): StepCategory {
  if (tool === 'web_search' || tool === 'map_search') return 'search';
  if (tool === 'read_web') return 'read';
  if (tool === 'shell') return 'command';
  if (tool === 'file_write') return 'write';
  return 'other';
}

/** 网页标题：取「标题：」那一行，去掉站名后缀（「 - 站名」「 | 站名」「_站名」），限长。 */
function pageTitleOf(body: string): string | undefined {
  const line = /标题：([^\n]+)/u.exec(body)?.[1];
  if (line === undefined) return undefined;
  const head = line.split(/\s+[-–—]{1,2}\s+|[|｜丨_]/u)[0] ?? line;
  return spokenFragment(head, PROGRESS_TARGET_MAX_CHARS);
}

/** 搜索卡片第一条命中的标题（web_search 结果附带的结构化卡片 rows[0].title）。 */
function firstCardTitle(message: BrainTaskMessage): string | undefined {
  const rows = (message.card as { rows?: unknown } | undefined)?.rows;
  if (!Array.isArray(rows)) return undefined;
  const first = rows[0] as { title?: unknown } | undefined;
  return spokenFragment(first?.title, PROGRESS_TARGET_MAX_CHARS);
}

/** 搜索卡片标题里的搜索词（「「<搜索词>」搜索结果」）。 */
function cardQuery(message: BrainTaskMessage): string | undefined {
  const title = (message.card as { title?: unknown } | undefined)?.title;
  return typeof title === 'string' ? spokenFragment(/^「(.+)」搜索结果$/u.exec(title)?.[1], PROGRESS_TARGET_MAX_CHARS) : undefined;
}

/**
 * 一条工具结果 → 要点（结构化；没有可说的回 undefined，计数照样算）。只认各工具约定的结果写法
 * （「搜到 N 条」「已读取 … 标题：…」「高德找到 N 个」「已写入 x.html」…），结果正文、网址、路径不进要点。
 */
export function findingOf(message: BrainTaskMessage): ProgressFinding | undefined {
  if (message.kind !== 'tool_result') return undefined;
  const tool = toolNameOf(message);
  if (tool === undefined) return undefined;
  const body = message.content.slice(tool.length + 2).trim();
  if (FAILURE_PREFIX.test(body) || (tool === 'shell' && /^执行失败/u.test(body))) return { kind: 'failed', category: categoryOf(tool) };
  switch (tool) {
    case 'web_search': {
      if (/^没有搜到/u.test(body)) return { kind: 'search_empty' };
      const count = Number(/^搜到 (\d+) 条/u.exec(body)?.[1] ?? Number.NaN);
      // 先说搜的是什么（卡片标题里的搜索词）；没有卡片才退到第一条命中的标题
      const query = cardQuery(message);
      const title = query !== undefined ? undefined : (firstCardTitle(message) ?? spokenFragment(/\n1\. ([^（\n]{1,80})（/u.exec(body)?.[1], PROGRESS_TARGET_MAX_CHARS));
      return {
        kind: 'searched',
        ...(query !== undefined ? { query } : {}),
        ...(Number.isFinite(count) && count > 0 ? { count } : {}),
        ...(title !== undefined ? { title } : {}),
      };
    }
    case 'read_web': {
      if (/没有可提取的正文/u.test(body)) return { kind: 'read_empty' };
      const title = pageTitleOf(body);
      return title !== undefined ? { kind: 'read', title } : { kind: 'read' };
    }
    case 'map_search': {
      if (/^\[无结果\]/u.test(body)) return { kind: 'search_empty' };
      const places = /^高德找到 (\d+) 个/u.exec(body)?.[1];
      return places !== undefined ? { kind: 'places', count: Number(places) } : { kind: 'route' };
    }
    case 'file_write':
      return { kind: 'wrote', file: fileKindOf(/^已写入 (\S+?)（/u.exec(body)?.[1]) };
    case 'open_path':
      return { kind: 'opened' };
    case 'show_canvas':
    case 'update_canvas': {
      const title = spokenFragment(/「([^」\n]{1,60})」/u.exec(body)?.[1], PROGRESS_TARGET_MAX_CHARS);
      return title !== undefined ? { kind: 'canvas', title } : { kind: 'canvas' };
    }
    case 'publish_content_block': {
      const title = spokenFragment(/：([^（\n]{1,60})（\d+ 行）/u.exec(body)?.[1], PROGRESS_TARGET_MAX_CHARS);
      return title !== undefined ? { kind: 'block', title } : { kind: 'block' };
    }
    case 'run_agent':
      return { kind: 'agent_done' };
    default:
      return undefined;
  }
}

/**
 * 子智能体消息（kind=subagent，`[子 Agent x] 说：…` / `计划：…` / `调用 …` / `开始：…`）→ 一句自述：
 * 只认「说」「计划」（工具调用、开场白不念）；「说：」带的是最近 150 字的尾巴，开头常是半句——
 * 够长时丢掉第一个句末标点之前的残句，再取最后一个完整句。
 */
export function subagentSaying(content: string, locale: ProgressLocale): string | undefined {
  const text = content.replace(/^\[子 Agent [^\]]*\]\s*/u, '');
  const saying = /^(?:说|计划)：([\s\S]+)$/u.exec(text)?.[1]?.trim();
  if (saying === undefined || saying === '') return undefined;
  let sentences = saying.split(/(?<=[。！？!?])/u).map((part) => part.trim()).filter((part) => part !== '');
  if (chars(saying).length >= 140 && sentences.length > 1) sentences = sentences.slice(1);
  const complete = sentences.filter((part) => /[。！？!?]$/u.test(part));
  return spokenNote(complete[complete.length - 1] ?? sentences[sentences.length - 1], locale);
}

/**
 * 正在执行的调用：最新一轮里还没有结果的 tool_call（同名按先后配对）；消息里还没有这次调用
 * （进度先于 tool_call 消息上报）时按进度快照里的工具名补一份不带参数的视图。
 */
function runningSteps(open: ReadonlyArray<{ tool: string; message: BrainTaskMessage }>, progress: BrainTaskProgress): ProgressStep[] {
  const latest = open.reduce((max, item) => Math.max(max, item.message.iteration), Number.NEGATIVE_INFINITY);
  const steps = open.filter((item) => item.message.iteration === latest && latest >= progress.round).map((item) => stepOf(item.tool, item.message));
  if (steps.length > 0) return steps;
  const names = progress.parallel?.tools ?? (progress.tool !== undefined && progress.tool !== '' ? progress.tool.split('、') : []);
  return names.filter((name) => name !== '').map((tool) => ({ tool }));
}

/** 「最近」的发现只看最后 3 个结果；失败只说最新那一个（后面的步骤成功了，就别再说「刚才有一步没成功」）。 */
const RECENT_RESULTS = 3;

function recentFinding(findings: ReadonlyArray<ProgressFinding | undefined>): ProgressFinding | undefined {
  for (let age = 0; age < RECENT_RESULTS && age < findings.length; age += 1) {
    const finding = findings[findings.length - 1 - age];
    if (finding === undefined || (finding.kind === 'failed' && age > 0)) continue;
    return finding;
  }
  return undefined;
}

/**
 * 任务中间消息 + 最新进度快照 → 进度事实。消息按 seq 升序（brain.messages 的顺序）；只看 tool_call / tool_result / subagent，
 * 推理（thinking）、模型文本（assistant）、追加指令（control）不进来。
 */
export function progressActivityOf(
  messages: readonly BrainTaskMessage[],
  progress: BrainTaskProgress | undefined,
  locale: ProgressLocale = 'zh',
): ProgressActivity {
  const done: Record<StepCategory, number> = { ...EMPTY_DONE };
  const open: Array<{ tool: string; message: BrainTaskMessage }> = [];
  const findings: Array<ProgressFinding | undefined> = [];
  let lastCallAt: number | undefined;
  let subagentNote: string | undefined;
  // 快照在消息里的位置（同一时刻发出的那条 progress；找不到就取最后一条 progress）与最后一条工具结果的位置
  let snapshotIndex = -1;
  let lastProgressIndex = -1;
  let lastResultIndex = -1;
  for (const [index, message] of messages.entries()) {
    if (message.kind === 'progress') {
      lastProgressIndex = index;
      if (progress !== undefined && message.progress?.ts === progress.ts) snapshotIndex = index;
    } else if (message.kind === 'tool_result') {
      lastResultIndex = index;
    }
    if (message.kind === 'tool_call') {
      const tool = toolNameOf(message);
      if (tool === undefined) continue;
      open.push({ tool, message });
      lastCallAt = message.ts;
      // 新的一次子智能体运行：上一次运行的自述作废
      if (tool === 'run_agent') subagentNote = undefined;
    } else if (message.kind === 'tool_result') {
      const tool = toolNameOf(message);
      if (tool === undefined) continue;
      done[categoryOf(tool)] += 1;
      const index = open.findIndex((item) => item.tool === tool);
      if (index >= 0) open.splice(index, 1);
      findings.push(findingOf(message));
    } else if (message.kind === 'subagent') {
      subagentNote = subagentSaying(message.content, locale) ?? subagentNote;
    }
  }
  const finding = recentFinding(findings);
  const snapshotAt = snapshotIndex >= 0 ? snapshotIndex : lastProgressIndex;
  const working = progress !== undefined && (progress.phase === 'tool' || progress.phase === 'awaiting_auth');
  // 快照那一步已经做完：快照之后有了工具结果，而且快照这一轮没有还在跑的调用 → 其实在分析结果（见 ProgressActivity.phase）。
  // 这时快照里的工具名与前导都属于做完的那一步，不能再说「现在在看一个网页」「后台说（上一步的打算）」
  const stepDone = working && lastResultIndex > snapshotAt && !open.some((item) => item.message.iteration >= progress.round);
  const current = working && !stepDone;
  const running = current ? runningSteps(open, progress) : [];
  const rawNote = current ? progress.note : undefined;
  const note = rawNote !== undefined && !BATCH_DONE_NOTE.test(rawNote) ? spokenNote(rawNote, locale) : undefined;
  return {
    ...(stepDone ? { phase: 'thinking' as const } : {}),
    running,
    done,
    ...(finding !== undefined ? { finding } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(current && lastCallAt !== undefined ? { stepStartedAt: lastCallAt } : {}),
    ...(running.some((step) => step.tool === 'run_agent') && subagentNote !== undefined ? { subagentNote } : {}),
  };
}

/** 此刻的实际阶段：消息校正过的（快照落后时为 thinking）优先，其次快照。 */
export function effectivePhase(task: { progress?: BrainTaskProgress; activity?: ProgressActivity }): BrainTaskProgress['phase'] | undefined {
  return task.activity?.phase ?? task.progress?.phase;
}

// ─────────────────────────────────────────────────────────────
// 成句：两种语言的句式表 + 按预算挑最丰富的一版
// ─────────────────────────────────────────────────────────────

/** 被动回答（查询形态 / 路由 query）整句上限（字）：一两句话，念 15 秒以内。 */
export const PROGRESS_ANSWER_MAX_CHARS = 80;
/** 主动进度 / 补报正文上限（字）：加上「【后台进度】」前缀后 ≤60 字（前台通知器与 §14.6 的口径）。 */
export const PROGRESS_NOTICE_BODY_MAX_CHARS = 54;
/** 英文句子按字母算会长得多：预算按中文字数 × 这个倍数折算。 */
const EN_BUDGET_FACTOR = 2.5;

/** describeRunningTask 的输入（progress-speech 的 ProgressSpeechTask 的子集，便于单测构造）。 */
export interface RunningTaskView {
  request: string;
  progress?: BrainTaskProgress;
  /** 进度事实（bridge 从任务中间消息算出；缺省 = 只有结构化快照，说不出参数与发现）。 */
  activity?: ProgressActivity;
  /** 兼容旧调用方：当前这一步开始的时刻 / 子智能体一句进展（activity 里有的以 activity 为准）。 */
  stepStartedAt?: number;
  subagentNote?: string;
  createdAt: number;
}

export interface ProgressSentenceOptions {
  locale?: ProgressLocale;
  /** 整句上限（中文字数；英文按 EN_BUDGET_FACTOR 折算）。缺省 PROGRESS_ANSWER_MAX_CHARS。 */
  maxChars?: number;
  /** 句首带任务主题（主动进度 / 补报：前台没指明问的是哪件事）。 */
  withTopic?: boolean;
}

interface Phrases {
  /** 句首：「还在办」/「快好了」，带主题时「「查天气」还在办」/ Still working on "…"。 */
  lead: (finishing: boolean, topic: string | undefined) => string;
  colon: string;
  sep: string;
  end: string;
  /** 「已经做了什么」之后接「现在在做什么」的连接词。 */
  now: string;
  /** 没有「已经做了什么」时，现在在做什么的前缀（中文「正」+「在搜…」）。 */
  firstNow: string;
  start: string;
  elapsed: (seconds: number) => string;
  stepTail: (seconds: number) => string;
  done: (done: Readonly<Record<StepCategory, number>>) => string | undefined;
  finding: (finding: ProgressFinding) => string;
  note: (note: string) => string;
  running: (steps: readonly ProgressStep[], subagentNote: string | undefined) => string;
  thinking: (hasDone: boolean) => string;
  finalizing: string;
  awaitingUser: string;
  awaitingAuth: string;
  idle: string;
  subtasks: (done: number, total: number) => string;
}

/** 时长口语化（中文）：52秒 / 1分13秒 / 2分钟 / 1小时5分。 */
export function formatSecondsZh(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}秒`;
  if (s < 3_600) {
    const minutes = Math.floor(s / 60);
    const rest = s % 60;
    return rest === 0 ? `${minutes}分钟` : `${minutes}分${rest}秒`;
  }
  const hours = Math.floor(s / 3_600);
  const minutes = Math.floor((s % 3_600) / 60);
  return minutes === 0 ? `${hours}小时` : `${hours}小时${minutes}分`;
}

/** 时长口语化（英文）：52 seconds / 1 min 13 s / 2 min / 1 h 5 min。 */
export function formatSecondsEn(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  if (s < 3_600) {
    const minutes = Math.floor(s / 60);
    const rest = s % 60;
    return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  }
  const hours = Math.floor(s / 3_600);
  const minutes = Math.floor((s % 3_600) / 60);
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

const VERBS_ZH: Readonly<Record<string, string>> = {
  search_memory: '在翻记忆',
  agent_status: '在查子智能体的状态',
  agent_run_detail: '在查子智能体的进度',
  scan_local_agents: '在看本机在跑的 Claude Code 和 Codex',
  cancel_agent: '在停掉一个子智能体',
  file_read: '在读文件',
  open_path: '在打开给你看',
  calculate: '在计算',
  todo_upsert: '在记待办',
  todo_list: '在看待办',
  cron_schedule: '在建定时任务',
  note_save: '在存笔记',
  memory_l1_update: '在记下你的偏好',
  publish_content_block: '在整理要展示的内容',
  ask_user: '在等你回答',
  show_canvas: '在准备画布',
  update_canvas: '在更新画布',
  list_canvas_templates: '在挑画布模板',
  find_tools: '在找合适的工具',
  get_current_time: '在看时间',
};

const VERBS_EN: Readonly<Record<string, string>> = {
  search_memory: 'checking memory',
  agent_status: 'checking the sub-agents',
  agent_run_detail: "checking a sub-agent's progress",
  scan_local_agents: 'checking the Claude Code and Codex sessions on this computer',
  cancel_agent: 'stopping a sub-agent',
  file_read: 'reading a file',
  open_path: 'opening it for you',
  calculate: 'calculating',
  todo_upsert: 'saving a to-do',
  todo_list: 'checking the to-dos',
  cron_schedule: 'setting up a scheduled task',
  note_save: 'saving a note',
  memory_l1_update: 'noting your preference',
  publish_content_block: 'preparing the content to show',
  ask_user: 'waiting for your answer',
  show_canvas: 'preparing the canvas',
  update_canvas: 'updating the canvas',
  list_canvas_templates: 'picking a canvas template',
  find_tools: 'looking for the right tool',
  get_current_time: 'checking the time',
};

function firstTarget(steps: readonly ProgressStep[], tool?: string): string | undefined {
  return steps.find((step) => (tool === undefined || step.tool === tool) && step.target !== undefined)?.target;
}

function runningZh(steps: readonly ProgressStep[], subagentNote: string | undefined): string {
  const first = steps[0];
  if (first === undefined) return '在处理';
  const n = steps.length;
  if (!steps.every((step) => step.tool === first.tool)) {
    const query = firstTarget(steps, 'web_search');
    return `在同时做${n}件事${query !== undefined ? `，其中在搜「${query}」` : ''}`;
  }
  const target = firstTarget(steps);
  switch (first.tool) {
    case 'web_search':
      if (n > 1) return `在同时搜${n}个关键词${target !== undefined ? `，比如「${target}」` : ''}`;
      return target !== undefined ? `在搜「${target}」` : '在联网搜索';
    case 'map_search':
      if (first.route !== undefined) return `在查从${first.route.from}到${first.route.to}的路线`;
      return target !== undefined ? `在地图上查「${target}」` : '在查地图';
    case 'read_web':
      return n > 1 ? `在同时看${n}个网页` : '在看一个网页';
    case 'shell':
      return n > 1 ? `在执行${n}条命令` : '在执行命令';
    case 'file_write':
      if (n > 1) return `在写${n}个文件`;
      return first.fileKind === 'web' ? '在写网页文件' : first.fileKind === 'doc' ? '在写文档' : '在写文件';
    case 'run_agent':
      return subagentNote !== undefined ? `在等子智能体做完，它刚说「${subagentNote}」` : '在等子智能体做完';
    case 'run_subtask':
      return n > 1 ? `在等${n}个子任务做完` : '在等子任务做完';
    default: {
      if (n > 1) return `在同时做${n}件事`;
      return VERBS_ZH[first.tool] ?? (first.tool.startsWith('mcp_') ? '在调用外部工具' : '在执行下一步');
    }
  }
}

function runningEn(steps: readonly ProgressStep[], subagentNote: string | undefined): string {
  const first = steps[0];
  if (first === undefined) return 'working on it';
  const n = steps.length;
  if (!steps.every((step) => step.tool === first.tool)) {
    const query = firstTarget(steps, 'web_search');
    return `doing ${n} things at once${query !== undefined ? `, including searching for "${query}"` : ''}`;
  }
  const target = firstTarget(steps);
  switch (first.tool) {
    case 'web_search':
      if (n > 1) return `running ${n} searches${target !== undefined ? `, like "${target}"` : ''}`;
      return target !== undefined ? `searching for "${target}"` : 'searching the web';
    case 'map_search':
      if (first.route !== undefined) return `checking the route from ${first.route.from} to ${first.route.to}`;
      return target !== undefined ? `looking up "${target}" on the map` : 'checking the map';
    case 'read_web':
      return n > 1 ? `reading ${n} web pages` : 'reading a web page';
    case 'shell':
      return n > 1 ? `running ${n} commands` : 'running a command';
    case 'file_write':
      if (n > 1) return `writing ${n} files`;
      return first.fileKind === 'web' ? 'writing a web page file' : first.fileKind === 'doc' ? 'writing a document' : 'writing a file';
    case 'run_agent':
      return subagentNote !== undefined ? `waiting for a sub-agent, which just said "${subagentNote}"` : 'waiting for a sub-agent to finish';
    case 'run_subtask':
      return n > 1 ? `waiting for ${n} subtasks to finish` : 'waiting for a subtask to finish';
    default: {
      if (n > 1) return `doing ${n} things at once`;
      return VERBS_EN[first.tool] ?? (first.tool.startsWith('mcp_') ? 'calling an external tool' : 'working on the next step');
    }
  }
}

const DONE_ORDER: readonly StepCategory[] = ['search', 'read', 'command', 'write'];

function totalDone(done: Readonly<Record<StepCategory, number>>): number {
  return done.search + done.read + done.command + done.write + done.other;
}

/** 计数最多的两个具名类别（同数按 DONE_ORDER）。 */
function namedDone(done: Readonly<Record<StepCategory, number>>): StepCategory[] {
  return DONE_ORDER.filter((category) => done[category] > 0)
    .sort((a, b) => done[b] - done[a])
    .slice(0, 2);
}

function doneZh(done: Readonly<Record<StepCategory, number>>): string | undefined {
  const total = totalDone(done);
  if (total === 0) return undefined;
  const named = namedDone(done);
  const word = (category: StepCategory): string => {
    const n = done[category];
    return { search: `搜了${n}次`, read: `看了${n}个网页`, command: `执行了${n}条命令`, write: `写了${n}个文件`, other: `做了${n}步` }[category];
  };
  if (named.length === 0) return `已经做了${total}步`;
  const covered = named.reduce((sum, category) => sum + done[category], 0);
  return covered === total ? `已经${named.map(word).join('、')}` : `已经做了${total}步，包括${named.map(word).join('、')}`;
}

function doneEn(done: Readonly<Record<StepCategory, number>>): string | undefined {
  const total = totalDone(done);
  if (total === 0) return undefined;
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const named = namedDone(done);
  const word = (category: StepCategory): string => {
    const n = done[category];
    return {
      search: plural(n, 'search', 'searches'),
      read: `${plural(n, 'page', 'pages')} read`,
      command: `${plural(n, 'command', 'commands')} run`,
      write: `${plural(n, 'file', 'files')} written`,
      other: plural(n, 'step', 'steps'),
    }[category];
  };
  if (named.length === 0) return `${plural(total, 'step', 'steps')} so far`;
  const covered = named.reduce((sum, category) => sum + done[category], 0);
  return covered === total
    ? `${named.map(word).join(' and ')} so far`
    : `${plural(total, 'step', 'steps')} so far, including ${named.map(word).join(' and ')}`;
}

function findingZh(finding: ProgressFinding): string {
  switch (finding.kind) {
    case 'searched':
      if (finding.query !== undefined) return `搜「${finding.query}」找到${finding.count !== undefined ? `${finding.count}条结果` : '了结果'}`;
      if (finding.title !== undefined) return `搜到了「${finding.title}」${finding.count !== undefined ? `等${finding.count}条结果` : '等结果'}`;
      return finding.count !== undefined ? `搜到了${finding.count}条结果` : '搜索有了结果';
    case 'search_empty':
      return '有一次没搜到结果';
    case 'read':
      return finding.title !== undefined ? `刚看完「${finding.title}」` : '刚看完一个网页';
    case 'read_empty':
      return '有个网页没读到正文';
    case 'places':
      return finding.count !== undefined ? `地图上找到了${finding.count}个地点` : '地图上找到了地点';
    case 'route':
      return '路线查到了';
    case 'wrote':
      return finding.file === 'web' ? '网页文件写好了' : finding.file === 'doc' ? '文档写好了' : '文件写好了';
    case 'opened':
      return '已经在你电脑上打开了';
    case 'canvas':
      return finding.title !== undefined ? `画布「${finding.title}」已经展示` : '画布已经展示';
    case 'block':
      return finding.title !== undefined ? `备好了内容卡片「${finding.title}」` : '备好了内容卡片';
    case 'agent_done':
      return '子智能体交回了结果';
    case 'failed':
      return { search: '刚才有一次搜索没成功', read: '刚才有个网页没打开', command: '刚才有一条命令没执行成功', write: '刚才有个文件没写成功', other: '刚才有一步没成功' }[finding.category];
  }
}

function findingEn(finding: ProgressFinding): string {
  switch (finding.kind) {
    case 'searched':
      if (finding.query !== undefined) return `found ${finding.count !== undefined ? `${finding.count} results` : 'results'} for "${finding.query}"`;
      if (finding.title !== undefined) return `found ${finding.count !== undefined ? `${finding.count} results` : 'results'}, like "${finding.title}"`;
      return finding.count !== undefined ? `found ${finding.count} results` : 'the search came back';
    case 'search_empty':
      return 'one search came back empty';
    case 'read':
      return finding.title !== undefined ? `just read "${finding.title}"` : 'just read a web page';
    case 'read_empty':
      return 'one page had no readable text';
    case 'places':
      return finding.count !== undefined ? `found ${finding.count} places on the map` : 'found places on the map';
    case 'route':
      return 'got the route';
    case 'wrote':
      return finding.file === 'web' ? 'the web page file is written' : finding.file === 'doc' ? 'the document is written' : 'the file is written';
    case 'opened':
      return "it's open on your computer";
    case 'canvas':
      return finding.title !== undefined ? `the canvas "${finding.title}" is on screen` : 'the canvas is on screen';
    case 'block':
      return finding.title !== undefined ? `prepared the content card "${finding.title}"` : 'prepared a content card';
    case 'agent_done':
      return 'the sub-agent handed back its result';
    case 'failed':
      return {
        search: 'a search just failed',
        read: "a page just couldn't be opened",
        command: 'a command just failed',
        write: "a file just couldn't be written",
        other: "a step just didn't work",
      }[finding.category];
  }
}

const ZH: Phrases = {
  lead: (finishing, topic) => `${topic !== undefined ? `「${topic}」` : ''}${finishing ? '快好了' : '还在办'}`,
  colon: '：',
  sep: '，',
  end: '。',
  now: '；现在',
  firstNow: '正',
  start: '刚开始处理',
  elapsed: (seconds) => `已用${formatSecondsZh(seconds)}`,
  stepTail: (seconds) => `，这一步已用${formatSecondsZh(seconds)}`,
  done: doneZh,
  finding: findingZh,
  note: (note) => `后台说「${note}」`,
  running: runningZh,
  thinking: (hasDone) => (hasDone ? '在分析刚拿到的结果' : '在分析'),
  finalizing: '在整理结论',
  awaitingUser: '在等你回答',
  awaitingAuth: '在等你在屏幕上确认一个操作',
  idle: '在处理',
  subtasks: (done, total) => (done === 0 ? `，${total}个子任务都还在做` : `，${total}个子任务做完了${done}个`),
};

const EN: Phrases = {
  lead: (finishing, topic) =>
    topic !== undefined ? (finishing ? `Almost done with "${topic}"` : `Still working on "${topic}"`) : finishing ? 'Almost done' : 'Still working on it',
  colon: ': ',
  sep: ', ',
  end: '.',
  now: '; now ',
  firstNow: '',
  start: 'just getting started',
  elapsed: (seconds) => `${formatSecondsEn(seconds)} in`,
  stepTail: (seconds) => `, this step has taken ${formatSecondsEn(seconds)}`,
  done: doneEn,
  finding: findingEn,
  note: (note) => `the background says "${note}"`,
  running: runningEn,
  thinking: (hasDone) => (hasDone ? 'going through what it found' : 'thinking it over'),
  finalizing: 'putting the answer together',
  awaitingUser: 'waiting for your answer',
  awaitingAuth: 'waiting for you to approve something on screen',
  idle: 'working on it',
  subtasks: (done, total) => `, ${done} of ${total} subtasks done`,
};

function phrasesFor(locale: ProgressLocale | undefined): Phrases {
  return locale === 'en' ? EN : ZH;
}

/** 已用时（秒）：墙钟（now - createdAt）与快照 elapsedMs 取大——心跳 30 秒一次，只看快照会把「已用」说旧。 */
export function elapsedSecondsOf(task: Pick<RunningTaskView, 'createdAt' | 'progress'>, now: number): number {
  const wall = task.createdAt > 0 ? now - task.createdAt : 0;
  return Math.max(0, Math.round(Math.max(task.progress?.elapsedMs ?? 0, wall) / 1000));
}

/** 快照里没有对应 tool_call 消息时，按工具名补一份不带参数的视图（并行批次用仍在执行的工具名）。 */
function snapshotSteps(progress: BrainTaskProgress): ProgressStep[] {
  const names = progress.parallel?.tools ?? (progress.tool !== undefined && progress.tool !== '' ? progress.tool.split('、') : []);
  return names.filter((name) => name !== '').map((tool) => ({ tool }));
}

/** 子任务还没全部做完时的尾巴（并行批次已经说了「同时做几件」，不再叠）。 */
function subtasksTail(progress: BrainTaskProgress, words: Phrases): string {
  const subtasks = progress.subtasks;
  if (subtasks === undefined || subtasks.total === 0 || subtasks.done >= subtasks.total) return '';
  if (progress.phase === 'tool' && progress.parallel !== undefined) return '';
  return words.subtasks(subtasks.done, subtasks.total);
}

/** 「现在在做什么」（以「在」开头的中文短语 / 英文现在分词短语），不含主题与用时。 */
function currentPhrase(task: RunningTaskView, words: Phrases, withTargets = true): string {
  const progress = task.progress;
  if (progress === undefined) return words.idle;
  const activity = task.activity;
  const hasDone = activity !== undefined && totalDone(activity.done) > 0;
  switch (effectivePhase(task)) {
    case 'tool': {
      const steps = activity !== undefined && activity.running.length > 0 ? activity.running : snapshotSteps(progress);
      // 并行批次全部做完、下一轮还没开始：其实是在看结果
      if (steps.length === 0) return `${words.thinking(hasDone)}${subtasksTail(progress, words)}`;
      const shown = withTargets ? steps : steps.map((step) => ({ tool: step.tool, ...(step.fileKind !== undefined ? { fileKind: step.fileKind } : {}) }));
      const subagent = withTargets ? (activity?.subagentNote ?? task.subagentNote) : undefined;
      return `${words.running(shown, subagent)}${subtasksTail(progress, words)}`;
    }
    case 'thinking':
      return `${words.thinking(hasDone)}${subtasksTail(progress, words)}`;
    case 'finalizing':
      return words.finalizing;
    case 'awaiting_user':
      return words.awaitingUser;
    case 'awaiting_auth':
      return words.awaitingAuth;
    default:
      return words.idle;
  }
}

/** 可取舍的部件与它们的信息量分（预算不够时按总分从高到低试，取第一版放得进的）。 */
type OptionalPart = 'note' | 'finding' | 'topic' | 'done' | 'stepTail';
/** 后台前导 > 最近发现 > 任务主题（主动进度时）> 计数 > 这一步用时。 */
const PART_SCORE: Readonly<Record<OptionalPart, number>> = { note: 3.5, finding: 3, topic: 2.5, done: 2, stepTail: 1 };

/** 现有部件的全部组合，按信息量从高到低（同分时部件少的在前——更短）。 */
function partCombos(present: readonly OptionalPart[]): OptionalPart[][] {
  const combos: OptionalPart[][] = [];
  for (let mask = (1 << present.length) - 1; mask >= 0; mask -= 1) combos.push(present.filter((_, index) => (mask & (1 << index)) !== 0));
  const score = (combo: readonly OptionalPart[]): number => combo.reduce((sum, part) => sum + PART_SCORE[part], 0);
  return combos.sort((a, b) => score(b) - score(a) || a.length - b.length);
}

/**
 * 进行中任务的一句进度（查询形态 / 路由 query / 补报 / 主动进度共用）：
 * 「还在办：已经搜了6次、看了2个网页，刚看完「乘联会6月市场分析」；现在在搜「比亚迪 营收」，已用52秒。」
 * 部件按信息量取舍（后台前导 > 最近发现 > 计数 > 这一步用时），整句不超过 maxChars；
 * 还没有任何进度时说「还在办：刚开始处理，已用N秒。」，收尾阶段句首说「快好了」。
 */
export function describeRunningTask(task: RunningTaskView, now: number, options: ProgressSentenceOptions & { topic?: string } = {}): string {
  const locale = options.locale ?? 'zh';
  const words = phrasesFor(locale);
  const budget = Math.round((options.maxChars ?? PROGRESS_ANSWER_MAX_CHARS) * (locale === 'en' ? EN_BUDGET_FACTOR : 1));
  const seconds = elapsedSecondsOf(task, now);
  const progress = task.progress;
  const finishing = effectivePhase(task) === 'finalizing';
  const topic = options.withTopic === true && options.topic !== undefined && options.topic !== '' ? options.topic : undefined;
  if (progress === undefined || progress.phase === 'queued') {
    for (const lead of [words.lead(false, topic), words.lead(false, undefined)]) {
      const line = `${lead}${words.colon}${words.start}${words.sep}${words.elapsed(seconds)}${words.end}`;
      if (chars(line).length <= budget) return line;
    }
    return clipChars(`${words.lead(false, undefined)}${words.colon}${words.start}${words.end}`, budget);
  }
  const activity = task.activity;
  // 只做了一步时「已经做了1步」是废话（发现里已经说了那一步的结果）
  const doneText = activity !== undefined && totalDone(activity.done) >= 2 ? words.done(activity.done) : undefined;
  const findingText = activity?.finding !== undefined ? words.finding(activity.finding) : undefined;
  const noteText = activity?.note !== undefined ? words.note(activity.note) : undefined;
  const stepStartedAt = activity?.stepStartedAt ?? task.stepStartedAt;
  const stepSeconds = stepStartedAt !== undefined && effectivePhase(task) === 'tool' ? Math.max(0, Math.round((now - stepStartedAt) / 1000)) : undefined;
  const stepTail = stepSeconds !== undefined && stepSeconds >= 60 && stepSeconds < seconds ? words.stepTail(stepSeconds) : '';
  const current = currentPhrase(task, words);
  const present: OptionalPart[] = [];
  if (noteText !== undefined) present.push('note');
  if (findingText !== undefined) present.push('finding');
  if (topic !== undefined) present.push('topic');
  if (doneText !== undefined) present.push('done');
  if (stepTail !== '') present.push('stepTail');
  const compose = (parts: readonly OptionalPart[], elapsed = true): string => {
    const pre = [parts.includes('done') ? doneText : undefined, parts.includes('finding') ? findingText : undefined].filter(
      (part): part is string => part !== undefined,
    );
    const body = pre.length > 0 ? `${pre.join(words.sep)}${words.now}${current}` : `${words.firstNow}${current}`;
    const note = parts.includes('note') && noteText !== undefined ? `${words.sep}${noteText}` : '';
    const tail = elapsed ? `${words.sep}${words.elapsed(seconds)}${parts.includes('stepTail') ? stepTail : ''}` : '';
    return `${words.lead(finishing, parts.includes('topic') ? topic : undefined)}${words.colon}${body}${note}${tail}${words.end}`;
  };
  for (const parts of partCombos(present)) {
    const line = compose(parts);
    if (chars(line).length <= budget) return line;
  }
  const bare = compose([], false);
  return chars(bare).length <= budget ? bare : clipChars(bare, budget);
}

/**
 * 多任务合并句里每件事的阶段短语（不带计数与用时）：「正在搜「北京 明天 天气」」「快好了」「刚开始处理」。
 * withTargets=false 时不带搜索词（合并句放不下时的退路）。
 */
export function briefStage(task: RunningTaskView, locale: ProgressLocale = 'zh', withTargets = true): string {
  const words = phrasesFor(locale);
  const progress = task.progress;
  if (progress === undefined || progress.phase === 'queued') return words.start;
  if (progress.phase === 'finalizing') return locale === 'en' ? 'almost done' : '快好了';
  return `${words.firstNow}${currentPhrase(task, words, withTargets)}`;
}

/** 进度句去掉用时之后的内容键（同一任务两次口播的去重依据；中英文两种用时写法都去掉）。 */
export function progressKey(line: string): string {
  return line
    .replace(/(?:，这一步)?已用(?:\d+(?:小时|分钟|分|秒))+/gu, '')
    .replace(/(?:, this step has taken )?\b\d+ (?:h|min|s|seconds?)\b(?: \d+ (?:min|s)\b)?(?: in)?/gu, '');
}

/** 已完成一步的通用说法（结果没有可说的要点时）。 */
function stepDoneWord(category: StepCategory, locale: ProgressLocale): string {
  if (locale === 'en') {
    return { search: 'a search came back', read: 'read a web page', command: 'ran a command', write: 'wrote a file', other: 'finished a step' }[category];
  }
  return { search: '搜索有了结果', read: '看完一个网页', command: '执行完一条命令', write: '写好一个文件', other: '完成了一步' }[category];
}

/**
 * after 增量形态的「最近进展」：增量里的每一步说一句（开始做什么 / 拿到了什么），相邻重复的合并，取最后 3 句。
 * 只认 tool_call（白名单参数）、tool_result（结构化要点）与少数阶段（收尾 / 等你回答 / 等你确认）；
 * 推理、模型文本、追加指令、结果原文不进来。
 */
export function recentUpdates(messages: readonly BrainTaskMessage[], locale: ProgressLocale = 'zh'): string[] {
  const words = phrasesFor(locale);
  const started = (phrase: string): string => (locale === 'en' ? `started ${phrase}` : `开始${phrase.replace(/^在/u, '')}`);
  const called = new Set<string>();
  for (const message of messages) {
    if (message.kind !== 'tool_call') continue;
    const tool = toolNameOf(message);
    if (tool !== undefined) called.add(`${message.iteration}:${tool}`);
  }
  const phrases: string[] = [];
  const push = (phrase: string | undefined): void => {
    if (phrase !== undefined && phrases[phrases.length - 1] !== phrase) phrases.push(phrase);
  };
  for (const message of messages) {
    if (message.kind === 'tool_call') {
      const tool = toolNameOf(message);
      if (tool !== undefined && tool !== 'ask_user') push(started(words.running([stepOf(tool, message)], undefined)));
    } else if (message.kind === 'tool_result') {
      const tool = toolNameOf(message);
      if (tool === undefined) continue;
      const finding = findingOf(message);
      push(finding !== undefined ? words.finding(finding) : tool === 'ask_user' ? (locale === 'en' ? 'got your answer' : '收到了你的回答') : stepDoneWord(categoryOf(tool), locale));
    } else if (message.kind === 'progress' && message.progress !== undefined) {
      const progress = message.progress;
      if (progress.phase === 'tool' && progress.parallel === undefined && progress.tool !== undefined && !called.has(`${message.iteration}:${progress.tool}`)) {
        push(started(words.running([{ tool: progress.tool }], undefined)));
      } else if (progress.phase === 'finalizing') push(words.finalizing);
      else if (progress.phase === 'awaiting_user') push(words.awaitingUser);
      else if (progress.phase === 'awaiting_auth') push(locale === 'en' ? 'waiting for your approval' : '在等你确认');
    }
  }
  return phrases.slice(-3);
}
