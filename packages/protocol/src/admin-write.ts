/**
 * 管理面写接口共享契约（tech-doc 缺口"管理面写接口缺失"）。
 *
 * 与 ConfigGateway/ExecutorGateway 同一模式：接口在 @cpmo/protocol 定义，
 * 由 @cpmo/core 实现并注入 admin-server；admin-server 只依赖本接口，
 * zod 校验一律在 core 网关内完成（校验失败抛 AdminValidationError → 路由折叠 400）。
 */
import { z } from 'zod';
import type { Rule } from './rule';
import type { CardSpecLike } from './card';

/** 管理面写接口校验失败（zod 拒绝 / 业务约束不满足），路由层折叠为 400。 */
export class AdminValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminValidationError';
  }
}

/** zod issues → 一句话摘要（与 createConfigGateway 的报错格式对齐）。 */
export function zodIssueSummary(issues: Array<{ path: Array<string | number>; message: string }>): string {
  return issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
}

/** 任意抛错折叠为 AdminValidationError（ZodError 走 issues 摘要；跨包用鸭子判定不认包实例）。 */
export function toAdminValidationError(error: unknown, label: string): AdminValidationError {
  if (error instanceof AdminValidationError) return error;
  const issues = (error as { issues?: unknown }).issues;
  if (Array.isArray(issues)) {
    return new AdminValidationError(
      `${label}：${zodIssueSummary(issues as Array<{ path: Array<string | number>; message: string }>)}`,
    );
  }
  return new AdminValidationError(`${label}：${error instanceof Error ? error.message : String(error)}`);
}

// ─── 规则闸（rules 表） ──────────────────────────────────────

export interface RuleGateway {
  /** 全部规则（含 enabled=0 候选）。 */
  list(): Rule[];
  /** 待启用候选（enabled=0；大脑 proposeRules 产物默认落这里，人工逐条启用）。 */
  listPending(): Rule[];
  /** 建规则（zod ruleWriteSchema；id 缺省服务端生成；id 已存在拒绝）。 */
  create(input: unknown): Rule;
  /** 全量更新（不存在回 undefined → 404）。 */
  update(id: string, input: unknown): Rule | undefined;
  remove(id: string): boolean;
  /** 启用一条候选规则（rule-gate 现有 listPending/enable 通路）。 */
  enable(id: string): boolean;
}

// ─── 工具三层开关 + 动态工具审核 ─────────────────────────────

/** 工具三层开关：前台（小脑工具面）/ 后台（大脑 ReAct）/ skill。 */
export const toolSwitchesSchema = z.object({
  frontend: z.boolean(),
  background: z.boolean(),
  skill: z.boolean(),
});
export type ToolSwitches = z.infer<typeof toolSwitchesSchema>;

/** 未写 override 时的默认档：三层全开。 */
export const TOOL_SWITCHES_DEFAULT: ToolSwitches = { frontend: true, background: true, skill: true };

export interface ToolSwitchesEntry extends ToolSwitches {
  name: string;
}

export interface ToolDescriptionEntry {
  name: string;
  /** 空字符串表示未设置 override，运行时回退代码内默认 description。 */
  descriptionOverride: string;
}

export type DynamicToolStatusView = 'pending' | 'approved' | 'active' | 'disabled';

/** 动态工具管理视图（manifest 摘要 + 状态机状态）。 */
export interface DynamicToolView {
  name: string;
  description: string;
  kind: 'shell' | 'node';
  risk: 'low' | 'medium' | 'high';
  entry: string;
  status: DynamicToolStatusView;
}

/** 审核动作结果（路由映射：ok→200 / not_found→404 / invalid_state→400）。 */
export type ToolReviewOutcome = 'ok' | 'not_found' | 'invalid_state';

