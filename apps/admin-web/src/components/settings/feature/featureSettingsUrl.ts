/**
 * 功能页「设置」抽屉的地址读写（纯函数，无 React；useFeatureSettings / 能力页路由与「去配置」/ 单测共用）。
 *
 * 契约在 ../pageHomes.ts：功能页读 `?settings=<ns>[&settingsField=<key>]` 打开抽屉并定位，关抽屉时把这两个参数去掉（replace）。
 * 读参数（readSettingsParams）与去参数（withoutSettingsParams）直接用 pageHomes 的；这里补三件事：
 * - 在**当前地址**上叠加这两个参数（保留 ?tab= 与 hash：能力页的 tab / #tool-<name> 深链不被打乱）；
 * - 任意配置面的「去配置」地址相对当前位置怎么写（本页抽屉 / 别的功能页抽屉 / 设置弹窗）；
 * - 只开关抽屉的导航不算新的定位请求（能力页锚点定位的 trigger 不跟着变，背后的页面不重新滚动）。
 */
import { PAGE_SETTINGS_HOMES, SETTINGS_FIELD_PARAM, SETTINGS_PARAM, pageSettingsHref, withoutSettingsParams } from '../pageHomes';

/** 抽屉打开后落到哪：某配置面，可带字段。 */
export interface FeatureSettingsFocus {
  namespace: string;
  field?: string;
}

/** react-router location 里这里用到的部分。 */
export interface LocationLike {
  pathname: string;
  search: string;
  hash: string;
}

function paramsOf(search: string): URLSearchParams {
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
}

/** 当前 search 叠加 ?settings=<ns>[&settingsField=<key>]：其它参数原样保留；没给字段时去掉上一次的 settingsField。 */
export function withSettingsParams(search: string, namespace: string, field?: string): string {
  const params = paramsOf(search);
  params.set(SETTINGS_PARAM, namespace);
  if (field !== undefined && field !== '') params.set(SETTINGS_FIELD_PARAM, field);
  else params.delete(SETTINGS_FIELD_PARAM);
  return `?${params.toString()}`;
}

/** 本页抽屉的地址：当前路径 + 叠加了 settings 参数的 search + 原 hash。 */
export function localSettingsHref(location: LocationLike, namespace: string, field?: string): string {
  return `${location.pathname}${withSettingsParams(location.search, namespace, field)}${location.hash}`;
}

/** 关抽屉后的地址（replace 用）：去掉 settings 两个参数，tab / hash 保留。 */
export function closedSettingsHref(location: LocationLike): string {
  return `${location.pathname}${withoutSettingsParams(location.search)}${location.hash}`;
}

/** 设置弹窗深链（/settings?ns=<ns>[&field=<key>]，SettingsDeepLink 接管）。 */
export function settingsModalHref(namespace: string, field?: string): string {
  const params = new URLSearchParams({ ns: namespace });
  if (field !== undefined && field !== '') params.set('field', field);
  return `/settings?${params.toString()}`;
}

/**
 * 某配置面（字段）的设置入口，相对当前位置：
 * - 页内家就是当前这一页 → 当前地址叠加参数（不换 tab、不丢 hash，关抽屉回到原处）；
 * - 页内家在别的功能页 → 那一页的抽屉地址（pageSettingsHref，带该页的 ?tab=）；
 * - 不是页内家的配置面 → 设置弹窗深链。
 * 不给 from（组件外 / 不关心当前位置）时按「不在家」处理。
 */
export function settingsHrefFrom(from: LocationLike | undefined, namespace: string, field?: string): string {
  const home = PAGE_SETTINGS_HOMES[namespace];
  if (home === undefined) return settingsModalHref(namespace, field);
  if (from !== undefined && from.pathname === home.path) return localSettingsHref(from, namespace, field);
  return pageSettingsHref(namespace, field) ?? settingsModalHref(namespace, field);
}

/** search 里 settings 两个参数的指纹。 */
export function settingsParamsKey(search: string): string {
  const params = paramsOf(search);
  return `${params.get(SETTINGS_PARAM) ?? ''}\n${params.get(SETTINGS_FIELD_PARAM) ?? ''}`;
}

/** 定位触发器的状态（上一次导航的 key / 去掉 settings 参数后的地址 / settings 指纹 / 当前 trigger）。 */
export interface RouteTrigger {
  key: string;
  route: string;
  settings: string;
  trigger: string;
}

/**
 * 下一次的定位触发器：每次导航（location.key 变）都重新定位——同一个 chip 连点两次也会再滚一次；
 * 但只开关了设置抽屉的导航（除 settings 两个参数外路径 / search / hash 都没变）沿用上一次的 trigger，
 * 否则打开 / 关闭抽屉会让背后的页面重新滚到 #tool-<name> 并闪一下。同一个 key 再算一次（StrictMode 二次渲染）原样返回。
 */
export function nextRouteTrigger(previous: RouteTrigger | undefined, location: LocationLike & { key: string }): RouteTrigger {
  if (previous !== undefined && previous.key === location.key) return previous;
  const route = `${location.pathname}${withoutSettingsParams(location.search)}${location.hash}`;
  const settings = settingsParamsKey(location.search);
  if (previous !== undefined && previous.route === route && previous.settings !== settings) {
    return { key: location.key, route, settings, trigger: previous.trigger };
  }
  return { key: location.key, route, settings, trigger: location.key };
}
