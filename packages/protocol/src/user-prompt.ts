/**
 * 用户回应请求（授权 / 提问）：后台模型或子智能体在执行中需要用户拍板时，
 * 经 user-prompt 中心排队，同一时刻只展示一张（前端会话舱上方弹卡 / 对话右栏任务卡 / 任务页）。
 *
 * - authorize：工具调用前的确认门（权限档位 confirm=all|risky|none 决定哪些要问）；
 *   超时按拒绝；「本会话都允许」记为会话级授权（同工具不再问）。
 * - question：ask_user 工具——后台提一个问题（可带选项、可多选 + 自由输入）。用户在卡片上选，
 *   或在语音会话里直接说出答案（委派路由器把那句话判成 answer，经 respond 提交，source='voice'）；
 *   超时：有合理默认值的按默认继续并注明假设，必需条件不编造（工具结果里写明）。
 * 分发：core 总线 topic `user.prompt`（bridge → WS `prompt.request`；能否念给用户按
 * interaction.voicePromptMode 与方言能力分档，semantic-v3 上只在该任务有多条未闭合调用时借较早一条回填澄清句，否则只弹卡）；
 * REST `GET /prompts` + `POST /prompts/:id/respond` 兜底（会话已结束的后台任务也能答）。
 */
import { z } from 'zod';

export const USER_PROMPT_KINDS = ['authorize', 'question'] as const;

/** 授权卡风险档：low / medium 可口头批准，high 只能点击。 */
export const AUTHORIZE_RISKS = ['low', 'medium', 'high'] as const;
export type AuthorizeRisk = (typeof AUTHORIZE_RISKS)[number];

/**
 * 后台提问工具名（单一事实源）：user-prompt 注册该工具；brain 据此识别「在等用户回答」——
 * 进度 phase=awaiting_user、等待期间暂停任务总超时、该轮不计入轮数预算。
 */
export const ASK_USER_TOOL_NAME = 'ask_user';
/** 提问自由作答的长度上限（字符，UTF-16 计）：卡片输入与口头回答（委派路由器提交）同一上限。 */
export const USER_PROMPT_FREE_TEXT_MAX_CHARS = 2000;
export type UserPromptKind = (typeof USER_PROMPT_KINDS)[number];

export const promptOptionSchema = z.object({
  value: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  hint: z.string().max(120).optional(),
});
export type PromptOption = z.infer<typeof promptOptionSchema>;

const promptBase = {
  id: z.string().min(1),
  /** 发起该请求的后台任务。 */
  taskId: z.string().min(1),
  /** 归属语音会话（对外 API / 自动化触发的任务缺省）。 */
  sessionId: z.string().optional(),
  createdAt: z.number(),
  /** 超时时刻（authorize 按拒绝，question 按默认）。 */
  expiresAt: z.number(),
};

export const authorizePromptSchema = z.object({
  kind: z.literal('authorize'),
  ...promptBase,
  /** 要执行的工具名。 */
  toolName: z.string().min(1),
  /** 做什么（用户侧措辞，一句话）。 */
  action: z.string().min(1).max(400),
  /**
   * 要突出显示的提示（整行保留，不随参数摘要截断）：子智能体审批的「越出工作区：…」「该代理只支持『本次运行内一直允许』」、
   * CLI 自己标了须人工确认等。卡片把它放在 action 之前、用醒目样式。
   */
  notice: z.string().min(1).max(400).optional(),
  /** 为什么问（档位说明）。 */
  reason: z.string().max(200),
  /**
   * 风险档（子智能体审批才有）：low / medium 可在语音里口头批准（只给单次允许）；high（删除、push、越出工作区、
   * 改写配置、谨慎档下的联网、CLI 自己要求人工确认）只能在屏幕上点。缺省按 high。
   */
  risk: z.enum(AUTHORIZE_RISKS).optional(),
});
export const questionPromptSchema = z.object({
  kind: z.literal('question'),
  ...promptBase,
  question: z.string().min(1).max(400),
  options: z.array(promptOptionSchema).max(8),
  multiple: z.boolean(),
  allowFreeText: z.boolean(),
});
export const userPromptSchema = z.discriminatedUnion('kind', [authorizePromptSchema, questionPromptSchema]);
export type UserPrompt = z.infer<typeof userPromptSchema>;
export type AuthorizePrompt = z.infer<typeof authorizePromptSchema>;
export type QuestionPrompt = z.infer<typeof questionPromptSchema>;

export const AUTHORIZE_DECISIONS = ['once', 'session', 'deny'] as const;
export type AuthorizeDecision = (typeof AUTHORIZE_DECISIONS)[number];

/** 用户回应（两类共用一个形状；服务端按 prompt.kind 取相应字段）。 */
export const userPromptResponseSchema = z.object({
  /** authorize：once=允许一次 / session=本会话都允许 / deny=拒绝。 */
  decision: z.enum(AUTHORIZE_DECISIONS).optional(),
  /** question：选中的 option.value。 */
  values: z.array(z.string()).max(8).optional(),
  /** question：自由输入。 */
  freeText: z.string().max(USER_PROMPT_FREE_TEXT_MAX_CHARS).optional(),
  /** question：让后台自己定（用户显式放权；与超时未答语义不同，见 ask_user 工具结果）。 */
  defer: z.boolean().optional(),
  /** 回应来源：card=卡片点选（缺省）/ voice=语音会话里直接说出（委派路由器提交）/ api=对外接口。 */
  source: z.enum(['card', 'voice', 'api']).optional(),
});
export type UserPromptResponse = z.infer<typeof userPromptResponseSchema>;

/** 关闭原因（prompt.closed 帧 / 总线摘要）。 */
export const PROMPT_CLOSE_REASONS = ['answered', 'expired', 'cancelled'] as const;
export type PromptCloseReason = (typeof PROMPT_CLOSE_REASONS)[number];

export interface UserPromptEvent {
  type: 'opened' | 'closed';
  prompt: UserPrompt;
  reason?: PromptCloseReason;
}

/** admin-server 面向 user-prompt 中心的网关（由 core 实现并注入）。 */
export interface UserPromptGateway {
  /** 待回应队列（创建序）。 */
  list(sessionId?: string): UserPrompt[];
  /** 回应；不存在/已关闭返回 false。 */
  respond(id: string, response: UserPromptResponse): boolean;
  subscribe(listener: (event: UserPromptEvent) => void): () => void;
}

/** 总线 topic：user-prompt 中心发布 opened/closed（body_ref=prompt.id，session_id=归属会话）。 */
export const BUS_TOPIC_USER_PROMPT = 'user.prompt';
