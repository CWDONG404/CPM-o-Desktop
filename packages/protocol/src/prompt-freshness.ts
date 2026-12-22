/**
 * 存着的提示词是否已过期——唯一的一份规则（纯函数、零依赖、前后端通用）。
 * 三处共用，绝不各写一份：
 * - 就绪体检 prompt-freshness（admin-server routes-health）：只提醒、给「恢复默认」入口；
 * - sqlite v28 迁移（core services/sqlite.ts）：库里的值命中这里的规则就换成当前默认值（旧值进配置历史可恢复），一次性；
 * - 默认提示词收敛（core services/prompt-defaults.ts，配置面注册期每次启动都跑）：只认 isHistoricalDefault——库里整段还是
 *   某个历史默认原文就换成当前默认，改了默认提示词以后老安装靠它跟上。
 *
 * 过期 = 下面任一条：
 * 1. runtime-context：写死了某次会话的运行时上下文（[会话运行时上下文] 块、session_id=sess_…、current_time_iso=…）——
 *    每次会话都会在任务正文末尾现拼一份新的，存进提示词的那份是某次会话的快照，只会误导；
 * 2. retired-tool：引用了当前工具表里没有的已下线工具（serp_search 等）；
 * 3. legacy-rule：沿用了旧版默认里后来改掉的规则（「客观事实一律委派后台」「取当前时间用 cron_schedule」），
 *    或整段就是历史上某个默认文本（空白归一后逐字相同，见 HISTORICAL_DEFAULT_FINGERPRINTS）。
 */
import { BACKGROUND_PROMPT_FIELDS, FOREGROUND_PROMPT_KEYS } from './prompt-segments';

/** 检查的字段：用户能在设置页改、改过之后就不再跟着新版默认值更新的提示词。 */
export const PROMPT_FRESHNESS_FIELDS: ReadonlyArray<{ namespace: string; key: string }> = [
  { namespace: 'brain', key: 'systemPrompt' },
  { namespace: 'interaction', key: 'taskPrompt' },
  { namespace: 'interaction', key: 'delegationContract' },
  { namespace: 'interaction', key: 'taskPromptEn' },
  { namespace: 'interaction', key: 'delegationContractEn' },
];

/**
 * 默认提示词收敛（core services/prompt-defaults.ts）的范围：上面那些 + 2026-10-16 起开放编辑的全部段落（prompt-segments.ts）。
 * 新段不进 PROMPT_FRESHNESS_FIELDS（就绪体检）：英文委派协议的原文就点名了已下线的 delegation_control（「不要调用它」），进体检会误报；
 * 收敛只认「整段是历史默认原文」，与体检规则无关——以后改了这些段的默认值，照样把旧指纹加进 HISTORICAL_DEFAULT_FINGERPRINTS。
 */
export const PROMPT_DEFAULT_FIELDS: ReadonlyArray<{ namespace: string; key: string }> = [
  ...PROMPT_FRESHNESS_FIELDS,
  ...FOREGROUND_PROMPT_KEYS.filter((key) => !PROMPT_FRESHNESS_FIELDS.some((item) => item.namespace === 'interaction' && item.key === key)).map((key) => ({
    namespace: 'interaction',
    key,
  })),
  ...BACKGROUND_PROMPT_FIELDS.filter((field) => !PROMPT_FRESHNESS_FIELDS.some((item) => item.namespace === field.namespace && item.key === field.key)),
];

/** 下线过的工具名：出现在提示词里、又不在当前工具表里 → 过期（serp_search 依赖的内部网关已下线；另两个是旧版前台双工具协议）。 */
export const RETIRED_TOOL_NAMES: readonly string[] = ['serp_search', 'query_task_progress', 'delegation_control'];

/** 旧版规则的编号（界面按编号出文案）；legacy-default = 整段就是历史上某个默认文本。 */
export type LegacyPromptRuleId = 'delegate-all-facts' | 'cron-for-time' | 'legacy-default';

