/**
 * admin-server 接口集中管理。
 */
import type { AgentRunCancelResult, AgentRunCountsByTask, AgentRunDetail, AgentRunList, AgentRunListQuery, BrainTaskMessage } from '@cpmo/protocol';
import type {
  AsrModelVerifyResult,
  AsrStatus,
  BrainToolInfo,
  BusMessageView,
  BusRegistrySnapshot,
  ConfigCheckResult,
  ConfigHistoryEntry,
  ConfigNamespaceDescriptor,
  ConfigUpdateResult,
  CronJobView,
  DelegationTrace,
  DynamicToolView,
  ForegroundPromptPreview,
  ForegroundToolInfo,
  ExecRunRecord,
  AgentCliStatus,
  HealthPrecheckResult,
  MemoryL2Detail,
  MemoryOverview,
  MemorySearchResult,
  McpServerStatusView,
  MetricAlert,
  MetricEvent,
  MetricsSummary,
  O5NativeRecipeResult,
  O5RecipeApplyRequest,
  O5RecipeApplyResult,
  O5RecipePullRequest,
  O5RecipePullResult,
  O5RecipeSourcesResult,
  Rule,
  SearchEmbeddingStatus,
  SpeakerLockStatus,
  TaskSummary,
  TodoItemView,
  ToolFlowRecord,
  ToolDescriptionEntry,
  ToolSwitchesEntry,
  TopologySnapshot,
  TurnTraceListPayload,
  TurnTraceStats,
} from '../types/api';
import { BUILTIN_PROMPT_LANGUAGES, type PromptLanguageInfo } from '../utils/promptLanguages';
import { ApiError, apiDelete, apiGet, apiPost, apiPut } from './http';

const HTTP_NOT_FOUND = 404;

export const fetchTasks = (): Promise<TaskSummary[]> => apiGet('/tasks');

/** 任务台账翻页（GET /tasks?sessionId=&parentTaskId=&before=&beforeId=&limit=；createdAt 新→旧，游标取上一页最后一条）。 */
export interface TaskPageQuery {
  sessionId?: string;
  parentTaskId?: string;
  before?: number;
  beforeId?: string;
  limit?: number;
}

/** 每页条数（后端上限 200）与翻页封顶（同一会话 / 同一父任务名下最多翻 10 页）。 */
const TASK_PAGE_LIMIT = 200;
const TASK_PAGES_MAX = 10;

/**
 * 任务台账一页（库为准）：GET /tasks 不带参数只给内存台账，已移出内存的老任务（终态淘汰 / 重启回灌之外）
 * 要靠这里按会话 / 父任务查；还在内存的任务服务端给实时视图。
 */
export const fetchTaskPage = (query: TaskPageQuery): Promise<TaskSummary[]> => {
  const params = new URLSearchParams();
  if (query.sessionId !== undefined) params.set('sessionId', query.sessionId);
  if (query.parentTaskId !== undefined) params.set('parentTaskId', query.parentTaskId);
  if (query.before !== undefined) params.set('before', String(query.before));
  if (query.beforeId !== undefined) params.set('beforeId', query.beforeId);
  params.set('limit', String(query.limit ?? TASK_PAGE_LIMIT));
  return apiGet(`/tasks?${params.toString()}`);
};

/** 某个会话 / 某个父任务名下的全部任务（翻到不满一页为止；服务端不认过滤参数时客户端再筛一遍）。 */
export async function fetchAllTaskPages(filter: Pick<TaskPageQuery, 'sessionId' | 'parentTaskId'>): Promise<TaskSummary[]> {
  const all: TaskSummary[] = [];
  let cursor: TaskSummary | undefined;
  for (let page = 0; page < TASK_PAGES_MAX; page++) {
    const rows = await fetchTaskPage({ ...filter, ...(cursor !== undefined ? { before: cursor.createdAt, beforeId: cursor.id } : {}), limit: TASK_PAGE_LIMIT });
    all.push(...rows);
    if (rows.length < TASK_PAGE_LIMIT) break;
    cursor = rows[rows.length - 1];
  }
  return all.filter(
    (task) =>
      (filter.sessionId === undefined || task.sessionId === filter.sessionId) &&
      (filter.parentTaskId === undefined || task.parentTaskId === filter.parentTaskId),
  );
}

/** 手动停止委派任务（中断后台 ReAct + 回填小脑；已结束/不存在回 404）。 */
export const stopDelegation = (id: string): Promise<{ delegationId: string; stopped: boolean }> =>
  apiPost(`/delegations/${encodeURIComponent(id)}/stop`);

