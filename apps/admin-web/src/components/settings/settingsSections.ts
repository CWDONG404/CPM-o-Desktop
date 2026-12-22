/**
 * 设置弹窗的分组模型（纯数据 + 纯函数，无 React；SettingsModal / SettingsDeepLink / DiagnosticsPage 与单测共用）。
 *
 * 2026-10-10 第三轮（用户原话「外观和桌宠拆开来作为两个菜单」「解释部分放右侧解释面板」「名称在前、开关在后」）：
 * 设置是挂在 AppShell 里的大弹窗（components/settings/modal），三栏 = 左栏 11 组导航（每组一个图标，settingsIcons.tsx）| 中栏分组内容 | 右栏解释面板：
 *   models 模型与端点 / voice 音色 / conversation 对话 / prompts 系统提示词 / permission 权限与安全 / data 数据与隐私 / appearance 外观 /
 *   pet 桌宠 / browser 浏览器伴读 / diagnostics 开发者 / about 关于与更新。
 * 12-04：浏览器伴读单独成组（key browser，桌宠之后；用户反馈「没看到伴读插件在哪设置」——此前只在能力页前台工具 page_read 一行下面）：
 * 认领 reading-companion 整面（此前是能力页抽屉的页内家），由 ReadingCompanionPane 渲染「启用浏览器伴读」一个开关 + 连接状态 + 导出扩展 +
 * 装扩展三步 + 后台三项可选开关；分组本身也进设置搜索（searchEntry，搜「伴读 / 浏览器 / Chrome / 扩展 / reading」第一条就是它）。
 * 10-16 第二轮（评审 08-02~08-09、X2）：取消「任务与工具」组（别名 tasks→models）；页内家 namespace（pageHomes.ts）视为已认领、任何分组与兜底都不出。
 * 10-18：音色从「模型与端点」挪出来单独成组（key voice，模型组之后；不认领 namespace，接管 o5-adapter.voice 一个字段，见 fieldHomes.ts）。
 * 系统提示词组（10-14 用户「系统提示词单独给一个设置，我现在没找到设置的地方」）不认领 namespace：它接管 interaction 面的
 * 任务提示词 / 委派纪律（中英两套）/ 自定义语种与 brain.systemPrompt 这几个字段（promptFields.PROMPT_FIELDS），字段深链落这里，
 * 其它分组的紧凑行与二级弹窗不再显示它们；提示词预览也从诊断组挪到这里（旧锚点别名 ?g=prompt 指向这里）。
 * 旧分组去向：快速开始 → 模型组顶部的就绪清单；语言 → 外观（界面风格 + 语言两块）；桌宠独立成组；高级（catchAll）→ 诊断 › 开发者选项；
 * 观测页不在设置里渲染，是独立路由 /diagnostics/<page>（弹窗开发者组只放 8 行链接）。
 *
 * 每组认领若干配置 namespace（展示顺序；registry 里没有的自动跳过）；开发者组（key diagnostics）标 catchAll：registry 里所有未被任何组认领、
 * 且不在 HIDDEN_NAMESPACES 里的 namespace 都落到它的开发者选项里。模型组的四个面（o5-adapter / brain / asr / search）由「模型与端点」组
 * 自己的落地面承载，不走通用紧凑行；它们的字段深链一律落二级「高级设置」弹窗（整面 tier=all，不排除任何字段）。
 *
 * 文案与结构分离：这里只有 key / namespaces / pages 等结构数据；分组标签与一句描述、namespace 短名、观测页标签全部来自文案包
 * （i18n/messages/<locale>/settings.ts），由调用方把 `m.settings` 传给 buildSettingsSections。类型上只依赖 zh-CN 推导出的
 * `Messages['settings']`（type-only import，不引入运行时依赖）。
 *
 * 深链契约（/settings?… 一律由 pages/SettingsDeepLink 接管，既有链接一个不改）：
 * - ?page=<观测页>（+ 其它参数如 ?node=）→ 不开弹窗，路由跳 /diagnostics/<page>?…（diagnosticsRouteOf）；
 * - ?ns=<namespace>[&field=<key>] → 在当前页面上方弹出设置并落到认领该面的分组；field 按 fieldPlacementOf 分两种落点：
 *   pane（分组里的行高亮）/ advanced（二级「高级设置」弹窗定位）；
 *   有专属分组的字段（fieldHomes：o5-adapter.voice → 音色分组的 voices 区块）与系统提示词字段（promptFields.isPromptField）
 *   先于认领关系判定：分别落音色分组（滚到区块）/ 系统提示词组（行高亮）；
 * - ?g=<分组>（也认 ?group=）→ 分组；旧分组名经 GROUP_ALIASES 映射（setup→models、language→appearance、pet→pet、advanced→diagnostics、session→conversation、prompt→prompts、tasks→models…）；
 * - ?ns=<页内家 namespace> → 不在设置里：pageHomeTarget.pageHomeHrefOf 给功能页抽屉地址，设置弹窗壳关弹窗跳过去；
 * - 都没有 → models。
 */
