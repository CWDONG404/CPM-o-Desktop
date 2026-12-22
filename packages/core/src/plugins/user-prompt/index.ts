/**
 * user-prompt 插件 —— 「需要你回应」中心：授权门（权限档位）+ 后台提问（ask_user 工具）。
 *
 * - 权限档位（配置 namespace `permission`，设置页「权限」栏 / 开始页可临时换）：
 *   cautious=每个工具调用都问；standard=只问高风险工具（riskyToolPrefixes 前缀匹配：
 *   shell / file_write / run_agent / mcp_*…，外加 INHERENTLY_RISKY_TOOLS）；hands-off=不问。
 * - INHERENTLY_RISKY_TOOLS（浏览器伴读的代操作 page_act / page_tabs）：标准档**不看前缀清单**一律先问——
 *   老库早已存了 permission.riskyToolPrefixes，只改默认清单盖不到它们；用户也不该靠删前缀把「替我点网页」变成静默执行。
 *   谨慎档本来就全问、放手档照样不问，「本会话都允许」的会话级授权照样生效；能力页「需授权」与前台直调拒收经
 *   shouldConfirm 的预览 scope 同口径反映。
 * - 授权：brain 工具轮执行前经 `shouldConfirm` → `requestAuthorization`（Promise 挂起 ReAct，
 *   超时按拒绝）；「本会话都允许」记会话级授权（同工具不再问，会话结束即失效）。
 * - 提问：`ask_user` 注册进大脑工具面（子智能体经大脑转述同样可用）。用户在卡片上选，或在语音会话里
 *   直接说出答案（委派路由器判成 answer 后经 respond 提交，source='voice'）；超时与「让它自己定」
 *   语义不同：超时 = 必需条件不得编造，有合理默认值按默认继续并注明假设，没有就结束并说明缺什么。
 *   ask_user 本身永不需要授权（谨慎档也不对「提问」再弹一张授权卡）。
 * - 队列：同一时刻只出一张（前端只展示队首；本中心保证创建序）；任务取消/销毁时对应请求关闭。
 * - 分发：总线 topic `user.prompt`（opened/closed，body_ref=prompt.id，session_id=归属会话）——
 *   interaction-bridge 订阅后推 WS `prompt.request/closed`，并按 interaction.voicePromptMode 与方言能力
 *   决定要不要把问题念给用户（有 standalone 的方言——gpt-live、开着工具调用的 semantic-v4——直接经文本通道念；semantic-v3 上
 *   只在该任务有多条未闭合调用时借较早一条回填澄清句，否则只弹卡）；REST 走 UserPromptGateway。
 * 旁路纪律：发布/订阅失败不反噬工具执行；无人回应只会超时，绝不悬挂。
 */
import { toSpokenText } from '../interaction-bridge/spoken-text';
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  ASK_USER_TOOL_NAME,
  BUS_PRIORITY,
  BUS_TOPIC_USER_PROMPT,
  type AuthorizeDecision,
  type AuthorizePrompt,
  type AuthorizeRisk,
  type PromptCloseReason,
  type PromptOption,
  type QuestionPrompt,
  type UserPrompt,
  type UserPromptEvent,
  type UserPromptGateway,
  type UserPromptResponse,
  userPromptResponseSchema,
} from '@cpmo/protocol';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import type { BrainTool } from '../brain/tools';

declare module 'cordis' {
  interface Context {
    userPrompt: UserPromptCenter;
  }
}

export const PERMISSION_TIERS = ['cautious', 'standard', 'hands-off'] as const;
export type PermissionTier = (typeof PERMISSION_TIERS)[number];

