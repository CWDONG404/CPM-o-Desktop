/**
 * 「能力」页与「设置」页的分工（纯数据 + 纯函数，无 React；设置弹窗的紧凑行 / 高级设置弹窗 / ToolsPage / 单测共用）。
 *
 * 2026-10-09 去重口径：工具开关、工具提示词、热注册审核、MCP 启停与鉴权、子智能体档位（检测 / 运行模式 / 启用）
 * 只在「能力」页（/capabilities）管理；设置页只管模型、对话、权限、数据、外观、诊断与任务运行参数。
 * 下面这张表列出设置表单里因此**隐藏**的字段（底层配置键一个不改、服务端照常可写）以及它们在能力页的落点锚点：
 * - o5-adapter 的前台工具开关 + 2 个关联开关 → 能力页「前台工具」tab 内建行的主开关（按 configKey 写 o5-adapter）与行下关联开关
 *   （浏览器伴读的前台工具开关 readingCompanionEnabled 也在其中，是 page_read 行的主开关；2026-12-04 起「设置 › 浏览器伴读」的
 *   「启用浏览器伴读」一个开关同时写它与插件总开关，见下）；
 * - brain-tools 的逐工具开关 → 能力页「后台工具」tab 内建行的主开关（按 switchKey 写 brain-tools）；
 * - tools.switchOverrides / descriptionOverrides → 能力页三层开关（没有原生键的工具的主开关、工具详情抽屉）与「编辑工具提示词」。
 * - 2026-10-15 能力页改版（tab 化，深链见 capabilities/capabilityTabs.ts）：mcp.servers / mcp.apiKey 也改由能力页「MCP 服务」tab 管理
 *   （表单 / 粘贴 JSON 增删改 server、统一 Bearer Token 在其「高级」里），设置里隐藏；补登 brain-tools.findToolsEnabled（此前漏在表外）。
 * 没隐藏的：brain-tools 的端点与密钥（工具服务参数）、mcp.prewarm / enabled、agent-runner.profiles
 * （模型 / 权限 / 端点等细粒度覆盖只能写 JSON）——10-16 起 brain-tools / agent-runner / tool-registry 整面是能力页的「页内家」
 * （pageHomes.ts，能力页「设置」抽屉），mcp 的两项留在设置 › 开发者 › 开发者选项。
 * 深链 ?ns=<ns>&field=<隐藏字段> 到达设置页时，不再滚动高亮（字段不在表单里），改为顶部一条提示 + 「去能力页」直达 tab / 工具行。
 * 能力页地址：`/capabilities?tab=<区块>[#tool-<工具名>]`；前后台同名工具（calculate / web_search / map_search）靠 tab 区分。
 *
 * 浏览器伴读（2026-12-04 用户反馈「没看到伴读插件在哪设置」）：它是一个功能（本机服务 + Chrome 扩展 + 前后台若干工具），不是单个工具——
 * 主入口是设置里自己的分组「浏览器伴读」（settingsSections 的 browser 组认领 reading-companion 整面：「启用浏览器伴读」开关、连接状态、
 * 导出扩展、装扩展三步、后台三项可选开关；端口 / 令牌 / 翻页等待在组标题行的「高级设置」里）；能力页「前台工具」tab 顶部另有同一块的卡片。
 * 插件总开关 reading-companion.enabled 因此不在这张表里（由伴读面板自绘，分组的 exclude 排掉）；前台 / 后台的伴读工具开关仍归能力页（表里照旧），
 * 伴读面板只是顺手写它们。
 */

export const CAPABILITIES_PATH = '/capabilities';

/** 能力页区块（= tab 名，也是 `?tab=` 的取值与旧版区块 hash；当前 tab 的容器 id 同名；行锚点是 `tool-<工具名>`）。 */
export const CAPABILITY_SECTIONS = {
  foreground: 'foreground',
  background: 'background',
  dynamic: 'dynamic',
  mcp: 'mcp',
  agents: 'agents',
} as const;

export type CapabilitySection = keyof typeof CAPABILITY_SECTIONS;

/** 工具行锚点（能力页当前 tab 里工具行的 id）。 */
export function toolAnchor(toolName: string): string {
  return `tool-${toolName}`;
}