import type { Messages } from '../../i18n/messages/zh-CN';
// 运行时引 index 而不是 registry：要的是它的副作用——自带推送目标在模块求值期注册进来，
// 这样下面 SETTINGS_SECTIONS 的 getter 第一次被读时命名空间已经在位（公开发行里 glob 得到空集，getter 返回空）。
import { sessionPushNamespaces } from '../../ext/session-push';
import { fieldHomeOf } from './fieldHomes';
import { PAGE_SETTINGS_HOMES } from './pageHomes';
import { isPromptField } from './promptFields';

/** 11 个分组的 key（也是左栏顺序；图标表 settingsIcons.tsx 按它逐一给图标）。 */
export const SETTINGS_SECTION_KEYS = ['models', 'voice', 'conversation', 'prompts', 'permission', 'data', 'appearance', 'pet', 'browser', 'diagnostics', 'about'] as const;
export type SettingsSectionKey = (typeof SETTINGS_SECTION_KEYS)[number];

/** 开发者组的观测页 key（?page= 的取值 = 独立路由 /diagnostics/<page>）。 */
export type DiagPageKey = 'topology' | 'monitoring' | 'interaction' | 'trace' | 'sessions' | 'executor' | 'bus' | 'api-docs';

/** buildSettingsSections 的文案参数形状（= 当前语言的 `m.settings`；单测直接传 zhCN.settings / en.settings）。 */
export type SettingsText = Messages['settings'];

export interface DiagPageDef {
  /** 文案键（settings.diagPages.<text> 给标签与说明）。 */
  text: keyof SettingsText['diagPages'];
}

/** 观测页 key → 文案键（页面组件的 lazy 加载表在渲染层 DiagnosticsView 里）。 */
export const DIAG_PAGES: Record<DiagPageKey, DiagPageDef> = {
  topology: { text: 'topology' },
  monitoring: { text: 'monitoring' },
  interaction: { text: 'interaction' },
  trace: { text: 'trace' },
  sessions: { text: 'sessions' },
  executor: { text: 'executor' },
  bus: { text: 'bus' },
  'api-docs': { text: 'apiDocs' },
};

export const DIAG_PAGE_KEYS = Object.keys(DIAG_PAGES) as DiagPageKey[];
/** 观测页路由前缀。 */
export const DIAGNOSTICS_PATH = '/diagnostics';
/** /diagnostics 与非法 page 的回落页。 */
export const DEFAULT_DIAG_PAGE: DiagPageKey = 'topology';
/** 「重新运行安装引导」的落点（模型组清单头与关于组共用）。 */
export const ONBOARDING_RESTART_PATH = '/onboarding?restart=1';

export function isDiagPageKey(value: unknown): value is DiagPageKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DIAG_PAGES, value);
}

/** 观测页路径：/diagnostics/<page>[?search]（search 可带或不带问号）。 */
export function diagnosticsPath(page: DiagPageKey, search = ''): string {
  const query = search.replace(/^\?/, '');
  return `${DIAGNOSTICS_PATH}/${page}${query === '' ? '' : `?${query}`}`;
}