export interface ToolAdminGateway {
  /** 三层开关读（缺省全开）。 */
  getSwitches(name: string): ToolSwitchesEntry;
  /** 三层开关写（落配置中心 'tools' namespace override 结构 → config_history 留痕）。 */
  setSwitches(name: string, input: unknown): ToolSwitchesEntry;
  /** 读取/写入模型可见 description override；空字符串清除覆盖。 */
  getDescription(name: string): ToolDescriptionEntry;
  setDescription(name: string, input: unknown): ToolDescriptionEntry;
  /** 动态工具列表（热注册状态机现状）。 */
  listDynamic(): DynamicToolView[];
  /** pending → approved（大脑在场即 → active）。 */
  approveDynamic(name: string): ToolReviewOutcome;
  /** pending → disabled（拒绝候选）。 */
  rejectDynamic(name: string): ToolReviewOutcome;
  /** 批量读三层开关（GET /tools/switches?names=a,b）：语义同逐个 getSwitches；可选（旧构建没有，路由回 503）。 */
  listSwitches?(names: readonly string[]): ToolSwitchesEntry[];
  /**
   * 批量写三层开关（PUT /tools/switches {entries}）：一次配置写入、一条 config_history；
   * 入参 entries 每项 {name, frontend, background, skill}；返回写后的条目。配置文件提供 switchOverrides 时抛错。
   */
  setSwitchesBatch?(entries: unknown): ToolSwitchesEntry[];
}

// ─── cron 定时中心（cron_jobs 表） ───────────────────────────

export interface CronJobView {
  id: string;
  expr: string | null;
  onceAt: number | null;
  intervalMs: number | null;
  startAt: number | null;
  prompt: string;
  enabled: boolean;
  lastRunAt: number | null;
  /** 最近一次到点发起的后台任务（任务页可直达；上一轮还没做完而跳过的那次不改它）。还没发起过时缺省。 */
  lastTaskId?: string;
  createdAt: number;
}

export interface CronGateway {
  list(): CronJobView[];
  get(id: string): CronJobView | undefined;
  /** 建任务（expr / onceAt / intervalMs 三选一 + prompt；非法表达式拒绝）。 */
  create(input: unknown): CronJobView;
  /** 更新任务定义（重校验；last_run_at 归零按新定义对齐；不存在回 undefined）。 */
  update(id: string, input: unknown): CronJobView | undefined;
  remove(id: string): boolean;
  pause(id: string): boolean;
  resume(id: string): boolean;
}

// ─── todo 中心（todos 表） ───────────────────────────────────

export type TodoStatusView = 'open' | 'doing' | 'done' | 'cancelled';

export interface TodoItemView {
  id: string;
  title: string;
  detail: string;
  status: TodoStatusView;
  createdAt: number;
  updatedAt: number;
}

export interface TodoGateway {
  /** 列表（status 过滤可选；非法 status 拒绝）。 */
  list(status?: string): TodoItemView[];
  create(input: unknown): TodoItemView;
  /** 局部更新 title/detail/status（不存在回 undefined）。 */
  update(id: string, input: unknown): TodoItemView | undefined;
  remove(id: string): boolean;
}

// ─── 委派任务（brain 大脑；停止 = 中断 in-flight LLM + 杀执行器运行） ───

/**
 * 委派任务状态（brain DelegateTask 的状态机；waiting_tool=工具轮执行中；
 * cancelling=已决定停止、正在等后台推理与工具进程退出（最长约 5 秒宽限）；cancelled=已停止）。
 */
export type DelegationTaskStatusView =
  | 'pending'
  | 'running'
  | 'waiting_tool'
  | 'paused'
  | 'cancelling'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'destroyed';

/**
 * 任务停止原因（cancelling/cancelled 必带；超时与服务重启收口为 failed 时也带）：
 * - user_stop：界面「停止」按钮 / 管理接口；
 * - voice：用户口头取消（前台委派路由器识别「算了/不用查了」）；
 * - session_end：会话结束时停止后台任务；
 * - model_abort：前台模型放弃了该委派调用（interaction.cancelOnAbort 打开时才会因此停止）；
 * - timeout：任务总超时（终态 failed）；
 * - restart：服务重启时任务中断（终态 failed）。
 */
export const CANCEL_REASONS = ['user_stop', 'voice', 'session_end', 'model_abort', 'timeout', 'restart'] as const;
export const cancelReasonSchema = z.enum(CANCEL_REASONS);
export type CancelReason = z.infer<typeof cancelReasonSchema>;

// ─── 委派 v2：任务中间消息通道（进度旁路，不占最终 tool_result 结果通道） ───

/**
 * 中间消息类别（zod enum，拒绝裸字符串漂移）：
 * - progress=**结构化进度快照**（模型自动上报，非模型自述：状态转变点由循环合成一条）；
 * - tool_result=工具结果摘要；control=已消费的追加指令；
 * - tool_call=工具调用（工具名 + 参数摘要，执行前记一条）；
 * - assistant=本轮模型文本（工具轮的前导 / 被追加指令作废的结论草稿；**不是**最终结论——结论在任务 result）；
 * - thinking=模型推理内容（reasoning_content / thinking 块；只展示与落库，不回灌对话历史）；
 * - subagent=子 Agent 输出；question/answer=后台向用户提问与用户的回答。
 * 全部 kind 都落库 brain_task_events（重启 / 对话结束后可回放），内存环只留最近 128 条。
 */
