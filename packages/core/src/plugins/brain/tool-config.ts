/**
 * brain-tools 配置面 —— 任务模型内建工具的独立配置（逐工具开关 + 端点与密钥）。
 *
 * - 逐工具开关（common 档，默认全开；浏览器伴读的三个 page* 开关默认关——要先装好伴读扩展，
 *   翻译还会把网页正文发给任务模型端点）：disabled 的工具**从 ReAct 工具列表整个剔除**
 *   （definitions() 不下发——省 token、模型不会误调），availability 显示「已停用
 *   （brain-tools 开关）」；热生效 = 下一轮 LLM 请求取新值（与全站配置纪律一致）。
 *   shell/run_agent 等的既有插件级 enabled 仍独立生效：两层与——工具开关是细粒度
 *   启停，插件开关是模块消融。
 * - 端点与密钥（advanced 档）：webSearchProvider（降级链模式）、tavilyEndpoint（可换
 *   自建/代理地址）、tavilyApiKey（解析链：brain-tools.tavilyApiKey > 旧 brain.tavilyApiKey
 *   兼容保留 > 环境变量 TAVILY_API_KEY）、serperApiKey/braveApiKey（web_search 降级链，
 *   环境变量 SERPER_API_KEY/BRAVE_API_KEY 兜底）、readWebTimeoutMs。全部按次现取
 *   （resolve* helpers），页面改完即热生效。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import {
  ENV_BRAVE_API_KEY,
  ENV_SERPER_API_KEY,
  ENV_TAVILY_API_KEY,
  READ_WEB_TIMEOUT_MS,
  TAVILY_ENDPOINT,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec, resolveSecret } from '../../services/configurable';
import type { ConfigService } from '../../services/config';
import type { WebSearchMode } from './web-search';

/** 搜索工具「结构化结果产卡」开关（brain-tools.searchCardEnabled）按次现取。 */
export function resolveSearchCardEnabled(service: ConfigService | undefined): boolean {
  return service?.get<boolean>(BRAIN_TOOLS_NAMESPACE, 'searchCardEnabled', true) !== false;
}

/** brain-tools 配置 namespace（工具管理页开关写入面 / settings?ns= 直达）。 */
export const BRAIN_TOOLS_NAMESPACE = 'brain-tools';

/**
 * 内建工具名 → 逐工具开关字段名（与 BrainToolExecutor 现注册的内建清单一一对应；
 * todo_upsert/todo_list 共用 todoEnabled——一个中心一个开关）。
 */
export const BRAIN_TOOL_SWITCHES = {
  shell: 'shellEnabled',
  run_agent: 'runAgentEnabled',
  agent_status: 'runAgentEnabled',
  agent_run_detail: 'runAgentEnabled',
  cancel_agent: 'runAgentEnabled',
  scan_local_agents: 'runAgentEnabled',
  run_subtask: 'runSubtaskEnabled',
  subtask_status: 'runSubtaskEnabled',
  subtask_detail: 'runSubtaskEnabled',
  cancel_subtask: 'runSubtaskEnabled',
  finish: 'finishEnabled',
  front_dynamic_tool: 'frontDynamicToolEnabled',
  calculate: 'calculateEnabled',
  web_search: 'webSearchEnabled',
  read_web: 'readWebEnabled',
  file_read: 'fileReadEnabled',
  file_write: 'fileWriteEnabled',
  open_path: 'openPathEnabled',
  search_memory: 'searchMemoryEnabled',
  todo_upsert: 'todoEnabled',
  todo_list: 'todoEnabled',
  cron_schedule: 'cronEnabled',
  note_save: 'noteEnabled',
  memory_l1_update: 'memoryL1Enabled',
  view_memory_media: 'viewMemoryMediaEnabled',
  publish_content_block: 'publishContentBlockEnabled',
  find_tools: 'findToolsEnabled',
  map_search: 'mapSearchEnabled',
  // 浏览器伴读（page-tools.ts）：读长文 + 备剧本共用 pageReadEnabled，代操作 + 标签页共用 pageActEnabled
  page_section_read: 'pageReadEnabled',
  page_tour_prepare: 'pageReadEnabled',
  page_translate: 'pageTranslateEnabled',
  page_act: 'pageActEnabled',
  page_tabs: 'pageActEnabled',
} as const satisfies Record<string, string>;

