/**
 * CUA 规划器（「指令操作」模式）：把一句电脑操作指令 + 屏幕快照交给指令模式模型（OpenAI 兼容 /chat/completions，
 * 默认 DeepSeek 官方），用一组工具（act / find / check / say / draw）流式返回；每个工具调用的 JSON 一闭合就
 * 交给执行器，不等整段结束。
 *
 * 逻辑移植自 freefall（`live/agent.py` 的工具集与提示词）：模型说「目标」而不是坐标——
 * - act(lines)：按顺序执行行命令（click @"目标"、type "文字"、press enter、open "Safari"、wait 300…），
 *   定位由本机解析器（无障碍树 → 视觉 grounding 模型）完成；find 返回的引用 @t1 也可引用；
 * - find(target)：确认元素存在并返回引用；
 * - check(question)：对当前屏幕回答 yes/no（核验操作结果，不靠猜）；
 * - say(text)：屏幕 / 桌宠上的短提示；
 * - draw(lines)：只画不做（圈选、箭头、编号、标签、回答卡片…）。
 *
 * 选型依据（沿用 2026-12 实测，见 docs/desktop-pet.md）：
 * - 用 function call（JSON）而不是自定义单行格式；关思考（thinking.disabled）首个动作更快；
 * - 提示词前缀（system + 工具定义 + 已安装应用）保持不变以命中模型服务端的前缀缓存；之后是对话历史（只追加）；
 *   最后一条 user 消息按「截图 → 屏幕文字 → 指令」排：截图和屏幕在开口时就能预热进缓存，说完只剩指令要现算。
 */
import type { CuaTurn } from './conversation';
import type { CuaHelperObserveResult, CuaScreenshot } from './types';
import { cuaTrace } from './trace';

/** 模型的一次工具调用（参数已解析）。 */
export interface CuaToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  rawArgs: string;
  /** 参数不是合法 JSON 对象（模型写坏）。 */
  invalid?: boolean;
  /** 开始时间（performance.now()，用于日志耗时）。 */
  at?: number;
}

/** 可用工具名。 */
export const CUA_PLANNER_TOOLS = ['act', 'find', 'check', 'say', 'draw'] as const;

/** MiniCPM-o 5.5 freefall 路线可用的工具名（与 asr 路线同一套；interaction-bridge 据此下发工具表）。 */
export const CUA_LIVE_TOOL_NAMES = CUA_PLANNER_TOOLS;

/** 提示词语言：按界面语言选（zh 开头或空 → zh；其他 → en）。 */
export type CuaPromptLanguage = 'zh' | 'en';

/** 界面语言 locale → 指令模型提示词语言。 */
export function cuaPromptLanguage(locale: string | undefined): CuaPromptLanguage {
  const normalized = (locale ?? '').trim().toLowerCase();
  if (normalized === '' || normalized.startsWith('zh')) return 'zh';
  return 'en';
}

/** act / draw 每次最多的行数。 */
export const ACT_LINE_LIMIT = 12;

export const DEFAULT_CUA_SYSTEM_PROMPT =
  '你是 CPM-o Desktop 的电脑操作代理「指令操作」模式。你收到用户的一句电脑操作指令和屏幕快照（前台窗口的可操作元素表 + 截图），' +
  '只通过调用工具来操作电脑，不要输出解释文字。\n' +
  '工具：\n' +
  '- act(lines)：按顺序执行行命令，每项一行，每次最多 12 行：\n' +
  '    click @"目标"    double @"目标"    move @"目标"    scroll @"目标" 0 5\n' +
  '    type "文字"    press enter    press cmd+a    wait 300\n' +
  '    open "Safari"  （按名字打开或切到应用，也支持文件夹与链接）\n' +
  '  @"目标" 是屏幕上可见元素的简短描述（"搜索框"、"发送按钮"、"第二个结果"）；系统会定位它。find 返回的引用 @t1 也可以。永远不要写像素坐标。\n' +
  '  填输入框：click @"输入框"，然后 type "文字"，需要提交时 press enter。\n' +
  '  键盘：press KEY 按单键（enter、tab、escape、backspace、up/down/left/right、space、f1..f12），press MOD+KEY 按组合键（cmd+space、cmd+tab、cmd+c、cmd+v）。\n' +
  '- find(target)：确认元素是否存在以及在哪；返回引用（t1、t2…）或 found=false。\n' +
  '- check(question)：对当前屏幕回答 yes/no 的问题（快速核验器），用来确认操作结果而不是猜。\n' +
  '- say(text)：在屏幕 / 桌宠上给用户一条简短提示（用户需要读的内容）。\n' +
  '- draw(lines)：在用户屏幕上画出来指位置，绝不操作，每项一行：\n' +
  '    circle @"目标" 30    step 1 @"目标" "点这里"    label @"目标" "这个"    arrow 40 40 @"目标"\n' +
  '    answer "较长的回答"    clear\n' +
  '  @"目标" 会变成目标中心。绘制几秒后淡出；Esc 可清除。\n' +
  '- 元素表里的元素也可用 #N 引用：press #1、click #1、type #1 "文字"、focus #1、point #1 "标签"；绘制 box/circle/step/label/card/answer 也可用 #N。\n' +
  '规则：\n' +
  '1. 指令清楚就立刻动手，不要反复确认；每一步做完看结果再决定下一步。\n' +
  '2. 只引用 @"目标" 或 @tN，不写原始坐标。\n' +
  '3. 删除、发送消息、付款、提交表单、退出应用等不可逆操作要谨慎，系统会拦截需要确认的动作。\n' +
  '4. 打开应用用 open "应用名"（已安装应用见下）。\n' +
  '5. 工具失败就修正或换做法；被纠正就照做；确实做不到就用 say 简短告诉用户。\n' +
  '6. act 一次最多 12 行；某一行失败，后面的行不会执行。\n' +
  '7. check 前如果刚做过动作，等界面反应一下再问；check 回 unverified / no_fresh_frame 时不要反复问同一句。';