/** 前台三个伴读工具的代表工具（三个工具共用 o5-adapter.readingCompanionEnabled，能力页上是 page_read 行的主开关）。 */
export const READING_COMPANION_TOOL = 'page_read';
/** 浏览器伴读的配置面（镜像 @cpmo/protocol READING_COMPANION_NAMESPACE；前端不运行时依赖协议包）。 */
export const READING_COMPANION_NAMESPACE = 'reading-companion';
/** 能力页「前台工具」tab 顶部伴读卡片的锚点 id（`/capabilities?tab=foreground#reading-companion`）。 */
export const READING_COMPANION_ANCHOR = 'reading-companion';

/** 能力页上的伴读卡片地址。 */
export function readingCompanionCapabilityHref(): string {
  return capabilityHref(READING_COMPANION_ANCHOR, CAPABILITY_SECTIONS.foreground);
}

/** o5-adapter 前台工具开关 → 工具名（与 core interaction-bridge FOREGROUND_TOOL_CONFIG_KEYS 互为反向）。 */
export const FOREGROUND_SWITCH_TOOLS: Readonly<Record<string, string>> = {
  delegateTaskEnabled: 'delegate_task',
  showCardEnabled: 'show_card',
  searchEnabled: 'web_search',
  calculateEnabled: 'calculate',
  locationEnabled: 'get_client_location',
  timeEnabled: 'get_current_time',
  cardEventEnabled: 'card_event',
  // 0.2.11 起的高德地点搜索；10-10 前漏在这张表外，「模型与端点 › 前台语音模型 › 高级设置」里会重复露出它
  mapSearchEnabled: 'map_search',
  // 0.2.22 起的前台记忆检索（MR !2）
  memoryRetrieveEnabled: 'retrieve_memory',
  // 0.2.29 起：在用户自己的设备上打开网址
  openUrlEnabled: 'open_url',
  // 0.2.57 起：拍照（从摄像头原始画面抓高清一帧存成照片），默认关
  photoEnabled: 'take_photo',
  // 2026-12-02 起：浏览器伴读的三个前台工具（page_read / page_highlight / page_tour）共用一个开关，代表工具 page_read；默认关
  readingCompanionEnabled: READING_COMPANION_TOOL,
};

/**
 * 前台工具的关联开关（o5-adapter 里不对应独立工具、但从属于某个工具的功能闸）：工具名 → 配置键列表。
 * 能力页「前台工具」表下方逐条列出（标签取注册表 uiHint.label，随语言覆盖）。
 */
export const FOREGROUND_EXTRA_SWITCHES: Readonly<Record<string, readonly string[]>> = {
  delegate_task: ['queryTaskProgressEnabled'],
  show_card: ['contentBlockEnabled'],
};

/** brain-tools 逐工具开关 → 代表工具名（与 core brain/tool-config BRAIN_TOOL_SWITCHES 一致；共用一个开关的取第一个工具）。 */
export const BRAIN_SWITCH_TOOLS: Readonly<Record<string, string>> = {
  shellEnabled: 'shell',
  runAgentEnabled: 'run_agent',
  runSubtaskEnabled: 'run_subtask',
  frontDynamicToolEnabled: 'front_dynamic_tool',
  calculateEnabled: 'calculate',
  webSearchEnabled: 'web_search',
  readWebEnabled: 'read_web',
  fileReadEnabled: 'file_read',
  fileWriteEnabled: 'file_write',
  openPathEnabled: 'open_path',
  searchMemoryEnabled: 'search_memory',
  todoEnabled: 'todo_upsert',
  cronEnabled: 'cron_schedule',
  noteEnabled: 'note_save',
  memoryL1Enabled: 'memory_l1_update',
  viewMemoryMediaEnabled: 'view_memory_media',
  publishContentBlockEnabled: 'publish_content_block',
  // 10-12 起的后台高德地图（地点 + 路线，卡片直接上屏）；与前台 o5-adapter.mapSearchEnabled 是两个开关
  mapSearchEnabled: 'map_search',
  // 按需工具检索（MCP 等按需装载工具的索引入口）；10-15 前漏在这张表外，设置里会重复露出它
  findToolsEnabled: 'find_tools',
  // 2026-12-02 起的浏览器伴读后台工具（默认全关）：读长文 + 备剧本共用一个开关，代操作 + 标签页共用一个开关
  pageReadEnabled: 'page_section_read',
  pageTranslateEnabled: 'page_translate',
  pageActEnabled: 'page_act',
};

