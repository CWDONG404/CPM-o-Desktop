/**
 * 前后端对齐的 API 类型（与 @cpmo/admin-server models 对应）。
 *
 * 配置中心类型直接复用 @cpmo/protocol（type-only import，零运行时依赖）。
 */
import type {
  AgentCliStatus,
  DelegationTaskStatusView,
  DelegationTaskView,
  MemoryIndexHealthView,
  MemoryL1EntryView,
  MemoryL2DetailView,
  MemoryL2EntryView,
  MemoryOverviewView,
} from '@cpmo/protocol';

export type {
  AgentAdapterFailureReason,
  AgentAdapterStatus,
  AgentAdapterWarmup,
  AgentCliMode,
  AgentCliQuestionChannel,
  AgentCliStatus,
  BrainToolAvailability,
  BrainToolAvailabilityStatus,
  BrainToolConfigRef,
  BrainToolInfo,
  BrainToolSource,
  BusMessageView,
  BusPublisherInfo,
  BusRegistrySnapshot,
  BusSubscriberInfo,
  BusTopicRegistryEntry,
  ConfigCheckResult,
  ConfigFieldDescriptor,
  ConfigFieldKind,
  ConfigFieldTier,
  ConfigFieldUiHint,
  ConfigHistoryEntry,
  ConfigNamespaceDescriptor,
  ConfigPriority,
  ConfigSourceInfo,
  ConfigUpdateResult,
  ConfigValueSource,
  CronJobView,
  DelegationSegment,
  DelegationTrace,
  DynamicToolStatusView,
  DynamicToolView,
  ExecRunRecord,
  McpServerState,
  McpServerStatusView,
  McpToolView,
  MemorySearchHitView,
  MemorySearchResult,
  MetricAlert,
  MetricEvent,
  MetricStats,
  MetricsSummary,
  O5FcBoardDefaults,
  O5NativeRecipe,
  O5NativeRecipeResult,
  O5RecipeApplyRequest,
  O5RecipeApplyResult,
  O5RecipeDeploymentInfo,
  O5RecipeFailure,
  O5RecipeFailureCode,
  O5RecipeFieldPreview,
  O5RecipeFieldStatus,
  O5RecipeGroup,
  O5RecipePreview,
  O5RecipePullRequest,
  O5RecipePullResult,
  O5RecipeRejectCode,
  O5RecipeSourceType,
  O5RecipeSourceView,
  O5RecipeSourcesResult,
  Rule,
  RuleWriteInput,
  SecretFieldValue,
  TodoItemView,
  TodoStatusView,
  ToolFlowRecord,
  ToolDescriptionEntry,
  ToolSwitches,
  ToolSwitchesEntry,
  TopologyEdge,
  TopologyNode,
  TopologyNodeStatus,
  TopologySnapshot,
  TurnClosure,
  TurnSpan,
  TurnTrace,
  TurnTraceListPayload,
  TurnTraceOtelInfo,
  TurnTraceStats,
} from '@cpmo/protocol';

export type {
  ForegroundPromptPreview,
  ForegroundToolInfo,
} from '@cpmo/protocol';

/** 语音转写（本机自启模型 / 引擎状态，GET /asr/status）。 */
export type { AsrEngineStatus, AsrLocalModelChoice, AsrLocalModelId, AsrLocalModelInfo, AsrModelDownloadState, AsrModelVerifyFile, AsrModelVerifyFileState, AsrModelVerifyResult, AsrProvider, AsrStatus } from '@cpmo/protocol';

/** 本机 Embedding（模型下载 / 引擎状态，GET /search/embedding/status）。 */
export type { EmbeddingEngineStatus, EmbeddingLocalModelId, EmbeddingLocalModelInfo, EmbeddingModelDownloadState, SearchEmbeddingProvider, SearchEmbeddingStatus } from '@cpmo/protocol';

/** 声纹锁（模式 / 是否生效 / 默认模型下载与状态，GET /speaker-lock/status）。 */
export type { SpeakerLockEngineStatus, SpeakerLockMode, SpeakerLockModelDownloadState, SpeakerLockModelInfo, SpeakerLockModelState, SpeakerLockStatus, SpeakerLockVoiceprintInfo } from '@cpmo/protocol';

export interface ApiResponse<T> {
  code: number;
  msg: string;
  data: T;
}

/** 委派任务行 = @cpmo/protocol DelegationTaskView（brain 网关 list() 形状）。 */
export type TaskStatus = DelegationTaskStatusView;
export type TaskSummary = DelegationTaskView;

/** 记忆视图 = @cpmo/protocol Memory*View（/memory、/memory/l2/:id、/memory/search）。 */
export type MemoryL1Entry = MemoryL1EntryView;
export type MemoryL2Entry = MemoryL2EntryView;
export type MemoryL2Detail = MemoryL2DetailView;
export type MemoryIndexHealth = MemoryIndexHealthView;
export type MemoryOverview = MemoryOverviewView;

/** 工具风险档位（工具页徽标）。 */
export type ToolRisk = 'low' | 'medium' | 'high';

/** toolflow 节点视图（zod 契约在 @cpmo/core toolflow 插件；此处为渲染所需最小形状）。 */
export interface ToolFlowNodeView {
  id: string;
  kind: 'tool' | 'condition' | 'parallel';
  next: string[];
  /** kind='tool' 时的工具名。 */
  tool?: string;
  /** kind='condition' 时的取值路径与比较符。 */
  path?: string;
  op?: string;
}

/** 能力就绪体检（GET /api/v1/health/precheck，接口由 core 侧提供；404 表示未接入）。 */
export type HealthPrecheckStatus = 'ok' | 'warn' | 'fail';

/** 体检项的一键处置入口（设置页深链：/settings?ns=…&field=… / ?g=… / ?page=…）。 */
export interface HealthPrecheckAction {
  label: string;
  href: string;
}

export interface HealthPrecheckItem {
  key: string;
  label: string;
  status: HealthPrecheckStatus;
  detail: string;
  /** 处置入口（ok 项也可能带，直达对应配置面）；旧服务端没有此字段。 */
  action?: HealthPrecheckAction;
  /** 该能力是「配置关闭」而非「缺失」（ASR 未启用、唤醒词/人脸检测关闭）：界面按「未开启」呈现。 */
  off?: boolean;
  /** executor 项：各子智能体 CLI 的检测明细（旧服务端没有此字段）。 */
  agents?: AgentCliStatus[];
  /** prompt-freshness 项：可能过期的提示词字段与原因（旧服务端没有此字段 / 没有过期的不带）。 */
  prompts?: StalePromptFinding[];
}

/** 旧版默认里已改掉的规则编号（与 @cpmo/protocol prompt-freshness.ts 的 LegacyPromptRuleId 一致；legacy-default = 整段就是旧版默认原文）。 */
export type LegacyPromptRuleId = 'delegate-all-facts' | 'cron-for-time' | 'legacy-default';

/** 一段提示词可能过期的原因（与 @cpmo/protocol prompt-freshness.ts 的 StalePromptReason 一致）。 */
export type StalePromptReason =
  | { kind: 'runtime-context' }
  | { kind: 'retired-tool'; tools: string[] }
  | { kind: 'legacy-rule'; rules: LegacyPromptRuleId[] };

export interface StalePromptFinding {
  namespace: string;
  key: string;
  /** 服务端按语言给的字段名（界面优先用自己的文案包）。 */
  label: string;
  reasons: StalePromptReason[];
  /** 值由配置文件提供（设置页只读）。 */
  fromFile?: boolean;
}

export interface HealthPrecheckResult {
  items: HealthPrecheckItem[];
}

