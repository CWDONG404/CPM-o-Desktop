/**
 * /api/v1 路由（统一在此定义；全部返回 ApiResponse{code,msg,data} 壳）。
 *
 * 配置 API（architecture.md §10.5）：
 * - GET  /config/registry            全部 namespace（schema-as-JSON + uiHints + 当前值 + 来源 source/sourceFile + 锁定字段；secret 字段经网关脱敏为 {set, masked}，绝不回传原文）
 * - GET  /config/source              配置文件层信息（priority=file-first / 根文件 / 实际载入文件 / include 错误 / 被丢弃键）
 * - GET  /config/export              当前生效配置的脱敏导出（附件名见 @cpmo/protocol 的 CONFIG_EXPORT_FILENAME；只含改过——配置文件提供 / 设置页写过——且与默认值不同的键，密钥恒抹为 ""）
 * - GET  /config/:namespace          单 namespace 描述（secret 字段同上脱敏）
 * - PUT  /config/:namespace          zod 校验后写入 ConfigService，返回新版本（secret 字段可写原文；空字符串 = 清除，取值回退环境变量）；
 *                                    配置文件提供的键拒写（400，中文 msg 指明文件路径——配置文件 > 设置页 > 默认）
 * - GET  /config/:namespace/history  变更历史（secret 字段值脱敏）
 */
import { Router } from 'express';
import {
  API_CODE,
  AdminValidationError,
  CONFIG_EXPORT_FILENAME,
  ConfigNamespaceNotFoundError,
  ConfigValidationError,
  fail,
  ok,
  type AsrGateway,
  type SearchEmbeddingGateway,
  type SpeakerLockGateway,
  type ConfigGateway,
  type BrainGateway,
  type BusRegistryGateway,
  type CronGateway,
  type AgentRunnerGateway,
  type ExecutorGateway,
  type InteractionBridgeGateway,
  type InteractionLiveState,
  type McpGateway,
  type MemoryGateway,
  type MetricsGateway,
  type O5RecipeGateway,
  type FaceRegisterRequest,
  type PerceptionGateway,
  type CuaGateway,
  type CuaPermission,
  CUA_PERMISSIONS,
  type RecordingGateway,
  type RuleGateway,
  type SessionExportGateway,
  type SessionPushGateway,
  isSessionPushError,
  type SessionReplayGateway,
  type SessionRotationGateway,
  type TodoGateway,
  type ToolAdminGateway,
  type ToolReviewOutcome,
  type ToolflowGateway,
  type TopologyGateway,
  type TurnTraceGateway,
  type WireDirection,
  type WireEventFilter,
  type WireLedgerGateway,
  userPromptResponseSchema,
  type UserPromptGateway,
  type CanvasGateway,
  type ContentBlockGateway,
  type VoiceLibraryGateway,
  type PhotoAlbumGateway,
  type ReadingCompanionGateway,
} from '@cpmo/protocol';
import {
  EXECUTOR_QUERY_MAX_LIMIT,
  HTTP_BAD_GATEWAY,
  HTTP_BAD_REQUEST,
  HTTP_CONFLICT,
  HTTP_NOT_FOUND,
  HTTP_SERVICE_UNAVAILABLE,
  MEMORY_SEARCH_MAX_TOP_K,
  METRICS_QUERY_MAX_LIMIT,
  METRICS_QUERY_MAX_WINDOW_MS,
  MSG_BRAIN_NOT_WIRED,
  MSG_MCP_NOT_WIRED,
  MSG_BUS_NOT_WIRED,
  MSG_CONFIG_NOT_WIRED,
  MSG_CRON_NOT_WIRED,
  MSG_EXECUTOR_NOT_WIRED,
  MSG_INTERACTION_NOT_WIRED,
  MSG_MEMORY_NOT_WIRED,
  MSG_METRICS_NOT_WIRED,
  MSG_PERCEPTION_NOT_WIRED,
  MSG_RECORDING_NOT_WIRED,
  MSG_RULES_NOT_WIRED,
  MSG_SESSION_EXPORT_NOT_WIRED,
  MSG_SESSION_PUSH_NOT_WIRED,
  MSG_TODO_NOT_WIRED,
  MSG_CANVAS_NOT_WIRED,
  MSG_CONTENT_BLOCKS_NOT_WIRED,
  MSG_DASHBOARD_NOT_WIRED,
  MSG_TOOLFLOW_NOT_WIRED,
  MSG_TOOL_ADMIN_NOT_WIRED,
  MSG_TOPOLOGY_NOT_WIRED,
  MSG_TRACES_NOT_WIRED,
  MSG_WIRE_NOT_WIRED,
  SESSIONS_QUERY_MAX_LIMIT,
  TASKS_PAGE_MAX_LIMIT,
  TRACES_QUERY_MAX_LIMIT,
  WIRE_EVENTS_DEFAULT_LIMIT,
  WIRE_EVENTS_MAX_LIMIT,
  WIRE_SESSIONS_MAX_LIMIT,
} from './constants';
import { registerO5RecipeRoutes } from './routes-o5-recipe';
import { registerBrainApiRoutes } from './routes-brain-api';
import { registerSessionReplayRoutes } from './routes-replay';
import { adminApiDocsMarkdown, renderAdminDocsHtml } from './api-docs';
import type { ConfigUpdateRequest, DashboardSummary } from './models';
import { registerHealthRoutes, type HealthRouteOptions } from './routes-health';
import { registerAgentRoutes } from './routes-agents';
import { registerCodingRoutes, type CodingGateway } from './routes-coding';
import { registerAsrRoutes } from './routes-asr';
import { registerSearchEmbeddingRoutes } from './routes-search-embedding';
import { registerSpeakerLockRoutes } from './routes-speaker-lock';
import { registerVoiceRoutes } from './routes-voices';
import { registerPhotoRoutes } from './routes-photos';
import { registerReadingCompanionRoutes, type ReadingCompanionExportOptions } from './routes-reading-companion';
import { registerSessionRotationRoutes } from './routes-session-rotation';
import { registerSessionAdminRoutes } from './routes-session-admin';
import { registerSystemAudioRoutes, type SystemAudioDevicesService } from './system-audio';
import { buildStoredZip, type ZipEntry } from './zip';
import { sendRecordingBytes } from './recording-response';

export interface ApiRouterOptions {
  /** 配置中心网关（由 core 注入；缺省时配置路由返回 503）。 */
  config?: ConfigGateway;
  /** 监控网关（由 core 注入；缺省时监控路由返回 503）。 */
  metrics?: MetricsGateway;
  /** 端到端回合 trace 网关（由 core 注入；缺省时 /traces 路由返回 503）。 */
  traces?: TurnTraceGateway;
  /** 执行器网关（由 core 注入；缺省时执行器路由返回 503）。 */
  executor?: ExecutorGateway;
  /** 子智能体网关（各 CLI 检测；由 core 注入；缺省时 /agents 返回 503、体检按配置粗查）。 */
  agents?: AgentRunnerGateway;
  /** Coding 前台（O5 → 本地 coding agent：工作区 / agent 会话；插件未装载时 /coding/* 回 503）。 */
  coding?: CodingGateway;
  /** wire 台账网关（由 core 注入；缺省时 /wire 路由返回 503）。 */
  wire?: WireLedgerGateway;
  /** 交互桥网关（由 core 注入；缺省时 /sessions 路由返回 503）。 */
  interaction?: InteractionBridgeGateway;
  /** 录音网关（由 core 注入；缺省时 /sessions/:id/utterances 与 /recordings 路由返回 503）。 */
  recording?: RecordingGateway;
  /** 会话导出网关（由 core 注入；缺省时 /sessions/:id/export 返回 503）。 */
  sessionExport?: SessionExportGateway;
  /**
   * 会话推送目标（把一场会话推到外部对话库 / 语料库；由实现该目标的 core 插件经
   * `ctx.sessionPush` 提供，见 @cpmo/core services/session-push.ts）。
   * **缺席 = 本发行没装任何推送目标**，属正常形态：/sessions/:id/push 返回 503 并指路，
   * 界面据 app-info 隐藏入口（不要渲染一个点了必失败的按钮）。
   */
  sessionPush?: SessionPushGateway;
  /** 会话回放网关（由 core 注入；缺省时 /sessions/:id/transcript 与 /task-events 返回 503）。 */
  replay?: SessionReplayGateway;
  /** 会话切换与记忆延续网关（由 core 注入；缺省时 /sessions/:id/rotation* 返回 503）。 */
  sessionRotation?: SessionRotationGateway;
  /** 感知网关（由 core 注入；缺省时 /perception 路由返回 503）。 */
  perception?: PerceptionGateway;
  /** 桌宠「只操作电脑」网关（由 core 注入；缺省时 GET /cua/status 返回 503、/ws/cua 回 error 帧）。 */
  cua?: CuaGateway;
  /** 会话外感知通道（/ws/perception）此刻有没有一路在喂（index.ts 接 perception-feed armedCount；缺省时 /perception/status 不带 wakeFeed）。 */
  perceptionFeedArmed?: () => boolean;
  /** 语音转写网关（本机模型下载 / 状态；由 core 注入；缺省时 /asr 路由返回 503，体检按配置粗查）。 */
  asr?: AsrGateway;
  /** 本机 Embedding 网关（模型下载 / 状态；缺省时 /search/embedding 路由返回 503）。 */
  searchEmbedding?: SearchEmbeddingGateway;
  /** 声纹锁网关（状态 / 默认模型下载与删除；缺省时 /speaker-lock 路由返回 503、体检不出声纹锁项）。 */
  speakerLock?: SpeakerLockGateway;
  /** 音色库网关（GET/POST/PATCH/DELETE /voices；缺省时 /voices 路由返回 503，体检不查选用的音色文件）。 */
  voices?: VoiceLibraryGateway;
  /** 照片网关（GET /photos 列表 / 图片、DELETE；缺省时 /photos 路由返回 503）。 */
  photos?: PhotoAlbumGateway;
  /** 浏览器伴读网关（GET /reading-companion/status、POST /reading-companion/extension/export；缺省时回 503 reading_companion.not_wired）。 */
  readingCompanion?: ReadingCompanionGateway;
  /** 「导出扩展」的下载目录 / 桌面判定 / 打开目录（测试注入；缺省按应用环境）。 */
  readingCompanionExport?: ReadingCompanionExportOptions;
  /** 系统音频设备读取（GET /system/audio-devices；不依赖 core，缺省按本机现跑 system_profiler，测试注入假探测）。 */
  systemAudio?: SystemAudioDevicesService;
  /** 规则写网关（由 core 注入；缺省时 /rules 读写路由均 503）。 */
  rules?: RuleGateway;
  /** 工具管理网关（三层开关 + 动态工具审核；缺省时相关路由 503）。 */
  toolAdmin?: ToolAdminGateway;
  /** cron 网关（由 core 注入；缺省时 /cron 路由返回 503）。 */
  cron?: CronGateway;
  /** todo 网关（由 core 注入；缺省时 /todos 路由返回 503）。 */
  todo?: TodoGateway;
  /** toolflow 网关（由 core 注入；缺省时 /toolflows 路由返回 503）。 */
  toolflow?: ToolflowGateway;
  /** 链路拓扑网关（由 core 注入；缺省时 /topology 路由返回 503）。 */
  topology?: TopologyGateway;
  /** MCP 网关（由 core 注入；缺省时 /mcp 路由返回 503）。 */
  mcp?: McpGateway;
  /** 消息总线注册中心网关（由 core 注入；缺省时 /bus/registry 与 /bus/messages 路由返回 503）。 */
  busRegistry?: BusRegistryGateway;
  /** 记忆网关（由 core 注入；有则 /memory 返回实况、/memory/search 可用；缺省 503）。 */
  memory?: MemoryGateway;
  /** brain 委派任务网关（由 core 注入；有则 /tasks 返回真表、/delegations/:id/stop 可用；缺省 503）。 */
  brain?: BrainGateway;
  /** 授权 / 提问中心网关（由 core 注入；缺省时 /prompts 路由返回 503）。 */
  userPrompt?: UserPromptGateway;
  /** 交互画布网关（由 core 注入；缺省时 /canvas 路由返回 503）。 */
  canvas?: CanvasGateway;
  /** 内容块网关（由 core 注入；缺省时 /content-blocks 路由返回 503）。
      大段内容卡片的重连/回看反查入口——帧只到发起连接，历史靠这里取。 */
  contentBlocks?: ContentBlockGateway;
  /** O5 部署原生配方网关（由 core 注入；缺省时 /o5/native-recipe 返回 503）。 */
  o5Recipe?: O5RecipeGateway;
  /**
   * 本发行自带的附加路由组（extra-routes.ts，见本文件尾 loadExtraRoutes）的注入物。
   * 键由注册方自己认，本文件只负责原样转交——不带附加路由的发行里给什么都不会被用到。
   */
  extras?: Readonly<Record<string, unknown>>;
  /** 发车前体检选项（config/perception/asr/voices 网关自动沿用 options.config/options.perception/options.asr/options.voices；见 routes-health.ts）。 */
  health?: Omit<HealthRouteOptions, 'config' | 'perception' | 'asr'>;
  /** 在线交互连接数（session bridge 提供；仪表盘「活跃会话」的事实源，缺省按 0）。 */
  liveSessionCount?: () => number;
  /**
   * 会话归属汇总（session bridge 提供；GET /interaction/live 的事实源，缺省 = 没有会话）：
   * 桌宠页挂载时拉一次，之后靠管理 WS 'interaction.state' 推送（docs/desktop-pet.md §8）。
   */
  interactionLive?: () => InteractionLiveState;
}