/** 逐工具开关字段名全集（spec 字段与映射值一致性由单测把关）。 */
export type BrainToolSwitchKey = (typeof BRAIN_TOOL_SWITCHES)[keyof typeof BRAIN_TOOL_SWITCHES];

/** 开关 uiHint 的统一 help（剔除语义 + 热生效口径写一处）。 */
const switchHelp = (what: string): string =>
  `${what}。关闭后从 ReAct 工具列表整个剔除（模型看不到、省 token），下一轮后台推理请求生效。`;

const switchField = z.boolean();

export const brainToolsConfigSpec = defineConfigSpec({
  namespace: BRAIN_TOOLS_NAMESPACE,
  label: '任务模型工具',
  description:
    '任务模型（后台 ReAct）内建工具的独立配置：逐工具开关（disabled 即从工具列表剔除，热生效）+ 各工具端点与密钥。',
  schema: z.object({
    /** 总开关自定义语义：关闭 = 逐工具开关整体失效（全部工具照常暴露），非「工具全停」。 */
    enabled: z.boolean(),
    shellEnabled: switchField,
    runAgentEnabled: switchField,
    runSubtaskEnabled: switchField,
    finishEnabled: switchField,
    frontDynamicToolEnabled: switchField,
    calculateEnabled: switchField,
    webSearchEnabled: switchField,
    readWebEnabled: switchField,
    fileReadEnabled: switchField,
    fileWriteEnabled: switchField,
    openPathEnabled: switchField,
    searchMemoryEnabled: switchField,
    todoEnabled: switchField,
    cronEnabled: switchField,
    noteEnabled: switchField,
    memoryL1Enabled: switchField,
    viewMemoryMediaEnabled: switchField,
    publishContentBlockEnabled: switchField,
    findToolsEnabled: switchField,
    mapSearchEnabled: switchField,
    /** 浏览器伴读三个开关（默认关）。 */
    pageReadEnabled: switchField,
    pageTranslateEnabled: switchField,
    pageActEnabled: switchField,
    /**
     * MCP 工具按需装载：开（默认）= MCP server 发现的工具不随每轮 chat 下发完整定义，只进 find_tools 索引，
     * 模型找到后在该任务内激活；关 = 旧行为（全部 MCP 工具每轮都带 schema——server 多时会撑爆小上下文模型）。
     */
    mcpToolsDeferred: z.boolean(),
    /** 允许空串 = 用默认端点（resolver 侧兜底常量）。 */
    tavilyEndpoint: z.string(),
    tavilyApiKey: z.string(),
    /** web_search 降级链模式：auto=按已配 key 依次降级；指定服务商缺 key 自动回退 auto。 */
    webSearchProvider: z.enum(['auto', 'tavily', 'serper', 'brave', 'anysearch_free']),
    serperApiKey: z.string(),
    braveApiKey: z.string(),
    readWebTimeoutMs: z.number().int().min(1),
    /** 搜索工具命中「结构化、值得展示」结果时产出展示卡片（默认开；关闭后搜索工具不加 card）。 */
    searchCardEnabled: z.boolean(),
  }),
  defaults: {
    enabled: true,
    shellEnabled: true,
    runAgentEnabled: true,
    runSubtaskEnabled: true,
    finishEnabled: true,
    frontDynamicToolEnabled: true,
    calculateEnabled: true,
    webSearchEnabled: true,
    readWebEnabled: true,
    fileReadEnabled: true,
    fileWriteEnabled: true,
    openPathEnabled: true,
    searchMemoryEnabled: true,
    todoEnabled: true,
    cronEnabled: true,
    noteEnabled: true,
    memoryL1Enabled: true,
    viewMemoryMediaEnabled: true,
    publishContentBlockEnabled: true,
    findToolsEnabled: true,
    mapSearchEnabled: true,
    pageReadEnabled: false,
    pageTranslateEnabled: false,
    pageActEnabled: false,
    mcpToolsDeferred: true,
    tavilyEndpoint: TAVILY_ENDPOINT,
    tavilyApiKey: '',
    webSearchProvider: 'auto' as const,
    serperApiKey: '',
    braveApiKey: '',
    readWebTimeoutMs: READ_WEB_TIMEOUT_MS,
    searchCardEnabled: true,
  },
  uiHints: {
    enabled: {
      label: '启用逐工具开关',
      help: '本配置面的总开关：关闭后下方逐工具开关整体失效（全部内建工具照常暴露给任务模型）；密钥与端点解析不受影响。',
      tier: 'advanced',
    },
    shellEnabled: { label: 'shell（本机命令）', help: switchHelp('执行器 local 驱动的命令执行'), tier: 'common' },
    runAgentEnabled: {
      label: 'run_agent（子智能体）',
      help: switchHelp('派发三方 CLI 子智能体干重活；查询与管理工具 agent_status / agent_run_detail / cancel_agent / scan_local_agents 共用此开关'),
      tier: 'common',
    },
    runSubtaskEnabled: {
      label: 'run_subtask（子任务）',
      help: switchHelp('派子任务：用后台自己的模型和工具独立完成一个子目标；查询与管理工具 subtask_status / subtask_detail / cancel_subtask 共用此开关（另受「任务模型 › 子任务」总开关管）'),
      tier: 'common',
    },
    finishEnabled: {
      label: 'finish（显式收尾）',
      help: switchHelp('让任务模型主动交结论、结束本次后台任务；关闭后回退为「某轮不再调工具」自然收尾'),
      tier: 'common',
    },
    frontDynamicToolEnabled: {
      label: 'front_dynamic_tool（前台动态工具）',
      help: switchHelp('扫描动态工具并将已审核、已激活的工具发布到前台工具面'),
      tier: 'common',
    },
    calculateEnabled: { label: 'calculate（受限计算）', help: switchHelp('独立 Python 进程执行精确数值与日期时间计算'), tier: 'common' },
    webSearchEnabled: { label: 'web_search（联网搜索）', help: switchHelp('多服务商联网搜索（Tavily→Serper→Brave→免 key AnySearch 自动降级）'), tier: 'common' },
    readWebEnabled: { label: 'read_web（网页读取）', help: switchHelp('网页正文提取'), tier: 'common' },
    fileReadEnabled: { label: 'file_read（工作区读）', help: switchHelp('任务工作区文件读取'), tier: 'common' },
    fileWriteEnabled: { label: 'file_write（工作区写）', help: switchHelp('任务工作区文件写入'), tier: 'common' },
    openPathEnabled: { label: 'open_path（桌面打开）', help: switchHelp('在用户电脑用默认应用打开网址/工作区文件（写完 HTML 直接打开）；无头环境自动不可用'), tier: 'common' },
    searchMemoryEnabled: { label: 'search_memory（记忆检索）', help: switchHelp('记忆库混合检索（BM25+向量 RRF）'), tier: 'common' },
    todoEnabled: { label: 'todo（待办）', help: switchHelp('todo_upsert 与 todo_list 两个工具共用此开关'), tier: 'common' },
    cronEnabled: { label: 'cron_schedule（定时任务）', help: switchHelp('创建定时/一次性任务'), tier: 'common' },
    noteEnabled: { label: 'note_save（笔记存档）', help: switchHelp('笔记/知识沉淀存档'), tier: 'common' },
    memoryL1Enabled: { label: 'memory_l1_update（长期记忆写入）', help: switchHelp('长期记忆事件写入'), tier: 'common' },
    viewMemoryMediaEnabled: { label: 'view_memory_media（查看记忆素材）', help: switchHelp('把记忆里的照片、录音、原始存档画面帧交给任务模型查看（需要模型支持图像输入）'), tier: 'common' },
    publishContentBlockEnabled: {
      label: 'publish_content_block（大段内容卡片登记）',
      help:
        switchHelp('把大段代码/文件改动/长文登记成展示卡片（前台用 show_card 填 tool_call_id 展示）') +
        '前台侧还要开 o5-adapter 的「大段内容卡片开关（show_card 承接）」才能展示；只登记不展示时卡片留在库里，不打扰用户。',
      tier: 'common',
    },
    findToolsEnabled: {
      label: 'find_tools（按需工具检索）',
      help: switchHelp('按关键词在「按需装载」的工具索引（MCP server 发现的工具等）里找工具并在本任务内激活；关掉后按需工具只能靠模型直接点名'),
      tier: 'common',
    },
    mapSearchEnabled: {
      label: 'map_search（高德地图）',
      help:
        switchHelp('高德地点搜索与两地驾车 / 步行路线（距离、用时），结果地图卡片直接显示在屏幕上；Key 用「会话接入 › 高德 Web 服务 API Key」') +
        '前台的同名工具另由语音模型的 map_search 开关管。',
      tier: 'common',
    },
    pageReadEnabled: {
      label: 'page_section_read / page_tour_prepare（伴读·读长文与备剧本）',
      help:
        switchHelp('浏览器伴读：列出用户当前网页长文的段落（每段带编号），并备好讲解剧本，前台 page_tour start 不带编号即用它；要先在「设置 › 浏览器伴读」启用浏览器伴读并装好扩展') +
        '默认关。',
      tier: 'common',
    },
    pageTranslateEnabled: {
      label: 'page_translate（伴读·网页翻译）',
      help:
        switchHelp('浏览器伴读：用任务模型把当前网页的段落译好、译文插在原文下面，只在用户明确要求翻译时调用；网页正文会发给任务模型端点（可能是云端）') +
        '默认关。',
      tier: 'common',
    },
    pageActEnabled: {
      label: 'page_act / page_tabs（伴读·代操作）',
      help:
        switchHelp('浏览器伴读：在用户当前网页上点击、填输入框、滚动到某处，以及列出、切换、打开标签页；中风险，即使在「标准」档也先弹授权卡') +
        '默认关。',
      tier: 'common',
    },
    mcpToolsDeferred: {
      label: 'MCP 工具按需装载',
      help:
        '开（默认）：MCP server 发现的工具不随每轮后台推理下发完整 schema，只以「名字 + 一句描述」进 find_tools 索引，模型找到后才在该任务内带上定义——' +
        '接入再多 server 工具段也不膨胀（10-09 实测 13 个 server 约 8 万 token，直接超出 8k 上下文的任务模型）。' +
        '关：全部 MCP 工具每轮都带 schema（旧行为）。变更对下一轮后台推理生效（已连接的 server 会按新口径重新注册）。',
      tier: 'advanced',
    },
    tavilyEndpoint: {
      label: 'Tavily 搜索端点',
      help: `web_search 降级链 Tavily 家的 POST 端点，可换自建/代理地址；留空回默认 ${TAVILY_ENDPOINT}。`,
      tier: 'advanced',
    },
    tavilyApiKey: {
      label: 'Tavily API Key',
      help:
        'web_search 降级链首选服务商（AI 摘要型），明文存本地 SQLite（单机库）。解析链：此处 > 旧 brain.tavilyApiKey（已迁移，兼容保留）> 环境变量 TAVILY_API_KEY；全空时 web_search 跳过 Tavily 走后续降级链（最终免 key AnySearch 兜底，工具始终可用）。',
      tier: 'advanced',
      secret: true,
    },
    webSearchProvider: {
      label: 'web_search 服务商',
      help:
        'auto（默认）=按已配 key 依次 Tavily→Serper→Brave，空结果/报错/限流继续下一家，最后免 key AnySearch 兜底；' +
        '指定服务商时缺 key 回退 auto，失败或空结果仍走 AnySearch 兜底。',
      tier: 'advanced',
    },
    serperApiKey: {
      label: 'Serper API Key',
      help:
        'web_search 降级链第二家（google.serper.dev，Google 原生结果）。解析链：此处 > 环境变量 SERPER_API_KEY。',
      tier: 'advanced',
      secret: true,
    },
    braveApiKey: {
      label: 'Brave Search API Key',
      help: 'web_search 降级链第三家（api.search.brave.com 独立索引）。解析链：此处 > 环境变量 BRAVE_API_KEY。',
      tier: 'advanced',
      secret: true,
    },
    readWebTimeoutMs: {
      label: 'read_web 超时（ms）',
      help: `read_web 网页抓取超时；大页面/慢站可调大（默认 ${READ_WEB_TIMEOUT_MS}）。`,
      tier: 'advanced',
    },
    searchCardEnabled: {
      label: '搜索卡片（结构化结果展示）',
      help: 'web_search 命中「结构化、值得展示」的结果时产出一张展示卡片交给浏览器渲染（列表等）。默认开；关闭后搜索工具只回文本，不产卡片。',
      tier: 'advanced',
    },
  },
});