export interface SettingsSectionDef {
  key: SettingsSectionKey;
  /** 认领的配置 namespace（展示顺序；registry 里没有的自动跳过）。 */
  namespaces: readonly string[];
  /** 观测页（开发者组：弹窗里是一列链接，页面本身是独立路由）。 */
  pages?: readonly DiagPageKey[];
  /** 兜底分组：追加认领所有未被其它分组认领的 namespace（全表至多一个）。 */
  catchAll?: boolean;
  /**
   * 分组本身也进设置搜索（一条「分组」结果，按分组名与文案包 keywords 匹配，点了打开该分组）：
   * 给主控件不是注册表字段的功能分组用（浏览器伴读的「启用」是自绘的组合开关），不然搜功能名只能命中零散的字段。
   */
  searchEntry?: boolean;
}

/** 设置里任何分组都不展示的 namespace（目前为空；填了之后兜底也不再收留它）。 */
export const HIDDEN_NAMESPACES: readonly string[] = [];

/** 页内家 namespace（X2：参数在功能页的「设置」抽屉里）：视为已认领——任何分组都不出、兜底也不收。 */
export const PAGE_HOMED_NAMESPACES: readonly string[] = Object.keys(PAGE_SETTINGS_HOMES);

/** 分组顺序与内容（唯一事实源；标签与一句描述在文案包 settings.sections.<key>）。 */
export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  // 模型：「模型与端点」组自己的落地面 + 就绪清单；五个配置面（含任务分派判定 brain-router，08-03）的字段深链经「高级设置」二级弹窗到达
  { key: 'models', namespaces: ['o5-adapter', 'brain', 'asr', 'search', 'brain-router'] },
  // 音色（10-18 用户「音色不要放在端点里，单独一个一级菜单」）：不认领 namespace（o5-adapter 仍归模型组），由 VoicePane 渲染音色库；
  // 接管 o5-adapter.voice 一个字段（fieldHomes.FIELD_HOMES：深链落这里、通用行与二级弹窗不再出它）
  { key: 'voice', namespaces: [] },
  // 对话（08-02）：只留用户感知得到的会话接入 + 会话切换与记忆延续（rotation）；唤醒与人脸 → 自动化页，声纹锁 → 权限与安全
  { key: 'conversation', namespaces: ['interaction', 'rotation'] },
  // 系统提示词：不认领 namespace（interaction / brain 仍归对话 / 模型组），由 PromptsPane 接管 promptFields.PROMPT_FIELDS 里的字段 + 提示词预览
  { key: 'prompts', namespaces: [] },
  // 权限与安全（08-04）：权限档位 + 命令执行（允许清单 / 阻断正则 / 超时，原「任务与工具 › 执行器」）+ 声纹锁（原「对话」）
  { key: 'permission', namespaces: ['permission', 'executor', 'speakerLock'] },
  // 数据与隐私（08-05）：存档 / 录音 + 推送目标自带的命名空间（ext/session-push；没装目标时这一组就少一项）
  //   + 数据位置 / 导出配置两块；记忆参数在记忆页，wire 台账归开发者
  {
    key: 'data',
    // getter：推送目标的注册发生在模块求值期，但本数组是常量、可能比消费方更早求值，所以按需现算
    get namespaces() {
      return ['foreground-archive', 'recording', ...sessionPushNamespaces()];
    },
  },
  // 外观：界面风格（AppearanceRows 接管 namespace appearance）+ 语言 两块
  { key: 'appearance', namespaces: ['appearance'] },
  // 桌宠：pet 面的紧凑行（角色一行是下拉）+ 预览页脚
  { key: 'pet', namespaces: ['pet'] },
  // 浏览器伴读（12-04）：reading-companion 整面；「启用浏览器伴读」（同时写插件总开关与前台伴读工具开关）、连接状态、导出扩展由伴读面板自绘，
  // 端口 / 令牌 / 翻页等待在组标题行的「高级设置」里；分组本身进搜索
  { key: 'browser', namespaces: ['reading-companion'], searchEntry: true },
  // 开发者（08-08；key 仍是 diagnostics，深链 ?g=diagnostics / ?g=advanced 照旧）：就绪中心指引 + 观测页链接 + 开发者选项（catchAll）+ 构建信息
  {
    key: 'diagnostics',
    namespaces: ['developer', 'otel', 'metrics', 'fork', 'wire-ledger', 'tools', 'evalBridge', 'evalServe'],
    pages: ['topology', 'monitoring', 'interaction', 'trace', 'sessions', 'executor', 'bus', 'api-docs'],
    catchAll: true,
  },
  { key: 'about', namespaces: [] },
];

