/**
 * CPM-o Desktop 壳子入口 —— 单 Node 进程，Cordis 插件容器。
 *
 * 装配顺序：SQLite service → AgentBus service → 扫描 src/plugins 逐个装载 → ctx.start()。
 * 卸载顺序（stop）：插件按装载的**逆序**逐个卸载（后装的依赖先装的，先拆依赖方），再停壳子服务，最后关库——
 * 插件卸载时还要落最后一段数据（转写残段、录音收段、wire 媒体桶），库必须活到它们全部卸完。
 */
import path from 'node:path';
import { Context } from 'cordis';
import { loadPlugins, type LoadedPlugin } from './plugin-loader';
import { AgentBusService } from './services/agent-bus';
import { ContentBlockStore } from './services/content-blocks';
import { ExecutorService, type ExecutorServiceConfig } from './services/executor';
import { SqliteService, type SqliteConfig } from './services/sqlite';

export * from './constants';
export * from './plugin-loader';
export * from './services/sqlite';
export * from './services/agent-bus';
// 配置文件层（config.json + $include；配置文件 > GUI/DB > 代码默认）
export * from './services/config';
export * from './services/configurable';
export * from './services/config-redact';
export * from './services/executor';
export * from './services/executor-drivers';
export * from './services/wire-ledger';
export * from './services/trace-log';
// 内容块存储（大段代码/文件编辑/超长正文的「存储块 + 展示卡」；独立于 card 通路）
export * from './services/content-blocks';
// 会话导出（GET /sessions/:id/export：本地 zip 下载，manifest 对齐 AgentBundle 形状）
export * from './services/session-export';
// 会话回放（GET /sessions/:id/transcript 与 /task-events：直接读落库数据，重启 / 对话结束后可回放）
export * from './services/session-replay';
export { SessionTranscriptCenter, TranscriptAggregator, listSessionTranscript } from './plugins/session-transcript';
export { MetricsCenter, createMetricsGateway, computeStats, metricsConfigSpec } from './plugins/metrics';
// 端到端回合 trace（监控页「端到端回合」区块数据源）+ OTel 导出
export {
  TurnTraceCenter,
  createTurnTraceGateway,
  formatTraceparent,
  newSpanId,
  newTraceId,
  traceIdOfTraceparent,
} from './plugins/turn-trace';
export { OtelExportCenter, otelConfigSpec, type OtelPluginConfig } from './plugins/otel';
export { TopologyCenter, createTopologyGateway } from './plugins/topology';
export { AgentRunnerCenter, createAgentRunnerGateway, agentRunnerConfigSpec } from './plugins/agent-runner';
export { McpCenter, createMcpGateway, mcpConfigSpec, type McpServerEntry } from './plugins/mcp';
export { ForkHub, ForkSettings, forkConfigSpec, type ForkFrame, type ForkTrack } from './plugins/fork';
// 外观（界面风格 + 配色 + 透明度；admin-server 桌面外观行与前端 palettes.ts 共用这里的方案词表与明暗口径）
export {
  APPEARANCE_NAMESPACE,
  APPEARANCE_PALETTE_IDS,
  APPEARANCE_THEMES,
  APPEARANCE_TRANSPARENCY_MAX,
  APPEARANCE_TRANSPARENCY_MIN,
  AppearanceSettings,
  DARK_PALETTE_IDS,
  DEFAULT_APPEARANCE_PALETTE,
  DEFAULT_APPEARANCE_THEME,
  DEFAULT_APPEARANCE_TRANSPARENCY,
  appearanceConfigSpec,
  isAppearancePaletteId,
  isAppearanceTheme,
  isDarkPalette,
  normalizeTransparency,
  tidyStoredAppearance,
  tidyStoredTransparency,
  type AppearancePaletteId,
  type AppearanceTheme,
  type DarkPaletteId,
} from './plugins/appearance';
// 桌宠（docs/desktop-pet.md §2：pet 配置面；admin-server 桌宠行按结构读 ctx.pet.shellState()，不经这里）
export {
  DEFAULT_PET_MOUSE_SCHEME,
  DEFAULT_PET_PIN_MODE,
  DEFAULT_PET_ROLE,
  DEFAULT_PET_SCALE,
  DEFAULT_PET_UI_SCALE,
  PET_MOUSE_SCHEMES,
  PET_NAMESPACE,
  PET_PIN_MODES,
  PET_ROLE_MAX_LENGTH,
  PET_SCALE_MAX,
  PET_SCALE_MIN,
  PET_UI_SCALE_MAX,
  PET_UI_SCALE_MIN,
  PetSettings,
  isPetMouseScheme,
  isPetPinMode,
  petConfigSpec,
  tidyStoredPet,
  type PetMouseScheme,
  type PetPinMode,
  type PetShellState,
} from './plugins/pet';
export {
  CuaCenter,
  createCuaGateway,
  cuaConfigSpec,
  CUA_NAMESPACE,
  CUA_LIVE_TOOL_NAMES,
  cuaPlannerToolDefs,
  cuaPromptLanguage,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_O5_PROMPT_EN,
  CUA_PLANNER_TOOL_DEFS,
  CUA_PLANNER_TOOL_DEFS_EN,
  CuaHelperClient,
  resolveHelperBinPath,
  CuaRunner,
  CuaPlanStream,
  textSimilarity,
  type CuaStatus,
  type CuaLiveSession,
  type CuaLiveToolCall,
  type CuaLiveCallOutcome,
} from './plugins/cua';
// 语音模型（MiniCPM-o 5.5）部署原生配方网关（POST /o5/native-recipe：设置页「拉取部署原生配方」数据源）
export { O5Adapter, createO5RecipeGateway, o5ConfigSpec, filterForegroundTools } from './plugins/o5-adapter';
export {
  InteractionBridgeCenter,
  createInteractionBridgeGateway,
  interactionConfigSpec,
  FOREGROUND_TOOLS,
  // 评测 / 运行档位在回路上的读取面（eval-bridge 用）：已解析档位 + 后台硬拒的回填字面量
  getDuplexProfile,
  BACKEND_DISABLED_BACKFILL,
  BACKEND_DISABLED_REASON,
  backendDisabled,
} from './plugins/interaction-bridge';
// 评测前门（本机监听 /eval/<profile>/…）：admin-server 只做路由 / 鉴权 / 握手，会话由 core 接管
export {
  EvalServeCenter,
  createEvalServeGateway,
  evalServeConfigSpec,
  EVAL_SERVE_NAMESPACE,
  EVAL_SERVE_BUSY_CLOSE_CODE,
  type EvalServeGateway,
  type ServerFaceProtocol,
} from './plugins/eval-serve';
// 评测 / 运行档位（full / frontend-only / duplex-only）：类型、默认档位与纯函数解析，eval-bridge 与评测前门共用
export {
  AGENT_MODES,
  DEFAULT_EVAL_PROFILES,
  DEFAULT_EVAL_PROFILE_NAMES,
  PURE_LOCAL_FOREGROUND_TOOLS,
  isValidEvalProfileName,
  mergeEvalProfiles,
  resolveEvalProfile,
  type AgentMode,
  type EvalProfile,
  type EvalProfileSpec,
} from './plugins/interaction-bridge/eval-profiles';
export {
  PerceptionCenter,
  createPerceptionGateway,
  perceptionConfigSpec,
  perceptionModelPaths,
} from './plugins/perception';
// 对话录音（utterances 落库 + WAV 文件；SessionsPage「对话」tab 数据源）
export {
  RecordingCenter,
  createRecordingGateway,
  recordingConfigSpec,
  VadSegmenter,
  pcm16WavBytes,
  writePcm16Wav,
  type RecordingPluginConfig,
  type VadOptions,
  type VadSegment,
} from './plugins/recording';
export { AsrCenter, ASR_LOCAL_MODELS, asrConfigSpec, createAsrGateway, type AsrPluginConfig } from './plugins/asr';
// 音色库（GET/POST/PATCH/DELETE /voices：设置 › 音色；o5-adapter.voice 选用）
export { VoiceLibrary, VoiceLibraryError, convertToWav, createVoiceLibraryGateway, normalizeVoiceAudio, trimRange, voicedSeconds } from './plugins/voice-library';
export { PhotoAlbum, PhotoSaveError, createPhotoAlbumGateway } from './plugins/photo-album';
// 浏览器伴读（本机 WS 服务等 Chrome 扩展连入；admin-server /reading-companion/status 与「导出扩展」走它的网关）
export {
  ReadingCompanionCenter,
  ReadingCompanionError,
  createReadingCompanionGateway,
  isReadingCompanionError,
  readingCompanionConfigSpec,
} from './plugins/reading-companion';
export { SpeakerLockCenter, speakerLockConfigSpec, createSpeakerLockGateway, type SpeakerSegmentResult } from './plugins/speaker-lock';
export { SearchCenter, searchConfigSpec, createSearchEmbeddingGateway } from './plugins/search';
export {
  SessionRotationCenter,
  createSessionRotationGateway,
  rotationConfigSpec,
  type RotationConfig,
  type SessionRotationService,
} from './plugins/session-rotation';
// 会话推送目标的装载接缝（契约 @cpmo/protocol session-push.ts）：
// 具体目标由插件 provide 到 ctx.sessionPush，这里只给管理面一个「现取」的入口；
// 本发行没装任何目标时恒为 undefined，管理面据此不接那条路由、界面隐藏入口。
export * from './services/session-push';
// 管理面写网关（tech-doc 缺口"管理面写接口缺失"：admin-server 注入用）
export { RuleGate, createRuleGateway, ruleGateConfigSpec } from './plugins/rule-gate';
// 记忆网关（GET /memory 实况总览 + GET /memory/search 混合检索）
export { MemoryCenter, createMemoryGateway, memoryConfigSpec, type MemoryL1Item, type MemoryL2Item } from './plugins/memory';
export { ForegroundMemoryCenter, foregroundMemoryConfigSpec, type TextCompressor, type CompactInput } from './plugins/foreground-memory';
export { ForegroundArchive, restoreArchivePayload, type ArchiveRecord } from './plugins/foreground-archive';
export { BrainCenter, createBrainGateway, brainConfigSpec, type DelegateTask, type DelegateTaskStatus } from './plugins/brain';
export { CronCenter, createCronGateway, type CronJob, type CronJobInput } from './plugins/cron';
export { TodoCenter, createTodoGateway, todoStatusSchema, type TodoItem, type TodoStatus } from './plugins/todo';
export { CanvasCenter, createCanvasGateway, createCanvasTools, canvasConfigSpec } from './plugins/canvas';
export {
  ToolRegistry,
  createToolAdminGateway,
  dynamicToolManifestSchema,
  toolRegistryConfigSpec,
  toolsConfigSpec,
} from './plugins/tool-registry';
export {
  ToolflowCenter,
  createToolflowGateway,
  toolFlowSchema,
  type ToolFlow,
  type ToolFlowInput,
} from './plugins/toolflow';