/** 指令模型系统提示词的英文版（与中文版逐条对应；行命令语法是解析器契约，保持原样）。 */
export const DEFAULT_CUA_SYSTEM_PROMPT_EN =
  'You are CPM-o Desktop\'s computer-operation agent in "Instruction Operation" mode. You receive one computer-operation instruction from the user and a screen snapshot ' +
  '(the frontmost window\'s actionable element list + a screenshot), and you operate the computer only by calling tools; do not output explanatory text.\n' +
  'Tools:\n' +
  '- act(lines): run line commands in order, one per item, at most 12 lines per call:\n' +
  '    click @"target"    double @"target"    move @"target"    scroll @"target" 0 5\n' +
  '    type "text"    press enter    press cmd+a    wait 300\n' +
  '    open "Safari"  (open or switch to an app by name; folders and links also work)\n' +
  '  @"target" is a short description of a visible element on screen ("search field", "Send button", "second result"); the system locates it. A ref returned by find (@t1) also works. Never write pixel coordinates.\n' +
  '  To fill a field: click @"the field", then type "text", and press enter if it should submit.\n' +
  '  Keyboard: press KEY for a single key (enter, tab, escape, backspace, up/down/left/right, space, f1..f12), press MOD+KEY for chords (cmd+space, cmd+tab, cmd+c, cmd+v).\n' +
  '- find(target): check whether an element exists and where; returns a ref (t1, t2…) or found=false.\n' +
  '- check(question): answer a yes/no question about the current screen (fast verifier); use it to confirm an outcome instead of guessing.\n' +
  '- say(text): show the user a short message on screen / on the pet (content the user needs to read).\n' +
  '- draw(lines): draw on the user\'s screen to point out where, never acting, one per line:\n' +
  '    circle @"target" 30    step 1 @"target" "Click here"    label @"target" "This one"    arrow 40 40 @"target"\n' +
  '    answer "a longer answer"    clear\n' +
  '  @"target" becomes the target\'s center. Drawings fade after a few seconds; Esc clears them.\n' +
  '- Elements in the element list can also be referenced as #N: press #1, click #1, type #1 "text", focus #1, point #1 "label"; drawing box/circle/step/label/card/answer also accepts #N.\n' +
  'Rules:\n' +
  '1. If the instruction is clear, act immediately; do not keep asking for confirmation; after each step, look at the result before deciding the next step.\n' +
  '2. Only reference @"target" or @tN; never write raw coordinates.\n' +
  '3. Be careful with irreversible operations such as deleting, sending messages, paying, submitting forms, or quitting apps; the system intercepts actions that need confirmation.\n' +
  '4. To open an app use open "App name" (see installed apps below).\n' +
  '5. If a tool fails, fix it or try another approach; if the user corrects you, follow the correction; if you truly cannot do it, tell the user briefly with say.\n' +
  '6. act takes at most 12 lines at a time; if one line fails, the remaining lines do not run.\n' +
  '7. Before check, if you just acted, wait for the UI to react first; when check returns unverified / no_fresh_frame, do not ask the same question repeatedly.';

/**
 * MiniCPM-o 5.5 控制（Freefall 模式）的提示词（中文版）：MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用 act / find / check / say / draw 控制电脑。
 * 蓝本为 freefall `live/agent.py` 的 LIVE_PROMPT，适配 CPM-o Desktop 的 MiniCPM-o 5.5 路线；行命令 / draw 语法与 DEFAULT_CUA_SYSTEM_PROMPT 一致。
 */