/** 由专属行组件接管、不走通用紧凑行的 namespace（外观：风格 / 透明度 / 配色自绘成行；深链 ?ns=appearance&field=… 由它自己按 data-key 定位）。 */
export const OWN_FORM_NAMESPACES: readonly string[] = ['appearance'];

const MODELS_DEF = SETTINGS_SECTIONS.find((def) => def.key === 'models');

/** 字段从不以紧凑行出现在任何分组里的 namespace（模型组的五个面）：深链一律落二级弹窗（整面 tier=all，不排除字段）。 */
export const ADVANCED_ONLY_NAMESPACES: readonly string[] = MODELS_DEF?.namespaces ?? [];

/**
 * 常用档、但只在「高级设置」二级弹窗里出的字段（分组主行不出；深链落二级弹窗）：
 * 权限与安全 › 权限档位的「高风险工具前缀」（08-04「高风险前缀收进高级」）。
 */
export const ADVANCED_ONLY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  permission: ['riskyToolPrefixes'],
};

/**
 * 字段的专属区块锚点（fieldHomes.FIELD_HOMES：o5-adapter.voice → 「音色」分组的 voices 区块；没有 = undefined）。
 * 服务端「选的音色被删了」给 errorField='o5-adapter.voice'，「去设置」经这里落到音色分组。
 */
export function fieldAnchorOf(namespace: string, field: string | undefined | null): SettingsAnchor | undefined {
  return fieldHomeOf(namespace, field)?.anchor;
}

/** 字段是否只在二级弹窗里出（ADVANCED_ONLY_FIELDS）。 */
export function isAdvancedOnlyField(namespace: string, field: string): boolean {
  return ADVANCED_ONLY_FIELDS[namespace]?.includes(field) === true;
}

/**
 * 分组内锚点（data-anchor；别名 setup→就绪清单、language→语言块、advanced→开发者选项、prompt→系统提示词组的预览块；
 * 开发者组 build 构建信息块，数据与隐私组 locations 数据位置块 / export 导出配置块）。
 * 系统提示词组：prompt-language 语种块 / prompt-voice 语音模型提示词块 / prompt-brain 任务模型提示词块 / prompt 预览块。
 * 音色组：voices 音色库区块（深链 ?ns=o5-adapter&field=voice 与别名 ?g=voices / timbre 落到这里）。
 */
export type SettingsAnchor = 'checklist' | 'style' | 'language' | 'precheck' | 'observe' | 'developer' | 'build' | 'locations' | 'export' | 'prompt' | 'prompt-language' | 'prompt-voice' | 'prompt-tools' | 'prompt-profiles' | 'prompt-brain' | 'voices';

export interface GroupAliasTarget {
  section: SettingsSectionKey;
  /** 落到分组内的某一块。 */
  anchor?: SettingsAnchor;
  /** 落到观测页（独立路由，不开弹窗）。 */
  page?: DiagPageKey;
}

/** 旧分组名 → 新分组（外部书签 / 旧文档 / 服务端体检 action / 壳菜单兼容）。 */
export const GROUP_ALIASES: Readonly<Record<string, GroupAliasTarget>> = {
  setup: { section: 'models', anchor: 'checklist' },
  connect: { section: 'models' },
  media: { section: 'conversation' },
  // 会话切换线曾单开「会话与记忆」组（key session）；合入后 rotation 归对话组
  session: { section: 'conversation' },
  brain: { section: 'models' },
  memory: { section: 'data' },
  // 「任务与工具」组（10-16 取消）：运行参数分散到模型 / 权限与安全 / 开发者 / 功能页，旧书签落模型组
  tasks: { section: 'models' },
  pet: { section: 'pet' },
  language: { section: 'appearance', anchor: 'language' },
  advanced: { section: 'diagnostics', anchor: 'developer' },
  api: { section: 'diagnostics', page: 'api-docs' },
  // 系统提示词组（10-14）：提示词预览原在诊断组（锚点 prompt），旧写法一并指过来
  prompt: { section: 'prompts' },
  'system-prompt': { section: 'prompts' },
  'prompt-preview': { section: 'prompts', anchor: 'prompt' },
  'prompt-language': { section: 'prompts', anchor: 'prompt-language' },
  // 音色（10-18 从「模型与端点」挪出来单独成组）：别名都落音色分组的音色库区块
  voices: { section: 'voice', anchor: 'voices' },
  timbre: { section: 'voice', anchor: 'voices' },
  'voice-library': { section: 'voice', anchor: 'voices' },
  // 浏览器伴读（12-04 单独成组）：几种顺手的写法都落这里
  'reading-companion': { section: 'browser' },
  reading: { section: 'browser' },
  companion: { section: 'browser' },
};