export interface AppOptions {
  /** SQLite 库文件路径（':memory:' 用于测试）。 */
  dbPath?: string;
  /** 插件目录（默认与本文件同级的 plugins/）。 */
  pluginsDir?: string;
  /** 执行器工作区根目录（默认 data/workspaces；测试指到临时目录）。 */
  workspacesRoot?: string;
  /** 根配置文件路径（支持 $include；文件里写了的键优先于 GUI/DB，并在设置页锁定）。默认 CPM_CONFIG_FILE 或 ~/.cpm-harness/config.json。 */
  configFile?: string;
  /**
   * 额外直接装载的插件模块（在目录扫描到的插件之后、按给定顺序装载；卸载同样走逆序）。
   * 测试用：vitest 里目录扫描 require 不了 .ts 源码，用它把指定插件按真实的装载 / 卸载顺序拉起来。
   */
  pluginModules?: ReadonlyArray<{ name?: string; apply: (ctx: Context, config?: unknown) => void }>;
  /** 按目录名跳过不装载的插件（eval-bridge 模式：perception / pet 等依赖浏览器端口的感知链不起）。 */
  excludePlugins?: readonly string[];
}

export interface App {
  ctx: Context;
  plugins: LoadedPlugin[];
  stop: () => Promise<void>;
}