export const brainTaskMessageKindSchema = z.enum(['progress', 'tool_result', 'control', 'tool_call', 'assistant', 'thinking', 'subagent', 'question', 'answer']);
export type BrainTaskMessageKind = z.infer<typeof brainTaskMessageKindSchema>;

/** 中间消息角色（后台线程视角）。 */
export const brainTaskMessageRoleSchema = z.enum(['assistant', 'user', 'tool']);
export type BrainTaskMessageRole = z.infer<typeof brainTaskMessageRoleSchema>;

/**
 * 结构化进度（progress 快照专用；由 ReAct 循环在**状态转变点**自动合成，不靠模型自述——模型自述进度
 * 不可靠且多一次往返）。上报点：每次工具调用（phase=tool，含工具名与模型前导）、授权等待、收尾、
 * 终态；推理中途由心跳按 progressHeartbeatMs 补 phase=thinking（长推理不至于静默）。
 * 前台 query_task_progress 查到后据此口播"第几步/在做什么/已经多久"。
 */
export const brainTaskProgressSchema = z.object({
  /** 上报时的轮次（1-based）。 */
  round: z.number().int().nonnegative(),
  /** 轮数预算（config maxRounds 快照）——前台可说"第 3/8 轮"。 */
  maxRounds: z.number().int().positive(),
  /**
   * 当前阶段（粗粒度枚举，非自由文本）。awaiting_user=后台用 ask_user 提问、在等用户回答
   * （note=问题文本；等待期间任务总超时暂停计时）；cancelling=已决定停止、等推理与工具退出。
   */
  phase: z.enum([
    'queued',
    'thinking',
    'tool',
    'awaiting_auth',
    'awaiting_user',
    'finalizing',
    'cancelling',
    'done',
    'failed',
    'cancelled',
  ]),
  /** 正在执行/等待授权/等待回答的工具名（phase=tool/awaiting_auth/awaiting_user 时有值）。 */
  tool: z.string().optional(),
  /** 最近一步说明（模型前导文本 / 结果摘要，有界 ≤200 字符）。 */
  note: z.string().optional(),
  /**
   * 同轮并行工具批次（一次回复里 ≥2 个可并行的调用并发执行时有值）：批内总数 / 已完成数 / 仍在执行的工具名。
   * 批次开始与每个工具完成时各上报一次。
   */
  parallel: z
    .object({
      total: z.number().int().positive(),
      done: z.number().int().nonnegative(),
      tools: z.array(z.string()),
    })
    .optional(),
  /** 本任务派出的子任务（run_subtask）计数：总数 / 已结束数（派过子任务的任务才有值）。 */
  subtasks: z
    .object({
      total: z.number().int().nonnegative(),
      done: z.number().int().nonnegative(),
    })
    .optional(),
  /** 任务已运行时长（ms）。 */
  elapsedMs: z.number().int().nonnegative(),
  ts: z.number(),
});
export type BrainTaskProgress = z.infer<typeof brainTaskProgressSchema>;

/**
 * 任务中间消息（seq 单调递增供 after 增量拉取）。
 * 内存环保留最近 128 条/任务，同时全量落库 brain_task_events：环覆盖不到 after、
 * 任务已不在内存（重启后 / 200 条回灌之外 / 终态淘汰之后）时读路径回落到库，重启后 seq 从库内最大值续起。
 */
export interface BrainTaskMessage {
  /** 任务内单调递增序号（messages(after=N) 增量语义的游标）。 */
  seq: number;
  taskId: string;
  role: BrainTaskMessageRole;
  kind: BrainTaskMessageKind;
  /**
   * 有界内容：内存环 / 总线 / delegation.message 帧 / messages(after) 截断 ≤2000 字符；
   * 库内（会话回放接口 /sessions/:id/task-events）保留 ≤8KB。
   */
  content: string;
  /** 该消息附带的结构化卡片（搜索工具命中结构化结果时产出；无则不携带）。 */
  card?: CardSpecLike;
  /** kind=progress 时的结构化进度体（前台优先读它，content 退化为可读一行摘要）。 */
  progress?: BrainTaskProgress;
  /** kind=tool_call / tool_result 时的工具标识（工具名 + 后台工具调用 id；content 仍自带可读的工具名）。 */
  tool?: BrainTaskToolRef;
  /** 产生该消息的 ReAct 轮次。 */
  iteration: number;
  ts: number;
}