const DEFAULT_RISKY_PREFIXES = ['shell', 'file_write', 'run_agent', 'mcp_'];
/** 天生中风险、标准档不论前缀清单都先问的工具（浏览器伴读代操作，见文件头）。 */
export const INHERENTLY_RISKY_TOOLS: ReadonlySet<string> = new Set(['page_act', 'page_tabs']);
const DEFAULT_AUTHORIZE_TIMEOUT_MS = 60_000;
const DEFAULT_QUESTION_TIMEOUT_MS = 120_000;
/** 授权卡上的参数摘要长度（用户看的是「做什么」，不是 JSON 全文）。 */
const ACTION_ARGS_CHARS = 160;
const PROMPT_SOURCE = 'user-prompt';
export { ASK_USER_TOOL_NAME };

export const permissionConfigSpec = defineConfigSpec({
  namespace: 'permission',
  label: '权限档位',
  description: '后台干活前要不要先问你：谨慎=每步都问；标准=只问高风险工具；放手=不问（事后可查）。',
  schema: z.object({
    tier: z.enum(PERMISSION_TIERS),
    riskyToolPrefixes: z.array(z.string()),
    authorizeTimeoutMs: z.number().int().min(5_000),
    questionTimeoutMs: z.number().int().min(5_000),
  }),
  defaults: {
    tier: 'standard' as PermissionTier,
    riskyToolPrefixes: DEFAULT_RISKY_PREFIXES,
    authorizeTimeoutMs: DEFAULT_AUTHORIZE_TIMEOUT_MS,
    questionTimeoutMs: DEFAULT_QUESTION_TIMEOUT_MS,
  },
  uiHints: {
    tier: {
      label: '档位',
      help: 'cautious=每次调用工具都先问；standard=只问高风险工具（下方前缀清单）；hands-off=不问，全部自动做。新会话开始时可临时换。',
      tier: 'common',
    },
    riskyToolPrefixes: {
      label: '高风险工具前缀',
      help: '标准档下命中这些前缀的工具先问你（前缀匹配：mcp_ 覆盖全部 MCP 服务工具）。',
      tier: 'common',
    },
    authorizeTimeoutMs: { label: '授权超时（ms）', help: '超时按拒绝。等待期间后台任务总超时暂停计时。', tier: 'advanced' },
    questionTimeoutMs: {
      label: '提问超时（ms）',
      help:
        '后台提问（ask_user）等待回答的时长；等待期间后台任务总超时暂停计时。超时后：有合理默认值的按默认继续、' +
        '在结论里注明假设；必需条件不编造，任务说明还缺什么后结束（用户补充后再说一次即可）。',
      tier: 'advanced',
    },
  },
});

/** 待回应请求的收口结果（回应体 + 关闭原因：超时与用户显式放权要分开处理）。 */
interface Settlement {
  response?: UserPromptResponse;
  reason: PromptCloseReason;
}

interface Pending {
  prompt: UserPrompt;
  timer: NodeJS.Timeout;
  resolve: (settlement: Settlement) => void;
}

export interface AuthorizationRequest {
  taskId: string;
  sessionId?: string;
  toolName: string;
  /**
   * 工具参数（原文 JSON；摘要进卡片）。子智能体审批（toolName = run_agent:<档位>:<工具>）的首行可以是一行突出提示
   * （「越出工作区：/x/y」…），之后才是参数原文——见 splitAuthorizationNotice。
   */
  argsRaw: string;
  /** 突出提示（显式给出时优先于 argsRaw 首行）。整行保留进卡片 notice，不随参数摘要截断。 */
  notice?: string;
  /** 风险档（子智能体审批给出）：low / medium 可口头批准，high / 缺省只能点击。 */
  risk?: AuthorizeRisk;
}

export interface QuestionRequest {
  taskId: string;
  sessionId?: string;
  question: string;
  options: PromptOption[];
  multiple: boolean;
  allowFreeText: boolean;
}

