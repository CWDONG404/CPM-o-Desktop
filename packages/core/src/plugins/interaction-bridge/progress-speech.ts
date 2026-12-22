/**
 * 进度口播文案（纯函数）：把后台任务的进度说成一句能直接念给用户的话。
 *
 * 用在四处，共用 speakTaskProgress / speakSessionProgress（进行中的那句由 progress-report.ts 的 describeRunningTask 成句）：
 * delegate_task 的只读查询形态（只带 task_id）、委派路由器判成 query 的追问、用户问进度前台没查时的补报（progress-question.ts）、
 * 主动进度（proactive-progress.ts）。
 * 纪律：一句话、带事实——正在做什么（人话化的动作 + 搜索词）、已经拿到什么（网页标题 / 后台前导）、做了多少、已用多久；
 * 在等用户时直接说问题；不念轮次、阶段名、英文工具名、网址、路径、JSON（真机上小脑只念「有内容」的回填，
 * 而且基本照念——2026-10 台账里「第六轮」都被念了出来）。中文为主；英文会话（locale=en）有对应句式。
 */
import type { BrainTaskMessage, BrainTaskProgress, CancelReason, UserPrompt } from '@cpmo/protocol';
import { CANCEL_ERROR_NOTICES, failureSpokenNotice, type TaskFailureKind } from '../brain/task-stop';
import {
  PROGRESS_ANSWER_MAX_CHARS,
  briefStage,
  describeRunningTask,
  elapsedSecondsOf,
  formatSecondsEn,
  formatSecondsZh,
  recentUpdates,
  type ProgressActivity,
  type ProgressLocale,
} from './progress-report';
import { toSpokenText } from './spoken-text';

export { progressKey } from './progress-report';
export type { ProgressLocale } from './progress-report';

/** 单任务「在等你确认 / 已办完 / 没办成」这类短句的上限（字）。进行中那句按 PROGRESS_ANSWER_MAX_CHARS。 */
export const PROGRESS_SPEECH_MAX_CHARS = 60;
/**
 * 同一任务（进行中）短时间内再问、进度又没变时的回答（不重复刚说过的内容）。中性说法：只对进行中的任务用，
 * 不带「还在办」——终态 / 停止中 / 没有任务时一律如实回答，不走节流。
 */
export const PROGRESS_REPEAT_NOTICE = '进度和刚才说的一样。';
const PROGRESS_REPEAT_NOTICE_EN = "Same progress as I just said.";
/** 多任务合并句上限（字）。 */
const MULTI_SPEECH_MAX_CHARS = 100;
/** 回填字节上限（红线 §14.4：≤2048B）。 */
const BACKFILL_MAX_BYTES = 2_048;
/** 英文句子按字母算会长得多：上限按中文字数 × 这个倍数折算（与 progress-report 同口径）。 */
const EN_CHARS_FACTOR = 2.5;

/** 「和刚才说的一样」（按语种）。 */
export function progressRepeatNotice(locale: ProgressLocale = 'zh'): string {
  return locale === 'en' ? PROGRESS_REPEAT_NOTICE_EN : PROGRESS_REPEAT_NOTICE;
}

