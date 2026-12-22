/**
 * 功能页「设置」抽屉的路由状态：地址是唯一事实源（?settings=<ns>[&settingsField=<key>]，契约见 ../pageHomes.ts）。
 * - open / focus：由 readSettingsParams 解析（不是本页的配置面落到本页第一个面，字段丢掉）；
 * - openSettings(ns?, field?)：在当前地址上叠加参数并推一条历史（浏览器后退 = 关抽屉）；不给 ns = 本页第一个配置面；
 * - close()：replace 去掉两个参数，?tab= / hash 等原样保留；
 * - hrefFor(ns?, field?)：openSettings 同一落点的地址，给 <Link> 用（可在新标签页打开、静态渲染可断言）。
 * 页面里别处的「去配置」链接用 useSettingsHref / FeatureSettingsLink（任意配置面，相对当前位置）。
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { FEATURE_SETTINGS_NAMESPACES, readSettingsParams, type SettingsFeature } from '../pageHomes';
import { closedSettingsHref, localSettingsHref, settingsHrefFrom, type FeatureSettingsFocus } from './featureSettingsUrl';

export interface FeatureSettingsController {
  feature: SettingsFeature;
  open: boolean;
  /** 打开时落到的配置面（与字段）；关着时 undefined。 */
  focus: FeatureSettingsFocus | undefined;
  openSettings(namespace?: string, field?: string): void;
  close(): void;
  hrefFor(namespace?: string, field?: string): string;
}

/** 本页抽屉管的配置面：给的不是本页的（或没给）→ 本页第一个面。 */
export function ownNamespaceOf(feature: SettingsFeature, namespace: string | undefined): string {
  const own = FEATURE_SETTINGS_NAMESPACES[feature];
  return namespace !== undefined && own.includes(namespace) ? namespace : (own[0] ?? '');
}

export function useFeatureSettings(feature: SettingsFeature): FeatureSettingsController {
  const location = useLocation();
  const navigate = useNavigate();
  const focus = useMemo(() => readSettingsParams(location.search, feature), [location.search, feature]);
  const hrefFor = useCallback(
    (namespace?: string, field?: string): string => {
      const resolved = ownNamespaceOf(feature, namespace);
      return localSettingsHref(location, resolved, resolved === namespace ? field : undefined);
    },
    [feature, location],
  );
  const openSettings = useCallback((namespace?: string, field?: string) => void navigate(hrefFor(namespace, field)), [navigate, hrefFor]);
  const close = useCallback(() => void navigate(closedSettingsHref(location), { replace: true }), [navigate, location]);
  return { feature, open: focus !== undefined, focus, openSettings, close, hrefFor };
}

/** 任意配置面（字段）的设置入口地址，相对当前位置（本页抽屉 / 别的功能页抽屉 / 设置弹窗，见 settingsHrefFrom）。 */
export function useSettingsHref(namespace: string, field?: string): string {
  const location = useLocation();
  return settingsHrefFrom(location, namespace, field);
}
