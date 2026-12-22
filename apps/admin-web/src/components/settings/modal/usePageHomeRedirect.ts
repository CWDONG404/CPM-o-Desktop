/**
 * 设置弹窗落到页内家 namespace 时改去功能页（评审 X2「一个功能只有一个主页」）：所有入口——/settings?ns=… 深链（SettingsDeepLink）、
 * openSettings({ns})（就绪清单 / 体检 action / 能力页「去配置」）、设置搜索点结果——都先写进 store 的 target，这里在弹窗壳（常驻、不等 lazy 的
 * 弹窗体）统一判：target 指向页内家 → 关掉设置弹窗、清掉落点（下次从侧栏打开回默认分组，不再被带去功能页），再 navigate 到功能页「设置」抽屉。
 * 返回 true 时弹窗壳不显示弹窗（避免先弹出再收起）。
 */
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSettingsModal, type SettingsModalState } from '../../../store/settingsModal';
import { pageHomeHrefOf } from '../pageHomeTarget';

/** 弹窗开着且落点是页内家时要去的地址；否则 undefined。 */
export function pageHomeRedirectOf(state: Pick<SettingsModalState, 'open' | 'target'>): string | undefined {
  return state.open && state.target !== null ? pageHomeHrefOf(state.target) : undefined;
}

/** 执行一次跳转（effect 里调；单测直接调）：关弹窗 + 清落点 + 跳功能页。不是页内家落点时什么都不做、返回 undefined。 */
export function redirectToPageHome(navigate: (to: string) => unknown): string | undefined {
  const href = pageHomeRedirectOf(useSettingsModal.getState());
  if (href === undefined) return undefined;
  useSettingsModal.getState().closeSettings();
  useSettingsModal.setState({ target: null });
  void navigate(href);
  return href;
}

export function usePageHomeRedirect(): boolean {
  const navigate = useNavigate();
  const href = useSettingsModal(pageHomeRedirectOf);
  const serial = useSettingsModal((state) => state.serial);
  useEffect(() => {
    if (href !== undefined) redirectToPageHome(navigate);
  }, [href, serial, navigate]);
  return href !== undefined;
}