/** 工具开关裁决（BrainToolExecutor gate 的返回形状）。 */
export interface BrainToolGateDecision {
  /** brain-tools 逐工具开关字段名（写 PUT /api/v1/config/brain-tools 用）。 */
  switchKey: string;
  /** false = 从 ReAct 工具列表剔除 + 执行折叠为「已停用」回填。 */
  enabled: boolean;
  /** 开关所在的配置 namespace（缺省 brain-tools；如 run_subtask 由 brain.subtaskEnabled 总开关管）。 */
  namespace?: string;
}

/**
 * brain-tools 配置面持有者（BrainCenter 构造时装配一次）：
 * 注册 spec、种子默认值，并给 BrainToolExecutor 提供逐工具开关裁决。
 */
export class BrainToolSettings extends ConfigurablePlugin<typeof brainToolsConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, brainToolsConfigSpec);
  }

  /**
   * 逐工具开关裁决：内建工具按映射查开关（配置热生效——definitions() 每轮现取）；
   * 无映射（mcp_* / 热注册）返回 undefined 不受辖。总开关 enabled=false 时
   * 细粒度开关整体失效（全部工具照常暴露）。
   */
  gate(toolName: string): BrainToolGateDecision | undefined {
    const switchKey = (BRAIN_TOOL_SWITCHES as Record<string, string>)[toolName];
    if (switchKey === undefined) return undefined;
    if (!this.enabled) return { switchKey, enabled: true };
    return { switchKey, enabled: (this.config as Record<string, unknown>)[switchKey] !== false };
  }
}