/** 隐藏字段在能力页的落点：哪个 tab，可选滚到哪一行。 */
export interface CapabilityHome {
  tab: CapabilitySection;
  /** 工具行锚点（`tool-<工具名>`）；缺省 = 只切 tab。 */
  anchor?: string;
}

function homesOf(table: Readonly<Record<string, string>>, tab: CapabilitySection): Record<string, CapabilityHome> {
  return Object.fromEntries(Object.entries(table).map(([key, tool]) => [key, { tab, anchor: toolAnchor(tool) }]));
}

/**
 * 设置表单里隐藏、改由能力页管理的字段：namespace → 字段 → 能力页落点。
 * 只有这张表里的字段会被设置里的紧凑行（compactRowsOf 的 hidden）隐藏；别的字段一律照常渲染。
 */
export const CAPABILITY_MANAGED_FIELDS: Readonly<Record<string, Readonly<Record<string, CapabilityHome>>>> = {
  'o5-adapter': {
    ...homesOf(FOREGROUND_SWITCH_TOOLS, CAPABILITY_SECTIONS.foreground),
    ...Object.fromEntries(
      Object.entries(FOREGROUND_EXTRA_SWITCHES).flatMap(([tool, keys]) => keys.map((key) => [key, { tab: CAPABILITY_SECTIONS.foreground, anchor: toolAnchor(tool) }])),
    ),
  },
  'brain-tools': homesOf(BRAIN_SWITCH_TOOLS, CAPABILITY_SECTIONS.background),
  tools: {
    switchOverrides: { tab: CAPABILITY_SECTIONS.foreground },
    descriptionOverrides: { tab: CAPABILITY_SECTIONS.foreground },
  },
  mcp: {
    servers: { tab: CAPABILITY_SECTIONS.mcp },
    apiKey: { tab: CAPABILITY_SECTIONS.mcp },
  },
};

/** 某配置面里要隐藏的字段键（没有则空数组）。 */
export function hiddenFieldsOf(namespace: string): readonly string[] {
  return Object.keys(CAPABILITY_MANAGED_FIELDS[namespace] ?? {});
}

/** 字段是否已归能力页管理。 */
export function isCapabilityManaged(namespace: string, field: string | undefined): boolean {
  return field !== undefined && CAPABILITY_MANAGED_FIELDS[namespace]?.[field] !== undefined;
}

function isSection(value: string): value is CapabilitySection {
  return (Object.values(CAPABILITY_SECTIONS) as string[]).includes(value);
}

/**
 * 能力页深链：`/capabilities[?tab=<区块>][#<锚点>]`。
 * - 不给参数 → 页面本身；
 * - 只给区块名（如 'agents'）→ 只切 tab：`/capabilities?tab=agents`；
 * - 给工具行锚点 + tab → `/capabilities?tab=background#tool-shell`（同名工具靠 tab 区分）；
 * - 只给工具行锚点 → `/capabilities#tool-<name>`（能力页按 前台 → 后台 → MCP 的顺序找）。
 */
export function capabilityHref(anchor?: string, tab?: CapabilitySection): string {
  const sectionOnly = tab === undefined && anchor !== undefined && isSection(anchor);
  const resolvedTab = sectionOnly ? (anchor as CapabilitySection) : tab;
  const resolvedAnchor = sectionOnly || anchor === '' ? undefined : anchor;
  const query = resolvedTab !== undefined ? `?tab=${resolvedTab}` : '';
  const hash = resolvedAnchor !== undefined ? `#${resolvedAnchor}` : '';
  return `${CAPABILITIES_PATH}${query}${hash}`;
}

/** 隐藏字段 → 能力页里对应 tab / 工具行的深链；不是隐藏字段时 undefined。 */
export function capabilityHrefFor(namespace: string, field: string | undefined): string | undefined {
  if (field === undefined) return undefined;
  const home = CAPABILITY_MANAGED_FIELDS[namespace]?.[field];
  return home === undefined ? undefined : capabilityHref(home.anchor, home.tab);
}