export interface QuestionAnswer {
  values: string[];
  freeText: string;
  /** 没拿到答案（用户让后台自己定 / 超时 / 任务取消）。 */
  deferred: boolean;
  /**
   * 收口原因：answered=已回答；deferred=用户显式「让它自己定」；expired=超时没人回答；
   * cancelled=任务取消/会话收尾关闭了提问。
   */
  reason: 'answered' | 'deferred' | 'expired' | 'cancelled';
  /** 回答来源（answered 时有值）：卡片点选 / 语音直接说出 / 对外接口。 */
  source?: 'card' | 'voice' | 'api';
}

/** run_agent 授权卡里任务描述的摘要长度（字）。 */
const RUN_AGENT_TASK_SUMMARY_CHARS = 80;
/** 授权卡突出提示的上限（协议 authorize.notice ≤400 字）：只有极端长时才中段省略，首尾都留。 */
const NOTICE_MAX_CHARS = 400;
/** 子智能体的审批卡（agent-runner 转来的子智能体内部工具审批）。 */
const SUB_AGENT_APPROVAL_TOOL = /^run_agent:[^:]+:./;

/**
 * 子智能体审批请求的突出提示：agent-runner 把它写在 argsRaw 的首行（「越出工作区：/x/y」「该代理只支持『本次运行内一直允许』」…），
 * 之后才是工具参数原文。首行不像 JSON（不以 { [ " 开头）才算提示；其余卡片与没有提示的请求原样返回。
 */