export interface ProgressSpeechTask {
  /** 原始需求（取主题用）。 */
  request: string;
  /** 谁在做（coding 前台：agent 显示名）。几件合并成一句时放在主题前，主题一样也分得清。 */
  owner?: string;
  status: string;
  progress?: BrainTaskProgress;
  /**
   * 进度事实（bridge 从任务中间消息算出：正在执行的调用与关键参数、已完成计数、最近发现、后台前导、这一步的起点、子智能体自述）。
   * 缺省 = 只有结构化快照：说得出在做哪类事，说不出搜什么、查到了什么。
   */
  activity?: ProgressActivity;
  /**
   * 当前这一步开始的时刻（epoch ms）：进度句据此说「这一步已用多久」——「已用 30 秒」连说三遍是 10-09 的真实投诉
   * （快照的 elapsedMs 是整任务的，心跳不刷新它）。缺省不说这一步的用时。activity 里有的以 activity 为准。
   */
  stepStartedAt?: number;
  /** 子智能体最近一句进展（已限长）；正在 run_agent 时随进度句带一句。activity 里有的以 activity 为准。 */
  subagentNote?: string;
  /** 在等用户回答的问题（本任务名下待答的提问）。 */
  pendingQuestion?: string;
  /**
   * 这个问题能不能口头回答：只有它正排在会话提问队首（且队首不是授权卡）时，口头回答才会被路由器投给它——
   * 能就说「直接说就行」，否则说「请在屏幕上回答」（别让用户对着收不到的入口说话）。
   */
  questionByVoice?: boolean;
  /**
   * 在等用户点授权的工具名（授权卡的 toolName）。口播只说工具的中文说法，认不出就说「一个需要你确认的操作」——
   * 卡片上的动作描述带参数（命令行、路径、原始 Markdown），不念。
   */
  pendingAuthorization?: string;
  result?: string;
  /**
   * 失败分类（failed 的口播说法走 failureSpokenNotice）。task.error 原文不进口播——可能是英文、内部细节或
   * 配置键名（如 `brain react exceeded max rounds`）。
   */
  failureKind?: TaskFailureKind;
  /** 停止原因（failed(timeout) / 重启收口的说法）。 */
  cancelReason?: CancelReason;
  createdAt: number;
}

/** 进度句的成句选项（四处调用方各自的预算）。 */
export interface SpeakProgressOptions {
  /** 会话语种（en → 英文句式；缺省中文）。 */
  locale?: ProgressLocale;
  /** 进行中那句的上限（中文字数）。缺省 PROGRESS_ANSWER_MAX_CHARS（被动回答）；主动进度 / 补报用 PROGRESS_NOTICE_BODY_MAX_CHARS。 */
  maxChars?: number;
  /** 句首带任务主题（主动进度 / 补报：前台没指明问的是哪件事）。 */
  withTopic?: boolean;
}

/** 工具名 → 口语动词（给路由判定看的阶段描述与授权口播用；未列出的 mcp_* 统称外部工具）。 */
const TOOL_WORDS: Record<string, string> = {
  web_search: '联网搜索',
  read_web: '读网页',
  search_memory: '查记忆',
  run_agent: '交给子智能体处理',
  agent_status: '查子智能体的状态',
  agent_run_detail: '查子智能体的进度',
  scan_local_agents: '扫本机在跑的 Claude Code / Codex',
  cancel_agent: '停掉一个子智能体',
  shell: '执行命令',
  file_read: '读文件',
  file_write: '写文件',
  open_path: '打开文件',
  calculate: '计算',
  todo_upsert: '记待办',
  todo_list: '看待办',
  cron_schedule: '建定时任务',
  note_save: '存笔记',
  memory_l1_update: '记下你的偏好',
  publish_content_block: '整理内容',
  ask_user: '等你回答',
  run_subtask: '交给子任务处理',
  show_canvas: '准备画布',
  update_canvas: '更新画布',
};

