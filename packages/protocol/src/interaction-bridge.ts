/**
 * 交互桥共享类型（主干接线：浏览器五轨 → Fork → 小脑/大脑 → 回浏览器）。
 *
 * - InteractionDuplex：session bridge 依赖的双工回路接口（core 真核桥实现；
 *   admin-server 只依赖此形状，不直接依赖 core 实现）；
 * - InteractionBridgeGateway：core 经 gateway 注入 admin-server（同 ConfigGateway
 *   模式）——每个新连接建立一条 core 回路（fork → o5-adapter/brain），只有真实链路；
 * - Session 查询类型：SessionsPage 真表（sessions/units/tool_call_log/bus_messages）
 *   的最小查询面。
 */
import type { InteractionClientMessage, InteractionServerMessage } from './interaction';
import type { ToolDefinition } from './o5-events';
import type { PromptTemplateVariable, SessionRuntimeContext } from './prompt-template';
import type { PromptLanguageInfo } from './prompt-language';

/** 会话收尾选项（用户显式结束时随 session.end 帧带来；直接断连 = 全缺省）。 */
export interface InteractionStopOptions {
  /**
   * 结束弹窗选了「让后台做完」：本连接仍在跑的委派不取消，会话关闭后继续执行并正常落库，
   * 不再回填已关闭的语音连接。缺省 / false：未完成的委派随会话取消。
   */
  keepBackground?: boolean;
}

/** 双工回路接口：每个浏览器连接一个实例，bridge 只依赖此接口（core 真核桥实现）。 */
export interface InteractionDuplex {
  /** 浏览器上行消息（已过 zod 校验；session.end 由回路自行按选项收尾）。 */
  handleClientMessage(message: InteractionClientMessage): void;
  /** 下行事件订阅（bridge 转发给浏览器）。 */
  onMessage(listener: (message: InteractionServerMessage) => void): void;
  /** 连接建立后调用：启动回路。 */
  start(): void;
  /** 连接关闭后调用：停表并释放资源（幂等：session.end 已收尾过再调无副作用）。 */
  stop(options?: InteractionStopOptions): void;
}

/** admin-server 面向交互桥的网关（由 @cpmo/core interaction-bridge 插件实现并注入）。 */
export interface InteractionBridgeGateway {
  /** 创建一个 core 双工回路（每个浏览器连接一条；连接配置在 session.start 时读取，下次会话生效）。 */
  createDuplex(): InteractionDuplex;
  /**
   * 会话列表（真表：sessions + units/tool_call_log 聚合，新→旧）。
   * archived：'exclude' = 只要未归档、'only' = 只要已归档、'all'（缺省，老调用方口径）= 都要。
   */
  listSessions(limit?: number, archived?: SessionArchivedFilter): SessionListItem[];
  /** 会话详情（units 时间线 / 工具调用 / 总线消息）；不存在返回 undefined。 */
  sessionDetail(sessionId: string): SessionDetailPayload | undefined;
  /**
   * 会话保留开关（PUT /sessions/:id/pin）：pinned=true 时 wire 台账环形清理与
   * recordings 容量清理都跳过该会话（且不占清理名额）。会话不存在返回 false。
   */
  setPinned(sessionId: string, pinned: boolean): boolean;
  /** 用户改标题（PUT /sessions/:id/title；title_source=user，之后自动起名不再覆盖）。不存在返回 false。 */
  setTitle(sessionId: string, title: string): boolean;
  /**
   * 归档开关（PUT /sessions/:id/archive）：只是从侧栏主列表收起（archived_at 置当前时间 / 清空），
   * 不动保留 / 清理口径、不动 updated_at。进行中的会话不能归档。
   */
  setArchived(sessionId: string, archived: boolean): SessionMutationResult;
  /** 移动到分组（PUT /sessions/:id/group）：groupId = DEFAULT_SESSION_GROUP_ID 即回默认分组；分组不存在 → 'group_not_found'。 */
  setSessionGroup(sessionId: string, groupId: string): SessionMutationResult;
  /**
   * 删除会话（DELETE /sessions/:id，不可恢复）：会话自身的全部记录（units / 转写 / 录音文件 / 交互台账 / 工具调用 /
   * 总线消息 / 指标 / 该会话的后台任务与事件 / 画布实例 / 内容块 / 切换记录，含它的 fork 副本）一并删除；
   * 跨会话资产（记忆、画布模板 / 收藏、规则、自动化、配置）保留。进行中的会话 → 'active'，名下还有未结束的后台任务 → 'running_tasks'。
   */
  deleteSession(sessionId: string): SessionMutationResult;
  /** 用户自建分组（不含虚拟的默认分组），按 sortOrder、createdAt 升序。 */
  listSessionGroups(): SessionGroupItem[];
  /** 新建分组（名称已 trim、1..SESSION_GROUP_NAME_MAX 字）；同名（忽略大小写）→ 'duplicate'。 */
  createSessionGroup(name: string): SessionGroupMutation;
  /** 重命名分组；不存在 → 'not_found'，与别的分组同名 → 'duplicate'。 */
  renameSessionGroup(groupId: string, name: string): SessionGroupMutation;
  /** 删除分组：组内会话（含已归档的）回默认分组，返回移回的会话数；不存在返回 undefined。 */
  deleteSessionGroup(groupId: string): { movedSessions: number } | undefined;
  /** 固定前台工具目录（含实际开关状态、description override 与参数 Schema）。 */
  listForegroundTools(): ForegroundToolInfo[];
  /** 用浏览器提供的运行时值预览下一会话最终 system prompt。 */
  previewForegroundPrompt(input: ForegroundPromptPreviewInput): ForegroundPromptPreview;
  /** 可选提示词语种（内置中文 / English + 配置 interaction.customPromptLanguages 里合法的；开始页「语种」选项）。 */
  listPromptLanguages(): PromptLanguageInfo[];
  /** 前台直调清单（日常会话 = 档位「full」的 frontendTools）；可选（旧构建没有，路由回 503）。 */
  getForegroundDirectTools?(): ForegroundDirectToolsView;
  /**
   * 整体替换前台直调清单（PUT /tools/foreground-direct {tools}）：写 interaction.profiles 里「full」档的 frontendTools
   * （没有该条就补一条 {name:'full', mode:'full'}，其它档位与字段原样保留）；新会话生效。
   * 校验：名字须在任务模型工具面里、且当前权限档位下不需要授权（直调不经授权卡）；不过关抛错（路由回 400）。
   * interaction.profiles 由配置文件提供时抛错。
   */
  setForegroundDirectTools?(tools: unknown): ForegroundDirectToolsView;
}

