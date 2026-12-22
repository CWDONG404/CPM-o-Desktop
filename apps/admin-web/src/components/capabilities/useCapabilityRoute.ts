/**
 * 能力页路由状态：地址（?tab= + hash）是唯一事实源——当前 tab、要定位的锚点、MCP tab 的 focusTool / focusServer 都由它解析（capabilityTabs.ts）；
 * 点 tab = 改 ?tab=（替换历史、去掉 hash，免得切回来又滚一次）；点总览的数字 / chip = 推一条新地址（可带 #tool-<name>）。
 * 本页「设置」抽屉的参数 ?settings= / ?settingsField= 与它们并存：解析只看 tab 与 hash，不受影响；定位 trigger 用
 * settings/feature 的 nextRouteTrigger——只开关抽屉的导航沿用上一次的 trigger，背后的页面不会重新滚到锚点、闪一下。
 */
import { useCallback, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { nextRouteTrigger, type RouteTrigger } from '../settings/feature/featureSettingsUrl';
import { capabilityTabHref, parseCapabilityLocation, resolveCapabilityTarget, type CapabilityCatalogs, type CapabilityTab, type CapabilityTarget } from './capabilityTabs';

export interface CapabilityRoute {
  target: CapabilityTarget;
  /** 每次导航都变（同一地址连点两次也会重新定位）；只开关设置抽屉的导航不变。 */
  trigger: string;
  /** 切 tab（替换历史，不带锚点）。 */
  selectTab: (tab: CapabilityTab) => void;
  /** 切 tab 并定位到某个工具行（推一条历史）。 */
  goTo: (tab: CapabilityTab, tool?: string) => void;
}

export function useCapabilityRoute(catalogs: CapabilityCatalogs): CapabilityRoute {
  const location = useLocation();
  const navigate = useNavigate();
  const target = useMemo(() => resolveCapabilityTarget(parseCapabilityLocation(location.search, location.hash), catalogs), [location.search, location.hash, catalogs]);
  // 上一次的触发器状态：同一个 location.key 原样返回（StrictMode 二次渲染安全）
  const triggerRef = useRef<RouteTrigger>();
  const routeTrigger = nextRouteTrigger(triggerRef.current, location);
  triggerRef.current = routeTrigger;
  const selectTab = useCallback((tab: CapabilityTab) => void navigate(capabilityTabHref(tab), { replace: true }), [navigate]);
  const goTo = useCallback((tab: CapabilityTab, tool?: string) => void navigate(capabilityTabHref(tab, tool)), [navigate]);
  return { target, trigger: routeTrigger.trigger, selectTab, goTo };
}