function chars(text: string): string[] {
  return Array.from(text);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const list = chars(flat);
  return list.length <= max ? flat : `${list.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** 按 UTF-8 字节截断（不切半个字）。 */
export function clipBytes(text: string, maxBytes: number = BACKFILL_MAX_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  for (const char of chars(text)) {
    if (Buffer.byteLength(`${out}${char}…`, 'utf8') > maxBytes) break;
    out += char;
  }
  return `${out}…`;
}

/**
 * 需求 → 口语主题（去掉「帮我/请/麻烦」之类的开头，截到第一个标点、≤10 字）。
 * 英文会话（locale=en）：去掉 please / can you 之类的开头，截到第一个句读、≤32 个字符（英文单词长，10 个字符念不出主题）。
 */
export function topicOf(request: string, locale: ProgressLocale = 'zh'): string {
  if (locale === 'en') {
    const stripped = request
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:(?:please|can you|could you|help me|i want to|i need to|i'd like to)\s+)+/i, '')
      .split(/[，。！？,.!?；;\n]/)[0]
      ?.trim() ?? '';
    return clip(stripped === '' ? request : stripped, 32);
  }
  const stripped = request
    .replace(/\s+/g, '')
    .replace(/^(?:请你|请|麻烦你?|帮忙|帮我|你能不能|能不能|可以|给我|替我|我想|我要|我需要)+/, '')
    .split(/[，。！？,.!?；;、\n]/)[0] ?? '';
  return clip(stripped === '' ? request : stripped, 10);
}

function toolWord(tool: string | undefined): string {
  if (tool === undefined || tool === '') return '处理';
  if (tool.startsWith('mcp_')) return '调用外部工具';
  return TOOL_WORDS[tool] ?? `用 ${tool}`;
}

/** 子任务还没全部做完时的进度尾巴（「，子任务1/3已完成」）；没派子任务或都做完了不说。 */
function subtaskSuffix(progress: BrainTaskProgress): string {
  const subtasks = progress.subtasks;
  if (subtasks === undefined || subtasks.total === 0 || subtasks.done >= subtasks.total) return '';
  return `，子任务${subtasks.done}/${subtasks.total}已完成`;
}

/** 进行中的阶段短语（不含主题、不含用时）。 */
function stagePhrase(task: ProgressSpeechTask): string {
  const progress = task.progress;
  if (progress === undefined) return '刚开始处理';
  const phrase = basePhrase(progress);
  // 并行批次已经说了「同时做几件、做完几件」，不再叠子任务计数
  const withSubtasks = progress.phase === 'thinking' || (progress.phase === 'tool' && progress.parallel === undefined);
  return withSubtasks ? `${phrase}${subtaskSuffix(progress)}` : phrase;
}

function basePhrase(progress: BrainTaskProgress): string {
  switch (progress.phase) {
    case 'tool':
      // 同轮并行批次：说「同时做几件事、做完几件」，不念一串工具名
      if (progress.parallel !== undefined) {
        return `第${progress.round}轮，同时做${progress.parallel.total}件事，已完成${progress.parallel.done}件`;
      }
      return `第${progress.round}轮，正在${toolWord(progress.tool)}`;
    case 'thinking':
      return `第${progress.round}轮，正在分析`;
    case 'finalizing':
      return '正在整理结论';
    case 'awaiting_auth': {
      const words = authorizationWords(progress.tool);
      return words !== undefined ? `在等你在屏幕上确认${words}` : '在等你确认屏幕上的一个操作';
    }
    case 'awaiting_user':
      return '在等你回答';
    case 'cancelling':
      return '正在停止';
    case 'queued':
      return '刚开始处理';
    default:
      return `第${progress.round}轮`;
  }
}

/**
 * 给路由器看的一句进度描述（「第2轮，正在联网搜索」「在等你回答」）：只进判定模型的提示词，不念给用户
 * （所以保留轮次）；念给用户的句子走 speakTaskProgress / describeRunningTask。
 */
export function describeStage(progress: BrainTaskProgress | undefined): string {
  return stagePhrase({ request: '', status: 'running', createdAt: 0, ...(progress !== undefined ? { progress } : {}) });
}

/**
 * 单任务进度句：
 * 等用户回答 → 「还在等你确认：<问题>直接说就行。」（这是没有 standalone 的方言（semantic-v3）上最可靠的问题口播时机）；
 * 进行中 → describeRunningTask（「还在办：已经搜了6次、看了2个网页，刚看完「…」；现在在搜「…」，已用52秒。」）；
 * 终态 → 结论 / 原因的短句。
 */
export function speakTaskProgress(task: ProgressSpeechTask, now: number = Date.now(), options: SpeakProgressOptions = {}): string {
  const locale = options.locale ?? 'zh';
  if (locale === 'en') return speakTaskProgressEn(task, now, options);
  if (task.status === 'done') return clip(`已经办完了：${task.result ?? '结果已经告诉你了'}`, PROGRESS_SPEECH_MAX_CHARS);
  if (task.status === 'failed') return clip(`没办成：${failedSpoken(task)}。`, PROGRESS_SPEECH_MAX_CHARS);
  if (task.status === 'cancelled' || task.status === 'destroyed') return '这个任务已经取消了。';
  // 已决定停止、在等推理与工具退出（打断线 cancelling）：不能再说「还在办」
  if (task.status === 'cancelling') return '这个任务正在停止。';
  if (task.pendingQuestion !== undefined) {
    const suffix = task.questionByVoice === true ? '直接说就行。' : '请在屏幕上回答。';
    const head = '还在等你确认：';
    const room = PROGRESS_SPEECH_MAX_CHARS - chars(head).length - chars(suffix).length;
    return `${head}${clip(task.pendingQuestion, room)}${suffix}`;
  }
  if (task.pendingAuthorization !== undefined) {
    const words = authorizationWords(task.pendingAuthorization);
    return clip(words !== undefined ? `还在等你在屏幕上确认${words}。` : '屏幕上有一个需要你确认的操作，还在等你点。', PROGRESS_SPEECH_MAX_CHARS);
  }
  if (task.status === 'paused') return `任务暂停着，已用${formatSecondsZh(elapsedSecondsOf(task, now))}。`;
  return describeRunningTask(task, now, {
    locale,
    maxChars: options.maxChars ?? PROGRESS_ANSWER_MAX_CHARS,
    ...(options.withTopic === true ? { withTopic: true, topic: topicOf(task.request) } : {}),
  });
}

/** 英文会话的单任务进度句（句式同中文版；失败只说分类的英文说法，不念 task.error）。 */
function speakTaskProgressEn(task: ProgressSpeechTask, now: number, options: SpeakProgressOptions): string {
  const max = Math.round(PROGRESS_SPEECH_MAX_CHARS * EN_CHARS_FACTOR);
  if (task.status === 'done') return clip(`It's done: ${task.result ?? 'I already told you the result'}`, max);
  if (task.status === 'failed') return clip(`It didn't work out: ${failedSpokenEn(task)}.`, max);
  if (task.status === 'cancelled' || task.status === 'destroyed') return 'This task has been cancelled.';
  if (task.status === 'cancelling') return 'This task is stopping.';
  if (task.pendingQuestion !== undefined) {
    const suffix = task.questionByVoice === true ? ' Just say it.' : ' Please answer on screen.';
    const head = 'Still waiting for you to confirm: ';
    const room = max - chars(head).length - chars(suffix).length;
    return `${head}${clip(task.pendingQuestion, room)}${suffix}`;
  }
  if (task.pendingAuthorization !== undefined) {
    const words = authorizationWordsEn(task.pendingAuthorization);
    return words !== undefined ? `Still waiting for you to approve ${words} on screen.` : 'There is an action on screen waiting for your approval.';
  }
  if (task.status === 'paused') return `The task is paused, ${formatSecondsEn(elapsedSecondsOf(task, now))} in.`;
  return describeRunningTask(task, now, {
    locale: 'en',
    maxChars: options.maxChars ?? PROGRESS_ANSWER_MAX_CHARS,
    ...(options.withTopic === true ? { withTopic: true, topic: topicOf(task.request, 'en') } : {}),
  });
}

