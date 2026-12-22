/**
 * 就绪中心（评审 X1「就绪状态散在 5 处 → 全局只留一个状态入口，点开看清单并可一键修复」）：右侧抽屉，宽 520，开关在 store/readiness。
 * 挂在侧栏里一次（SidebarNav，展开 / 收起两态都在）；入口：侧栏底部状态点、设置「模型与端点」顶部清单的「展开」、设置「开发者」组的指引行。
 *
 * - 顶部总状态 +「重新体检」、体检全量项一项一行：ReadinessPanel；底部：重新运行安装引导（关抽屉 → /onboarding?restart=1）。
 * - 行的「去处理」：先关抽屉，再 navigate 到体检给的深链——/settings?… 由 SettingsDeepLink 打开设置弹窗并定位到字段，
 *   观测页 / 功能页照常跳转；语音转写的一键动作（AsrQuickEnable）在行内就地完成，不关抽屉。
 * - 一次只开一层：抽屉打开时设置弹窗还开着（从弹窗里的入口进来）→ 先关弹窗；抽屉开着时又打开了设置（Cmd+, / 深链）→ 收起抽屉。
 *   不叠在弹窗上，免得两层遮罩、Esc 归属和 zIndex 纠缠。
 * - 正文只在打开后挂载、关上即卸（destroyOnHidden）：关着时不跑体检轮询。
 */
import { useEffect } from 'react';
import { CloseOutlined, RedoOutlined } from '@ant-design/icons';
import { Button, Drawer, Tooltip } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useMessages, type Messages } from '../../i18n/messages';
import { closeReadiness, useReadiness } from '../../store/readiness';
import { closeSettings, useSettingsModal } from '../../store/settingsModal';
import { TEXT_SECONDARY } from '../../theme/tokens';
import { ONBOARDING_RESTART_PATH } from '../settings/settingsSections';
import { ReadinessPanel } from './ReadinessPanel';

export const READINESS_DRAWER_WIDTH = 520;

/** 底部：重新运行安装引导（纯视图）。 */
export function ReadinessFooter({ t, onRerunGuide }: { t: Messages['readiness']; onRerunGuide: () => void }) {
  return (
    <div className="cpm-readiness-footer" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
      <Button icon={<RedoOutlined />} onClick={onRerunGuide} className="cpm-readiness-rerun">
        {t.footer.rerunGuide}
      </Button>
      <span style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.4, minWidth: 0 }}>{t.footer.rerunGuideHint}</span>
    </div>
  );
}

/**
 * 一次只开一层（见文件头）：抽屉刚打开时关掉设置弹窗、设置弹窗刚打开时收起抽屉；只对各自「刚打开」的那一下起作用。
 * 同一次提交里两边一起打开（极少见）：第一个 effect 已关掉设置弹窗，第二个看到弹窗已关就不再收抽屉——抽屉留下。
 * 返回抽屉是否打开。
 */
export function useReadinessExclusive(): boolean {
  const open = useReadiness((state) => state.open);
  const settingsOpen = useSettingsModal((state) => state.open);
  useEffect(() => {
    if (open && useSettingsModal.getState().open) closeSettings();
  }, [open]);
  useEffect(() => {
    if (settingsOpen && useSettingsModal.getState().open && useReadiness.getState().open) closeReadiness();
  }, [settingsOpen]);
  return open;
}

export function ReadinessDrawer() {
  const t = useMessages().readiness;
  const navigate = useNavigate();
  const open = useReadinessExclusive();

  const go = (href: string): void => {
    closeReadiness();
    void navigate(href);
  };
  const rerunGuide = (): void => {
    closeReadiness();
    closeSettings();
    void navigate(ONBOARDING_RESTART_PATH);
  };

  return (
    <Drawer
      open={open}
      onClose={closeReadiness}
      width={READINESS_DRAWER_WIDTH}
      destroyOnHidden
      rootClassName="cpm-readiness-drawer"
      title={t.title}
      closable={{
        placement: 'end',
        'aria-label': t.close,
        closeIcon: (
          <Tooltip title={t.close}>
            <CloseOutlined />
          </Tooltip>
        ),
      }}
      footer={<ReadinessFooter t={t} onRerunGuide={rerunGuide} />}
    >
      <ReadinessPanel onNavigate={go} />
    </Drawer>
  );
}