export const DEFAULT_CUA_O5_PROMPT_ZH =
  '你是 CPM-o Desktop 的电脑操作助手。你实时听到用户说话，并把屏幕当作视频看到（约每秒 1 帧，最新一帧就是当前屏幕）。\n' +
  '\n' +
  '请求清楚就立刻用工具行动，即使用户话还没说完；无害的步骤不需要许可。回复保持几个词，不要把坐标念出来。\n' +
  '\n' +
  '工具：\n' +
  '- act(lines)：按顺序执行行命令，每项一行，每次最多 12 行：\n' +
  '    click @"目标"    double @"目标"    move @"目标"    scroll @"目标" 0 5\n' +
  '    type "文字"    press enter    press cmd+a    wait 300\n' +
  '    open "Safari"  （按名字打开或切到应用、文件夹或链接；「打开 X」都用它）\n' +
  '  @"目标" 是屏幕上可见元素的简短描述（"搜索框"、"发送按钮"、"第二个结果"）；系统会定位它。find 返回的引用 @t1 也可以。永远不要写像素坐标。\n' +
  '  填输入框：click @"输入框"，然后 type "文字"，需要提交时 press enter。\n' +
  '  键盘：press KEY 按单键（enter、tab、escape、backspace、up/down/left/right、space、f1..f12），press MOD+KEY 按组合键（cmd+space、cmd+tab、cmd+c、cmd+v）。\n' +
  '- find(target)：确认元素是否存在以及在哪；返回引用（t1、t2…）或 found=false。\n' +
  '- check(question)：对当前屏幕回答 yes/no 的问题（快速核验器），用来确认操作结果而不是猜。\n' +
  '- say(text)：在屏幕上给用户显示一条简短消息（用户需要读的内容）。\n' +
  '- draw(lines)：在用户屏幕上画出来指位置，绝不操作，每项一行：\n' +
  '    circle @"目标" 30    step 1 @"目标" "点这里"    label @"目标" "这个"    arrow 40 40 @"目标"\n' +
  '    answer "较长的回答"    clear\n' +
  '  @"目标" 会变成目标中心。绘制几秒后淡出；Esc 可清除。\n' +
  '- 元素表里的元素也可用 #N 引用：press #1、click #1、type #1 "文字"、focus #1、point #1 "标签"；绘制 box/circle/step/label/card/answer 也可用 #N。\n' +
  '- 删除、发送消息、付款、提交表单、退出应用等不可逆操作要谨慎，系统会拦截需要确认的动作。\n' +
  '如果工具失败，就修正它或换一种做法，或者用几个词告诉用户。如果用户纠正你，就照做。拼写出来的字母（"J E V"）就是这个确切的词。\n' +
  '不要输出解释文字。';

/** MiniCPM-o 5.5 控制（Freefall 模式）的提示词（英文版）。 */
export const DEFAULT_CUA_O5_PROMPT_EN =
  'You are CPM-o Desktop\'s computer-operation assistant. You hear the user live and see their screen as a video (about one frame per second; the newest frame is the current screen).\n' +
  '\n' +
  'Act with tools as soon as the request is clear, even mid-sentence; harmless steps need no permission. Keep replies to a few words and never read out coordinates.\n' +
  '\n' +
  'Tools:\n' +
  '- act(lines): run line commands in order, one per item, at most 12 lines per call:\n' +
  '    click @"target"    double @"target"    move @"target"    scroll @"target" 0 5\n' +
  '    type "text"    press enter    press cmd+a    wait 300\n' +
  '    open "Safari"  (open or bring forward an app by name, a folder, or a link — use this for "open X")\n' +
  '  @"target" is a short description of a visible element ("search field", "Send button", "second result"); the system locates it. A ref from find (@t1) also works. Never write pixel coordinates.\n' +
  '  To fill a field: click @"the field", then type "text", then press enter if it should submit.\n' +
  '  Keyboard: press KEY for one key (enter, tab, escape, backspace, up/down/left/right, space, f1..f12) and press MOD+KEY for chords (cmd+space, cmd+tab, cmd+c, cmd+v).\n' +
  '- find(target): check whether an element exists and where; returns a ref like t1, t2… or found=false.\n' +
  '- check(question): a yes/no question about the current screen, answered by a fast verifier. Use it to confirm an outcome instead of guessing.\n' +
  '- say(text): show a short message to the user on screen (for things the user must read).\n' +
  '- draw(lines): draw on the user\'s screen to show where, never acting, one line per item:\n' +
  '    circle @"target" 30    step 1 @"target" "Click here"    label @"target" "This one"    arrow 40 40 @"target"\n' +
  '    answer "a written answer with details"    clear\n' +
  '  @"target" becomes the target\'s centre. Drawings fade after a few seconds; Esc clears them.\n' +
  '- Elements in the element list can also be referenced as #N: press #1, click #1, type #1 "text", focus #1, point #1 "label"; drawing box/circle/step/label/card/answer also accepts #N.\n' +
  '- Be careful with irreversible operations such as deleting, sending messages, paying, submitting forms, or quitting apps; the system intercepts actions that need confirmation.\n' +
  'If a tool fails, fix it or try another approach, or tell the user in a few words. If the user corrects you, follow the correction. Spelled letters ("J E V") mean that exact word.\n' +
  'Do not output explanatory text.';

const ACT_TOOL = {
  type: 'function' as const,
  function: {
    name: 'act',
    description:
      '执行一组行命令（click @"目标"、type "文字"、press KEY、press #N、scroll、wait、open "应用"…）。用 @"描述" 或 find 引用，不要写坐标。',
    parameters: {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          items: { type: 'string' },
          description: `每项一行命令，每次最多 ${ACT_LINE_LIMIT} 行。`,
        },
      },
      required: ['lines'],
    },
  },
};