/**
 * 前台工具来源：builtin = 固定前台目录；dynamic = 热注册工具经三层开关 frontend 投影到前台；
 * direct = 档位 frontendTools 选配给前台直调的任务模型工具（内建 / MCP / 热注册，不经后台 LLM、不经授权卡）。
 */
export type ForegroundToolSource = 'builtin' | 'dynamic' | 'direct';

export interface ForegroundToolInfo {
  name: string;
  description: string;
  source: ForegroundToolSource;
  parameters: ToolDefinition['function']['parameters'];
  /** 最终是否会出现在新会话 system.tools（原生开关 + tools.frontend 层开关）。 */
  enabled: boolean;
  /** o5-adapter 对应的原生工具开关；动态工具没有该层。 */
  configuredEnabled: boolean;
  /** 对应 o5-adapter 配置键；动态工具无此字段。 */
  configKey?: string;
  /** source='direct'：它在任务模型工具面里的来源（builtin / dynamic / mcp）。 */
  brainSource?: 'builtin' | 'dynamic' | 'mcp';
  /** source='direct' 且来自 MCP：所属 server 名。 */
  mcpServer?: string;
  /** source='direct'：当前权限档位下该工具是否需要授权（为真 = 直调绕开了授权卡，能力页标警告）。 */
  needsAuthorization?: boolean;
}

/** 前台直调清单视图（GET / PUT /api/v1/tools/foreground-direct）。 */
export interface ForegroundDirectToolsView {
  /** 落在哪个档位（日常会话恒为 'full'）。 */
  profile: string;
  tools: string[];
  /** interaction.profiles 由配置文件提供（只读）时为 true。 */
  fileLocked: boolean;
}

export interface ForegroundPromptPreviewInput {
  timezone?: string;
  locale?: string;
  utcOffsetMinutes?: number;
  /** 'coding' = 按 coding 前台会话预览（coding 专用提示词 / 工具面）；缺省 = 原管理界面会话。 */
  surface?: 'coding' | 'cua';
}

export interface ForegroundPromptPreview {
  /** 按预览 locale 解析出的提示词语种（决定任务提示词 / 委派纪律取哪套、固定段用哪种语言）。 */
  promptLanguage: PromptLanguageInfo;
  systemSegments: string[];
  taskPromptTemplate: string;
  renderedTaskPrompt: string;
  runtimeContext: string;
  generatedToolHints: string;
  policySegments: string[];
  finalTaskPrompt: string;
  /** 会话切换带入的记忆段（历史记忆 + 最近原文 + 后台任务；首代或未切换过为空串）。 */
  carryover: string;
  enabledTools: string[];
  /** 实际下发的前台工具描述（已按语种本地化、已套 tools.descriptionOverrides；顺序同 enabledTools）。 */
  toolDescriptions: Array<{ name: string; description: string }>;
  runtime: SessionRuntimeContext;
  variables: Array<{
    name: PromptTemplateVariable;
    placeholder: string;
    description: string;
    value: string;
  }>;
}