// ─── 端点与密钥解析链（按次现取，页面改完即热生效） ─────────────

/**
 * Tavily key 解析链：brain-tools.tavilyApiKey > 旧 brain.tavilyApiKey（兼容保留，
 * help 已标注迁移）> 环境变量 TAVILY_API_KEY；全空返回 undefined（工具优雅说明）。
 */
export function resolveTavilyApiKey(service: ConfigService | undefined): string | undefined {
  const migrated = service?.get<string>(BRAIN_TOOLS_NAMESPACE, 'tavilyApiKey', '');
  if (typeof migrated === 'string' && migrated.trim() !== '') return migrated.trim();
  // 旧位（namespace 'brain'——brainConfigSpec 在 index.ts，字面量避免环形引用）+ env 兜底
  return resolveSecret(service, 'brain', 'tavilyApiKey', ENV_TAVILY_API_KEY);
}

/** MCP 工具是否按需装载（brain-tools.mcpToolsDeferred；缺省 true）。 */
export function resolveMcpToolsDeferred(service: ConfigService | undefined): boolean {
  return service?.get<boolean>(BRAIN_TOOLS_NAMESPACE, 'mcpToolsDeferred', true) !== false;
}

/** Tavily 端点：brain-tools.tavilyEndpoint（空值兜底默认常量）。 */
export function resolveTavilyEndpoint(service: ConfigService | undefined): string {
  const configured = service?.get<string>(BRAIN_TOOLS_NAMESPACE, 'tavilyEndpoint', TAVILY_ENDPOINT);
  return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : TAVILY_ENDPOINT;
}