export async function createApp(options: AppOptions = {}): Promise<App> {
  const ctx = new Context();
  const sqliteConfig: SqliteConfig = options.dbPath !== undefined ? { path: options.dbPath } : {};
  ctx.plugin(SqliteService, sqliteConfig);
  ctx.plugin(AgentBusService);
  // 内容块存储（编号/落库/绑定）：纯 DB 读写，无配置面，随壳子常驻
  ctx.plugin(ContentBlockStore);
  const executorConfig: ExecutorServiceConfig =
    options.workspacesRoot !== undefined ? { workspacesRoot: options.workspacesRoot } : {};
  ctx.plugin(ExecutorService, executorConfig);
  // 根配置路径落 ctx（config-center 装载时递归读取 $include；未传则回退 CPM_CONFIG_FILE / 默认路径）
  ctx.configFile = options.configFile;
  const pluginsDir = options.pluginsDir ?? path.join(__dirname, 'plugins');
  const plugins = loadPlugins(ctx, pluginsDir, options.excludePlugins !== undefined ? { exclude: options.excludePlugins } : {});
  // 装载过的插件模块（按装载顺序；require 有缓存，拿到的就是 loadPlugins 装载的那个模块对象）——卸载时逆序逐个卸
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const modules: Array<Parameters<Context['plugin']>[0]> = plugins.map((plugin) => require(plugin.dir) as Parameters<Context['plugin']>[0]);
  for (const mod of options.pluginModules ?? []) {
    ctx.plugin(mod as Parameters<Context['plugin']>[0]);
    plugins.push({ dir: '', name: mod.name ?? 'anonymous' });
    modules.push(mod as Parameters<Context['plugin']>[0]);
  }
  await ctx.start();
  // 总线消息全量落库审计（Fork copy#3 的观测面之一）
  ctx.bus.subscribe('*', (message) => {
    ctx.sqlite.db
      .prepare(
        `INSERT OR IGNORE INTO bus_messages
         (id, topic, priority, summary, body_ref, source, session_id, session_copy_id, hop, max_hop, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.topic,
        message.priority,
        message.summary,
        message.body_ref ?? null,
        message.source,
        message.session_id ?? null,
        message.session_copy_id ?? null,
        message.hop,
        message.max_hop,
        message.created_at,
      );
  }, { subscriber: 'bus-audit' });
  return {
    ctx,
    plugins,
    stop: async () => {
      const sqlite = ctx.get('sqlite');
      // 插件逆序卸载：每个插件的 dispose 钩子（收束残段 / 收段 / 冲刷）在库和其余服务都还在时跑完
      for (const mod of [...modules].reverse()) {
        try {
          ctx.registry.delete(mod as Parameters<typeof ctx.registry.delete>[0]);
        } catch {
          // 单个插件卸载出错不拦后面的（与 Cordis 自身的 dispose 一样只吞不抛）
        }
      }
      await ctx.stop();
      // 全部卸完才关库（SqliteService 自己的 dispose 也会推迟关库，这里 close 幂等）
      sqlite?.close();
    },
  };
}

// 直接运行：pnpm start / node dist/index.js
if (require.main === module) {
  createApp()
    .then((app) => {
      // eslint-disable-next-line no-console
      console.log(`CPM-o Desktop core started, plugins: ${app.plugins.map((plugin) => plugin.name).join(', ')}`);
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('CPM-o Desktop core failed to start:', error);
      process.exitCode = 1;
    });
}
export {
  UserPromptCenter,
  createAskUserTool,
  createUserPromptGateway,
  describeToolAction,
  permissionConfigSpec,
  PERMISSION_TIERS,
  type PermissionTier,
} from './plugins/user-prompt';
