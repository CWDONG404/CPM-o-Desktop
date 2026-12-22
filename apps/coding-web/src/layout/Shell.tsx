/**
 * 外壳：左栏（品牌 +「新建 agent 会话」+ 工作区 → agent 会话树 + 底部就绪状态 / 设置）+ 主区。
 * 左栏可拖宽、可收起（宽度 / 收起状态存 store/uiLayout；收起后主区左上角留一个展开按钮）。底部「回到 CPM-o Desktop」切回主界面（adminLink）。「设置」打开本前台自己的设置（CodingSettingsDialog）；其余设置仍在管理界面（对话框底部链接）。
 */
import { useState, type ReactNode } from 'react';
import { ArrowLeftOutlined, CheckCircleFilled, MenuFoldOutlined, MenuUnfoldOutlined, PlusOutlined, SettingOutlined, WarningFilled } from '@ant-design/icons';
import { Button, Typography } from 'antd';
import { SIDEBAR_WIDTH, useUiLayout } from '../store/uiLayout';
import { useDragResize } from '../hooks/useDragResize';
import { useReadiness } from '../hooks/useReadiness';
import { ResizeHandle } from './ResizeHandle';
import { useDragRegionProps } from '../theme/appearance';
import { useMessages } from '../i18n/messages';
import { BG_LAYOUT, STATUS_OK, STATUS_WARNING } from '../theme/tokens';
import { SIDEBAR_BG, SIDEBAR_LINE } from '../components/sidebar/sidebarShared';
import { ModelBestLogo } from '../components/brand/ModelBestLogo';
import { CodingSessionList } from '../components/coding/CodingSessionList';
import { NewCodingSessionDialog } from '../components/coding/NewCodingSessionDialog';
import { WorkspaceManagerDialog } from '../components/coding/WorkspaceManagerDialog';
import { CodingSettingsDialog } from '../components/coding/CodingSettingsDialog';
import { PhotoShutterOverlay } from '../components/coding/PhotoShutterOverlay';
import { CameraTroubleNotice } from '../components/camera/CameraTroubleNotice';
import { MicTroubleNotice } from '../components/microphone/MicTroubleNotice';
import { useCoding } from '../store/coding';
import { openAdmin } from '../adminLink';
import { AiContentNotice, ComplianceFooter } from '../components/compliance/ComplianceNotice';

function ReadinessLine() {
  const words = useMessages().coding.readiness;
  const readiness = useReadiness();
  if (!readiness.loaded) return null;
  const first = readiness.blocking[0];
  const warn = first !== undefined;
  return (
    <button
      type="button"
      className={warn ? 'cpm-side-status cpm-cw-status is-warn' : 'cpm-side-status cpm-cw-status'}
      title={warn ? words.openSettings : undefined}
      onClick={() => (warn ? openAdmin(first.href) : undefined)}
      disabled={!warn}
    >
      {warn ? <WarningFilled style={{ color: STATUS_WARNING }} /> : <CheckCircleFilled style={{ color: STATUS_OK }} />}
      <span>{warn ? words.missing(readiness.blocking.map((row) => row.title)) : words.ready}</span>
    </button>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const m = useMessages();
  const sidebarWidth = useUiLayout((state) => state.sidebarWidth);
  const collapsed = useUiLayout((state) => state.sidebarCollapsed);
  const setLayout = useUiLayout((state) => state.set);
  const dragRegion = useDragRegionProps();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const resize = useDragResize({
    value: sidebarWidth,
    min: SIDEBAR_WIDTH.min,
    max: SIDEBAR_WIDTH.max,
    axis: 'x',
    onChange: (next) => setLayout('sidebarWidth', next),
    onDoubleClick: () => setLayout('sidebarWidth', SIDEBAR_WIDTH.initial),
  });
  return (
    <div className="cpm-shell" style={{ display: 'flex', height: '100vh', width: '100vw', overflow: 'hidden', background: BG_LAYOUT, paddingTop: 'var(--cpm-titlebar-inset, 0px)' }}>
      {!collapsed && (
        <aside
          className={resize.dragging ? 'cpm-glass-sidebar is-resizing' : 'cpm-glass-sidebar'}
          style={{
            width: resize.size,
            flex: 'none',
            background: SIDEBAR_BG,
            borderRight: `1px solid ${SIDEBAR_LINE}`,
            display: 'flex',
            flexDirection: 'column',
            padding: '14px 12px 12px',
            minWidth: 0,
            position: 'relative',
          }}
        >
          <div {...dragRegion} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '2px 8px 14px' }}>
            <span aria-hidden className="cpm-side-logo" style={{ width: 20, height: 20, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <ModelBestLogo height={16.5} />
            </span>
            <Typography.Text strong style={{ fontSize: 13.5, flex: 1 }}>
              {m.common.appName}
            </Typography.Text>
            <button type="button" className="cpm-cw-side-toggle" title={m.coding.shell.collapseSidebar} aria-label={m.coding.shell.collapseSidebar} onClick={() => setLayout('sidebarCollapsed', true)}>
              <MenuFoldOutlined />
            </button>
          </div>
          <Button type="default" icon={<PlusOutlined />} block style={{ justifyContent: 'flex-start', display: 'flex', alignItems: 'center' }} onClick={() => useCoding.getState().setNewSessionOpen(true)}>
            {m.coding.sidebar.newSession}
          </Button>
          <CodingSessionList />
          <div className="cpm-cw-side-foot">
            <button type="button" className="cpm-cw-side-link" onClick={() => setSettingsOpen(true)}>
              <SettingOutlined />
              <span>{m.coding.shell.settings}</span>
            </button>
            <button type="button" className="cpm-cw-side-link" title={m.coding.shell.backToDesktopHint} onClick={() => openAdmin('/')}>
              <ArrowLeftOutlined />
              <span>{m.coding.shell.backToDesktop}</span>
            </button>
            <ReadinessLine />
          </div>
          <ResizeHandle
            axis="x"
            dragging={resize.dragging}
            label={m.coding.shell.resizeSidebar}
            onMouseDown={resize.handleProps.onMouseDown}
            onDoubleClick={resize.handleProps.onDoubleClick}
            style={{ position: 'absolute', top: 0, right: -3, bottom: 0, width: 6 }}
          />
        </aside>
      )}
      <main className="cpm-shell-main" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative', background: BG_LAYOUT }}>
        {collapsed && (
          <button type="button" className="cpm-cw-side-toggle is-floating" title={m.coding.shell.expandSidebar} aria-label={m.coding.shell.expandSidebar} onClick={() => setLayout('sidebarCollapsed', false)}>
            <MenuUnfoldOutlined />
          </button>
        )}
        <AiContentNotice />
        <div className="cpm-shell-content" style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>{children}</div>
        <ComplianceFooter />
      </main>
      <NewCodingSessionDialog />
      <WorkspaceManagerDialog />
      <CodingSettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <PhotoShutterOverlay />
      {/* 摄像头打不开的指路（常驻通知）：权限被拒时给「打开摄像头权限设置」按钮，其余几类各说各的下一步 */}
      <CameraTroubleNotice />
      {/* 麦克风打不开的指路（常驻通知）：权限被拒时给「打开麦克风权限设置」按钮，其余几类各说各的下一步 */}
      <MicTroubleNotice />
    </div>
  );
}