/** 一段提示词可能过期的原因。 */
export type StalePromptReason =
  /** 写死了某次会话的运行时上下文（session_id / current_time_iso…）：每次会话都会再拼一份新的，存着的这份只会误导。 */
  | { kind: 'runtime-context' }
  /** 引用了当前工具表里没有的工具（已下线）。 */
  | { kind: 'retired-tool'; tools: string[] }
  /** 沿用了旧版默认提示词里已经改掉的规则，或整段就是旧版默认原文。 */
  | { kind: 'legacy-rule'; rules: LegacyPromptRuleId[] };

/**
 * 写死的会话运行时上下文：只认「块」的形状——单独成行的 [会话运行时上下文] 标题、或标题紧跟 key=value（换行被压成空格时）——
 * 新版默认提示词在正文里**提到**这个块名（「见任务正文末尾的[会话运行时上下文]」）不算。
 */
const RUNTIME_CONTEXT_PATTERNS: readonly RegExp[] = [
  /^\s*\[会话运行时上下文\]\s*$/m,
  /\[会话运行时上下文\]\s*(?:session_id|timezone|locale|utc_offset|session_started_at|current_time_iso)=/,
  /^\s*\[Session runtime context\]\s*$/m,
  /\[Session runtime context\]\s*(?:session_id|timezone|locale|utc_offset|session_started_at|current_time_iso)=/,
  /session_id=sess_/,
  /current_time_iso=/,
];

/**
 * 旧版默认提示词里后来改掉的规则（用户存的是旧默认的原文、或在旧默认上改的时认得出来）：
 * - delegate-all-facts：旧委派纪律第 1 条「客观事实、数字、日期…一律委派后台」——前台工具（web_search / 计算 / 卡片）上线后改成了前台优先；
 * - cron-for-time：旧后台提示词「取当前时间…用 cron_schedule」——当前时间改由会话运行时上下文提供，不再为取时间建定时任务。
 */
const LEGACY_PROMPT_RULES: ReadonlyArray<{ id: Exclude<LegacyPromptRuleId, 'legacy-default'>; pattern: RegExp }> = [
  { id: 'delegate-all-facts', pattern: /客观事实[^。；;\n]{0,24}一律委派后台/ },
  { id: 'cron-for-time', pattern: /(?:取|获取|查)(?:当前)?时间[^。；;\n]{0,12}cron_schedule/ },
];

/** 比较「是不是同一段文本」前的归一：空白（含换行）压成一个空格、去首尾——设置页 / 旧客户端存值时可能把换行压成了空格。 */
export function normalizePromptText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 提示词指纹：归一后文本的「长度 + 53 位哈希（cyrb53）」——只用来判「是不是历史上某个默认文本」，不是安全用途；
 * 不用 BigInt / node:crypto，前后端都能算。
 */