/**
 * 授权卡的口播说法：认得的工具说「是否允许<中文说法>」（子智能体的审批 run_agent:<档位>:<工具> 说「子智能体的一个操作」）；
 * 认不出回 undefined（调用方说「一个需要你确认的操作」）——绝不念英文工具名和参数。
 */
function authorizationWords(tool: string | undefined): string | undefined {
  if (tool !== undefined && tool.startsWith('run_agent:')) return '子智能体的一个操作';
  const word = toolWordZh(tool);
  return word !== undefined ? `是否允许${word}` : undefined;
}

/** 授权卡的英文说法（认不出回 undefined）。 */
const AUTHORIZATION_WORDS_EN: Record<string, string> = {
  shell: 'running a command',
  file_write: 'writing a file',
  file_read: 'reading a file',
  open_path: 'opening a file',
  run_agent: 'handing it to a sub-agent',
  run_subtask: 'starting a subtask',
  web_search: 'a web search',
  read_web: 'reading a web page',
  cancel_agent: 'stopping a sub-agent',
  cron_schedule: 'creating a scheduled task',
  memory_l1_update: 'saving your preference',
};

function authorizationWordsEn(tool: string | undefined): string | undefined {
  if (tool === undefined || tool === '') return undefined;
  if (tool.startsWith('run_agent:')) return "a sub-agent's action";
  if (tool.startsWith('mcp_')) return 'an external tool call';
  return AUTHORIZATION_WORDS_EN[tool];
}