export function splitAuthorizationNotice(toolName: string, argsRaw: string): { notice?: string; argsRaw: string } {
  if (!SUB_AGENT_APPROVAL_TOOL.test(toolName)) return { argsRaw };
  const newline = argsRaw.indexOf('\n');
  if (newline <= 0) return { argsRaw };
  const first = argsRaw.slice(0, newline).trim();
  if (first === '' || /^[{["]/.test(first)) return { argsRaw };
  return { notice: first, argsRaw: argsRaw.slice(newline + 1) };
}

/** 突出提示按字截到协议上限（中段省略：开头的「越出工作区」与结尾的路径末段都留着）。 */
function clipNotice(text: string): string {
  const chars = Array.from(text.trim());
  if (chars.length <= NOTICE_MAX_CHARS) return chars.join('');
  const head = Math.floor((NOTICE_MAX_CHARS - 1) * 0.6);
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (NOTICE_MAX_CHARS - 1 - head)).join('')}`;
}

/** 工具参数 → 一句话（授权卡「做什么」）。 */

export function describeToolAction(toolName: string, argsRaw: string): string {
  let summary = argsRaw.trim();
  try {
    const parsed = JSON.parse(argsRaw) as Record<string, unknown>;
    // run_agent：卡片显示「交给 <档位>：<任务前 80 字>」——任务描述常是整段 Markdown，原样贴出来又长又乱
    if (toolName === 'run_agent' && typeof parsed.task === 'string') {
      const profile = typeof parsed.profile === 'string' && parsed.profile.trim() !== '' ? parsed.profile.trim() : '子智能体';
      const flat = Array.from(toSpokenText(parsed.task).replace(/\s+/g, ' ').trim());
      const task = flat.length > RUN_AGENT_TASK_SUMMARY_CHARS ? `${flat.slice(0, RUN_AGENT_TASK_SUMMARY_CHARS).join('')}…` : flat.join('');
      return `交给 ${profile}：${task}`;
    }
    if (toolName === 'shell') {
      summary = [parsed.cmd, ...((parsed.args as string[] | undefined) ?? [])].filter(Boolean).join(' ');
    } else {
      summary = Object.entries(parsed)
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join('，');
    }
  } catch {
    // 非 JSON 参数原样截断
  }
  if (summary.length > ACTION_ARGS_CHARS) summary = `${summary.slice(0, ACTION_ARGS_CHARS)}…`;
  return summary === '' ? `执行 ${toolName}` : `执行 ${toolName}：${summary}`;
}

export class UserPromptCenter extends ConfigurablePlugin<typeof permissionConfigSpec.schema> {
  private readonly pending = new Map<string, Pending>();
  /** 会话级授权：sessionId（无会话用 taskId）→ 已放行的工具名。 */
  private readonly grants = new Map<string, Set<string>>();
  private readonly listeners = new Set<(event: UserPromptEvent) => void>();

  constructor(ctx: Context) {
    super(ctx, permissionConfigSpec);
    ctx.on('dispose', () => {
      for (const id of [...this.pending.keys()]) this.close(id, 'cancelled');
    });
  }

  get tier(): PermissionTier {
    return this.config.tier;
  }

  /** 该工具调用是否需要先问用户（档位 + 前缀清单 + 会话级授权）。 */
  shouldConfirm(toolName: string, scope: string): boolean {
    if (!this.enabled) return false;
    // 提问本身就是在征求用户意见：再给它弹一张授权卡只会让用户先点「允许提问」再答题
    if (toolName === ASK_USER_TOOL_NAME) return false;
    if (this.grants.get(scope)?.has(toolName)) return false;
    switch (this.config.tier) {
      case 'cautious':
        return true;
      case 'hands-off':
        return false;
      default:
        if (INHERENTLY_RISKY_TOOLS.has(toolName)) return true;
        return this.config.riskyToolPrefixes.some((prefix) => prefix !== '' && toolName.startsWith(prefix));
    }
  }

  /** 授权请求（挂起直到回应/超时；超时=deny）。 */
  async requestAuthorization(request: AuthorizationRequest): Promise<AuthorizeDecision> {
    const now = Date.now();
    // 突出提示单独进 notice（整行保留、卡片醒目显示），参数摘要只摘真正的参数——160 字截断吃不到它
    const split = splitAuthorizationNotice(request.toolName, request.argsRaw);
    const notice = (request.notice ?? split.notice ?? '').trim();
    const prompt: AuthorizePrompt = {
      kind: 'authorize',
      id: `prompt_${randomUUID().slice(0, 8)}`,
      taskId: request.taskId,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      createdAt: now,
      expiresAt: now + this.config.authorizeTimeoutMs,
      toolName: request.toolName,
      action: describeToolAction(request.toolName, split.argsRaw),
      ...(notice !== '' ? { notice: clipNotice(notice) } : {}),
      reason: this.reasonText(request.toolName),
      ...(request.risk !== undefined ? { risk: request.risk } : {}),
    };
    const { response } = await this.open(prompt, this.config.authorizeTimeoutMs);
    const decision: AuthorizeDecision = response?.decision ?? 'deny';
    if (decision === 'session') {
      const scope = request.sessionId ?? request.taskId;
      const set = this.grants.get(scope) ?? new Set<string>();
      set.add(request.toolName);
      this.grants.set(scope, set);
    }
    return decision;
  }

  /** 提问（挂起直到回应/超时/取消；reason 区分「用户放权」与「超时没人答」）。 */
  async ask(request: QuestionRequest): Promise<QuestionAnswer> {
    const now = Date.now();
    const prompt: QuestionPrompt = {
      kind: 'question',
      id: `prompt_${randomUUID().slice(0, 8)}`,
      taskId: request.taskId,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      createdAt: now,
      expiresAt: now + this.config.questionTimeoutMs,
      question: request.question,
      options: request.options,
      multiple: request.multiple,
      allowFreeText: request.allowFreeText,
    };
    const { response, reason } = await this.open(prompt, this.config.questionTimeoutMs);
    if (reason !== 'answered' || response === undefined) {
      return { values: [], freeText: '', deferred: true, reason: reason === 'expired' ? 'expired' : 'cancelled' };
    }
    if (response.defer === true) return { values: [], freeText: '', deferred: true, reason: 'deferred' };
    return {
      values: response.values ?? [],
      freeText: response.freeText ?? '',
      deferred: false,
      reason: 'answered',
      source: response.source ?? 'card',
    };
  }

  /** 单条待回应请求（不存在/已关闭回 undefined）。 */
  get(id: string): UserPrompt | undefined {
    return this.pending.get(id)?.prompt;
  }

  /** 待回应队列（创建序；sessionId 给定时只看该会话）。 */
  list(sessionId?: string): UserPrompt[] {
    return [...this.pending.values()]
      .map((entry) => entry.prompt)
      .filter((prompt) => sessionId === undefined || prompt.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * 回应（zod 校验；不存在/已关闭返回 false）。幂等：卡片与语音同时提交时先到者生效，
   * 后到者拿 false（调用方据此回落，不会把同一问题答两次）。
   */
  respond(id: string, input: unknown): boolean {
    const entry = this.pending.get(id);
    if (entry === undefined) return false;
    const parsed = userPromptResponseSchema.safeParse(input);
    if (!parsed.success) return false;
    this.close(id, 'answered', parsed.data);
    return true;
  }

  /** 任务取消/销毁：关闭其全部待回应（工具轮随之收到 deny/deferred）。 */
  cancelForTask(taskId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.prompt.taskId === taskId) this.close(id, 'cancelled');
    }
  }

  /** 该工具在此会话（无会话用 taskId）是否已被「本会话都允许」放行（子智能体审批复用会话级授权）。 */
  hasSessionGrant(toolName: string, scope: string): boolean {
    return this.grants.get(scope)?.has(toolName) === true;
  }

  /** 撤回单个待回应请求（请求方已不需要答案，如子智能体被取消）；授权按拒绝、提问按未回答返回。 */
  cancel(id: string): boolean {
    if (!this.pending.has(id)) return false;
    this.close(id, 'cancelled');
    return true;
  }

  /** 会话结束：清会话级授权（下次会话重新问）。 */
  clearSessionGrants(sessionId: string): void {
    this.grants.delete(sessionId);
  }

  subscribe(listener: (event: UserPromptEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private reasonText(toolName: string): string {
    switch (this.config.tier) {
      case 'cautious':
        return '档位「谨慎」：每次调用工具都先问你';
      default:
        return `档位「标准」：${toolName} 属高风险工具，先问你`;
    }
  }

  private open(prompt: UserPrompt, timeoutMs: number): Promise<Settlement> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.close(prompt.id, 'expired'), timeoutMs);
      timer.unref?.();
      this.pending.set(prompt.id, { prompt, timer, resolve });
      this.emit({ type: 'opened', prompt });
    });
  }

  private close(id: string, reason: PromptCloseReason, response?: UserPromptResponse): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve({ ...(response !== undefined ? { response } : {}), reason });
    this.emit({ type: 'closed', prompt: entry.prompt, reason });
  }

  private emit(event: UserPromptEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 旁路纪律
      }
    }
    try {
      this.ctx.bus.publish({
        topic: BUS_TOPIC_USER_PROMPT,
        priority: BUS_PRIORITY.HIGH,
        summary: `${event.type}:${event.prompt.kind}${event.reason !== undefined ? `:${event.reason}` : ''}`,
        body_ref: event.prompt.id,
        source: PROMPT_SOURCE,
        ...(event.prompt.sessionId !== undefined ? { session_id: event.prompt.sessionId } : {}),
      });
    } catch {
      // 旁路纪律：总线失败不反噬授权/提问流程
    }
  }
}

// ─── ask_user 工具（注册进大脑工具面） ─────────────────────────

/** 用户显式「让它自己定」：放权，按最合理的选择继续。 */
export const ASK_USER_DEFERRED_RESULT =
  '[用户让你决定] 用户请你自己决定。按最合理的选择继续，不要再问；结论开头用一句话说明你选了什么。';
/** 超时没人回答：必需条件不得编造（与放权区分开——没回答不等于授权你随便定）。 */
export const ASK_USER_EXPIRED_RESULT =
  '[用户未回答] 一直没等到回答。不要编造必需条件：有合理默认值就按默认值继续，并在结论开头注明这个假设；' +
  '没有合理默认值就结束任务，用一句话说明还缺什么、请用户补充后再说一次。不要再问同一个问题。';
/** 任务取消/会话收尾关闭了提问（ReAct 随之让位，这句一般不会再被模型读到）。 */
export const ASK_USER_CANCELLED_RESULT = '[提问已取消] 任务已取消或会话已结束，不要继续执行。';

const askArgsSchema = z.object({
  question: z.string().min(1).max(400),
  options: z.array(z.union([z.string().min(1).max(120), z.object({ value: z.string().min(1).max(64), label: z.string().min(1).max(120), hint: z.string().max(120).optional() })])).max(8).default([]),
  multiple: z.boolean().default(false),
  allowFreeText: z.boolean().default(true),
});

export function createAskUserTool(center: UserPromptCenter): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: ASK_USER_TOOL_NAME,
        description:
          '向用户提一个问题并等待回答：屏幕上弹出卡片，用户可以点选，也可以在语音里直接说出答案。' +
          '只在没有合理默认值、且猜错会出错或造成损失时用；一次只问一个，问题自带上下文（说清是为哪件事问），能给选项就给选项。' +
          '没等到回答时工具结果会说明怎么继续。',
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '问题（一句话，自带上下文，如"查机票前先确认：从哪个城市出发？"）' },
            options: { type: 'array', items: { type: 'string' }, description: '候选项（≤8）；可为空只要自由输入' },
            multiple: { type: 'boolean', description: '是否可多选' },
            allowFreeText: { type: 'boolean', description: '是否允许自由输入（默认 true）' },
          },
          required: ['question'],
        },
      },
    },
    availability: () =>
      center.enabled
        ? { status: 'ok', detail: '弹卡询问：卡片点选或直接说出答案；超时按工具结果提示继续' }
        : { status: 'disabled', detail: '权限中心已停用' },
    async execute(rawArgs, context) {
      const parsed = askArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return { spoken: `[参数错误] ask_user：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      const options: PromptOption[] = parsed.data.options.map((item, index) =>
        typeof item === 'string' ? { value: `opt_${index + 1}`, label: item } : item,
      );
      const answer = await center.ask({
        taskId: context.taskId,
        ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
        question: parsed.data.question,
        options,
        multiple: parsed.data.multiple,
        allowFreeText: parsed.data.allowFreeText,
      });
      if (answer.reason === 'deferred') return { spoken: ASK_USER_DEFERRED_RESULT };
      if (answer.deferred) return { spoken: answer.reason === 'expired' ? ASK_USER_EXPIRED_RESULT : ASK_USER_CANCELLED_RESULT };
      const labels = answer.values.map((value) => options.find((option) => option.value === value)?.label ?? value);
      const parts = [labels.length > 0 ? `选择：${labels.join('、')}` : '', answer.freeText !== '' ? `补充：${answer.freeText}` : ''].filter(Boolean);
      // 口头回答是语音模型转述的一句话（可能夹带别的要求）：标出来，让后台按原话理解
      const head = answer.source === 'voice' ? '[用户回答·口头]' : '[用户回答]';
      return { spoken: `${head} ${parts.join('；') || '（空）'}` };
    },
  };
}

export function createUserPromptGateway(center: UserPromptCenter): UserPromptGateway {
  return {
    list: (sessionId) => center.list(sessionId),
    respond: (id, response) => center.respond(id, response),
    subscribe: (listener) => center.subscribe(listener),
  };
}

export const name = 'user-prompt';
export const inject = {
  bus: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  brain: { required: false },
};

export function apply(ctx: Context): void {
  const center = new UserPromptCenter(ctx);
  ctx.provide('userPrompt', center);
  // ask_user 注册进大脑工具面（brain 目录序在前已就位；缺席时静默——精简测试上下文）
  ctx.inject(['brain'], (scoped) => {
    scoped.brain.toolExecutor.register(createAskUserTool(center), 'builtin');
  });
}