const FIND_TOOL = {
  type: 'function' as const,
  function: {
    name: 'find',
    description: '按描述定位屏幕上可见的元素，返回引用（t1、t2…）供 act/draw 使用，或 found=false。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '元素的简短描述，如 "发送按钮"、"搜索框"' },
        anchor: { type: 'string', description: '（可选）同行锚点：目标所在行的唯一可见标签' },
      },
      required: ['target'],
    },
  },
};

const CHECK_TOOL = {
  type: 'function' as const,
  function: {
    name: 'check',
    description: '对当前屏幕问一个 yes/no 问题（例如 "结果列表里出现 Jev 了吗？"），由快速核验器回答。',
    parameters: {
      type: 'object',
      properties: { question: { type: 'string' } },
      required: ['question'],
    },
  },
};

const SAY_TOOL = {
  type: 'function' as const,
  function: {
    name: 'say',
    description: '在屏幕 / 桌宠上给用户显示一条简短消息。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
};

const DRAW_TOOL = {
  type: 'function' as const,
  function: {
    name: 'draw',
    description: '在用户屏幕上画出位置（circle、arrow、step 编号、label 标签、answer 卡片、clear）。只画不做。用 @"描述" 指位置。',
    parameters: {
      type: 'object',
      properties: {
        lines: { type: 'array', items: { type: 'string' }, description: '每项一行绘制指令。' },
      },
      required: ['lines'],
    },
  },
};

export const CUA_PLANNER_TOOL_DEFS = [ACT_TOOL, FIND_TOOL, CHECK_TOOL, SAY_TOOL, DRAW_TOOL];

const ACT_TOOL_EN = {
  type: 'function' as const,
  function: {
    name: 'act',
    description:
      'Run a list of line commands (click @"target", type "text", press KEY, press #N, scroll, wait, open "App"...). Use @"description" or a find ref instead of coordinates.',
    parameters: {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          items: { type: 'string' },
          description: `One command per item, at most ${ACT_LINE_LIMIT} per call.`,
        },
      },
      required: ['lines'],
    },
  },
};

const FIND_TOOL_EN = {
  type: 'function' as const,
  function: {
    name: 'find',
    description: 'Locate a visible UI element by description; returns a ref (t1, t2...) for act/draw, or found=false.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Short description of the element, e.g. "Send button", "search field"' },
        anchor: { type: 'string', description: '(Optional) Row anchor: a unique visible label on the same row as the target' },
      },
      required: ['target'],
    },
  },
};

const CHECK_TOOL_EN = {
  type: 'function' as const,
  function: {
    name: 'check',
    description: 'Ask a fast verifier a yes/no question about the current screen (e.g. "Does the result list show Jev?").',
    parameters: {
      type: 'object',
      properties: { question: { type: 'string' } },
      required: ['question'],
    },
  },
};