// ─────────────────────────────────────────────────────────────
// 会话查询（/api/v1/sessions，字段与 SessionsPage 现有表格对齐）
// ─────────────────────────────────────────────────────────────

export interface SessionListItem {
  sessionId: string;
  /** duplex=双工（unit 时钟驱动）。 */
  inputMode: 'duplex' | 'push_to_talk';
  /** 最近一个 unit 的 lane（listen/speak/tool_call/think/muted）。 */
  modelState: string;
  toolCallCount: number;
  /** 首响延迟（ms，metrics first_response_ms 首个样本；无样本为 0）。 */
  firstReplyMs: number;
  startedAt: number;
  /** 结束时间（非 active 会话取 sessions.updated_at；活跃会话缺省）。 */
  endedAt?: number;
  /**
   * 非正常结束的原因（正常结束缺省）：interrupted=进程退出/崩溃时会话未收口，
   * 下次启动时补收口（endedAt 取该会话最后一次活动时间）。
   */
  endReason?: 'interrupted';
  /** 会话时长 ms（已结束：endedAt-startedAt；活跃：查询时刻快照）。 */
  durationMs: number;
  /** unit 数（units 表按会话计数——双工时钟节拍数）。 */
  unitCount: number;
  /** utterance 数（utterances 表按会话计数——语音分段条数）。 */
  utteranceCount: number;
  /** fork 树位置（root / fork-N）。 */
  forkPath: string;
  status: string;
  /** 保留标记（sessions.pinned）：true 时豁免 wire 台账与录音的环形清理。 */
  pinned: boolean;
  /** 会话标题（有内容即自动起：优先用户第一句，其次助手第一句；用户可改）。空=未起。 */
  title: string;
  /** 标题来源：auto-user / auto-assistant / user / ''（未起）。 */
  titleSource: string;
  /** 所属分组 id（sessions.group_id；NULL / 分组已不存在 → DEFAULT_SESSION_GROUP_ID）。 */
  groupId: string;
  /** 已归档（sessions.archived_at 非空）：侧栏主列表不显示，在「已归档」视图里。 */
  archived: boolean;
  /** 归档时间（ms；未归档缺省）。 */
  archivedAt?: number;
  /**
   * 本会话最近一个回合根 span 的 W3C trace id（trace_spans name='turn'，按 start_ms 最新一条）。
   * 还没有回合（刚开、或从没 attach 过连接）时缺省。
   */
  traceId?: string;
}

/** 虚拟的「默认分组」id：不落表、不可改名 / 删除；sessions.group_id 为 NULL 的会话都在这里。 */
export const DEFAULT_SESSION_GROUP_ID = 'default';
/** 分组名最长字数。 */
export const SESSION_GROUP_NAME_MAX = 40;

/** GET /sessions?archived= 的取值：exclude=只要未归档、only=只要已归档、all=都要（缺省）。 */
export type SessionArchivedFilter = 'exclude' | 'only' | 'all';

/** 用户自建的会话分组（session_groups 表）。 */
export interface SessionGroupItem {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/** 会话写操作的结果：ok / 会话不存在 / 会话进行中 / 后台任务未结束 / 目标分组不存在。 */
export type SessionMutationResult = 'ok' | 'not_found' | 'active' | 'running_tasks' | 'group_not_found';

/** 分组写操作的结果。 */
export type SessionGroupMutation =
  | { ok: true; group: SessionGroupItem }
  | { ok: false; reason: 'not_found' | 'duplicate' };

export interface SessionEventItem {
  id: string;
  ts: number;
  stage: string;
  payload: string;
}

export interface SessionToolCallItem {
  id: string;
  toolName: string;
  /**
   * 与前端 ToolCallBadge 词表对齐：detected / running / success / failed / aborted（被打断：模型放弃、会话结束收口）/
   * stopped（已停止：会话中途被停下）。
   */
  status: string;
  durationMs?: number;
  result?: string;
}

export interface SessionMessageItem {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'brain';
  modality: string;
  content: string;
}

export interface SessionDetailPayload {
  session: SessionListItem;
  events: SessionEventItem[];
  toolCalls: SessionToolCallItem[];
  messages: SessionMessageItem[];
}
