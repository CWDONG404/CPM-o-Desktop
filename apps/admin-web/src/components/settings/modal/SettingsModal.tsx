/**
 * 设置主弹窗（壳）：antd Modal 1200 宽（≤96vw）、居中、无 footer、关闭即销毁；body 零内边距，高度 min(780px, 86vh)，
 * 内部三栏（左 SettingsNav 200px / 中 分组头 + 滚动区 / 右 SettingsHelpPanel 300px）由 SettingsModalBody 渲染——body 按需 lazy 装载，
 * AppShell 常驻的只有这层壳与 store。
 * - 打开：侧栏「设置」、Cmd / Ctrl + ,、/settings?… 深链（pages/SettingsDeepLink）；关：Esc / 蒙层 / 右上角 ×（antd 默认）；
 * - 弹窗里点到去别的页面的站内链接（能力页 / 观测页等）先关弹窗再放行；/settings 深链由弹窗自己接管、保持打开（closesSettingsModal）；
 * - 落点是页内家 namespace（记忆 / 自动化 / 能力 / 画布页的参数，X2）：usePageHomeRedirect 关弹窗跳功能页「设置」抽屉，弹窗不露面；
 * - 二级「高级设置」弹窗（compact/AdvancedSettingsHost）挂在 body 内，zIndex 1100 压在本弹窗之上；
 * - body 上把主题 token 写成 --cpm-cfg-* 变量（COMPACT_THEME_STYLE），弹窗里所有设置行（SettingRow）据此取色。
 */
import { Suspense, lazy, useEffect, type MouseEvent } from 'react';
import { Modal, Spin } from 'antd';
import { useSettingsModal } from '../../../store/settingsModal';
import { COMPACT_THEME_STYLE } from '../compact/CompactNamespaceRows';
import { usePageHomeRedirect } from './usePageHomeRedirect';
import './settings-modal.css';

const SettingsModalBody = lazy(() => import('./SettingsModalBody'));

export const SETTINGS_MODAL_WIDTH = 1200;
export const SETTINGS_MODAL_MAX_WIDTH = '96vw';

/** Cmd / Ctrl + ,（不带 Alt / Shift）= 打开设置。 */
export function isSettingsShortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): boolean {
  return event.key === ',' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

/** 弹窗里的站内链接：除 /settings 深链（弹窗自己接管、保持打开）外，去别的页面都先关弹窗。外链 / 锚点 / 下载直链不关。 */
export function closesSettingsModal(href: string | null | undefined): boolean {
  if (href === null || href === undefined || !href.startsWith('/') || href.startsWith('/api/')) return false;
  return !(href === '/settings' || href.startsWith('/settings?'));
}

export function SettingsModal() {
  const open = useSettingsModal((state) => state.open);
  const closeSettings = useSettingsModal((state) => state.closeSettings);
  const openSettings = useSettingsModal((state) => state.openSettings);
  const redirecting = usePageHomeRedirect();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isSettingsShortcut(event)) return;
      event.preventDefault();
      openSettings();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openSettings]);

  const onClickCapture = (event: MouseEvent<HTMLDivElement>): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a[href]');
    if (anchor !== null && closesSettingsModal(anchor.getAttribute('href'))) closeSettings();
  };

  return (
    <Modal
      open={open && !redirecting}
      onCancel={closeSettings}
      width={SETTINGS_MODAL_WIDTH}
      style={{ maxWidth: SETTINGS_MODAL_MAX_WIDTH }}
      centered
      footer={null}
      closable
      keyboard
      maskClosable
      destroyOnHidden
      title={null}
      className="cpm-settings-modal"
      styles={{ body: { padding: 0 } }}
    >
      <div className="cpm-settings-modal-body" onClickCapture={onClickCapture} style={COMPACT_THEME_STYLE}>
        <Suspense
          fallback={
            <div className="cpm-settings-modal-loading">
              <Spin />
            </div>
          }
        >
          <SettingsModalBody />
        </Suspense>
      </div>
    </Modal>
  );
}