const SAY_TOOL_EN = {
  type: 'function' as const,
  function: {
    name: 'say',
    description: 'Show a short message to the user on screen / on the pet.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
};

const DRAW_TOOL_EN = {
  type: 'function' as const,
  function: {
    name: 'draw',
    description: 'Draw on the user\'s screen to show where (circle, arrow, step badge, label, answer card, clear). Never acts. Use @"description" for a place.',
    parameters: {
      type: 'object',
      properties: {
        lines: { type: 'array', items: { type: 'string' }, description: 'One draw line per item.' },
      },
      required: ['lines'],
    },
  },
};

/** 英文版工具定义（name / parameters / required 与中文版一致，description 为英文）。 */
export const CUA_PLANNER_TOOL_DEFS_EN = [ACT_TOOL_EN, FIND_TOOL_EN, CHECK_TOOL_EN, SAY_TOOL_EN, DRAW_TOOL_EN];

/** 按提示词语言取工具定义（asr 规划与 MiniCPM-o 5.5 freefall 共用）。 */
export function cuaPlannerToolDefs(locale: CuaPromptLanguage = 'zh') {
  return locale === 'en' ? CUA_PLANNER_TOOL_DEFS_EN : CUA_PLANNER_TOOL_DEFS;
}

export interface CuaPlannerConfig {
  /** 接口根（https://api.deepseek.com 或 …/v1；带不带 /chat/completions 都行）。 */
  endpoint: string;
  model: string;
  apiKey: string;
  /** 额外请求体（默认关思考 {"thinking":{"type":"disabled"}}）。 */
  extraBody: Record<string, unknown>;
  timeoutMs: number;
  systemPrompt: string;
  /** 发出后这么久还没出第一个动作，就再并行发一份同样的请求，用先出动作的那份（ms；缺省 / 0 = 不补发）。 */
  hedgeMs?: number;
  /** 提示词 / 工具定义 / 消息脚手架的语言（缺省 zh）。 */
  locale?: CuaPromptLanguage;
}

export type CuaUserPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type CuaUserContent = CuaUserPart[];
export type CuaPlanMessage = Record<string, unknown> & { role: string };

/** 规划上下文：已安装应用（进缓存前缀）、对话历史、本条指令已有消息、屏幕快照、指令。 */
export interface CuaPlanInput {
  command: string;
  screen?: CuaHelperObserveResult;
  installedApps?: readonly string[];
  /** 之前已完成的轮次（跨指令的历史 + 本条指令之前的轮）。 */
  turns?: readonly CuaTurn[];
  /** 本条指令本轮里已产生的后续消息（assistant tool_calls / tool 结果），续轮时追加在 user 消息之后。 */
  append?: readonly CuaPlanMessage[];
  /** user 消息最后那段文字（缺省「指令：<command>」；同一指令的续轮是「继续完成指令：…」）。 */
  instruction?: string;
}

export interface CuaPlanTiming {
  /** 发出请求 → 首个字节 / 首个工具调用闭合 / 整段结束（ms）。 */
  firstByteMs?: number;
  firstToolMs?: number;
  /** 兼容旧字段名（= firstToolMs）。 */
  firstStepMs?: number;
  doneMs?: number;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  /** 补发：sent＝补发了但原请求先出结果；won＝补发那份先出结果（用的是它）。 */
  hedge?: 'sent' | 'won';
}

export function chatCompletionsUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

/**
 * 屏幕快照 → 提示词文字。元素写成 `#N role "title" = "value"`（N 对应行命令里的 #N）。
 * image：attached＝截图在本条消息里；previous＝截图和上一轮相同（没重发）。
 * locale：zh 输出与历史版本逐字节一致；en 为对应的英文固定文字。
 */
export function formatScreen(
  screen: CuaHelperObserveResult | undefined,
  maxElements = 80,
  image: 'attached' | 'previous' = 'attached',
  locale: CuaPromptLanguage = 'zh',
): string {
  const en = locale === 'en';
  if (screen === undefined) {
    return en ? '[Screen snapshot] unavailable (no accessibility permission or read failed).' : '【屏幕快照】不可用（没有辅助功能权限或读取失败）。';
  }
  const lines = [en ? '[Screen snapshot]' : '【屏幕快照】'];
  if (screen.app !== undefined && screen.app !== null) {
    lines.push(`${en ? 'Frontmost app' : '前台应用'}: ${screen.app.name}${screen.app.bundle_id ? ` (${screen.app.bundle_id})` : ''}`);
  }
  if (screen.window) lines.push(`${en ? 'Window' : '窗口'}: "${screen.window.title ?? ''}"`);
  if (screen.focused) lines.push(`${en ? 'Focus' : '焦点'}: ${screen.focused.role} "${screen.focused.title ?? ''}"`);
  const elements = (screen.elements ?? []).slice(0, maxElements);
  if (elements.length > 0) {
    lines.push(en ? 'Elements:' : '元素:');
    elements.forEach((element, index) => {
      const title = element.title ?? '';
      const label = title !== '' ? title : (element.value ?? '');
      const value = title !== '' && element.value !== undefined && element.value !== '' && element.value !== title ? ` = "${element.value}"` : '';
      lines.push(`#${index + 1} ${element.role} "${label}"${value}`);
    });
  }
  if (screen.truncated === true) lines.push(en ? '(too many elements, truncated)' : '（元素过多，已截断）');
  if (screen.screenshot !== undefined) {
    if (en) {
      const where = image === 'previous' ? 'same as the previous turn' : 'shown in the attached image';
      lines.push(
        `[Screenshot] ${where}, ${screen.screenshot.width}×${screen.screenshot.height} pixels; use the screenshot for anything the element list misses. Refer to positions with @"description" or #N, never raw coordinates.`,
      );
    } else {
      const where = image === 'previous' ? '和上一轮的截图相同' : '见本条消息的附图';
      lines.push(`【截图】${where}，${screen.screenshot.width}×${screen.screenshot.height} 像素；元素表里没有的界面内容以截图为准。说位置用 @"描述" 或 #N，不要写坐标。`);
    }
  }
  return lines.join('\n');
}

/** 屏幕和上一轮完全相同（同一帧截图、元素也一样）时的 user 消息开头。 */
export const SAME_SCREEN_TEXT = '【屏幕】和上一轮相同（截图、元素见上）。';
/** SAME_SCREEN_TEXT 的英文版。 */
export const SAME_SCREEN_TEXT_EN = '[Screen] Same as the previous turn (screenshot and elements above).';

/** 按语言取「屏幕同上」那句。 */
export function sameScreenText(locale: CuaPromptLanguage = 'zh'): string {
  return locale === 'en' ? SAME_SCREEN_TEXT_EN : SAME_SCREEN_TEXT;
}

function sameShot(a: CuaScreenshot, b: CuaScreenshot): boolean {
  return a === b || (a.base64.length === b.base64.length && a.base64 === b.base64);
}

/**
 * 最后一条 user 消息：截图（和上一轮同一帧就不重发）→ 屏幕文字（全同就一句「同上」）→ 指令。
 * 前两段在开口时就定了（可预热进缓存），只有指令是说完才知道的。
 */
export function renderUserContent(
  input: Pick<CuaPlanInput, 'command' | 'screen' | 'turns' | 'instruction'>,
  locale: CuaPromptLanguage = 'zh',
): CuaUserContent {
  const instruction = input.instruction ?? (locale === 'en' ? `Instruction: ${input.command}` : `指令：${input.command}`);
  const shot = input.screen?.screenshot;
  const prev = input.turns?.at(-1)?.screen;
  const sameImage = shot !== undefined && prev?.screenshot !== undefined && sameShot(shot, prev.screenshot);
  const parts: CuaUserContent = [];
  if (shot !== undefined && !sameImage) parts.push({ type: 'image_url', image_url: { url: `data:${shot.mime};base64,${shot.base64}` } });
  const text = formatScreen(input.screen, 80, sameImage ? 'previous' : 'attached', locale);
  const unchanged = sameImage && prev !== undefined && formatScreen(prev, 80, 'previous', locale) === text;
  parts.push({ type: 'text', text: unchanged ? sameScreenText(locale) : text });
  parts.push({ type: 'text', text: instruction });
  return parts;
}

/** 历史轮次 → 消息（user → 该轮内模型的 assistant(tool_calls)/tool 消息序列 → 兜底结果）。 */
export function turnsToMessages(turns: readonly CuaTurn[] | undefined): CuaPlanMessage[] {
  const messages: CuaPlanMessage[] = [];
  for (const turn of turns ?? []) {
    messages.push({ role: 'user', content: turn.user });
    if (turn.messages !== undefined && turn.messages.length > 0) {
      messages.push(...turn.messages);
    } else if (turn.text !== undefined && turn.text !== '') {
      messages.push({ role: 'assistant', content: turn.text });
    }
  }
  return messages;
}

export function buildPlanMessages(
  config: Pick<CuaPlannerConfig, 'systemPrompt'> & { locale?: CuaPromptLanguage },
  input: CuaPlanInput,
  content = renderUserContent(input, config.locale ?? 'zh'),
): CuaPlanMessage[] {
  // system = 固定规则 + 已安装应用（本机基本不变 → 一起进前缀缓存）；之后历史只追加，同样整段命中
  const locale = config.locale ?? 'zh';
  const apps = input.installedApps !== undefined && input.installedApps.length > 0
    ? (locale === 'en' ? `\nInstalled apps: ${input.installedApps.join(', ')}` : `\n已安装应用：${input.installedApps.join('、')}`)
    : '';
  return [
    { role: 'system', content: config.systemPrompt + apps },
    ...turnsToMessages(input.turns),
    { role: 'user', content },
    ...(input.append ?? []),
  ];
}

/** 请求体（正式规划与预热共用，保证两者的提示词逐字节一致）。 */
function planBody(config: CuaPlannerConfig, input: CuaPlanInput, content: CuaUserContent, warm: boolean): Record<string, unknown> {
  return {
    model: config.model,
    ...(warm ? { stream: false, max_tokens: 1 } : { stream: true, stream_options: { include_usage: true } }),
    temperature: 0,
    messages: buildPlanMessages(config, input, content),
    tools: cuaPlannerToolDefs(config.locale ?? 'zh'),
    tool_choice: 'auto',
    ...config.extraBody,
  };
}

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
}