/** 某父任务派出的子任务（run_subtask）列表（GET /tasks/:id/subtasks；任务详情页子任务实时态面板用）。 */
export const fetchSubtasks = (parentTaskId: string): Promise<TaskSummary[]> =>
  apiGet(`/tasks/${encodeURIComponent(parentTaskId)}/subtasks`);

/** 停止单个子任务（只停这一个，父任务与其他子任务继续；childId 须确属 parentTaskId，否则/已结束回 404）。 */
export const stopSubtask = (parentTaskId: string, childId: string): Promise<{ parentTaskId: string; delegationId: string; stopped: boolean }> =>
  apiPost(`/tasks/${encodeURIComponent(parentTaskId)}/subtasks/${encodeURIComponent(childId)}/stop`);

// ─── 委派 v2：中间消息观察通道 + mailbox 追加指令 ─────────────
/** GET /delegations/:id/messages?after= 的增量页（next=最后一条 seq，无新消息回传 after 原值）。 */
export interface DelegationMessagesPage {
  delegationId: string;
  after: number;
  next: number;
  messages: BrainTaskMessage[];
}
/** 中间消息增量拉取（seq > after，服务端环形保留最近 128 条；任务不在大脑真表回 404）。 */
export const fetchDelegationMessages = (id: string, after = 0): Promise<DelegationMessagesPage> =>
  apiGet(`/delegations/${encodeURIComponent(id)}/messages${after > 0 ? `?after=${after}` : ''}`);
/** mailbox 追加指令（下一轮后台推理前以「【追加指令】…」注入；已终态/不存在回 404）。 */
export const sendDelegationMessage = (id: string, message: string): Promise<{ delegationId: string; sent: boolean }> =>
  apiPost(`/delegations/${encodeURIComponent(id)}/send`, { message });
export const fetchMemory = (): Promise<MemoryOverview> => apiGet('/memory');
/** 单条 L2 全文（成果页详情 / 任务页产出）。 */
export const fetchMemoryL2 = (id: string): Promise<MemoryL2Detail> => apiGet(`/memory/l2/${encodeURIComponent(id)}`);
/** 服务端混合检索（FTS5 BM25 + 向量 KNN + RRF；search 停用时 hits 空 + notice）。 */
export const searchMemory = (query: string, topK?: number, kind?: string): Promise<MemorySearchResult> => {
  const params = new URLSearchParams({ q: query });
  if (topK !== undefined) params.set('topK', String(topK));
  if (kind !== undefined && kind !== '') params.set('kind', kind);
  return apiGet(`/memory/search?${params.toString()}`);
};
/** 新会话实际使用的固定前台工具目录（含最终开关状态与 description override）。 */
export const fetchForegroundTools = (): Promise<ForegroundToolInfo[]> => apiGet('/tools/foreground');
/** 任务模型工具面元数据（内建/热注册/MCP 全量；可用性按次现取，密钥/依赖热生效）。 */
export const fetchBrainTools = (): Promise<BrainToolInfo[]> => apiGet('/tools/brain');

// ─── toolflow 组合工具流（GET 列表；写走 POST/PUT/DELETE /toolflows） ─
export const fetchToolflows = (): Promise<ToolFlowRecord[]> => apiGet('/toolflows');

// ─── 规则闸（读 + 写；全部走 core 规则网关，未接通时接口 503） ─
export const fetchRules = (): Promise<Rule[]> => apiGet('/rules');
export const createRule = (input: unknown): Promise<Rule> => apiPost('/rules', input);
export const updateRule = (id: string, input: unknown): Promise<Rule> =>
  apiPut(`/rules/${encodeURIComponent(id)}`, input);
export const deleteRule = (id: string): Promise<{ id: string; deleted: boolean }> =>
  apiDelete(`/rules/${encodeURIComponent(id)}`);
export const enableRule = (id: string): Promise<{ id: string; enabled: boolean }> =>
  apiPost(`/rules/${encodeURIComponent(id)}/enable`);

// ─── 工具三层开关 + 动态工具审核 ─────────────────────────────
export const fetchToolSwitches = (name: string): Promise<ToolSwitchesEntry> =>
  apiGet(`/tools/${encodeURIComponent(name)}/switches`);
export const updateToolSwitches = (
  name: string,
  switches: { frontend: boolean; background: boolean; skill: boolean },
): Promise<ToolSwitchesEntry> => apiPut(`/tools/${encodeURIComponent(name)}/switches`, switches);
export const fetchToolDescription = (name: string): Promise<ToolDescriptionEntry> =>
  apiGet(`/tools/${encodeURIComponent(name)}/description`);