/** 仪表盘 L2 条数的统计上限：memory.overview() 只回最近这么多条，达到即标「至少」。 */
const DASHBOARD_MEMORY_L2_CAP = 100;
/** 「运行中」的后台任务状态（与任务页「在跑」口径一致）。 */
const DASHBOARD_RUNNING_TASK_STATUSES: readonly string[] = ['pending', 'running', 'waiting_tool'];

/** 写路由统一错误映射：AdminValidationError（zod 拒绝/业务约束）→ 400，其余 → 500。 */
export function sendWriteError(res: import('express').Response, error: unknown): void {
  if (error instanceof AdminValidationError || (error as Error | null)?.name === 'AdminValidationError') {
    res.status(HTTP_BAD_REQUEST).json(fail((error as Error).message, API_CODE.BAD_REQUEST));
    return;
  }
  // 配置网关同源校验错（如工具三层开关 / 提示词覆盖由配置文件提供而拒写）：400 + 原中文 msg
  if (error instanceof ConfigValidationError || (error as Error | null)?.name === 'ConfigValidationError') {
    res.status(HTTP_BAD_REQUEST).json(fail((error as Error).message, API_CODE.BAD_REQUEST));
    return;
  }
  res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
}

/** 网关在、但缺这个可选方法（运行中的进程加载的是加方法前的 @cpmo/core 旧构建）：503 指路重启，不裸 500。 */
function sendLegacyBuild(res: import('express').Response, what: string): void {
  res
    .status(HTTP_SERVICE_UNAVAILABLE)
    .json(fail(`服务端进程是旧构建（无${what}）：请 pnpm -r build 后重启 admin-server`, API_CODE.INTERNAL));
}

/**
 * GET /tools/switches?names=a,b 的名字表：取原始查询串里的 names（可重复给），逗号分隔、逐个 decodeURIComponent
 * （前端逐个 encodeURIComponent 再用逗号拼接——先拆后解，名字里编码过的逗号不会被拆开）；去空白、去重、保序。
 * 编码坏了（如 %E4%B8）返回 undefined → 400。
 */