/** 分组标题行用短名的 namespace → 文案键（settings.namespaces.<key>）；没列的用注册表 label。 */
export const NAMESPACE_TEXT_KEYS: Readonly<Record<string, keyof SettingsText['namespaces']>> = {
  'o5-adapter': 'o5Adapter',
  brain: 'brain',
  asr: 'asr',
  search: 'search',
  interaction: 'interaction',
  perception: 'perception',
  speakerLock: 'speakerLock',
  'brain-router': 'brainRouter',
  'brain-tools': 'brainTools',
  'agent-runner': 'agentRunner',
  executor: 'executor',
  mcp: 'mcp',
  canvas: 'canvas',
  'tool-registry': 'toolRegistry',
  tools: 'tools',
  memory: 'memory',
  recording: 'recording',
  rotation: 'rotation',
  'wire-ledger': 'wireLedger',
};

/** namespace 短名（没列的回 undefined，由调用方回落注册表 label）。 */
export function namespaceShortLabel(text: SettingsText, namespace: string): string | undefined {
  const key = NAMESPACE_TEXT_KEYS[namespace];
  return key === undefined ? undefined : text.namespaces[key];
}

export interface SettingsSection extends SettingsSectionDef {
  /** 分组标签（文案包；文案包没有该 key 时回落 key 本身）。 */
  label: string;
  /** 一句描述（右侧解释面板没有悬停条目时显示；没有时空串）。 */
  description: string;
  /** 注册表里实际存在的认领 namespace（含兜底），按展示顺序。 */
  available: string[];
}

/** 配置注册表条目里本模块用到的字段（避免直接依赖 API 类型，便于单测造数据）。 */
export interface RegistryEntryLike {
  namespace: string;
  label?: string;
  description?: string;
}

interface SectionText {
  label: string;
  description?: string;
}

/** 分组 key → 文案（文案包 sections 是固定键对象，这里按 string 索引；没文案时 undefined）。 */
function sectionTextOf(text: SettingsText, key: string): SectionText | undefined {
  return (text.sections as Record<string, SectionText | undefined>)[key];
}

/**
 * 注册表 + 文案 → 带可用 namespace 列表的分组（11 组始终都在，没认领到任何 namespace 的组也出：各组都有自己的落地内容）。
 * - 普通认领：按认领顺序取 registry 里存在的 namespace；
 * - catchAll 分组：自己显式认领的 + 所有未被任何分组认领的（按 registry 顺序）；
 * - HIDDEN_NAMESPACES 与页内家（PAGE_HOMED_NAMESPACES，参数在功能页抽屉里）的 namespace 任何分组都不出，兜底也不收；
 * - 标签 / 描述取自 text（当前语言的 `m.settings`），换语言重新调用即可。
 */
export function buildSettingsSections(
  registry: readonly RegistryEntryLike[],
  text: SettingsText,
  defs: readonly SettingsSectionDef[] = SETTINGS_SECTIONS,
  hidden: readonly string[] = HIDDEN_NAMESPACES,
  pageHomed: readonly string[] = PAGE_HOMED_NAMESPACES,
): SettingsSection[] {
  const present = new Set(registry.map((entry) => entry.namespace));
  const claimed = new Set([...defs.flatMap((def) => def.namespaces), ...pageHomed]);
  const hiddenSet = new Set([...hidden, ...pageHomed]);
  const visible = (namespace: string): boolean => present.has(namespace) && !hiddenSet.has(namespace);
  return defs.map((def): SettingsSection => {
    const section = sectionTextOf(text, def.key);
    const explicit = def.namespaces.filter(visible);
    const rest = def.catchAll === true ? registry.map((entry) => entry.namespace).filter((namespace) => !claimed.has(namespace) && visible(namespace)) : [];
    return {
      ...def,
      label: section?.label ?? def.key,
      description: section?.description ?? '',
      available: [...explicit, ...rest.filter((namespace) => !explicit.includes(namespace))],
    };
  });
}