export const updateToolDescription = (name: string, description: string): Promise<ToolDescriptionEntry> =>
  apiPut(`/tools/${encodeURIComponent(name)}/description`, { description });
export const fetchDynamicTools = (): Promise<DynamicToolView[]> => apiGet('/tools/dynamic');
export const approveDynamicTool = (name: string): Promise<{ name: string; outcome: string }> =>
  apiPost(`/tools/dynamic/${encodeURIComponent(name)}/approve`);
export const rejectDynamicTool = (name: string): Promise<{ name: string; outcome: string }> =>
  apiPost(`/tools/dynamic/${encodeURIComponent(name)}/reject`);

// ─── cron 定时中心 ───────────────────────────────────────────
export const fetchCronJobs = (): Promise<CronJobView[]> => apiGet('/cron');
export const createCronJob = (input: unknown): Promise<CronJobView> => apiPost('/cron', input);
export const deleteCronJob = (id: string): Promise<{ id: string; deleted: boolean }> =>
  apiDelete(`/cron/${encodeURIComponent(id)}`);
export const pauseCronJob = (id: string): Promise<{ id: string; enabled: boolean }> =>
  apiPost(`/cron/${encodeURIComponent(id)}/pause`);
export const resumeCronJob = (id: string): Promise<{ id: string; enabled: boolean }> =>
  apiPost(`/cron/${encodeURIComponent(id)}/resume`);

// ─── todo 中心 ───────────────────────────────────────────────
export const fetchTodos = (status?: string): Promise<TodoItemView[]> =>
  apiGet(`/todos${status !== undefined && status !== '' ? `?status=${encodeURIComponent(status)}` : ''}`);
export const createTodo = (input: { title: string; detail?: string }): Promise<TodoItemView> =>
  apiPost('/todos', input);
export const updateTodo = (
  id: string,
  input: { title?: string; detail?: string; status?: string },
): Promise<TodoItemView> => apiPut(`/todos/${encodeURIComponent(id)}`, input);
export const deleteTodo = (id: string): Promise<{ id: string; deleted: boolean }> =>
  apiDelete(`/todos/${encodeURIComponent(id)}`);

// ─── 链路拓扑（GET 快照；增量走 /ws 'topology.update'） ─────
export const fetchTopology = (): Promise<TopologySnapshot> => apiGet('/topology');

// ─── MCP 服务（状态读 + 手动刷新；启停走配置 API PUT /config/mcp） ─
export const fetchMcpServers = (): Promise<McpServerStatusView[]> => apiGet('/mcp/servers');
export const refreshMcpServer = (name: string): Promise<McpServerStatusView> =>
  apiPost(`/mcp/servers/${encodeURIComponent(name)}/refresh`);

// ─── 消息总线注册中心（谁发布/谁订阅；AgentBus 内存自省） ───
export const fetchBusRegistry = (): Promise<BusRegistrySnapshot> => apiGet('/bus/registry');
/** 总线台账（bus_messages 表全量落库；新→旧）。 */
export const fetchBusMessages = (query: { sessionId?: string; topic?: string; limit?: number } = {}): Promise<BusMessageView[]> => {
  const params = new URLSearchParams();
  if (query.sessionId !== undefined && query.sessionId !== '') params.set('sessionId', query.sessionId);
  if (query.topic !== undefined && query.topic !== '') params.set('topic', query.topic);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const qs = params.toString();
  return apiGet(`/bus/messages${qs !== '' ? `?${qs}` : ''}`);
};

/** 能力就绪体检（接口 404/失败时由页面优雅降级为"体检接口未接入"）。 */
export const fetchHealthPrecheck = (): Promise<HealthPrecheckResult> => apiGet('/health/precheck');

// ─── 语音转写：本机模型状态 / 下载 / 删除（开关与模型选择走 PUT /config/asr） ─────────────
export const fetchAsrStatus = (): Promise<AsrStatus> => apiGet('/asr/status');
/** 开始或续传下载；force=true 重新下载（先删掉已有文件）。 */
export const downloadAsrModel = (id: string, force = false): Promise<AsrStatus> =>
  apiPost(`/asr/models/${encodeURIComponent(id)}/download`, force ? { force: true } : {});
export const deleteAsrModel = (id: string): Promise<AsrStatus> => apiDelete(`/asr/models/${encodeURIComponent(id)}`);
/** 校验盘上模型文件（体积 + SHA256，不下载不删除）。 */
export const verifyAsrModel = (id: string): Promise<AsrModelVerifyResult> => apiPost(`/asr/models/${encodeURIComponent(id)}/verify`, {});