/** 任务消息里的工具标识。 */
export interface BrainTaskToolRef {
  name: string;
  /** 后台 ReAct 的工具调用 id（同一次调用的 tool_call 与 tool_result 共用）。 */
  callId?: string;
  /** kind=subagent 时：这条进度属于哪次子智能体运行（agent-runner 的 run id，ar_xxxxxxxx；界面据此折进子行）。 */
  runId?: string;
}

/** BrainTaskToolRef 的 schema（delegation.message 下行帧透传用）。 */
export const brainTaskToolRefSchema = z.object({
  name: z.string(),
  callId: z.string().optional(),
  runId: z.string().optional(),
});

/**
 * 任务只读快照（管理接口及 query_task_progress 的返回视图）：
 * 刻意不暴露后台消息历史——那属于任务线程，只给 runner 消费；
 * 进度走 BrainTaskMessage 旁路通道（messages after 增量）。
 */
export interface BrainTaskSnapshot {
  id: string;
  request: string;
  mode: string;
  status: DelegationTaskStatusView;
  rounds: number;
  sessionId?: string;
  /** 子任务（run_subtask 派出）所属的父任务；顶层任务缺省。 */
  parentTaskId?: string;
  /** done 时的最终结论。 */
  result?: string;
  /** failed/cancelled 时的原因。 */
  error?: string;
  /** 停止原因（cancelling/cancelled，及超时/重启收口的 failed）。 */
  cancelReason?: CancelReason;
  /** 最新结构化进度快照（前台 query_task_progress / control status 直接读取，免拉增量消息）。 */
  progress?: BrainTaskProgress;
  /** mailbox 中待消费的追加指令条数。 */
  pendingSends: number;
  /** 中间消息条数（任务在内存：环形上界内的当前保有量；任务只在库里：库内落库条数）。 */
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 任务来源（不是语音会话 / 对外接口委派出来的任务才有）：cron = 定时任务到点发起（jobId = cron_jobs.id）。
 * 这类任务不挂会话、没有前台调用可回填，界面单独归组、按它做「下次会话提醒」。
 */
export interface DelegationTaskOrigin {
  kind: 'cron';
  jobId: string;
}

/** 委派任务管理视图（任务中心委派表数据源）。 */
export interface DelegationTaskView {
  id: string;
  request: string;
  mode: string;
  status: DelegationTaskStatusView;
  rounds: number;
  createdAt: number;
  updatedAt: number;
  /** 归属会话（前台委派有值；对外 API 单发任务缺省）。子任务沿用父任务的会话，仅用于界面归组。 */
  sessionId?: string;
  /** 任务来源（定时任务到点发起的带 {kind:'cron', jobId}；前台 / 对外接口委派的缺省）。 */
  origin?: DelegationTaskOrigin;
  /**
   * 子任务（后台任务用 run_subtask 派出、由后台模型自己完成一个子目标）所属的父任务；顶层任务缺省。
   * 子任务不挂前台管道、不参与委派路由，界面折叠在父任务下。
   */
  parentTaskId?: string;
  /** 终态结论 / 失败原因（任务台账行直接可读，免二次拉取）。 */
  result?: string;
  error?: string;
  /** 停止原因（cancelling/cancelled，及超时/重启收口的 failed；界面副文案据此区分）。 */
  cancelReason?: CancelReason;
  /** true=前台已不再等待此结果（对应委派调用全部被模型放弃；结果只进界面）。 */
  frontDetached?: boolean;
  // ─── 实时进度（"随时查后台任务进度"的管理面数据源）───
  /** 最新一条中间消息（进度心跳 / 工具轮前导 / 工具结果摘要 / 已消费追加指令）。 */
  lastMessage?: string;
  lastMessageAt?: number;
  lastMessageKind?: BrainTaskMessageKind;
  /** 最新结构化进度快照（轮次/阶段/工具/已耗时；任务页与前台查询优先读它）。 */
  lastProgress?: BrainTaskProgress;
  /** mailbox 中待消费的追加指令条数（下一轮模型请求前生效）。 */
  pendingSends: number;
  /** 未闭合的前台管道数（每条 = 一个等着回填的 delegate_task 调用）。 */
  openPipes: number;
  /** 任务级记忆命名空间（对外 API memoryNamespace；缺省=配置域）。 */
  memoryNamespace?: string;
}

// ─── 任务模型（brain）工具面元数据（工具管理页「任务模型工具」区块） ───

/**
 * 内建工具可用性状态：
 * - ok           可用（依赖在位、密钥已配）
 * - missing_key  缺密钥（config 指路直达配置页，配好即可用，不需重启）
 * - unavailable  依赖缺席（插件未装配 / 二进制不在 PATH / 服务停用）
 * - disabled     被 brain-tools 逐工具开关停用（已从 ReAct 工具列表整个剔除；
 *                重新打开即恢复，下一轮 LLM 请求生效）
 */
export type BrainToolAvailabilityStatus = 'ok' | 'missing_key' | 'unavailable' | 'disabled';

/** 所需配置直达引用（前端渲染 /settings?ns=<namespace> 链接）。 */
export interface BrainToolConfigRef {
  namespace: string;
  /** 具体字段名（仅展示用，可缺省）。 */
  key?: string;
}

/** 工具可用性（按次现取：密钥/依赖热生效，不缓存）。 */
export interface BrainToolAvailability {
  status: BrainToolAvailabilityStatus;
  /** 人话说明（如「Tavily · key 已配置」「claude binary 不在 PATH」）。 */
  detail: string;
  config?: BrainToolConfigRef;
}

/** 工具来源：builtin=大脑内建；dynamic=热注册（tool-registry）；mcp=MCP server 发现。 */
export type BrainToolSource = 'builtin' | 'dynamic' | 'mcp';

/** 任务模型工具面元数据行（GET /api/v1/tools/brain；BrainToolExecutor.listTools() 产物）。 */
export interface BrainToolInfo {
  name: string;
  /** 下发给模型的工具描述。 */
  description: string;
  source: BrainToolSource;
  availability: BrainToolAvailability;
  /**
   * brain-tools 逐工具开关字段名（如 shellEnabled；todo_upsert/todo_list 共用 todoEnabled）。
   * 仅内建工具有映射；MCP/热注册工具无此字段（各走自己的启停面）。
   */
  switchKey?: string;
  /** 当前开关状态（switchKey 在时必有；false = 已从 ReAct 工具列表整个剔除）。 */
  enabled?: boolean;
  /**
   * 按需装载：不随每轮 chat 下发完整定义，只进 find_tools 的索引；后台模型找到后在该任务内激活。
   * MCP server 发现的工具默认走这条（工具数多、schema 重，10-09 实测 13 个 server ≈ 8 万 token）。
   */
  deferred?: boolean;
  /** 完整定义下发给模型时的字符数（schema JSON 长度；工具管理页据此标出「重」工具）。 */
  definitionChars?: number;
  /**
   * 入参 JSON Schema：取模型实际看到的那份（随 chat 下发的有效定义里的 function.parameters，MCP 工具即 server 的
   * inputSchema 原样），不是代码里另抄的说明。deferred 工具也带（能力页详情抽屉要展示）；定义里没写 parameters 的缺省。
   */
  parameters?: Record<string, unknown>;
  /** source='mcp' 时：所属 server 名（mcp.servers[].name 原文，未消毒——别从 mcp_ 前缀反解，`-` 会被换成 `_`）。 */
  mcpServer?: string;
  /** source='mcp' 时：server 侧原始工具名。 */
  mcpTool?: string;
  /**
   * 当前权限档位下（无会话级授权时）后台调用前是否要先弹授权卡（user-prompt.shouldConfirm）。
   * 前台直调不经授权卡——能力页据此决定能不能把它选配成前台直调。
   */
  needsAuthorization?: boolean;
}

/** 会话预热结果（warmup 永不抛错：成败/跳过都以此对象表达）。 */
export interface BrainWarmupResult {
  /** 本次是否真正打了预热请求且成功。 */
  warmed: boolean;
  /** 跳过原因（没跳过则缺省）：disabled=开关关 / unconfigured=任务模型未配置 API Key / fresh=新鲜窗口内。 */
  skipped?: 'disabled' | 'unconfigured' | 'fresh';
  /** 预热请求耗时（ms；跳过时为 0）。 */
  elapsedMs: number;
  /** warmed=false 且未跳过 = 预热请求失败（不影响后续任务，下次会话重试）。 */
  ok: boolean;
}

/** 对外委派会话（Brain-as-a-Service 会话版：多轮委派共享上下文，落库可恢复）。 */
export interface BrainApiSessionView {
  /** 会话号（bsess_ 前缀）。 */
  id: string;
  title: string;
  /** 已完成的委派轮数（user+assistant 成对为一轮）。 */
  turns: number;
  /** 进行中的委派任务号（无则空闲，可提交下一轮）。 */
  activeTaskId?: string;
  /** 会话级记忆命名空间（各轮任务继承；缺省=memory.namespace 配置域）。 */
  memoryNamespace?: string;
  createdAt: number;
  /** 最近一次活动（建会话/提交/收尾）时刻；保留期从此起算。 */
  lastActiveAt: number;
}

/** 对外委派会话的一条上下文消息（user=每轮请求；assistant=该轮最终结论）。 */
export interface BrainApiSessionMessageView {
  /** 会话内单调序号（增量拉取游标）。 */
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  /** 产生该消息的委派任务号（assistant 消息必有；user 消息为其触发的任务）。 */
  taskId?: string;
  createdAt: number;
}

/** 会话内提交结果（提交被拒时 task 缺省、reason 说明拒因）。 */
export interface BrainApiSessionPostOutcome {
  accepted: boolean;
  /** accepted=true：本轮委派任务（异步执行，终态自动写回会话）。 */
  task?: BrainTaskResult;
  /** accepted=false 的机器可读拒因：not_found / busy / turns_exhausted。 */
  code?: 'not_found' | 'busy' | 'turns_exhausted';
  reason?: string;
}

/**
 * 任务台账翻页查询（GET /tasks?before=&beforeId=&limit=&sessionId=&parentTaskId=）：按 createdAt 新→旧，游标取上一页最后一条。
 * sessionId / parentTaskId 是过滤条件（可与游标同用）：不在内存台账的老任务（终态淘汰 / 回灌之外）也查得全。
 */
export interface BrainTaskPageQuery {
  /** 只取 createdAt 早于此值的任务（ms，独占）；缺省从最新开始。 */
  before?: number;
  /** createdAt 与 before 相同时的次序游标（上一页最后一条的 id；同一毫秒建的任务不丢不重）。 */
  beforeId?: string;
  /** 每页条数（缺省 50，上限 200）。 */
  limit?: number;
  /** 只要这个会话的任务（含子任务——子任务沿用父任务的会话号；会话回放用）。 */
  sessionId?: string;
  /** 只要这个父任务派出的子任务（任务详情的子任务面板用）。 */
  parentTaskId?: string;
}

export interface BrainGateway {
  /**
   * 委派任务台账（内存态，新→旧）：启动回灌最近 200 条 + 本进程新建；终态任务按保留窗口淘汰——进行中的全在，
   * 已收尾的对话任务 / 程序发起的任务（定时任务、规则闸、对外接口）各留最近 200 棵任务树（顶层任务连同子任务），更早的只在库里。
   */
  list(): DelegationTaskView[];
  /**
   * 任务台账翻页（库为准：brain_tasks 全量，翻得到内存台账之外——回灌之外 / 已淘汰——的历史任务；在内存的任务用实时视图覆盖）。
   * 只在带 before / limit / sessionId / parentTaskId 查询时使用——GET /tasks 无参数时仍返回 list() 原样。
   */
  listPage(query: BrainTaskPageQuery): DelegationTaskView[];
  /** 单任务视图（内存优先，不在内存时回落 brain_tasks 行 + 库内最后一条消息/进度；不存在回 undefined）。 */
  getTask(id: string): DelegationTaskView | undefined;
  /** 任务模型工具面元数据（内建/热注册/MCP 全量；可用性按次现取）。 */
  listTools(): BrainToolInfo[];
  /**
   * 先刷新要起进程自检的工具可用性（calculate 的 Python 自检），再读 listTools() 才是实测值；永不 reject。
   * 可选：旧构建没有时调用方直接读 listTools()。
   */
  refreshToolAvailability?(): Promise<void>;
  /** 某工具自己报的可用性（不看 brain-tools 开关；未注册 → undefined）。可选：旧构建没有。 */
  toolRuntimeAvailability?(name: string): BrainToolAvailability | undefined;
  /**
   * 手动停止：中断 in-flight LLM、杀该 task 的执行器运行，状态先置 cancelling，等推理与进程退出
   * （或宽限到点）后落 cancelled；正在停止中再调回 true（幂等），已结束/不存在回 false → 404。
   */
  stop(id: string): boolean;
  /**
   * 任务状态变化订阅（管理 WS `/ws` 'delegation.event' 推送源）：会话结束后界面仍能据此刷新，
   * 不必卡在「处理中」。旧网关可不实现。返回退订函数。
   */
  subscribe?(listener: (event: DelegationStatusEvent) => void): () => void;
  // ─── 对外委派 API（Brain-as-a-Service，§brain-api）───
  /** 提交委派任务（立即返回，后台异步 ReAct）。memoryNamespace：任务级记忆域——
   *  调用项目自主决定共享记忆（缺省=memory.namespace 配置域，即共同记忆）还是独立域。 */
  delegate(request: string, mode?: string, memoryNamespace?: string): BrainTaskResult;
  /** 查询任务（含结果/错误全文；内存优先，不在内存时回落库；库里也没有回 undefined）。 */
  observe(id: string): BrainTaskResult | undefined;
  /** 等待任务终态（长轮询：终态立即返回；超时返回当前快照，由调用方继续轮询；不在内存的任务回库里的快照）。 */
  wait(id: string, timeoutMs: number): Promise<BrainTaskResult | undefined>;
  /** 对外 API 鉴权 key（配置中心 brain.apiAuthKey / 环境变量 BRAIN_API_AUTH_KEY；undefined = API 关闭）。 */
  apiAuthKey(): string | undefined;
  // ─── 委派 v2：中间消息 + mailbox（GET/POST /delegations/:id/*）───
  /**
   * 任务中间消息增量拉取（seq > after；内存环覆盖不到 after 或任务不在内存时回落到库，单次最多 1000 条，
   * 调用方用最后一条 seq 继续翻；任务内存与库里都没有回 undefined → 404）。
   */
  messages(id: string, after?: number): BrainTaskMessage[] | undefined;
  /** mailbox 追加指令（下一轮 ReAct 模型请求前消费；sent=false 时 code/reason 说明拒因）。 */
  send(id: string, message: string): BrainSendOutcome;
  // ─── 会话预热（POST /brain/warmup）───
  /** 手动触发预热（同 brain.warmupEnabled 的会话开场预热；永不抛错，结果见返回对象）。 */
  warmup(): Promise<BrainWarmupResult>;
  // ─── 对外委派会话（Brain-as-a-Service 会话版：多轮共享上下文，落库可恢复）───
  /** 建会话（memoryNamespace：会话级记忆域，各轮任务继承——共享/独立记忆由调用方自主决定）。 */
  createSession(title?: string, memoryNamespace?: string): BrainApiSessionView;
  /** 会话列表（新→旧；含过期清理后仍在保留期内的）。 */
  listSessions(): BrainApiSessionView[];
  /** 会话快照（不存在/已过期清理回 undefined → 404）。 */
  getSession(id: string): BrainApiSessionView | undefined;
  /** 会话上下文消息（seq > after 增量；会话不存在回 undefined）。 */
  sessionMessages(id: string, after?: number): BrainApiSessionMessageView[] | undefined;
  /** 会话内提交一轮委派（携带既往上下文；busy/轮数用尽时拒收）。 */
  postSessionMessage(id: string, request: string): BrainApiSessionPostOutcome;
  /** 删会话（含上下文；进行中任务照常跑完但结果不再写回）。不存在回 false。 */
  deleteSession(id: string): boolean;
}

/** send 拒绝判据（机器可读；REST 据此选状态码，人话走 reason）。 */
export type BrainSendRejectCode =
  /** 任务不存在 → 404。 */
  | 'not_found'
  /** 任务已终态 → 404（追加指令无处生效）。 */
  | 'terminal'
  /** 任务正在收尾（最后一轮/已无下一次 LLM 请求点）→ 409（指令不会再被消费，拒收防静默丢失）。 */
  | 'finalizing'
  /** message 为空 → 400。 */
  | 'empty';

/** mailbox send 的判定结果：sent=false 必带 code（机器判据）+ reason（人话，UI/工具回填透传）。 */
/** 前台未闭合管道（Pipe）：一个后台任务可同时挂多个前台 delegate_task 调用，每个 tool_call_id 是一条回传管道。 */
export interface BrainFrontPipe {
  /** 前台 tool_call_id（回填挂钩；O5 协议要求 tool_result 必须挂已下发的调用，此 id 不可捏造）。 */
  toolCallId: string;
  /** 该管道对应的用户原话（roster 注入给后台模型做路由判断）。 */
  message: string;
  createdAt: number;
  /** 这条是追加进 mailbox 的新要求（sendPipe），不是口头回答 / 取消挂的管道（attachPipe）——任务结束时要点名「并入的要求也随它结束」。 */
  appended?: boolean;
}

/** 后台结论路由结果：每个 toolCallId 一段口播文本；未被路由的旧管道由调用方回填【忽略】ACK 闭合。 */
export interface BrainPipeReply {
  toolCallId: string;
  text: string;
}

export interface BrainSendOutcome {
  sent: boolean;
  code?: BrainSendRejectCode;
  reason?: string;
}

/** 管理 WS `/ws` 推送任务状态变化的帧型（data 为 DelegationStatusEvent）。 */
export const WS_MSG_DELEGATION_EVENT = 'delegation.event';

/**
 * 管理 WS `/ws` 推送会话归属变化的帧型（data 为 InteractionLiveState，schema 见 interaction.ts）：
 * admin-server 按 /ws/interaction 各连接的下行 session.state 汇总「此刻有没有语音会话、是哪一个」，汇总值变化才推；
 * 当前值另有 GET /api/v1/interaction/live。桌宠页据此判断会话是否由主面板持有（docs/desktop-pet.md §8）。
 */
export const WS_MSG_INTERACTION_STATE = 'interaction.state';

/**
 * 管理 WS `/ws` 推送交互会话下行帧的帧型（data 为 InteractionFrameMessage，schema 见 interaction.ts）：
 * 持有连接每下发一帧白名单消息（INTERACTION_OBSERVER_FRAME_TYPES：转写 / unit / 会话状态 / 委派 / 卡片，不含音频）
 * 就带着台账会话号与序号广播一份——非持有窗口（桌宠持有时的对话页、主面板持有时的桌宠）据此实时跟随同一个会话。
 */
export const WS_MSG_INTERACTION_FRAME = 'interaction.frame';

/** 委派任务状态变化事件（只在状态迁移时发；summary 一句话）。 */
export interface DelegationStatusEvent {
  delegationId: string;
  status: DelegationTaskStatusView;
  sessionId?: string;
  /** 子任务所属的父任务（对话页任务卡据此不显示子任务）。 */
  parentTaskId?: string;
  cancelReason?: CancelReason;
  frontDetached?: boolean;
  /** 一句话说明：终态结论摘要 / 失败或停止原因（≤120 字）。 */
  summary?: string;
  /** true=前台 delegate_task 查询形态（不带 message，只查进度），false/缺省=带 message 的发起/追加任务。 */
  isQuery?: boolean;
  ts: number;
}

/** 对外委派 API 的任务视图（比管理面 DelegationTaskView 多 result/error 全文）。 */
export interface BrainTaskResult {
  id: string;
  request: string;
  mode: string;
  status: DelegationTaskStatusView;
  rounds: number;
  /** 子任务所属的父任务（顶层任务缺省）。 */
  parentTaskId?: string;
  /** done 时的最终结论（一句话，可直接口播/展示）。 */
  result?: string;
  /** failed/cancelled 时的原因。 */
  error?: string;
  /** 停止原因（cancelling/cancelled，及超时/重启收口的 failed）。 */
  cancelReason?: CancelReason;
  /** 最新一条中间消息（进度心跳/工具轮前导等；长任务"在干什么"一眼可见）。 */
  lastMessage?: string;
  lastMessageAt?: number;
  /** 最新结构化进度快照（轮次/阶段/工具/已耗时；前台查询与任务页优先读它）。 */
  lastProgress?: BrainTaskProgress;
  createdAt: number;
  updatedAt: number;
}

// ─── toolflow 流定义（toolflow_flows 表；tech-doc 缺口#3 内存态落库） ───

export interface ToolFlowRecord {
  id: string;
  name: string;
  entry: string;
  /** 流节点定义（FlowNode[]，zod 契约在 @cpmo/core toolflow 插件）。 */
  nodes: unknown[];
  createdAt: number;
  updatedAt: number;
}

export interface ToolflowGateway {
  list(): ToolFlowRecord[];
  get(id: string): ToolFlowRecord | undefined;
  /** 建流（注册即校验：zod + 入口存在 + 拓扑可排；id 已存在拒绝）。 */
  create(input: unknown): ToolFlowRecord;
  /** 更新流定义（不存在回 undefined）。 */
  update(id: string, input: unknown): ToolFlowRecord | undefined;
  remove(id: string): boolean;
}