/** 失败任务的口播原因（分类说法，不念 task.error 原文）：总超时 / 重启中断按停止原因说，其余按失败分类说。 */
function failedSpoken(task: ProgressSpeechTask): string {
  if (task.cancelReason === 'timeout') return failureSpokenNotice('total_timeout');
  if (task.cancelReason === 'restart') return CANCEL_ERROR_NOTICES.restart;
  return failureSpokenNotice(task.failureKind ?? 'internal');
}

/** 失败分类的英文说法（与 failureSpokenNotice 一一对应）。 */
const FAILURE_SPOKEN_EN: Record<TaskFailureKind, string> = {
  max_rounds: 'it took too many steps to finish',
  total_timeout: 'it ran out of time',
  llm_timeout: 'the background model timed out',
  unconfigured: "the task model isn't configured",
  llm_error: 'the background model service failed',
  context_overflow: 'there was too much material for the background model',
  disabled: 'the background task model is turned off',
  empty_result: "the background couldn't put together an answer",
  internal: 'something went wrong in the background',
};

function failedSpokenEn(task: ProgressSpeechTask): string {
  if (task.cancelReason === 'timeout') return FAILURE_SPOKEN_EN.total_timeout;
  if (task.cancelReason === 'restart') return 'the service restarted and the task was interrupted';
  return FAILURE_SPOKEN_EN[task.failureKind ?? 'internal'];
}

/**
 * 多任务合并句：「两件事在办：查天气，正在搜「北京 明天 天气」；订机票，在等你确认：几个人？。」（≤100 字，
 * 调用方给了更小的 maxChars 就按它；放不下时先去掉搜索词）。每件事只说阶段，不带计数与用时。
 */
/** 合并句里的一项开头：有 owner（coding 前台的 agent）时「Codex：主题」，否则只有主题。 */
function owned(task: ProgressSpeechTask, locale: ProgressLocale): string {
  const topic = topicOf(task.request, locale);
  return task.owner !== undefined ? `${task.owner}${locale === 'en' ? ': ' : '：'}${topic}` : topic;
}

export function speakSessionProgress(tasks: ProgressSpeechTask[], now: number = Date.now(), options: SpeakProgressOptions = {}): string {
  const locale = options.locale ?? 'zh';
  if (tasks.length === 0) return locale === 'en' ? 'No background tasks are running right now.' : '现在没有在办的后台任务。';
  if (tasks.length === 1) return speakTaskProgress(tasks[0]!, now, options);
  const cap = options.maxChars !== undefined ? Math.min(options.maxChars, MULTI_SPEECH_MAX_CHARS) : MULTI_SPEECH_MAX_CHARS;
  const max = locale === 'en' ? Math.round(cap * EN_CHARS_FACTOR) : cap;
  const sentence = (withTargets: boolean): string => {
    const items = tasks.map((task) => {
      if (task.pendingQuestion !== undefined) {
        return locale === 'en'
          ? `${owned(task, 'en')}, waiting for you to confirm: ${clip(task.pendingQuestion, 40)}`
          : `${owned(task, 'zh')}，在等你确认：${clip(task.pendingQuestion, 16)}`;
      }
      const stage = briefStage(task, locale, withTargets);
      return locale === 'en' ? `${owned(task, 'en')}, ${stage}` : `${owned(task, 'zh')}，${stage}`;
    });
    if (locale === 'en') return `${tasks.length} things in progress: ${items.join('; ')}.`;
    const counts = ['', '一', '两', '三', '四', '五', '六', '七', '八'];
    return `${counts[tasks.length] ?? tasks.length}件事在办：${items.join('；')}。`;
  };
  const rich = sentence(true);
  return chars(rich).length <= max ? rich : clip(sentence(false), max);
}

/**
 * after 增量形态：进度句 + 「最近进展」一句（≤60 字）。每一步只说动作与结构化要点（「开始搜「北京天气」」「刚看完「…」」
 * 「有一条命令没执行成功」）；推理内容、模型文本、追加指令、工具结果原文、网址、路径一律不进口播。
 * 末尾附下一次增量的游标（给模型续查用，提示词约定不朗读）。
 */