// ─── 本机 Embedding：模型状态 / 下载 / 删除（方式与选中模型走 PUT /config/search）──────────
export const fetchEmbeddingStatus = (): Promise<SearchEmbeddingStatus> => apiGet('/search/embedding/status');
/** 开始（或续传）下载本机 Embedding 模型；force=true 先删再下。 */
export const downloadEmbeddingModel = (id: string, force = false): Promise<SearchEmbeddingStatus> =>
  apiPost(`/search/embedding/models/${encodeURIComponent(id)}/download`, force ? { force: true } : {});
export const deleteEmbeddingModel = (id: string): Promise<SearchEmbeddingStatus> => apiDelete(`/search/embedding/models/${encodeURIComponent(id)}`);

// ─── 声纹锁：状态 / 默认模型下载 / 删除（模式等开关走 PUT /config/speakerLock）──────────
export const fetchSpeakerLockStatus = (): Promise<SpeakerLockStatus> => apiGet('/speaker-lock/status');
/** 开始（或续传）下载声纹模型；force=true 先删再下。自定义模型目录时服务端回 400。 */
export const downloadSpeakerLockModel = (force = false): Promise<SpeakerLockStatus> => apiPost('/speaker-lock/model/download', force ? { force: true } : {});
export const deleteSpeakerLockModel = (): Promise<SpeakerLockStatus> => apiDelete('/speaker-lock/model');
/** 录入账号级声纹：pcm16 为 s16le 16kHz mono 的 base64，durationSec 有效时长（秒）。 */
export const enrollSpeakerLockVoiceprint = (pcm16: string, durationSec: number): Promise<SpeakerLockStatus> =>
  apiPost('/speaker-lock/voiceprint', { pcm16, durationSec });
/** 清除账号级声纹。 */
export const clearSpeakerLockVoiceprint = (): Promise<SpeakerLockStatus> => apiDelete('/speaker-lock/voiceprint');
/** 子智能体档位与本机检测（GET /agents；启停走 updateConfigNamespace('agent-runner') 的 profiles 覆盖）。 */
export const fetchAgentProfiles = (): Promise<{ profiles: AgentCliStatus[] }> => apiGet('/agents');
/** 开始预热该档位的钉版本 ACP 适配器（立即返回带 adapter.warmup 的状态，进度经 GET /agents 轮询）。 */
export const warmupAgentAdapter = (name: string): Promise<{ profile: AgentCliStatus }> => apiPost(`/agents/${encodeURIComponent(name)}/warmup`);
/** 子智能体运行列表（排队中 / 运行中 + 最近结束；taskId 过滤已含子任务的运行；limit 只管「最近结束」条数，上限 50）。 */
export const fetchAgentRuns = (query: AgentRunListQuery = {}): Promise<AgentRunList> => {
  const params = new URLSearchParams();
  for (const key of ['profile', 'taskId', 'sessionId'] as const) if (query[key] !== undefined) params.set(key, query[key]!);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const search = params.toString();
  return apiGet(`/agent-runner/runs${search === '' ? '' : `?${search}`}`);
};
/** 单次子智能体运行详情（进度时间线、待回答 / 待批准、结果正文、日志路径、谁停的）。 */
export const fetchAgentRun = (runId: string): Promise<{ run: AgentRunDetail }> => apiGet(`/agent-runner/runs/${encodeURIComponent(runId)}`);
/** 只停这一个子智能体（所属后台任务继续）；404 = 没有这个 run_id，409 = 已结束 / 在另一个实例里跑（ApiError.status 区分）。 */
export const cancelAgentRun = (runId: string, reason?: string): Promise<AgentRunCancelResult> =>
  apiPost(`/agent-runner/runs/${encodeURIComponent(runId)}/cancel`, reason !== undefined && reason !== '' ? { reason } : {});
/** 按所属任务聚合的运行计数（任务列表徽标「子智能体 n 在跑 / N」）。 */
export const fetchAgentRunCounts = (): Promise<AgentRunCountsByTask> => apiGet('/agent-runner/runs/by-task');

// ─── 执行器（§9.5） ──────────────────────────────────────────
export const fetchExecutorRuns = (limit?: number): Promise<ExecRunRecord[]> =>
  apiGet(`/executor/runs${limit !== undefined ? `?limit=${limit}` : ''}`);
export const killExecutorRun = (runId: string): Promise<{ runId: string; killed: boolean }> =>
  apiPost(`/executor/kill/${encodeURIComponent(runId)}`);

// ─── 配置中心 ────────────────────────────────────────────────
export const fetchConfigRegistry = (): Promise<ConfigNamespaceDescriptor[]> => apiGet('/config/registry');
export const fetchConfigNamespace = (namespace: string): Promise<ConfigNamespaceDescriptor> =>
  apiGet(`/config/${namespace}`);