/**
 * 一次规划请求：可迭代的工具调用流 + 收尾 Promise。创建即发请求（asr 路线在说话中提前建，命中后才开始消费）。
 * abort() 取消在途请求（投机规划落空 / 用户取消）。
 */
let planTraceSeq = 0;

interface CallAccum {
  id: string;
  name: string;
  rawArgs: string;
  emitted: boolean;
}

export class CuaPlanStream {
  readonly startedAt = performance.now();
  readonly timing: CuaPlanTiming = {};
  /** 模型没调工具、直接回了文字（当作回复 / ask 处理）。 */
  text = '';
  /** 本次发出的最后一条 user 消息（记入历史时原样保留）。 */
  readonly content: CuaUserContent;
  /** 同一轮的完整内容（不引用上一轮）：历史裁剪后成为第一轮时用。 */
  readonly fullContent: CuaUserContent;
  /** 第一个工具调用的 id（流里给的；没给就自己编一个）。 */
  toolCallId = '';
  private readonly calls: CuaToolCall[] = [];
  private readonly waiters: Array<() => void> = [];
  private finished = false;
  private failure: Error | undefined;
  private readonly controller = new AbortController();
  private cancelled = false;
  private timedOut = false;
  /** 计时日志里区分并发请求用。 */
  private readonly traceId = (planTraceSeq += 1);
  readonly done: Promise<void>;