export function speakProgressUpdates(
  headline: string,
  messages: readonly BrainTaskMessage[],
  next: number,
  locale: ProgressLocale = 'zh',
): string {
  const recent = recentUpdates(messages, locale);
  const max = locale === 'en' ? Math.round(UPDATE_SPEECH_MAX_CHARS * EN_CHARS_FACTOR) : UPDATE_SPEECH_MAX_CHARS;
  const sentence = (items: readonly string[]): string => (locale === 'en' ? `Latest: ${items.join(', ')}.` : `最近进展：${items.join('，')}。`);
  // 放不下就从最早的一句丢起（不在一句中间截断，免得念出半个标题）；只剩一句还放不下才截
  let kept = recent;
  while (kept.length > 1 && chars(sentence(kept)).length > max) kept = kept.slice(1);
  const body = kept.length > 0 ? clip(sentence(kept), max) : locale === 'en' ? 'Nothing new lately.' : '最近没有新进展。';
  return clipBytes(`${headline}\n${body}\n（${locale === 'en' ? 'cursor' : '游标'} ${next}）`);
}

/** 「最近进展」一句的上限（字）。 */
const UPDATE_SPEECH_MAX_CHARS = 60;

/** 工具的中文说法（只认词表与 mcp_* 外部工具；其余不念英文工具名）。 */
function toolWordZh(tool: string | undefined): string | undefined {
  if (tool === undefined || tool === '') return undefined;
  if (tool.startsWith('mcp_')) return '调用外部工具';
  return TOOL_WORDS[tool];
}
// ─── 提问口播（interaction.voicePromptMode） ─────────────────────

/**
 * 提问卡文本 → 口播用的问题：去掉卡片上的来源标签（如子智能体转来的「【子 Agent claude】」）——标签只留在卡片上，
 * 不进澄清句、进度句和文本通道的提问指令。
 */
export function spokenPromptText(question: string): string {
  return question.replace(/^(?:\s*【[^】\n]{1,32}】)+\s*/u, '').trim();
}

/**
 * 借前台管道回填的澄清句：一句能直接念的话——问题 + 选项 + 「直接告诉我就行」（带答案入口，不是光秃秃的反问）。
 * 问题本身已带「确认」字样时不再叠一层前缀。≤2048B。
 */
export function clarificationSentence(prompt: Extract<UserPrompt, { kind: 'question' }>): string {
  const question = toSpokenText(spokenPromptText(prompt.question)).replace(/[。.]$/, '');
  const lead = /确认/.test(question.slice(0, 12)) ? '' : '先确认一下：';
  const mark = /[？?！!]$/.test(question) ? '' : '？';
  const options = prompt.options.length > 0 ? `可选：${prompt.options.slice(0, 4).map((option) => option.label).join('、')}。` : '';
  return clipBytes(`${lead}${question}${mark}${options}直接告诉我就行，屏幕上也能选。`);
}

/**
 * 文本通道（standalone）注入语音模型的提问指令。授权卡的 voiceApprovable：
 * - 缺省（原界面的会话，授权只认点选）：原样提醒去屏幕上点；
 * - true / false（coding 前台的会话，见 voice-approval.ts）：可口头批准的（低中风险、单卡）问用户允不允许，其余提醒只能点。
 */
export function standalonePromptText(prompt: UserPrompt, voiceApprovable?: boolean): string {
  if (prompt.kind === 'authorize') {
    if (voiceApprovable === undefined) return `【后台请求授权】${prompt.action}。请用一句话提醒用户在屏幕卡片上选择允许或拒绝。`;
    return voiceApprovable
      ? `【后台请求授权】${prompt.action}。请用一句话问用户允不允许，用户可以直接说"可以"或"不行"，也可以在屏幕卡片上选。`
      : `【后台请求授权】${prompt.action}。这一步风险较高，请用一句话提醒用户在屏幕卡片上选择允许或拒绝（口头答复不算数）。`;
  }
  const options = prompt.options.length > 0 ? `（可选：${prompt.options.map((option) => option.label).join('、')}）` : '';
  return `【后台提问】${toSpokenText(spokenPromptText(prompt.question)).replace(/[。.]$/, '')}${options}。请简短问用户，用户可以直接说出答案。`;
}