export const updateConfigNamespace = (
  namespace: string,
  values: Record<string, unknown>,
): Promise<ConfigUpdateResult> => apiPut(`/config/${namespace}`, { values });
export const fetchConfigHistory = (namespace: string): Promise<ConfigHistoryEntry[]> =>
  apiGet(`/config/${namespace}/history`);
/** 连通性真检测（values = 未保存草稿，含表单刚输入的密钥明文）。 */
export const checkConfigNamespace = (
  namespace: string,
  values?: Record<string, unknown>,
): Promise<ConfigCheckResult> => apiPost(`/config/${namespace}/check`, { values });
/** MiniCPM-o 5.5 部署原生配方拉取（旧接口：只读探测部署自报面）。 */
export const fetchO5NativeRecipe = (): Promise<O5NativeRecipeResult> => apiPost('/o5/native-recipe');
/** 「拉取原生配方」来源列表（o5-adapter.recipeSources 里启用的项 + 是否就绪）。 */
export const fetchO5RecipeSources = (): Promise<O5RecipeSourcesResult> => apiGet('/o5/recipe-sources');
/** 从来源拉配方目录 + 逐字段预览（只读；失败落 ok=false + failure）。 */
export const pullO5Recipes = (request: O5RecipePullRequest): Promise<O5RecipePullResult> => apiPost('/o5/recipes/pull', request);
/** 重拉、比对指纹后按组写入（失败同样 ok=false + failure）。 */
export const applyO5Recipe = (request: O5RecipeApplyRequest): Promise<O5RecipeApplyResult> => apiPost('/o5/recipes/apply', request);
/** 前台提示词预览；locale = 按哪个语种解析（设置 › 系统提示词里选中的语种 tag；缺省按浏览器语言，与旧行为一致）。 */
export const fetchForegroundPromptPreview = (locale?: string): Promise<ForegroundPromptPreview> => {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  const params = new URLSearchParams({
    timezone: resolved.timeZone || 'UTC',
    locale: locale !== undefined && locale !== '' ? locale : navigator.language || 'zh-CN',
    utcOffsetMinutes: String(-new Date().getTimezoneOffset()),
  });
  return apiGet(`/interaction/prompt-preview?${params.toString()}`);
};
/**
 * 可选提示词语种（内置在前 + interaction.customPromptLanguages）。老服务端没有该接口（404）时回落内置两种，界面照常可用；
 * 其它错误照常抛出（调用方显示时同样回落内置两种）。
 */
export const fetchPromptLanguages = async (): Promise<PromptLanguageInfo[]> => {
  try {
    return await apiGet<PromptLanguageInfo[]>('/interaction/prompt-languages');
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === HTTP_NOT_FOUND) return [...BUILTIN_PROMPT_LANGUAGES];
    throw failure;
  }
};

// ─── 监控（§12.5） ──────────────────────────────────────────
export const fetchMetricsSummary = (): Promise<MetricsSummary> => apiGet('/metrics/summary');
export const fetchMetricsAlerts = (): Promise<MetricAlert[]> => apiGet('/metrics/alerts');
export const fetchDelegationTraces = (limit?: number): Promise<DelegationTrace[]> =>
  apiGet(`/metrics/delegations${limit !== undefined ? `?limit=${limit}` : ''}`);
export const fetchMetricsTimeline = (sessionId: string): Promise<MetricEvent[]> =>
  apiGet(`/metrics/timeline/${encodeURIComponent(sessionId)}`);
export const fetchMetricsEvents = (kind?: string, limit?: number): Promise<MetricEvent[]> => {
  const params = new URLSearchParams();
  if (kind !== undefined) params.set('kind', kind);
  if (limit !== undefined) params.set('limit', String(limit));
  const query = params.toString();
  return apiGet(`/metrics/events${query !== '' ? `?${query}` : ''}`);
};

// ─── 端到端回合 trace（监控页「端到端回合」区块） ─────────────
/** 最近 N 个回合（进行中在前）+ OTel 导出信息（「在 Grafana 打开」外链渲染用）。 */
export const fetchTurnTraces = (limit?: number): Promise<TurnTraceListPayload> =>
  apiGet(`/traces${limit !== undefined ? `?limit=${limit}` : ''}`);
/** closure 五态计数与对话成功率（completed/(completed+interrupted+flushed+rejected)）。 */
export const fetchTurnTraceStats = (windowMs?: number): Promise<TurnTraceStats> =>
  apiGet(`/traces/stats${windowMs !== undefined ? `?windowMs=${windowMs}` : ''}`);