export function promptFingerprint(text: string): string {
  const normalized = normalizePromptText(text);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${normalized.length}:${hash.toString(16).padStart(14, '0')}`;
}

/**
 * 历史上出现过的默认文本的指纹（按字段；不含当前默认值）。2026-10-02 从 git 全部历史提取（TypeScript 编译器求值每个提交里
 * 配置面 defaults 的这三个键，空白归一后去重）：brain.systemPrompt 6 版、interaction.taskPrompt 2 版、
 * interaction.delegationContract 4 版。
 * 改默认提示词时：把被换掉的那版的指纹加进来（core 的 prompt-freshness 测试会因当前默认值的指纹变了而失败、提示你这么做）——
 * 库里存着那版原文的安装下次启动就由默认提示词收敛换成新默认，漏加就一直停在旧版。
 */
export const HISTORICAL_DEFAULT_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = {
  'brain.systemPrompt': [
    '100:0609f181e6693c', // fa3003b 起（初版，100 字）
    '186:0f7b902cb7b96a', // 4cad32e 起（186 字）
    '257:1c02e42aa9d347', // 5a4ef46 起（「结论必须是带实际答案的陈述句」，257 字）
    '768:0b7fb2dfe0e73e', // 10f0837 起（「后台的唯一执行者」+ serp_search / cron 取时间，768 字）
    '1136:024199018502f7', // 8a3ecf5 起（v26 主动性线重写，1136 字）
    '1168:18081fc20d67c8', // 7b63665 起（编排线，1168 字）
    '1317:09c17f3793851d', // 0.2.10 止（1317 字；10-09 对话复盘后加 shell 用法 / open_path / find_tools / 只说真做过的事）
    '1681:1556cd235812a7', // 0.2.12 止（1681 字；10-10 起「在屏幕上」只在登记了内容卡片 / 开了画布时才能说）
  ],
  'interaction.taskPrompt': [
    '70:1d455507c99a98', // fa3003b 起（「你是桌面语音助手」，70 字）
    '292:03fcac3a25a5cf', // 10f0837 起（「只聊天、只寒暄，用户…」，292 字）
    '293:0b83f7500e6dea', // 0.2.34 止（「你是前台语音助手（秘书）」，293 字；10-16 换成训练侧 v8 版）
  ],
  'interaction.delegationContract': [
    '237:080a1045278a8b', // 202d901 起（六条纪律、「客观事实一律委派后台」，237 字）
    '303:19bc8483a927fc', // 10f0837 起（303 字）
    '319:0f4aa06fd258af', // 6058cc6 起（319 字）
    '325:0c958cf82acf41', // 1a9444c 起（325 字）
    '340:1486d1bbde6651', // 0.2.28 止（340 字；七条纪律）
    '431:0ae43be0d1933a', // 0.2.34 止（431 字；八条纪律，第 7 条「只带 task_id 查进度」；10-16 换成训练侧版）
  ],
  'interaction.delegationContractEn': [
    '983:09b4ce4f4cdb4b', // feat/system-prompt-locales 合 0.2.29 前（983 字；七条纪律，未发版——只为跑过该分支的库能收敛）
    '1250:01b30face361bf', // 0.2.34 止（1250 字；第 7 条「only task_id」，10-16 改成发查询 message）
  ],
  // 这两段 0.2.61 止的「默认值」就是空串（训练侧没给英文版，当时按空串留着；空串段拼装时被过滤掉，英文会话里直接没有这一段）。
  // 0.2.62 补上英文默认——存量安装库里躺着的那行空串要靠这条指纹被认成「历史默认」才会被收敛换掉，漏了就一直缺这两段。
  'interaction.styleGuideEn': [
    '0:0bdcb81aee8d83', // 0.2.61 止（空串）
  ],
  'interaction.cardGuideEn': [
    '0:0bdcb81aee8d83', // 0.2.61 止（空串）
  ],
};

/** 这段文本是否就是历史上某个默认文本（field 给了只比这个字段的；不给比全部字段的）。 */
export function isHistoricalDefault(text: string, field?: string): boolean {
  const fingerprint = promptFingerprint(text);
  const lists = field !== undefined ? [HISTORICAL_DEFAULT_FINGERPRINTS[field] ?? []] : Object.values(HISTORICAL_DEFAULT_FINGERPRINTS);
  return lists.some((list) => list.includes(fingerprint));
}

/**
 * 一段提示词的过期原因（纯函数）：写死了运行时上下文 / 引用了当前工具表里没有的已下线工具 / 沿用了旧版规则或就是旧版默认原文。
 * currentTools：当前工具表（前台 + 后台 + MCP / 动态工具的名字）；拿不到工具表的场合（启动期迁移）传空集合，已下线的工具照样报。
 * field：'namespace.key'（如 'brain.systemPrompt'），只拿这个字段的历史默认比对；不给就比全部字段的。
 */
export function stalePromptReasons(text: string, currentTools: ReadonlySet<string>, field?: string): StalePromptReason[] {
  const reasons: StalePromptReason[] = [];
  if (RUNTIME_CONTEXT_PATTERNS.some((pattern) => pattern.test(text))) reasons.push({ kind: 'runtime-context' });
  const tools = RETIRED_TOOL_NAMES.filter((name) => !currentTools.has(name) && new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text));
  if (tools.length > 0) reasons.push({ kind: 'retired-tool', tools });
  const rules: LegacyPromptRuleId[] = LEGACY_PROMPT_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.id);
  if (isHistoricalDefault(text, field)) rules.push('legacy-default');
  if (rules.length > 0) reasons.push({ kind: 'legacy-rule', rules });
  return reasons;
}