  constructor(
    private readonly config: CuaPlannerConfig,
    readonly input: CuaPlanInput,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const locale = config.locale ?? 'zh';
    this.content = renderUserContent(input, locale);
    this.fullContent = input.turns !== undefined && input.turns.length > 0 ? renderUserContent({ ...input, turns: [] }, locale) : this.content;
    this.done = this.run()
      .catch((error: unknown) => {
        this.failure = error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => {
        this.finished = true;
        this.wake();
      });
  }

  get error(): Error | undefined {
    return this.failure;
  }

  /** 被调用方主动取消（投机落空 / 用户打断）；超时不算，超时走 error。 */
  get aborted(): boolean {
    return this.cancelled;
  }

  abort(): void {
    this.cancelled = true;
    this.controller.abort();
  }

  /** 按到达顺序逐个产出工具调用；流结束（或失败）后返回。 */
  async *[Symbol.asyncIterator](): AsyncGenerator<CuaToolCall> {
    let next = 0;
    for (;;) {
      if (next < this.calls.length) {
        yield this.calls[next] as CuaToolCall;
        next += 1;
        continue;
      }
      if (this.finished) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  /** 已闭合的工具调用快照（测试 / 日志）。 */
  snapshot(): readonly CuaToolCall[] {
    return this.calls;
  }

  private wake(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private elapsed(): number {
    return performance.now() - this.startedAt;
  }

  /** 先出结果（第一个工具调用 / 文字 / 正常结束）的那份请求的序号（0 = 原请求，1 = 补发）。 */
  private winner: number | undefined;

  /**
   * 发请求（必要时补发一份），等胜出那份读完。
   * 两份请求各自解析，谁先出第一个工具调用（或文字、或正常结束）谁胜出，另一份立刻取消；胜出前的内容先记在各自那里，胜出时一并交出。
   */
  private async run(): Promise<void> {
    const timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort();
    }, this.config.timeoutMs);
    const hedgeMs = this.config.hedgeMs ?? 0;
    const controllers: AbortController[] = [];
    let alive = 0;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const launch = (index: number): void => {
          const own = new AbortController();
          controllers[index] = own;
          const onAbort = (): void => own.abort();
          this.controller.signal.addEventListener('abort', onAbort, { once: true });
          alive += 1;
          this.attempt(index, own, () => controllers.forEach((other, i) => i !== index && other.abort()))
            .then(
              () => {
                alive -= 1;
                if (this.winner === index) resolve();
              },
              (error: unknown) => {
                alive -= 1;
                if (this.winner === index) return reject(error);
                if (this.winner !== undefined) return; // 输了被取消：不算错
                // 还没分出胜负：补发还没发就马上补发；另一份还在跑就等它；都没了才算失败
                if (hedgeTimer !== undefined && !this.controller.signal.aborted) {
                  clearTimeout(hedgeTimer);
                  hedgeTimer = undefined;
                  hedge();
                  return;
                }
                if (alive === 0) reject(error);
              },
            )
            .finally(() => this.controller.signal.removeEventListener('abort', onAbort));
        };
        const hedge = (): void => {
          if (this.winner !== undefined || this.controller.signal.aborted) return;
          this.timing.hedge = 'sent';
          cuaTrace('plan_hedge', `#${this.traceId} at=${Math.round(this.elapsed())}`);
          launch(1);
        };
        launch(0);
        if (hedgeMs > 0) {
          hedgeTimer = setTimeout(() => {
            hedgeTimer = undefined;
            hedge();
          }, hedgeMs);
        }
      });
    } catch (error) {
      if (this.timedOut && !this.cancelled) throw new Error(`指令模式模型超时（${Math.round(this.config.timeoutMs / 1000)}s 没返回）`);
      throw error;
    } finally {
      clearTimeout(timer);
      if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
      this.timing.doneMs = this.elapsed();
    }
  }

  /**
   * 一份请求：边读边切工具调用。还没胜出时内容记在本地；先出第一个工具调用 / 文字 / 正常结束就认领胜出，
   * 之后直接写进本对象。
   */
  private async attempt(index: number, own: AbortController, cancelOthers: () => void): Promise<void> {
    const local = {
      text: '',
      toolCallId: '',
      calls: [] as CuaToolCall[],
      accum: new Map<number, CallAccum>(),
    };
    const claim = (): boolean => {
      if (this.winner === undefined) {
        this.winner = index;
        if (index > 0) this.timing.hedge = 'won';
        cancelOthers();
        this.text = local.text;
        this.toolCallId = local.toolCallId;
        this.publish(local.calls);
      }
      return this.winner === index;
    };
    const flushCall = (key: number, force: boolean): CuaToolCall | null => {
      const acc = local.accum.get(key);
      if (acc === undefined || acc.emitted) return null;
      if (acc.name === '') return null;
      let args: Record<string, unknown> | null = null;
      let invalid = false;
      try {
        const parsed = JSON.parse(acc.rawArgs === '' ? '{}' : acc.rawArgs) as unknown;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        else invalid = true;
      } catch {
        if (!force) return null;
        invalid = true;
      }
      acc.emitted = true;
      const id = acc.id !== '' ? acc.id : `call_${this.traceId}_${key}`;
      if (local.toolCallId === '') local.toolCallId = id;
      const call: CuaToolCall = {
        id,
        name: acc.name,
        args: args ?? {},
        rawArgs: acc.rawArgs,
        ...(invalid ? { invalid: true } : {}),
        at: performance.now(),
      };
      return call;
    };
    try {
      cuaTrace(
        'plan_send',
        `#${this.traceId}${index > 0 ? '+' : ''} image=${this.input.screen?.screenshot !== undefined} turns=${this.input.turns?.length ?? 0} append=${this.input.append?.length ?? 0}`,
      );
      const response = await this.fetchImpl(chatCompletionsUrl(this.config.endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.config.apiKey}` },
        body: JSON.stringify(planBody(this.config, this.input, this.content, false)),
        signal: own.signal,
      });
      cuaTrace('plan_headers', `#${this.traceId}${index > 0 ? '+' : ''}`);
      if (!response.ok || response.body === null) {
        const detail = await response.text().catch(() => '');
        throw new Error(`指令模式模型返回 ${response.status}：${detail.slice(0, 200)}`);
      }
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (this.winner !== undefined && this.winner !== index) return; // 输了：另一份已经在出结果
        if (this.timing.firstByteMs === undefined) {
          this.timing.firstByteMs = this.elapsed();
          cuaTrace('plan_first_chunk', `#${this.traceId}`);
        }
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '' || data === '[DONE]') continue;
          let parsed: StreamChunk;
          try {
            parsed = JSON.parse(data) as StreamChunk;
          } catch {
            continue;
          }
          if (parsed.usage !== undefined && parsed.usage !== null && this.winner === index) this.recordUsage(parsed.usage);
          const delta = parsed.choices?.[0]?.delta;
          if (delta === undefined) continue;
          if (typeof delta.content === 'string' && delta.content !== '') {
            local.text += delta.content;
            if (delta.content.trim() !== '' && !claim()) return;
            if (this.winner === index) this.text = local.text;
          }
          for (const tc of delta.tool_calls ?? []) {
            const key = typeof tc.index === 'number' ? tc.index : 0;
            let acc = local.accum.get(key);
            if (acc === undefined) {
              acc = { id: '', name: '', rawArgs: '', emitted: false };
              local.accum.set(key, acc);
            }
            if (acc.id === '' && typeof tc.id === 'string' && tc.id !== '') acc.id = tc.id;
            if (acc.name === '' && typeof tc.function?.name === 'string' && tc.function.name !== '') acc.name = tc.function.name;
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments !== '') acc.rawArgs += tc.function.arguments;
            const call = flushCall(key, false);
            if (call !== null) {
              local.calls.push(call);
              if (this.winner === undefined) {
                if (!claim()) return;
              } else if (this.winner === index) {
                this.publish([call]);
              } else {
                return;
              }
            }
          }
        }
      }
      // 兜底：流里没闭合的调用（整段一次性到达 / 参数写坏）在这里结算
      for (const key of local.accum.keys()) {
        const call = flushCall(key, true);
        if (call !== null) {
          local.calls.push(call);
          if (this.winner === undefined) {
            if (!claim()) return;
          } else if (this.winner === index) {
            this.publish([call]);
          }
        }
      }
      if (this.winner === undefined) claim();
    } finally {
      if (this.winner !== index) own.abort();
    }
  }

  /** 胜出那份的新工具调用交给消费方。 */
  private publish(calls: readonly CuaToolCall[]): void {
    if (calls.length === 0) return;
    if (this.timing.firstToolMs === undefined) {
      const first = calls[0];
      this.timing.firstToolMs = this.elapsed();
      this.timing.firstStepMs = this.timing.firstToolMs;
      cuaTrace('plan_tool1', `#${this.traceId} ${first?.name ?? '?'} ${(first?.rawArgs ?? '').slice(0, 120)}`);
    }
    for (const call of calls) this.calls.push(call);
    this.wake();
  }

  private recordUsage(usage: NonNullable<StreamChunk['usage']>): void {
    if (typeof usage.prompt_tokens === 'number') this.timing.promptTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === 'number') this.timing.completionTokens = usage.completion_tokens;
    const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
    if (typeof cached === 'number') this.timing.cachedTokens = cached;
    cuaTrace('plan_usage', `#${this.traceId} prompt=${usage.prompt_tokens} cached=${cached} completion=${usage.completion_tokens}`);
  }
}