export function parseToolNamesQuery(originalUrl: string): string[] | undefined {
  const index = originalUrl.indexOf('?');
  const query = index === -1 ? '' : originalUrl.slice(index + 1);
  const names: string[] = [];
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if ((eq === -1 ? pair : pair.slice(0, eq)) !== 'names') continue;
    for (const piece of (eq === -1 ? '' : pair.slice(eq + 1)).split(',')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(piece.replace(/\+/g, '%20'));
      } catch {
        return undefined;
      }
      const name = decoded.trim();
      if (name !== '' && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** 附加路由组的注册函数：拿到 router 与建它用的 options（注入物在 options.extras 里）。 */
export type ExtraRouteRegistrar = (router: Router, options: ApiRouterOptions) => void;

const extraRouteRegistrars: ExtraRouteRegistrar[] = [];

/**
 * 登记一个附加路由组。自带附加路由的发行在 extra-routes.ts 里调它；
 * 测试要用某个附加路由组时也可以直接调（见下方 loadExtraRoutes 的 require 说明）。
 */
export function registerExtraRouteGroup(register: ExtraRouteRegistrar): void {
  if (!extraRouteRegistrars.includes(register)) extraRouteRegistrars.push(register);
}

/**
 * 本发行自带的附加路由组：模块名是运行期拼出的字符串，不走静态解析——没有这份文件
 * （本发行不带附加路由）就跳过，有就让它把自己登记进来。
 * 注意：走 CommonJS require，**只在编译产物（dist）里生效**；vitest 直接跑 TS 源码时解析不到，
 * 所以测试里要用这些路由，请在测试顶部显式 `import '../src/extra-routes'`。
 */
const EXTRA_ROUTES_MODULE = ['.', 'extra-routes'].join('/');
let extraRoutesLoaded = false;

function loadExtraRoutes(): void {
  if (extraRoutesLoaded) return;
  extraRoutesLoaded = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(EXTRA_ROUTES_MODULE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // 没有这份文件 = 本发行不带附加路由，属正常形态；其它错误（附加路由自己坏了）要说出来，但不拦启动
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      // eslint-disable-next-line no-console
      console.warn(`[routes] 附加路由组加载失败（已跳过，只影响这些路由）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
}

export function createApiRouter(options: ApiRouterOptions = {}): Router {
  const router = Router();
  loadExtraRoutes();

  // 仪表盘计数：全部从真实数据现算（在线交互连接 / 委派台账 / 记忆 / 规则表）；缺 core 网关即 503
  router.get('/dashboard', (_req, res) => {
    const { brain, memory, rules } = options;
    if (brain === undefined || memory === undefined || rules === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_DASHBOARD_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const overview = memory.overview();
    const summary: DashboardSummary = {
      sessionsActive: options.liveSessionCount?.() ?? 0,
      // 只数顶层任务：run_subtask 派出的子任务是父任务内部的事（任务台账里带 parentTaskId）
      tasksRunning: brain
        .list()
        .filter((task) => task.parentTaskId === undefined && DASHBOARD_RUNNING_TASK_STATUSES.includes(task.status)).length,
      memoryL1Count: overview.events.length,
      memoryL2Count: overview.l2.length,
      memoryL2AtLeast: overview.l2.length >= DASHBOARD_MEMORY_L2_CAP,
      rulesEnabled: rules.list().filter((rule) => rule.enabled).length,
    };
    res.json(ok(summary));
  });

  // 会话归属（桌宠 docs/desktop-pet.md §8）：此刻有没有语音会话、是哪一个（{active, sessionId?, title?, startedAt?}）。
  // 由 session bridge 按各交互连接的 session.state 汇总，不依赖 core 网关；没接 bridge（独立挂路由）= 没有会话
  router.get('/interaction/live', (_req, res) => {
    res.json(ok(options.interactionLive?.() ?? { active: false }));
  });

  router.get('/tasks', (req, res) => {
    // 委派任务台账真表（新→旧）；未接 core 时如实 503，不给演示数据
    if (options.brain === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    // 翻页（?before=<createdAt>&beforeId=<id>&limit=）：库为准，翻得到内存台账之外（启动回灌 200 条之外 / 终态淘汰之后）的历史任务；
    // ?sessionId= / ?parentTaskId= 只要这个会话 / 这个父任务名下的任务（会话回放、任务详情的子任务面板）。
    // 不带这些参数时返回原样（内存台账）。形状不变：仍是 DelegationTaskView[]，下一页游标取最后一条。
    const before = Number(req.query.before);
    const limit = Number(req.query.limit);
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId !== '' ? req.query.sessionId : undefined;
    const parentTaskId = typeof req.query.parentTaskId === 'string' && req.query.parentTaskId !== '' ? req.query.parentTaskId : undefined;
    const paged = req.query.before !== undefined || req.query.limit !== undefined || sessionId !== undefined || parentTaskId !== undefined;
    if (paged && typeof options.brain.listPage === 'function') {
      res.json(
        ok(
          options.brain.listPage({
            ...(Number.isFinite(before) && req.query.before !== '' ? { before } : {}),
            ...(typeof req.query.beforeId === 'string' && req.query.beforeId !== '' ? { beforeId: req.query.beforeId } : {}),
            ...(Number.isInteger(limit) && limit > 0 ? { limit: Math.min(limit, TASKS_PAGE_MAX_LIMIT) } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(parentTaskId !== undefined ? { parentTaskId } : {}),
          }),
        ),
      );
      return;
    }
    res.json(ok(options.brain.list()));
  });

  router.get('/tasks/:id', (req, res) => {
    if (options.brain === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    // 内存优先，不在内存（重启 200 条回灌之外 / 终态淘汰之后）时回落库；形状不变（DelegationTaskView）
    const found =
      typeof options.brain.getTask === 'function'
        ? options.brain.getTask(req.params.id)
        : options.brain.list().find((item) => item.id === req.params.id);
    if (!found) {
      res.status(404).json(fail(`task not found: ${req.params.id}`, 404));
      return;
    }
    res.json(ok(found));
  });

  // 某父任务派出的子任务（run_subtask）列表：任务详情页「子任务」实时态面板用——
  // 每项是 DelegationTaskView（status / rounds / lastProgress / lastMessage，在内存的给实时视图）。
  // 单个子任务详情沿用 GET /tasks/:childId（任意任务 id 都认，子任务也是一条任务）。
  router.get('/tasks/:id/subtasks', (req, res) => {
    if (options.brain === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    // listPage 带 parentTaskId 过滤（库为准 + 内存实时视图覆盖）；旧构建无 listPage 时回落 list() 客户端筛（与 GET /tasks 同款降级）。
    const children =
      typeof options.brain.listPage === 'function'
        ? options.brain.listPage({ parentTaskId: req.params.id, limit: TASKS_PAGE_MAX_LIMIT })
        : options.brain.list().filter((task) => task.parentTaskId === req.params.id);
    res.json(ok(children));
  });

  // 停止单个子任务（并发 fan-out 时只停这一个）：parentage 守卫确保 childId 确属该父任务，
  // 再调 core 已暴露的按 id 停止（BrainGateway.stop → BrainCenter.cancel）——只停这一个子任务，
  // 父任务的 run_subtask 工具轮随之拿到「子任务已停止」，父任务与其他子任务继续跑。
  // 已终态 / 不存在回 404（文案 `delegation not running`，与 POST /delegations/:id/stop 同口径，前端据此提示「任务已结束」）。
  router.post('/tasks/:id/subtasks/:childId/stop', (req, res) => {
    if (options.brain === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const { id, childId } = req.params;
    const child =
      typeof options.brain.getTask === 'function'
        ? options.brain.getTask(childId)
        : options.brain.list().find((task) => task.id === childId);
    if (child === undefined || child.parentTaskId !== id) {
      res.status(HTTP_NOT_FOUND).json(fail(`not a subtask of ${id}: ${childId}`, API_CODE.NOT_FOUND));
      return;
    }
    const stopped = options.brain.stop(childId);
    if (!stopped) {
      res.status(HTTP_NOT_FOUND).json(fail(`delegation not running: ${childId}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ parentTaskId: id, delegationId: childId, stopped: true }));
  });

  router.get('/memory', (_req, res) => {
    // 记忆实况（L1 全量 + L2 最近 100 条）；未接 core 时如实 503
    if (options.memory === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_MEMORY_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    res.json(ok(options.memory.overview()));
  });

  // 单条 L2 全文（成果页详情 / 任务页产出；/memory 列表只下发预览）
  router.get('/memory/l2/:id', (req, res) => {
    if (options.memory === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_MEMORY_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const detail = options.memory.l2Detail(req.params.id);
    if (detail === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`memory l2 not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(detail));
  });

  // 服务端混合检索（FTS5 BM25 + 向量 KNN + RRF；search 停用时空命中 + notice）
  router.get('/memory/search', (req, res) => {
    if (options.memory === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_MEMORY_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('q 必填（检索词）', API_CODE.BAD_REQUEST));
      return;
    }
    const topKRaw = Number(req.query.topK);
    const topK =
      Number.isInteger(topKRaw) && topKRaw > 0 ? Math.min(topKRaw, MEMORY_SEARCH_MAX_TOP_K) : undefined;
    const kind = typeof req.query.kind === 'string' && req.query.kind !== '' ? req.query.kind : undefined;
    options.memory
      .search(query, topK, kind)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendWriteError(res, error));
  });

  registerConfigRoutes(router, options.config);
  registerHealthRoutes(router, {
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.perception !== undefined ? { perception: options.perception } : {}),
    ...(options.asr !== undefined ? { asr: options.asr } : {}),
    ...(options.searchEmbedding !== undefined ? { searchEmbedding: options.searchEmbedding } : {}),
    ...(options.speakerLock !== undefined ? { speakerLock: options.speakerLock } : {}),
    ...(options.agents !== undefined ? { agents: options.agents } : {}),
    ...(options.voices !== undefined ? { voices: options.voices } : {}),
    ...options.health,
  });
  registerAgentRoutes(router, options.agents);
  registerCodingRoutes(router, options.coding);
  registerMetricsRoutes(router, options.metrics);
  registerTurnTraceRoutes(router, options.traces);
  registerExecutorRoutes(router, options.executor);
  registerBrainRoutes(router, options.brain);
  registerBrainApiRoutes(router, options.brain);
  registerWireRoutes(router, options.wire);
  registerSessionRoutes(router, options.interaction);
  registerRecordingRoutes(router, options.recording);
  registerSessionExportRoutes(router, options.sessionExport);
  registerSessionPushRoutes(router, options.sessionPush);
  registerSessionReplayRoutes(router, options.replay);
  registerSessionRotationRoutes(router, options.sessionRotation);
  registerPerceptionRoutes(router, options.perception, options.perceptionFeedArmed);
  // 桌宠「只操作电脑」可用性：路线、辅助进程 / 辅助功能权限、后台模型 key、本机语音模型
  router.get('/cua/status', (_req, res) => {
    if (options.cua === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('指令操作插件未装载', API_CODE.INTERNAL));
      return;
    }
    void Promise.resolve(options.cua.status())
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => res.status(500).json(fail(error instanceof Error ? error.message : String(error), API_CODE.INTERNAL)));
  });
  // 指令操作：请求系统权限（弹授权框：辅助功能 / 录屏 / 输入监听 / 事件投递 / 麦克风），返回请求后的状态
  router.post('/cua/permissions/request', (req, res) => {
    if (options.cua === undefined || options.cua.requestPermissions === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('指令操作插件未装载', API_CODE.INTERNAL));
      return;
    }
    const body = (req.body ?? {}) as { which?: unknown };
    const which = Array.isArray(body.which)
      ? body.which.filter((item): item is CuaPermission => typeof item === 'string' && (CUA_PERMISSIONS as readonly string[]).includes(item))
      : undefined;
    void options.cua
      .requestPermissions(which)
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => res.status(500).json(fail(error instanceof Error ? error.message : String(error), API_CODE.INTERNAL)));
  });
  // 指令操作：打开系统设置的对应隐私面板（用户拒绝了权限时指路）
  router.post('/cua/permissions/open', (req, res) => {
    if (options.cua === undefined || options.cua.openPermissionPane === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('指令操作插件未装载', API_CODE.INTERNAL));
      return;
    }
    const pane = ((req.body ?? {}) as { pane?: unknown }).pane;
    if (typeof pane !== 'string' || !(CUA_PERMISSIONS as readonly string[]).includes(pane)) {
      res.status(HTTP_BAD_REQUEST).json(fail(`pane 必须是 ${CUA_PERMISSIONS.join(' / ')} 之一`, API_CODE.BAD_REQUEST));
      return;
    }
    void options.cua
      .openPermissionPane(pane as CuaPermission)
      .then((opened) => res.json(ok({ opened, pane })))
      .catch((error: unknown) => res.status(500).json(fail(error instanceof Error ? error.message : String(error), API_CODE.INTERNAL)));
  });
  registerAsrRoutes(router, options.asr);
  registerSearchEmbeddingRoutes(router, options.searchEmbedding);
  registerSpeakerLockRoutes(router, options.speakerLock);
  registerVoiceRoutes(router, options.voices);
  registerPhotoRoutes(router, options.photos);
  registerReadingCompanionRoutes(router, options.readingCompanion, options.readingCompanionExport);
  registerSystemAudioRoutes(router, options.systemAudio);
  registerRuleRoutes(router, options.rules);
  registerToolAdminRoutes(router, options.toolAdmin);
  registerCronRoutes(router, options.cron);
  registerTodoRoutes(router, options.todo);
  registerUserPromptRoutes(router, options.userPrompt);
  registerCanvasRoutes(router, options.canvas);
  registerContentBlockRoutes(router, options.contentBlocks);
  // 管理面自述文档（免鉴权；「设置 › 开发者 › 接口文档」渲染 /docs.md，对外委派文档在 /brain/docs）
  router.get('/docs', (_req, res) => {
    res.type('html').send(renderAdminDocsHtml());
  });
  router.get('/docs.md', (_req, res) => {
    res.type('text/markdown; charset=utf-8').send(adminApiDocsMarkdown());
  });
  registerToolflowRoutes(router, options.toolflow);
  registerTopologyRoutes(router, options.topology);
  registerMcpRoutes(router, options.mcp);
  registerBusRegistryRoutes(router, options.busRegistry);
  registerO5RecipeRoutes(router, options.o5Recipe);
  // 本发行自带的附加路由组（有就挂，没有就没有这几条路由）
  for (const register of extraRouteRegistrars) register(router, options);

  return router;
}

/**
 * 链路拓扑 API（消融说明 §五2；「链路拓扑」页数据源）：
 * - GET /topology   全量快照 {generatedAt, nodes[], edges[]}
 *   （增量走现有 /ws 的 'topology.update' 推送——状态变化才推）
 */
/**
 * MCP 服务 API（能力页「MCP 服务」数据源；增删改落配置中心 mcp.servers——热生效 + config_history 留痕）：
 * - GET    /mcp/servers                各 server 状态 + 工具数 + 工具清单（不回显鉴权头原文与 env 的值：authHeaderSet / envKeys）
 * - POST   /mcp/servers                新增 McpServerInput（重名 409；校验失败 / mcp.servers 由配置文件提供 400）
 * - PUT    /mcp/servers/:name          整条更新（authHeader / env 的「不变」语义见 McpServerInput；未知 404）
 * - PATCH  /mcp/servers/:name          启停 / 改显示名 / 改鉴权头 McpServerPatch（其余字段原样保留；未知 404）
 * - DELETE /mcp/servers/:name          删除（连带断开、注销其工具；未知 404）
 * - POST   /mcp/servers/:name/refresh  重连 + 重发现（重置退避；未知 server 404）
 * 写方法是网关的可选方法：旧构建的 core 没有它们时回 503 指路重启。
 */
function registerMcpRoutes(router: Router, gateway?: McpGateway): void {
  const requireGateway = (res: import('express').Response): McpGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_MCP_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const notFound = (res: import('express').Response, name: string): void => {
    res.status(HTTP_NOT_FOUND).json(fail(`mcp server not found: ${name}`, API_CODE.NOT_FOUND));
  };
  const LEGACY = ' MCP 增删改接口';

  router.get('/mcp/servers', (_req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    res.json(ok(mcp.listServers()));
  });

  router.post('/mcp/servers', (req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    if (typeof mcp.addServer !== 'function') {
      sendLegacyBuild(res, LEGACY);
      return;
    }
    // 重名 409（与 core 同口径：名字去首尾空白后比较；core 内另有兜底校验）
    const rawName = (req.body as { name?: unknown } | undefined)?.name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (name !== '' && mcp.listServers().some((server) => server.name === name)) {
      res.status(HTTP_CONFLICT).json(fail(`mcp server 已存在：${name}（改它用 PUT / PATCH）`, API_CODE.CONFLICT));
      return;
    }
    try {
      res.json(ok(mcp.addServer(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/mcp/servers/:name', (req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    if (typeof mcp.updateServer !== 'function') {
      sendLegacyBuild(res, LEGACY);
      return;
    }
    try {
      const view = mcp.updateServer(req.params.name, req.body);
      if (view === undefined) {
        notFound(res, req.params.name);
        return;
      }
      res.json(ok(view));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.patch('/mcp/servers/:name', (req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    if (typeof mcp.patchServer !== 'function') {
      sendLegacyBuild(res, LEGACY);
      return;
    }
    try {
      const view = mcp.patchServer(req.params.name, req.body);
      if (view === undefined) {
        notFound(res, req.params.name);
        return;
      }
      res.json(ok(view));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/mcp/servers/:name', (req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    if (typeof mcp.removeServer !== 'function') {
      sendLegacyBuild(res, LEGACY);
      return;
    }
    try {
      if (!mcp.removeServer(req.params.name)) {
        notFound(res, req.params.name);
        return;
      }
      res.json(ok({ name: req.params.name, deleted: true }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.post('/mcp/servers/:name/refresh', (req, res) => {
    const mcp = requireGateway(res);
    if (!mcp) return;
    mcp
      .refresh(req.params.name)
      .then((view) => {
        if (view === undefined) {
          res.status(HTTP_NOT_FOUND).json(fail(`mcp server not found: ${req.params.name}`, API_CODE.NOT_FOUND));
          return;
        }
        res.json(ok(view));
      })
      .catch((error: unknown) => sendWriteError(res, error));
  });
}

function registerTopologyRoutes(router: Router, gateway?: TopologyGateway): void {
  router.get('/topology', (_req, res) => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_TOPOLOGY_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    res.json(ok(gateway.snapshot()));
  });
}

/**
 * 消息总线注册中心 API（「消息总线」页 + 交互页消息流数据源）：
 * - GET /bus/registry   全量快照 {generatedAt, topics[{topic, publishers[], subscribers[], ratePerMin, totalCount}]}
 *   （AgentBus 内存自省，不落库；回答「消息从谁流向谁」）
 * - GET /bus/messages?sessionId=&topic=&limit=   台账查询（bus_messages 表，
 *   createApp 'bus-audit' 通配订阅全量落库；新→旧）
 */
function registerBusRegistryRoutes(router: Router, gateway?: BusRegistryGateway): void {
  const requireGateway = (res: import('express').Response): BusRegistryGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BUS_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/bus/registry', (_req, res) => {
    const bus = requireGateway(res);
    if (!bus) return;
    res.json(ok(bus.snapshot()));
  });

  router.get('/bus/messages', (req, res) => {
    const bus = requireGateway(res);
    if (!bus) return;
    const limitRaw = Number(req.query.limit);
    res.json(
      ok(
        bus.messages({
          ...(typeof req.query.sessionId === 'string' && req.query.sessionId !== ''
            ? { sessionId: req.query.sessionId }
            : {}),
          ...(typeof req.query.topic === 'string' && req.query.topic !== '' ? { topic: req.query.topic } : {}),
          ...(Number.isInteger(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
        }),
      ),
    );
  });
}

/**
 * 规则闸 API（§4；写操作落 rules 表并热重载匹配集）：
 * - GET    /rules             全部规则（网关未接时 503）
 * - GET    /rules/pending     待启用候选（enabled=0，大脑 proposeRules 产物）
 * - POST   /rules             建规则（zod ruleWriteSchema；id 缺省服务端生成）
 * - PUT    /rules/:id         全量更新（不存在 404）
 * - DELETE /rules/:id         删除
 * - POST   /rules/:id/enable  启用候选（rule-gate 现有 listPending/enable 通路）
 */
function registerRuleRoutes(router: Router, gateway?: RuleGateway): void {
  const requireGateway = (res: import('express').Response): RuleGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_RULES_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/rules', (_req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    res.json(ok(rules.list()));
  });

  router.get('/rules/pending', (_req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    res.json(ok(rules.listPending()));
  });

  router.post('/rules', (req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    try {
      res.json(ok(rules.create(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/rules/:id', (req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    try {
      const updated = rules.update(req.params.id, req.body);
      if (!updated) {
        res.status(HTTP_NOT_FOUND).json(fail(`rule not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok(updated));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/rules/:id', (req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    if (!rules.remove(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`rule not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, deleted: true }));
  });

  router.post('/rules/:id/enable', (req, res) => {
    const rules = requireGateway(res);
    if (!rules) return;
    if (!rules.enable(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`rule not found or already enabled: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, enabled: true }));
  });
}

/**
 * 工具管理 API（三层开关落配置中心 'tools'.switchOverrides → config_history 留痕；
 * 热注册审核走 tool-registry 状态机 pending → approved/disabled）：
 * - GET  /tools/switches?names=a,b           三层开关批量读（逗号分隔、逐个 URL 解码；空 → []；语义同逐个 GET）
 * - PUT  /tools/switches                     三层开关批量写 {entries:[{name, frontend, background, skill}]}（一次配置写入）
 * - GET  /tools/:name/switches               三层开关读（缺省全开）
 * - PUT  /tools/:name/switches               三层开关写 {frontend, background, skill}
 * - GET  /tools/:name/description            description override
 * - PUT  /tools/:name/description            写 override；空字符串清除
 * - GET  /tools/dynamic                      动态工具列表（状态机现状）
 * - POST /tools/dynamic/:name/approve        pending → approved（大脑在场即 active）
 * - POST /tools/dynamic/:name/reject         pending → disabled
 */
function registerToolAdminRoutes(router: Router, gateway?: ToolAdminGateway): void {
  const requireGateway = (res: import('express').Response): ToolAdminGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_TOOL_ADMIN_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  const sendReviewOutcome = (res: import('express').Response, name: string, outcome: ToolReviewOutcome, action: string): void => {
    if (outcome === 'not_found') {
      res.status(HTTP_NOT_FOUND).json(fail(`dynamic tool not found: ${name}`, API_CODE.NOT_FOUND));
      return;
    }
    if (outcome === 'invalid_state') {
      res.status(HTTP_BAD_REQUEST).json(fail(`dynamic tool not pending: ${name}（仅 pending 候选可${action}）`, API_CODE.BAD_REQUEST));
      return;
    }
    res.json(ok({ name, outcome: action }));
  };

  // 注意先于 /tools/:name/switches 注册，防 'dynamic' 被吞成 :name
  router.get('/tools/dynamic', (_req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    res.json(ok(tools.listDynamic()));
  });

  router.post('/tools/dynamic/:name/approve', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    sendReviewOutcome(res, req.params.name, tools.approveDynamic(req.params.name), 'approve');
  });

  router.post('/tools/dynamic/:name/reject', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    sendReviewOutcome(res, req.params.name, tools.rejectDynamic(req.params.name), 'reject');
  });

  // 批量三层开关（能力页一次拉整页 / 整组启停）：字面量路径，同样先于 /tools/:name/* 注册
  router.get('/tools/switches', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    if (typeof tools.listSwitches !== 'function') {
      sendLegacyBuild(res, '三层开关批量接口');
      return;
    }
    const names = parseToolNamesQuery(req.originalUrl);
    if (names === undefined) {
      res.status(HTTP_BAD_REQUEST).json(fail('names 的 URL 编码不合法（逐个 encodeURIComponent 后用逗号拼接）', API_CODE.BAD_REQUEST));
      return;
    }
    res.json(ok(names.length === 0 ? [] : tools.listSwitches(names)));
  });

  router.put('/tools/switches', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    if (typeof tools.setSwitchesBatch !== 'function') {
      sendLegacyBuild(res, '三层开关批量接口');
      return;
    }
    try {
      res.json(ok(tools.setSwitchesBatch((req.body as { entries?: unknown } | undefined)?.entries)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.get('/tools/:name/switches', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    res.json(ok(tools.getSwitches(req.params.name)));
  });

  router.put('/tools/:name/switches', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    try {
      res.json(ok(tools.setSwitches(req.params.name, req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.get('/tools/:name/description', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    res.json(ok(tools.getDescription(req.params.name)));
  });

  router.put('/tools/:name/description', (req, res) => {
    const tools = requireGateway(res);
    if (!tools) return;
    try {
      res.json(ok(tools.setDescription(req.params.name, req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });
}

/**
 * cron API（定时中心增删启停；expr / onceAt / intervalMs 三选一）：
 * - GET    /cron              任务列表（新→旧）
 * - POST   /cron              建任务 {expr|onceAt|intervalMs, startAt?, prompt}
 * - PUT    /cron/:id          更新定义（last_run_at 归零按新定义对齐）
 * - DELETE /cron/:id          删除
 * - POST   /cron/:id/pause    暂停
 * - POST   /cron/:id/resume   恢复（已触发的一次性任务不可恢复）
 */
function registerCronRoutes(router: Router, gateway?: CronGateway): void {
  const requireGateway = (res: import('express').Response): CronGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_CRON_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/cron', (_req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    res.json(ok(cron.list()));
  });

  router.post('/cron', (req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    try {
      res.json(ok(cron.create(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/cron/:id', (req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    try {
      const updated = cron.update(req.params.id, req.body);
      if (!updated) {
        res.status(HTTP_NOT_FOUND).json(fail(`cron job not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok(updated));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/cron/:id', (req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    if (!cron.remove(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`cron job not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, deleted: true }));
  });

  router.post('/cron/:id/pause', (req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    if (!cron.pause(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`cron job not found or not running: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, enabled: false }));
  });

  router.post('/cron/:id/resume', (req, res) => {
    const cron = requireGateway(res);
    if (!cron) return;
    if (!cron.resume(req.params.id)) {
      res
        .status(HTTP_NOT_FOUND)
        .json(fail(`cron job not found / not paused / once already fired: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, enabled: true }));
  });
}

/**
 * todo API（todos 表）：
 * - GET    /todos?status=     列表（open/doing/done/cancelled 过滤可选）
 * - POST   /todos             建任务 {title, detail?}
 * - PUT    /todos/:id         局部更新 {title?, detail?, status?}
 * - DELETE /todos/:id         删除
 */

function registerUserPromptRoutes(router: Router, gateway?: UserPromptGateway): void {
  // ─── 授权 / 提问（user-prompt 中心；WS prompt.request/closed 之外的 REST 兜底） ───
  router.get('/prompts', (req, res) => {
    if (gateway === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('user-prompt gateway not attached', API_CODE.ERROR));
      return;
    }
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId !== '' ? req.query.sessionId : undefined;
    res.json(ok(gateway.list(sessionId)));
  });

  router.post('/prompts/:id/respond', (req, res) => {
    if (gateway === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('user-prompt gateway not attached', API_CODE.ERROR));
      return;
    }
    const parsed = userPromptResponseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(HTTP_BAD_REQUEST).json(fail(`回应形状不合法：${parsed.error.issues[0]?.message ?? ''}`, API_CODE.BAD_REQUEST));
      return;
    }
    if (!gateway.respond(req.params.id, parsed.data)) {
      res.status(HTTP_NOT_FOUND).json(fail(`prompt not found or already closed: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ promptId: req.params.id, responded: true }));
  });
}

/**
 * 交互画布 API（canvas 中心；下行走 /ws 'canvas.event' 推送，上行走这里）：
 * - GET    /canvas?sessionId=          会话画布列表（挂载/重连回灌）
 * - GET    /canvas/templates           收藏模板列表（含完整渲染源，管理页看代码）
 * - POST   /canvas/templates           手建模板 {name, source, dataExample?}
 * - POST   /canvas/:id/event           用户操作上行 {action, payload?, final?}（网关内 zod 校验）
 * - POST   /canvas/:id/favorite        收藏为模板 {name?}
 * - PUT    /canvas/templates/:id       编辑模板 {name?, source?, dataExample?}
 * - DELETE /canvas/templates/:id       删除模板
 * - POST   /canvas/debug-show          调试直入（不起 brain 压画布走全链路；本地冒烟用）
 */
function registerCanvasRoutes(router: Router, gateway?: CanvasGateway): void {
  const requireGateway = (res: import('express').Response): CanvasGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_CANVAS_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/canvas', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId !== '' ? req.query.sessionId : undefined;
    res.json(ok(canvas.list(sessionId)));
  });

  router.get('/canvas/templates', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    res.json(ok(canvas.templates()));
  });

  router.post('/canvas/:id/event', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    const outcome = canvas.event(req.params.id, req.body);
    if (!outcome.accepted) {
      res.status(HTTP_NOT_FOUND).json(fail(outcome.reason ?? `canvas not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(outcome));
  });

  router.post('/canvas/:id/favorite', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    try {
      const name = typeof (req.body as { name?: unknown } | undefined)?.name === 'string' ? (req.body as { name: string }).name : undefined;
      res.json(ok(canvas.favorite(req.params.id, name)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.post('/canvas/templates', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    try {
      res.json(ok(canvas.createTemplate(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.post('/canvas/templates/restore-official', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    try {
      res.json(ok(canvas.restoreOfficialTemplates()));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/canvas/templates/:id', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    try {
      const record = canvas.updateTemplate(req.params.id, req.body);
      if (record === undefined) {
        res.status(HTTP_NOT_FOUND).json(fail(`canvas template not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok(record));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/canvas/templates/:id', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    if (!canvas.removeTemplate(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`canvas template not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, deleted: true }));
  });

  router.post('/canvas/debug-show', (req, res) => {
    const canvas = requireGateway(res);
    if (!canvas) return;
    try {
      res.json(ok(canvas.show(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });
}

/**
 * 内容块 API（大段内容卡片；下行帧走会话 WS 的 'content.block'，这里补历史反查）：
 * - GET /content-blocks/:blockId           按编号取单块
 * - GET /content-blocks?sessionId=&toolCallId=&taskId=  三种反查（互斥，优先 blockId 之外的显式参数）
 *
 * 为什么需要它：content.block 帧只到「发起展示的那条连接」——页面刷新、换设备、
 * 回看历史会话都拿不到。需求里「前台通过 Tool Call ID 匹配对应 Card」要成立，
 * 浏览器必须能按会话/按调用反查库里已有的块。
 */
function registerContentBlockRoutes(router: Router, gateway?: ContentBlockGateway): void {
  const requireGateway = (res: import('express').Response): ContentBlockGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_CONTENT_BLOCKS_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/content-blocks/:blockId', (req, res) => {
    const blocks = requireGateway(res);
    if (!blocks) return;
    const found = blocks.get(req.params.blockId);
    if (found === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`content block not found: ${req.params.blockId}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(found));
  });

  router.get('/content-blocks', (req, res) => {
    const blocks = requireGateway(res);
    if (!blocks) return;
    const query = req.query as { sessionId?: unknown; toolCallId?: unknown; taskId?: unknown };
    const sessionId = typeof query.sessionId === 'string' && query.sessionId !== '' ? query.sessionId : undefined;
    const toolCallId = typeof query.toolCallId === 'string' && query.toolCallId !== '' ? query.toolCallId : undefined;
    const taskId = typeof query.taskId === 'string' && query.taskId !== '' ? query.taskId : undefined;
    if (toolCallId !== undefined) {
      res.json(ok(blocks.listByToolCall(toolCallId)));
      return;
    }
    if (sessionId !== undefined) {
      res.json(ok(blocks.listBySession(sessionId)));
      return;
    }
    if (taskId !== undefined) {
      res.json(ok(blocks.listByTask(taskId)));
      return;
    }
    res.status(HTTP_BAD_REQUEST).json(fail('需要 sessionId / toolCallId / taskId 之一', API_CODE.BAD_REQUEST));
  });
}

function registerTodoRoutes(router: Router, gateway?: TodoGateway): void {
  const requireGateway = (res: import('express').Response): TodoGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_TODO_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/todos', (req, res) => {
    const todo = requireGateway(res);
    if (!todo) return;
    try {
      const status = typeof req.query.status === 'string' && req.query.status !== '' ? req.query.status : undefined;
      res.json(ok(todo.list(status)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.post('/todos', (req, res) => {
    const todo = requireGateway(res);
    if (!todo) return;
    try {
      res.json(ok(todo.create(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/todos/:id', (req, res) => {
    const todo = requireGateway(res);
    if (!todo) return;
    try {
      const updated = todo.update(req.params.id, req.body);
      if (!updated) {
        res.status(HTTP_NOT_FOUND).json(fail(`todo not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok(updated));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/todos/:id', (req, res) => {
    const todo = requireGateway(res);
    if (!todo) return;
    if (!todo.remove(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`todo not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, deleted: true }));
  });
}

/**
 * toolflow API（流定义落 toolflow_flows 表，注册即校验：zod + 入口存在 + 拓扑可排）：
 * - GET    /toolflows        流列表
 * - GET    /toolflows/:id    单条
 * - POST   /toolflows        建流（id 已存在 400）
 * - PUT    /toolflows/:id    更新定义（不存在 404）
 * - DELETE /toolflows/:id    删除
 */
function registerToolflowRoutes(router: Router, gateway?: ToolflowGateway): void {
  const requireGateway = (res: import('express').Response): ToolflowGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_TOOLFLOW_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/toolflows', (_req, res) => {
    const toolflow = requireGateway(res);
    if (!toolflow) return;
    res.json(ok(toolflow.list()));
  });

  router.get('/toolflows/:id', (req, res) => {
    const toolflow = requireGateway(res);
    if (!toolflow) return;
    const record = toolflow.get(req.params.id);
    if (!record) {
      res.status(HTTP_NOT_FOUND).json(fail(`toolflow not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(record));
  });

  router.post('/toolflows', (req, res) => {
    const toolflow = requireGateway(res);
    if (!toolflow) return;
    try {
      res.json(ok(toolflow.create(req.body)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/toolflows/:id', (req, res) => {
    const toolflow = requireGateway(res);
    if (!toolflow) return;
    try {
      const updated = toolflow.update(req.params.id, req.body);
      if (!updated) {
        res.status(HTTP_NOT_FOUND).json(fail(`toolflow not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok(updated));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/toolflows/:id', (req, res) => {
    const toolflow = requireGateway(res);
    if (!toolflow) return;
    if (!toolflow.remove(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`toolflow not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ id: req.params.id, deleted: true }));
  });
}

/**
 * 感知 API（§4 G2；RulesPage 人脸注册区块 + 感知状态卡数据源）：
 * - GET    /perception/status        KWS/人脸引擎状态（enabled/模型在位/运行中）+ wakeFeed（会话外感知通道此刻有没有一路在喂——
 *                                     引擎在跑 ≠ 有人在听，自动化页「唤醒与人脸」卡据此说「桌宠正在听」/「没有在听」）
 * - GET    /perception/persons       人脸 gallery 列表
 * - POST   /perception/persons       注册 {name, images:[base64 jpeg]×1-3}（均值嵌入）
 * - DELETE /perception/persons/:id   删除
 */
function registerPerceptionRoutes(router: Router, gateway?: PerceptionGateway, feedArmed?: () => boolean): void {
  const requireGateway = (res: import('express').Response): PerceptionGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_PERCEPTION_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/perception/status', (_req, res) => {
    const perception = requireGateway(res);
    if (!perception) return;
    const status = perception.status();
    res.json(ok(feedArmed !== undefined ? { ...status, wakeFeed: { armed: feedArmed() } } : status));
  });

  router.get('/perception/persons', (_req, res) => {
    const perception = requireGateway(res);
    if (!perception) return;
    res.json(ok(perception.listPersons()));
  });

  router.post('/perception/persons', (req, res) => {
    const perception = requireGateway(res);
    if (!perception) return;
    const body = req.body as Partial<FaceRegisterRequest> | undefined;
    if (
      !body ||
      typeof body.name !== 'string' ||
      body.name.trim() === '' ||
      !Array.isArray(body.images) ||
      body.images.length < 1 ||
      body.images.length > 3 ||
      body.images.some((image) => typeof image !== 'string' || image === '')
    ) {
      res
        .status(HTTP_BAD_REQUEST)
        .json(fail('body must be { name: string, images: base64Jpeg[]（1-3 张） }', API_CODE.BAD_REQUEST));
      return;
    }
    perception
      .registerPerson({ name: body.name, images: body.images })
      .then((person) => res.json(ok(person)))
      .catch((error: unknown) => {
        // 引擎未就绪/未检出人脸等业务失败折叠为 400（信息可直接展示给用户）
        res.status(HTTP_BAD_REQUEST).json(fail(String(error instanceof Error ? error.message : error), API_CODE.BAD_REQUEST));
      });
  });

  router.delete('/perception/persons/:id', (req, res) => {
    const perception = requireGateway(res);
    if (!perception) return;
    const deleted = perception.deletePerson(req.params.id);
    if (!deleted) {
      res.status(HTTP_NOT_FOUND).json(fail(`person not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ personId: req.params.id, deleted: true }));
  });
}

/**
 * 前台工具目录与直调清单（interaction 网关）：
 * - GET /tools/foreground          前台工具目录：固定内建 + 热注册投影（dynamic）+ 档位 full 的前台直调（direct）
 * - GET /tools/foreground-direct   前台直调清单 {profile:'full', tools, fileLocked}
 * - PUT /tools/foreground-direct   整体替换 {tools}（写 interaction.profiles 的 full 条目；校验不过 / 配置文件提供 400）
 *
 * 会话 API（SessionsPage 真表数据源）：
 * - GET /sessions          会话列表（sessions 表 + units/tool_call_log/metrics 聚合，新→旧）
 * - GET /sessions/:id      会话详情（unit 时间线 / 工具调用 / AgentBus 消息）
 * - GET /sessions?archived=exclude|only|all  archived 缺省 / 非法值 = all（老口径：已归档的也在内）
 * - PUT /sessions/:id/pin  会话保留开关 {pinned}（pinned=true 豁免 wire 台账与录音环形清理）
 * - 分组 / 归档 / 删除（PUT /sessions/:id/archive、PUT /sessions/:id/group、DELETE /sessions/:id、/session-groups*）
 *   见 routes-session-admin.ts
 */
function registerSessionRoutes(router: Router, gateway?: InteractionBridgeGateway): void {
  const requireGateway = (res: import('express').Response): InteractionBridgeGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_INTERACTION_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/tools/foreground', (_req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    res.json(ok(interaction.listForegroundTools()));
  });

  // 前台直调清单（日常会话 = 档位 full 的 frontendTools）：PUT {tools} 整体替换，新会话生效；
  // 名字须在任务模型工具面里、且当前权限档位下不需授权（直调不经授权卡），不过关 400 并列出名字与原因
  router.get('/tools/foreground-direct', (_req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    if (typeof interaction.getForegroundDirectTools !== 'function') {
      sendLegacyBuild(res, '前台直调接口');
      return;
    }
    res.json(ok(interaction.getForegroundDirectTools()));
  });

  router.put('/tools/foreground-direct', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    if (typeof interaction.setForegroundDirectTools !== 'function') {
      sendLegacyBuild(res, '前台直调接口');
      return;
    }
    try {
      res.json(ok(interaction.setForegroundDirectTools((req.body as { tools?: unknown } | undefined)?.tools)));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.get('/interaction/prompt-preview', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const rawOffset = Number(req.query.utcOffsetMinutes);
    const utcOffsetMinutes = Number.isInteger(rawOffset) && rawOffset >= -14 * 60 && rawOffset <= 14 * 60
      ? rawOffset
      : undefined;
    res.json(ok(interaction.previewForegroundPrompt({
      ...(typeof req.query.timezone === 'string' && req.query.timezone.trim() !== '' ? { timezone: req.query.timezone } : {}),
      ...(typeof req.query.locale === 'string' && req.query.locale.trim() !== '' ? { locale: req.query.locale } : {}),
      ...(utcOffsetMinutes !== undefined ? { utcOffsetMinutes } : {}),
      ...(req.query.surface === 'coding' ? { surface: 'coding' as const } : {}),
    })));
  });

  // 可选提示词语种（开始页「语种」选项 / 设置页语种列表）：内置中文 / English + 配置 interaction.customPromptLanguages 里合法的
  router.get('/interaction/prompt-languages', (_req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    res.json(ok(interaction.listPromptLanguages()));
  });

  router.get('/sessions', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, SESSIONS_QUERY_MAX_LIMIT) : undefined;
    const rawArchived = req.query.archived;
    const archived = rawArchived === 'exclude' || rawArchived === 'only' ? rawArchived : 'all';
    res.json(ok(interaction.listSessions(limit, archived)));
  });

  router.get('/sessions/:id', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const detail = interaction.sessionDetail(req.params.id);
    if (!detail) {
      res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(detail));
  });

  router.put('/sessions/:id/pin', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const pinned = (req.body as { pinned?: unknown } | undefined)?.pinned;
    if (typeof pinned !== 'boolean') {
      res.status(HTTP_BAD_REQUEST).json(fail('pinned must be a boolean', API_CODE.BAD_REQUEST));
      return;
    }
    try {
      if (!interaction.setPinned(req.params.id, pinned)) {
        res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok({ sessionId: req.params.id, pinned }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/sessions/:id/title', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const title = (req.body as { title?: unknown } | undefined)?.title;
    if (typeof title !== 'string' || title.trim() === '' || title.length > 80) {
      res.status(HTTP_BAD_REQUEST).json(fail('title must be a non-empty string (≤80)', API_CODE.BAD_REQUEST));
      return;
    }
    try {
      if (!interaction.setTitle(req.params.id, title.trim())) {
        res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok({ sessionId: req.params.id, title: title.trim() }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  registerSessionAdminRoutes(router, requireGateway, sendWriteError);
}

/**
 * 对话录音 API（SessionsPage「对话」tab 数据源；一条发言 = 一条 utterance 记录）：
 * - GET /sessions/:id/utterances   会话内 utterance 列表（时间升序）
 * - GET /recordings/:file          音频文件流（:file = <uttId>.wav；Content-Type audio/wav，
 *                                  路径防穿越在 core 侧 audioFilePath 校验——解析结果必须落在
 *                                  recordings 根内且文件存在，否则 404）
 */
function registerRecordingRoutes(router: Router, gateway?: RecordingGateway): void {
  const requireGateway = (res: import('express').Response): RecordingGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_RECORDING_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/sessions/:id/utterances', (req, res) => {
    const recording = requireGateway(res);
    if (!recording) return;
    res.json(ok(recording.listUtterances(req.params.id)));
  });

  router.get('/recordings/:file', (req, res) => {
    const recording = requireGateway(res);
    if (!recording) return;
    const file = req.params.file;
    if (!file.endsWith('.wav')) {
      res.status(HTTP_NOT_FOUND).json(fail(`recording not found: ${file}`, API_CODE.NOT_FOUND));
      return;
    }
    const uttId = file.slice(0, -'.wav'.length);
    const absPath = recording.audioFilePath(uttId);
    if (absPath === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`recording not found: ${uttId}`, API_CODE.NOT_FOUND));
      return;
    }
    // Fail closed for old gateway implementations: never serve an unlabelled AI recording.
    if (recording.audioFileBytes === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail('recording label support unavailable; restart the server', API_CODE.INTERNAL));
      return;
    }
    try {
      const bytes = recording.audioFileBytes(uttId);
      if (bytes === undefined) {
        res.status(HTTP_NOT_FOUND).json(fail(`recording not found: ${uttId}`, API_CODE.NOT_FOUND));
        return;
      }
      sendRecordingBytes(req, res, Buffer.from(bytes));
    } catch (error) {
      sendWriteError(res, error);
    }
  });
}

/**
 * 会话导出 API（本地 zip 下载）：
 * - GET /sessions/:id/export   zip 下载（manifest.json 对齐 AgentBundle
 *   形状 + recordings/<uttId>.wav；STORE zip 见 zip.ts；音频绝对路径已在 core 侧
 *   防穿越校验，此处只读文件打包——读失败的音频条目跳过并记入 manifest 无关的
 *   响应头 X-Export-Skipped 计数，manifest 本身仍完整）。
 */
function registerSessionExportRoutes(router: Router, gateway?: SessionExportGateway): void {
  router.get('/sessions/:id/export', (req, res) => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_SESSION_EXPORT_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    try {
      const result = gateway.buildExport(req.params.id);
      if (result === undefined) {
        res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
        return;
      }
      const entries: ZipEntry[] = [
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(result.manifest, null, 2), 'utf8') },
      ];
      let skipped = 0;
      for (const audio of result.audioFiles) {
        try {
          if (audio.data === undefined) throw new Error('label-aware export unavailable');
          entries.push({ name: audio.zipPath, data: Buffer.from(audio.data) });
        } catch {
          skipped += 1; // 竞态删除/清理：跳过该音频，manifest 仍完整
        }
      }
      const zip = buildStoredZip(entries);
      // 文件名只保留安全字符（会话 id 形如 sess_xxxx / sess_xxxx-N，本就安全，这里兜底）
      const safeId = req.params.id.replace(/[^A-Za-z0-9._-]/g, '_');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="cpm-session-${safeId}.zip"`);
      if (skipped > 0) res.setHeader('X-Export-Skipped', String(skipped));
      res.send(zip);
    } catch (error) {
      sendWriteError(res, error);
    }
  });
}

/**
 * 会话推送 API（把一场会话推到外部对话库 / 语料库；目标由插件提供，见 @cpmo/protocol session-push.ts）：
 * - POST /sessions/:id/push   组包 → 交给当前装载的推送目标 → 回 SessionPushResult
 *   失败按 SessionPushError.kind 映射：session_not_found→404、disabled/not_configured→409、
 *   其余（auth_failed/unreachable/format_rejected/import_failed 与目标自有形态）→502
 *   （msg 即指路文案，前端 toast 直显）。
 *   **没装任何推送目标 → 503**：本发行就是没有这个能力，不是坏了。
 */
function registerSessionPushRoutes(router: Router, gateway?: SessionPushGateway): void {
  router.post('/sessions/:id/push', (req, res) => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_SESSION_PUSH_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    gateway
      .pushSession(req.params.id)
      .then((result) => {
        res.json(ok(result));
      })
      .catch((error: unknown) => {
        if (isSessionPushError(error)) {
          switch (error.kind) {
            case 'session_not_found':
              res.status(HTTP_NOT_FOUND).json(fail(error.message, API_CODE.NOT_FOUND));
              return;
            case 'disabled':
            case 'not_configured':
              // 请求合法但当前配置状态下无法生效（同 send 收尾语义的 409 用法）
              res.status(HTTP_CONFLICT).json(fail(error.message, API_CODE.CONFLICT));
              return;
            default:
              // auth_failed / unreachable / format_rejected / import_failed / 目标自有形态：上游侧失败
              res.status(HTTP_BAD_GATEWAY).json(fail(error.message, API_CODE.INTERNAL));
              return;
          }
        }
        sendWriteError(res, error);
      });
  });
}

/**
 * wire 台账 API（模型协议收发历史；媒体已摘要化，绝无原始 base64）：
 * - GET /wire/sessions                                  会话列表（新→旧）
 * - GET /wire/events?sessionId=&generation=&direction=&eventType=&sinceOrdinal=&limit=
 *       台账行（(generation, ordinal) 升序；limit 默认 200 上限 2000）
 * - GET /wire/stats?sessionId=                          单会话统计
 */
function registerWireRoutes(router: Router, gateway?: WireLedgerGateway): void {
  const requireGateway = (res: import('express').Response): WireLedgerGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_WIRE_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  /** 非负整数查询参数（非法回 undefined）。 */
  const nonNegativeInt = (raw: unknown): number | undefined => {
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  };

  router.get('/wire/sessions', (req, res) => {
    const wire = requireGateway(res);
    if (!wire) return;
    const limit = nonNegativeInt(req.query.limit);
    // ?surface=coding：只要 coding 前台发起的会话（coding-web 回灌上一会话用）；其它取值忽略
    const surface = req.query.surface === 'coding' ? ('coding' as const) : undefined;
    res.json(ok(wire.listSessions(limit !== undefined && limit > 0 ? Math.min(limit, WIRE_SESSIONS_MAX_LIMIT) : undefined, surface)));
  });

  router.get('/wire/sessions/lookup', (req, res) => {
    const wire = requireGateway(res);
    if (!wire) return;
    const coreSessionId = typeof req.query.coreSessionId === 'string' ? req.query.coreSessionId : '';
    if (coreSessionId === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('coreSessionId is required', API_CODE.BAD_REQUEST));
      return;
    }
    const found = wire.findSessionByCoreId(coreSessionId);
    if (found === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`no wire session for core session ${coreSessionId}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(found));
  });

  router.get('/wire/events', (req, res) => {
    const wire = requireGateway(res);
    if (!wire) return;
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId !== '' ? req.query.sessionId : undefined;
    if (sessionId === undefined) {
      res.status(HTTP_BAD_REQUEST).json(fail('sessionId is required', API_CODE.BAD_REQUEST));
      return;
    }
    const generation = nonNegativeInt(req.query.generation);
    const sinceOrdinal = nonNegativeInt(req.query.sinceOrdinal);
    const rawLimit = nonNegativeInt(req.query.limit);
    const direction =
      req.query.direction === 'up' || req.query.direction === 'down'
        ? (req.query.direction as WireDirection)
        : undefined;
    const eventType =
      typeof req.query.eventType === 'string' && req.query.eventType !== '' ? req.query.eventType : undefined;
    const filter: WireEventFilter = {
      sessionId,
      ...(generation !== undefined ? { generation } : {}),
      ...(direction !== undefined ? { direction } : {}),
      ...(eventType !== undefined ? { eventType } : {}),
      ...(sinceOrdinal !== undefined ? { sinceOrdinal } : {}),
      limit: rawLimit !== undefined && rawLimit > 0 ? Math.min(rawLimit, WIRE_EVENTS_MAX_LIMIT) : WIRE_EVENTS_DEFAULT_LIMIT,
    };
    res.json(ok(wire.listEvents(filter)));
  });

  router.get('/wire/stats', (req, res) => {
    const wire = requireGateway(res);
    if (!wire) return;
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId !== '' ? req.query.sessionId : undefined;
    if (sessionId === undefined) {
      res.status(HTTP_BAD_REQUEST).json(fail('sessionId is required', API_CODE.BAD_REQUEST));
      return;
    }
    res.json(ok(wire.stats(sessionId)));
  });
}

/**
 * 执行器 API（§9.5 审计与运行控制）：
 * - GET  /executor/runs?taskId=&limit=   审计记录（executor_runs 表，新→旧）
 * - POST /executor/kill/:runId           终止进行中的运行（已结束/不存在回 404）
 */
function registerExecutorRoutes(router: Router, gateway?: ExecutorGateway): void {
  const requireGateway = (res: import('express').Response): ExecutorGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_EXECUTOR_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/executor/runs', (req, res) => {
    const executor = requireGateway(res);
    if (!executor) return;
    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, EXECUTOR_QUERY_MAX_LIMIT) : undefined;
    const taskId = typeof req.query.taskId === 'string' && req.query.taskId !== '' ? req.query.taskId : undefined;
    res.json(ok(executor.listRuns(taskId, limit)));
  });

  router.post('/executor/kill/:runId', (req, res) => {
    const executor = requireGateway(res);
    if (!executor) return;
    const killed = executor.kill(req.params.runId);
    if (!killed) {
      res.status(HTTP_NOT_FOUND).json(fail(`run not running: ${req.params.runId}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ runId: req.params.runId, killed: true }));
  });
}

/**
 * 委派任务 API（brain 大脑）：
 * - GET  /tools/brain                    任务模型工具面元数据（BrainToolExecutor.listTools()：
 *                                        名称/描述/来源 builtin|dynamic|mcp/可用性按次现取——
 *                                        工具管理页「任务模型工具」区块数据源）
 * - POST /delegations/:id/stop           手动停止委派任务（中断 in-flight LLM + 杀执行器运行 +
 *                                        状态置 cancelled + 回填小脑 tool_result；
 *                                        已结束/不存在回 404 —— 语义同 executor kill）
 * - GET  /delegations/:id/messages?after=  中间消息增量拉取（v2 观察通道：seq > after，
 *                                        环形保留最近 128 条；任务不存在回 404）
 * - POST /delegations/:id/send {message}   mailbox 追加指令（v2：下一轮后台推理前以
 *                                        「【追加指令】…」注入；已终态/不存在回 404）
 */
/** 读工具可用性前等异步自检的上限（calculate 起一次 Python 通常 <100 ms；卡住时先回缓存值，自检在后台跑完）。 */
export const TOOL_AVAILABILITY_WAIT_MS = 2_500;

/** 等一个可能缺席的 Promise，最多 ms 毫秒；rejection 吞掉（只为拿更新的缓存值）。 */
export async function waitBounded(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (promise === undefined) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

function registerBrainRoutes(router: Router, gateway?: BrainGateway): void {
  const requireGateway = (res: import('express').Response): BrainGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  // 任务模型工具面元数据（内建/热注册/MCP 全量；可用性按次现取，密钥/依赖热生效）。
  // 路由字面量不与 /tools/dynamic、/tools/:name/switches 冲突（后者须带 /switches 尾段）。
  router.get('/tools/brain', async (_req, res) => {
    const brain = requireGateway(res);
    if (!brain) return;
    // 防御：运行中的进程加载的 @cpmo/core 若是加 listTools 前的旧构建，指路重启而不是裸 500
    if (typeof brain.listTools !== 'function') {
      res
        .status(HTTP_SERVICE_UNAVAILABLE)
        .json(fail('服务端进程是旧构建（无任务模型工具面元数据）：请 pnpm -r build 后重启 admin-server', API_CODE.INTERNAL));
      return;
    }
    // 要起进程自检的工具（calculate 的 Python）先刷新一次可用性，最多等 TOOL_AVAILABILITY_WAIT_MS；超时先回缓存值。
    // async 处理器的异常 Express 4 接不住（会变成未处理的 rejection 拖垮进程）：自己兜成 500
    try {
      await waitBounded(brain.refreshToolAvailability?.(), TOOL_AVAILABILITY_WAIT_MS);
      res.json(ok(brain.listTools()));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.post('/delegations/:id/stop', (req, res) => {
    const brain = requireGateway(res);
    if (!brain) return;
    const stopped = brain.stop(req.params.id);
    if (!stopped) {
      res.status(HTTP_NOT_FOUND).json(fail(`delegation not running: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ delegationId: req.params.id, stopped: true }));
  });

  router.get('/delegations/:id/messages', (req, res) => {
    const brain = requireGateway(res);
    if (!brain) return;
    const rawAfter = Number(req.query.after);
    const after = Number.isInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
    const messages = brain.messages(req.params.id, after);
    if (messages === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`delegation not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    // next：最后一条 seq（无新消息时回传 after 原值，调用方拿它继续增量轮询）
    const next = messages.length > 0 ? messages[messages.length - 1]!.seq : after;
    res.json(ok({ delegationId: req.params.id, after, next, messages }));
  });

  router.post('/delegations/:id/send', (req, res) => {
    const brain = requireGateway(res);
    if (!brain) return;
    const body = req.body as { message?: unknown } | undefined;
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (message === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('body.message 必填（要追加给后台任务的指令）', API_CODE.BAD_REQUEST));
      return;
    }
    const outcome = brain.send(req.params.id, message);
    if (!outcome.sent) {
      // 收尾拒绝（finalizing）→ 409：任务存在但已无下一次 LLM 请求点，reason 人话透传给前端 toast；
      // 其余（不存在/已终态）沿用 404 语义
      if (outcome.code === 'finalizing') {
        res.status(HTTP_CONFLICT).json(fail(outcome.reason ?? '任务正在收尾，追加指令无法生效', API_CODE.CONFLICT));
        return;
      }
      res
        .status(HTTP_NOT_FOUND)
        .json(
          fail(
            outcome.reason ?? `delegation not running: ${req.params.id}（已终态或不存在，追加指令无处生效）`,
            API_CODE.NOT_FOUND,
          ),
        );
      return;
    }
    res.json(ok({ delegationId: req.params.id, sent: true }));
  });
}

/**
 * 监控 API（architecture.md §12.5）：
 * - GET /metrics/summary?windowMs=       实时仪表盘摘要（P50/P95/P99 + 计数 + gauges）
 * - GET /metrics/alerts                  阈值告警（阈值走配置中心）
 * - GET /metrics/delegations?limit=      委派全链路 trace（逐段拆分，时间轴数据源）
 * - GET /metrics/timeline/:sessionId     会话时间轴回放
 * - GET /metrics/events?kind=&sessionId=&limit=  原始事件
 */
function registerMetricsRoutes(router: Router, gateway?: MetricsGateway): void {
  const requireGateway = (res: import('express').Response): MetricsGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_METRICS_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  /** 正整数查询参数（越界/非法回 undefined 用默认值）。 */
  const positiveInt = (raw: unknown, max: number): number | undefined => {
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return undefined;
    return Math.min(value, max);
  };

  router.get('/metrics/summary', (req, res) => {
    const metrics = requireGateway(res);
    if (!metrics) return;
    res.json(ok(metrics.summary(positiveInt(req.query.windowMs, METRICS_QUERY_MAX_WINDOW_MS))));
  });

  router.get('/metrics/alerts', (_req, res) => {
    const metrics = requireGateway(res);
    if (!metrics) return;
    res.json(ok(metrics.alerts()));
  });

  router.get('/metrics/delegations', (req, res) => {
    const metrics = requireGateway(res);
    if (!metrics) return;
    res.json(ok(metrics.delegations(positiveInt(req.query.limit, METRICS_QUERY_MAX_LIMIT))));
  });

  router.get('/metrics/timeline/:sessionId', (req, res) => {
    const metrics = requireGateway(res);
    if (!metrics) return;
    res.json(ok(metrics.timeline(req.params.sessionId)));
  });

  router.get('/metrics/events', (req, res) => {
    const metrics = requireGateway(res);
    if (!metrics) return;
    res.json(
      ok(
        metrics.recent({
          ...(typeof req.query.kind === 'string' && req.query.kind !== '' ? { kind: req.query.kind } : {}),
          ...(typeof req.query.sessionId === 'string' && req.query.sessionId !== ''
            ? { sessionId: req.query.sessionId }
            : {}),
          ...(positiveInt(req.query.limit, METRICS_QUERY_MAX_LIMIT) !== undefined
            ? { limit: positiveInt(req.query.limit, METRICS_QUERY_MAX_LIMIT) }
            : {}),
        }),
      ),
    );
  });
}

/**
 * 端到端回合 trace API（监控页「端到端回合」区块数据源）：
 * - GET /traces?limit=          最近 N 个回合（进行中在前 + otel 导出信息，外链渲染用）
 * - GET /traces/stats?windowMs= closure 五态计数与对话成功率
 *   （completed / (completed+interrupted+flushed+rejected)，superseded 不计入）
 * - GET /traces/:id             单条回合 span 树（id=回合 spanId；兼容旧 traceId。不存在 404）
 */
function registerTurnTraceRoutes(router: Router, gateway?: TurnTraceGateway): void {
  const requireGateway = (res: import('express').Response): TurnTraceGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_TRACES_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  const positiveInt = (raw: unknown, max: number): number | undefined => {
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return undefined;
    return Math.min(value, max);
  };

  router.get('/traces', (req, res) => {
    const traces = requireGateway(res);
    if (!traces) return;
    res.json(
      ok({
        generatedAt: Date.now(),
        otel: traces.otelInfo(),
        turns: traces.list(positiveInt(req.query.limit, TRACES_QUERY_MAX_LIMIT)),
      }),
    );
  });

  // 注意先于 /traces/:id 注册，防 'stats' 被吞成 :id
  router.get('/traces/stats', (req, res) => {
    const traces = requireGateway(res);
    if (!traces) return;
    res.json(ok(traces.stats(positiveInt(req.query.windowMs, METRICS_QUERY_MAX_WINDOW_MS))));
  });

  router.get('/traces/:id', (req, res) => {
    const traces = requireGateway(res);
    if (!traces) return;
    const turn = traces.get(req.params.id);
    if (!turn) {
      res.status(HTTP_NOT_FOUND).json(fail(`trace not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(turn));
  });
}

/** 配置导出文件的 JSON 缩进（与 scripts/export-config.mjs 一致）。 */
const JSON_EXPORT_INDENT = 2;

function registerConfigRoutes(router: Router, gateway?: ConfigGateway): void {
  /** 未接 core 时统一 503。 */
  const requireGateway = (res: import('express').Response): ConfigGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_CONFIG_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  /** 网关抛错 → ApiResponse：校验失败（含「由配置文件提供」拒写）400 / namespace 未注册 404。 */
  const sendGatewayError = (res: import('express').Response, error: unknown): void => {
    const name = (error as Error | null)?.name;
    if (error instanceof ConfigNamespaceNotFoundError || name === 'ConfigNamespaceNotFoundError') {
      res.status(HTTP_NOT_FOUND).json(fail((error as Error).message, API_CODE.NOT_FOUND));
      return;
    }
    if (error instanceof ConfigValidationError || name === 'ConfigValidationError') {
      res.status(HTTP_BAD_REQUEST).json(fail((error as Error).message, API_CODE.BAD_REQUEST));
      return;
    }
    res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
  };

  router.get('/config/registry', (_req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    res.json(ok(config.describeAll()));
  });

  /** 配置文件层信息：根路径 / 实际载入文件 / include 错误 / namespace / 被丢弃键。 */
  router.get('/config/source', (_req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    if (typeof config.source !== 'function') {
      res
        .status(HTTP_SERVICE_UNAVAILABLE)
        .json(fail('服务端进程是旧构建（无单文件配置层）：请 pnpm -r build 后重启 admin-server', API_CODE.INTERNAL));
      return;
    }
    res.json(ok(config.source()));
  });

  /**
   * 当前生效配置的脱敏导出（下载即配置文件模板；注意先于 /config/:namespace 注册，防 'export' 被吞成 :namespace）。
   * 不走 ApiResponse 壳：body 就是文件内容。HTTP 出口永远脱敏，没有带密钥的选项（本机要全量用 scripts/export-config.mjs）。
   */
  router.get('/config/export', (_req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    if (typeof config.exportConfig !== 'function') {
      res
        .status(HTTP_SERVICE_UNAVAILABLE)
        .json(fail('服务端进程是旧构建（无配置导出）：请 pnpm -r build 后重启 admin-server', API_CODE.INTERNAL));
      return;
    }
    try {
      const { document } = config.exportConfig();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${CONFIG_EXPORT_FILENAME}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(`${JSON.stringify(document, null, JSON_EXPORT_INDENT)}\n`);
    } catch (error) {
      sendGatewayError(res, error);
    }
  });

  router.get('/config/:namespace/history', (req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    try {
      res.json(ok(config.history(req.params.namespace)));
    } catch (error) {
      sendGatewayError(res, error);
    }
  });

  router.get('/config/:namespace', (req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    const descriptor = config.describe(req.params.namespace);
    if (!descriptor) {
      res.status(HTTP_NOT_FOUND).json(fail(`config namespace not found: ${req.params.namespace}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(descriptor));
  });

  /** 连通性真检测：body.values 为未保存草稿（可选），真发一次请求。 */
  router.post('/config/:namespace/check', (req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    // 防御：运行中的进程加载的 @cpmo/core 若是加检测能力前的旧构建，指路重启而不是裸 500
    if (typeof config.check !== 'function') {
      res
        .status(HTTP_SERVICE_UNAVAILABLE)
        .json(fail('服务端进程是旧构建（无检测能力）：请 pnpm -r build 后重启 admin-server', API_CODE.INTERNAL));
      return;
    }
    const body = req.body as { values?: Record<string, unknown> } | undefined;
    const draft = body?.values;
    if (draft !== undefined && (typeof draft !== 'object' || draft === null || Array.isArray(draft))) {
      res.status(HTTP_BAD_REQUEST).json(fail('body.values must be an object', API_CODE.BAD_REQUEST));
      return;
    }
    config
      .check(req.params.namespace, draft)
      .then((result) => res.json(ok(result)))
      .catch((error) => sendGatewayError(res, error));
  });

  router.put('/config/:namespace', (req, res) => {
    const config = requireGateway(res);
    if (!config) return;
    const body = req.body as ConfigUpdateRequest | undefined;
    if (!body || typeof body.values !== 'object' || body.values === null || Array.isArray(body.values)) {
      res.status(HTTP_BAD_REQUEST).json(fail('body must be { values: object }', API_CODE.BAD_REQUEST));
      return;
    }
    try {
      res.json(ok(config.update(req.params.namespace, body.values)));
    } catch (error) {
      sendGatewayError(res, error);
    }
  });
}
