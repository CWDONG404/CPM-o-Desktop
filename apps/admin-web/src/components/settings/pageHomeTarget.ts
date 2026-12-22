/**
 * 设置弹窗这一侧对「页内家」（pageHomes.ts，评审 X2）的落点与称呼（纯函数，无 React；设置弹窗壳 / 设置搜索 / 「已移到某页」提示与单测共用）。
 *
 * - pageHomeHrefOf：深链 / openSettings 的落点是页内家 namespace 时，给出功能页「设置」抽屉的地址（/memory?settings=memory&settingsField=…）；
 *   归能力页管的工具开关（如 brain-tools.shellEnabled，抽屉里不出）直接落能力页对应工具行。设置弹窗壳据此关弹窗跳过去（usePageHomeRedirect）；
 * - pageHomeNavKey / pageHomeLabel：功能页的称呼 = 侧栏入口名（shell.nav.*：记忆 / 自动化 / 能力 / 画布），提示与搜索结果里写「在「记忆」页」。
 */
import type { Messages } from '../../i18n/messages/zh-CN';
import { capabilityHrefFor, isCapabilityManaged } from './capabilityHomes';
import { PAGE_SETTINGS_HOMES, pageSettingsHref, type SettingsFeature } from './pageHomes';
import { isDiagPageKey, type SettingsQuery } from './settingsSections';

/** 功能页 → 侧栏入口文案键（shell.nav.*）。 */
export const FEATURE_NAV_KEYS: Readonly<Record<SettingsFeature, keyof Messages['shell']['nav']>> = {
  memory: 'memory',
  automation: 'automation',
  capabilities: 'capabilities',
  canvas: 'canvases',
};

/** 页内家 namespace 所在功能页的侧栏入口文案键；不是页内家 → undefined。 */
export function pageHomeNavKey(namespace: string): keyof Messages['shell']['nav'] | undefined {
  const home = PAGE_SETTINGS_HOMES[namespace];
  return home === undefined ? undefined : FEATURE_NAV_KEYS[home.feature];
}

/** 页内家 namespace 所在功能页的名字（当前语言的侧栏入口名 shell.nav.*，如「记忆」）；不是页内家 → undefined。 */
export function pageHomeLabel(m: Pick<Messages, 'shell'>, namespace: string): string | undefined {
  const key = pageHomeNavKey(namespace);
  return key === undefined ? undefined : m.shell.nav[key];
}

/**
 * 深链落到页内家 namespace 时的去处；不是页内家、没给 ns、或带的是合法观测页（?page= 先走路由）→ undefined。
 * 归能力页管的字段落能力页工具行（capabilityHomes），其余落功能页抽屉并定位字段。
 */
export function pageHomeHrefOf(query: SettingsQuery): string | undefined {
  const { page, ns, field } = query;
  if (isDiagPageKey(page) || ns === undefined || ns === null || ns === '' || PAGE_SETTINGS_HOMES[ns] === undefined) return undefined;
  const key = field === undefined || field === null || field === '' ? undefined : field;
  if (isCapabilityManaged(ns, key)) return capabilityHrefFor(ns, key);
  return pageSettingsHref(ns, key);
}