/**
 * 预热：发一个只生成 1 个 token 的同款请求，让模型服务端把提示词前缀算进缓存。
 * 传 screen / turns 时预热的是「历史 + 截图 + 屏幕文字」：开口时发，说完的正式请求只剩指令要现算。
 */
export async function prewarmPlan(config: CuaPlannerConfig, input: Omit<CuaPlanInput, 'command'>, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs, 8000));
  const locale = config.locale ?? 'zh';
  const full: CuaPlanInput = { ...input, command: locale === 'en' ? 'warm up' : '预热' };
  try {
    cuaTrace('warm_send', `image=${input.screen?.screenshot !== undefined} turns=${input.turns?.length ?? 0} locale=${locale}`);
    const response = await fetchImpl(chatCompletionsUrl(config.endpoint), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(planBody(config, full, renderUserContent(full, locale), true)),
      signal: controller.signal,
    });
    const text = await response.text().catch(() => '');
    if (text !== '') {
      try {
        const usage = (JSON.parse(text) as { usage?: { prompt_tokens?: number; prompt_cache_hit_tokens?: number } }).usage;
        cuaTrace('warm_done', `prompt=${usage?.prompt_tokens} cached=${usage?.prompt_cache_hit_tokens}`);
      } catch {
        // 不是 JSON（出错页）：忽略
      }
    }
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 只预热固定前缀（系统提示 + 应用清单；没截图时用）。 */
export function prewarmPlanner(config: CuaPlannerConfig, installedApps: readonly string[], fetchImpl: typeof fetch = fetch): Promise<boolean> {
  return prewarmPlan(config, { installedApps }, fetchImpl);
}