/** /settings?… 的参数（SettingsDeepLink 解析后交给弹窗 store；openSettings 也直接收它）。 */
export interface SettingsQuery {
  page?: string | null;
  ns?: string | null;
  group?: string | null;
  field?: string | null;
  /** 其它一次性参数（如 ?update=1 让关于页自动下载、?node= 带给拓扑页），原样透传。 */
  extra?: Readonly<Record<string, string>>;
}

const QUERY_KEYS = new Set(['page', 'ns', 'g', 'group', 'field']);

/** 解析深链 query（接受 '?a=b'、'a=b'、'/settings?a=b' 三种写法；?g= 与 ?group= 同义）。 */
export function parseSettingsQuery(search: string): SettingsQuery {
  const index = search.indexOf('?');
  const raw = index >= 0 ? search.slice(index + 1) : search;
  const params = new URLSearchParams(raw);
  const pick = (key: string): string | undefined => {
    const value = params.get(key);
    return value === null || value === '' ? undefined : value;
  };
  const extra: Record<string, string> = {};
  for (const [key, value] of params) if (!QUERY_KEYS.has(key)) extra[key] = value;
  const query: SettingsQuery = {};
  const page = pick('page');
  const ns = pick('ns');
  const group = pick('g') ?? pick('group');
  const field = pick('field');
  if (page !== undefined) query.page = page;
  if (ns !== undefined) query.ns = ns;
  if (group !== undefined) query.group = group;
  if (field !== undefined) query.field = field;
  if (Object.keys(extra).length > 0) query.extra = extra;
  return query;
}

/** 深链里的观测页目标（?page=… 或别名 ?g=api）→ 独立路由；不是观测页时 null。其它参数（?node=）原样带过去。 */
export function diagnosticsRouteOf(query: SettingsQuery): string | null {
  const page = isDiagPageKey(query.page) ? query.page : (query.group !== undefined && query.group !== null ? GROUP_ALIASES[query.group]?.page : undefined);
  if (page === undefined) return null;
  return diagnosticsPath(page, new URLSearchParams(query.extra ?? {}).toString());
}

export interface SettingsTarget {
  section: SettingsSection;
  /** ?ns=（注册表里存在的配置 namespace）；分组落点时 undefined。 */
  namespace?: string;
  field?: string;
  /** 分组内锚点（来自别名）。 */
  anchor?: SettingsAnchor;
  /** ?page=：观测页（独立路由，不开弹窗；SettingsDeepLink 先于弹窗处理）。 */
  page?: DiagPageKey;
}

function sectionByKey(sections: readonly SettingsSection[], key: string | undefined): SettingsSection | undefined {
  return key === undefined ? undefined : sections.find((section) => section.key === key);
}

/** 认领某 namespace 的分组（按 available；注册表里没有的面 undefined）。 */
export function sectionOfNamespace(sections: readonly SettingsSection[], namespace: string): SettingsSection | undefined {
  return sections.find((section) => section.available.includes(namespace));
}

/**
 * URL 参数 → 弹窗落点。优先级 page > ns > g；都对不上回落 models（sections 为空时 undefined）。
 * - page：合法观测页 → 开发者组 + page（调用方据此走路由而不是开弹窗）；
 * - ns：系统提示词字段（?ns=interaction&field=taskPrompt…、?ns=brain&field=systemPrompt）→ 系统提示词组；
 *   其余先按认领的 namespace，再认旧写法 ?ns=<分组名 / 别名>（?ns=about / permission / pet…）；
 * - group：先查 GROUP_ALIASES（可带锚点 / 观测页），再按分组 key。
 */
