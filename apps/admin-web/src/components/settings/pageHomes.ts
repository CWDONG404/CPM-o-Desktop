/**
 * 功能参数的「页内家」（2026-10-16 设置信息架构第二轮，评审 X2「一个功能只有一个主页，其参数放在该页内」）：
 * 下面这些配置 namespace 不再出现在设置弹窗的任何分组里，改由对应功能页的「设置」抽屉（FeatureSettingsDrawer）承载——
 * 记忆页管记忆参数、自动化页管唤醒 / 人脸与输入过滤、能力页管工具服务参数 / 子智能体 / 热注册、画布页管画布。
 * （浏览器伴读 reading-companion 2026-12-02 曾在能力页抽屉；2026-12-04 起归设置弹窗自己的「浏览器伴读」分组，见 settingsSections.ts。）
 *
 * 契约（设置弹窗线、功能页线、单测共用；纯数据 + 纯函数，无 React）：
 * - 设置弹窗：分组与 catchAll 都不认领这些 namespace；深链 /settings?ns=<ns>[&field=] 与 openSettings({ns}) 落到它们时，
 *   关掉弹窗并跳到 pageSettingsHref(ns, field)；设置搜索命中它们的字段时标「在「<页面>」页」并跳过去。
 * - 功能页：读 URL 参数 ?settings=<ns>[&settingsField=<key>] 打开抽屉并定位；关闭抽屉时把这两个参数从 URL 去掉（replace）。
 */

export type SettingsFeature = 'memory' | 'automation' | 'capabilities' | 'canvas';

export interface PageSettingsHome {
  feature: SettingsFeature;
  /** 功能页路由。 */
  path: string;
  /** 该页的标签页参数（?tab=）；没有标签页或落默认页时省略。 */
  tab?: string;
}

/** namespace → 页内家（顺序即抽屉里的分组顺序，见 FEATURE_SETTINGS_NAMESPACES）。 */
export const PAGE_SETTINGS_HOMES: Readonly<Record<string, PageSettingsHome>> = {
  memory: { feature: 'memory', path: '/memory' },
  'foreground-memory': { feature: 'memory', path: '/memory' },
  perception: { feature: 'automation', path: '/automation', tab: 'perception' },
  'rule-gate': { feature: 'automation', path: '/automation' },
  'brain-tools': { feature: 'capabilities', path: '/capabilities', tab: 'background' },
  'agent-runner': { feature: 'capabilities', path: '/capabilities', tab: 'agents' },
  'tool-registry': { feature: 'capabilities', path: '/capabilities', tab: 'dynamic' },
  canvas: { feature: 'canvas', path: '/canvases' },
};

/** 每个功能页抽屉里的配置面（展示顺序）。 */
export const FEATURE_SETTINGS_NAMESPACES: Readonly<Record<SettingsFeature, readonly string[]>> = {
  memory: ['memory', 'foreground-memory'],
  automation: ['perception', 'rule-gate'],
  capabilities: ['brain-tools', 'agent-runner', 'tool-registry'],
  canvas: ['canvas'],
};

/** 功能页读的 URL 参数：打开抽屉并落到某配置面 / 某字段。 */
export const SETTINGS_PARAM = 'settings';
export const SETTINGS_FIELD_PARAM = 'settingsField';

export function isPageHomedNamespace(namespace: string): boolean {
  return Object.prototype.hasOwnProperty.call(PAGE_SETTINGS_HOMES, namespace);
}

/** 页内家地址：/memory?settings=memory&settingsField=l1TokenBudget；有 tab 的页带 ?tab=。不是页内家的 namespace 返回 undefined。 */
export function pageSettingsHref(namespace: string, field?: string): string | undefined {
  const home = PAGE_SETTINGS_HOMES[namespace];
  if (home === undefined) return undefined;
  const params = new URLSearchParams();
  if (home.tab !== undefined) params.set('tab', home.tab);
  params.set(SETTINGS_PARAM, namespace);
  if (field !== undefined && field !== '') params.set(SETTINGS_FIELD_PARAM, field);
  return `${home.path}?${params.toString()}`;
}

/** 某功能页抽屉的入口地址（不指定配置面：落第一个）。 */
export function featureSettingsHref(feature: SettingsFeature): string {
  const first = FEATURE_SETTINGS_NAMESPACES[feature][0];
  return first !== undefined ? (pageSettingsHref(first) ?? '/') : '/';
}

/** 从功能页 URL 里读出要打开的配置面与字段（不是本页的配置面返回 undefined）。 */
export function readSettingsParams(search: string, feature: SettingsFeature): { namespace: string; field?: string } | undefined {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const namespace = params.get(SETTINGS_PARAM);
  if (namespace === null || namespace === '') return undefined;
  // ?settings=1 / ?settings=open：打开本页抽屉、不指定配置面
  const own = FEATURE_SETTINGS_NAMESPACES[feature];
  const resolved = own.includes(namespace) ? namespace : own[0];
  if (resolved === undefined) return undefined;
  const field = params.get(SETTINGS_FIELD_PARAM);
  return field !== null && field !== '' && resolved === namespace ? { namespace: resolved, field } : { namespace: resolved };
}

/** 关闭抽屉时要从 URL 去掉的参数后的 search（保留 tab 等其它参数）。 */
export function withoutSettingsParams(search: string): string {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  params.delete(SETTINGS_PARAM);
  params.delete(SETTINGS_FIELD_PARAM);
  const rest = params.toString();
  return rest === '' ? '' : `?${rest}`;
}
