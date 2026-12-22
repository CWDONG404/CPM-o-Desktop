/**
 * /settings?… 深链接管（设置已改为弹窗，这个路由不渲染页面）：
 * - ?page=<观测页>（或别名 ?g=api）→ replace 到独立路由 /diagnostics/<page>（其它参数如 ?node= 原样带过去）；
 * - 其余（?ns=…&field=… / ?g=… / 空）→ 打开设置弹窗并定位，然后 replace 回弹窗下面该显示的页面（AppShell 记的上一页；没有就首页）。
 * 48 处既有 /settings?… 链接（就绪清单 / 体检 action / 能力页「去配置」/ 壳菜单 / 更新提示）因此全部变成「在当前页面上方弹出并定位到字段」。
 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { diagnosticsRouteOf, parseSettingsQuery, type SettingsQuery } from '../components/settings/settingsSections';
import { useLastLocation } from '../store/lastLocation';
import { openSettings } from '../store/settingsModal';

export type DeepLinkAction = { kind: 'route'; to: string } | { kind: 'modal'; query: SettingsQuery; to: string };

/** 纯函数：深链 search + 上一页 → 该做什么（单测直接测）。 */
export function settingsDeepLinkAction(search: string, lastPath: string | null): DeepLinkAction {
  const query = parseSettingsQuery(search);
  const route = diagnosticsRouteOf(query);
  if (route !== null) return { kind: 'route', to: route };
  return { kind: 'modal', query, to: lastPath ?? '/' };
}

export default function SettingsDeepLink() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const action = settingsDeepLinkAction(location.search, useLastLocation.getState().path);
    if (action.kind === 'modal') openSettings(action.query);
    void navigate(action.to, { replace: true });
  }, [location.search, navigate]);
  return null;
}