/** web_search 降级链模式：brain-tools.webSearchProvider（非法值兜底 auto）。 */
export function resolveWebSearchProvider(service: ConfigService | undefined): WebSearchMode {
  const configured = service?.get<string>(BRAIN_TOOLS_NAMESPACE, 'webSearchProvider', 'auto');
  return configured === 'tavily' || configured === 'serper' || configured === 'brave' || configured === 'anysearch_free'
    ? configured
    : 'auto';
}

/** Serper key：brain-tools.serperApiKey > 环境变量 SERPER_API_KEY；全空 undefined（链中跳过该家）。 */
export function resolveSerperApiKey(service: ConfigService | undefined): string | undefined {
  return resolveSecret(service, BRAIN_TOOLS_NAMESPACE, 'serperApiKey', ENV_SERPER_API_KEY);
}

/** Brave key：brain-tools.braveApiKey > 环境变量 BRAVE_API_KEY；全空 undefined（链中跳过该家）。 */
export function resolveBraveApiKey(service: ConfigService | undefined): string | undefined {
  return resolveSecret(service, BRAIN_TOOLS_NAMESPACE, 'braveApiKey', ENV_BRAVE_API_KEY);
}

/** read_web 超时：brain-tools.readWebTimeoutMs（非法值兜底默认常量）。 */
export function resolveReadWebTimeoutMs(service: ConfigService | undefined): number {
  const configured = service?.get<number>(BRAIN_TOOLS_NAMESPACE, 'readWebTimeoutMs', READ_WEB_TIMEOUT_MS);
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : READ_WEB_TIMEOUT_MS;
}