export function resolveSettingsTarget(query: SettingsQuery, sections: readonly SettingsSection[]): SettingsTarget | undefined {
  const { page, ns, group, field } = query;
  const diagnostics = sectionByKey(sections, 'diagnostics');
  if (isDiagPageKey(page) && diagnostics !== undefined) return { section: diagnostics, page };
  const withField = (target: SettingsTarget): SettingsTarget => (field !== undefined && field !== null && field !== '' ? { ...target, field } : target);
  const byGroup = (name: string): SettingsTarget | undefined => {
    const alias = GROUP_ALIASES[name];
    if (alias?.page !== undefined && diagnostics !== undefined) return { section: diagnostics, page: alias.page };
    const section = sectionByKey(sections, alias?.section ?? name);
    if (section === undefined) return undefined;
    return alias?.anchor !== undefined ? { section, anchor: alias.anchor } : { section };
  };
  if (ns !== undefined && ns !== null && ns !== '') {
    // 有专属分组的字段（o5-adapter.voice → 音色分组）：先于认领关系判定，带上区块锚点
    const home = fieldHomeOf(ns, field);
    const homeSection = home !== undefined ? sectionByKey(sections, home.section) : undefined;
    if (home !== undefined && homeSection !== undefined) return withField({ section: homeSection, namespace: ns, ...(home.anchor !== undefined ? { anchor: home.anchor } : {}) });
    const prompts = isPromptField(ns, field) ? sectionByKey(sections, 'prompts') : undefined;
    if (prompts !== undefined) return withField({ section: prompts, namespace: ns });
    const owner = sectionOfNamespace(sections, ns);
    if (owner !== undefined) return withField({ section: owner, namespace: ns });
    const legacy = byGroup(ns);
    if (legacy !== undefined) return legacy;
  }
  if (group !== undefined && group !== null && group !== '') {
    const hit = byGroup(group);
    if (hit !== undefined) return hit;
  }
  const fallback = sectionByKey(sections, 'models') ?? sections[0];
  return fallback === undefined ? undefined : { section: fallback };
}

/** 深链字段的落点：pane=分组里的行高亮 / advanced=二级「高级设置」弹窗定位。 */
export type FieldPlacement = 'pane' | 'advanced';

/** 字段描述里本模块用到的部分。 */
export interface FieldLike {
  key: string;
  uiHint: { tier: 'common' | 'advanced' | 'locked' };
}

/**
 * 字段在弹窗里的落点（descriptor 没到 / 没给 field / 字段不存在 → undefined，调用方只落分组）：
 * - 系统提示词字段（promptFields）→ 系统提示词组里的行高亮（pane；不论档位、不论面是不是模型组的）；
 * - 专属行组件接管的面（外观）→ 行组件自己定位（pane）；
 * - 有专属分组的字段（fieldHomes.FIELD_HOMES，如 o5-adapter.voice → 音色分组）→ 滚到区块锚点（pane）；
 * - 从不出紧凑行的面（模型组五个面）与只在二级弹窗出的字段（ADVANCED_ONLY_FIELDS）→ 二级弹窗；
 * - 其余：常用档 → 分组里的行高亮；高级 / 锁定档 → 二级弹窗。
 */
export function fieldPlacementOf(descriptor: { fields: readonly FieldLike[] } | undefined, namespace: string, field: string | undefined | null): FieldPlacement | undefined {
  if (descriptor === undefined || field === undefined || field === null || field === '') return undefined;
  const found = descriptor.fields.find((candidate) => candidate.key === field);
  if (found === undefined) return undefined;
  if (isPromptField(namespace, field)) return 'pane';
  if (OWN_FORM_NAMESPACES.includes(namespace)) return 'pane';
  if (fieldAnchorOf(namespace, field) !== undefined) return 'pane';
  if (ADVANCED_ONLY_NAMESPACES.includes(namespace) || isAdvancedOnlyField(namespace, field)) return 'advanced';
  return found.uiHint.tier === 'common' ? 'pane' : 'advanced';
}

/** 二级弹窗该开哪个档位：模型组的面整面（all）；其它面常用档字段也看整面，高级 / 锁定档只看高级档。 */
export function advancedTierOf(namespace: string, fieldTier: FieldLike['uiHint']['tier'] | undefined): 'all' | 'advanced' {
  if (ADVANCED_ONLY_NAMESPACES.includes(namespace)) return 'all';
  return fieldTier === 'common' ? 'all' : 'advanced';
}

/** 分组 → 规范深链（/settings?g=<key>）。 */
export function settingsSectionHref(key: SettingsSectionKey): string {
  return `/settings?g=${key}`;
}
