/**
 * 应用外壳（用户端 v2）：左侧会话栏（可拖宽/可收起）+ 主区。
 *
 * - 展开态侧栏 = 新会话 + 搜索 + 会话列表（components/sidebar：当前会话 + 按分组的历史 / 已归档视图）+
 *   六个页面入口（任务/成果/画布/记忆/能力/自动化）+「设置」按钮（打开设置弹窗 SettingsModal，不是页面）+ 链路状态一行 +
 *   最底部账户入口（ext/account 的 SidebarRow 挂点：本发行没装账户提供方、或后端不支持时整体不出）；
 * - 收起态 = 图标栏（components/sidebar/SidebarRail：展开 / 新会话 / 会话弹层 / 回到当前会话，导航同为 36×36 图标，底部链路状态点 + 账户图标）；
 * - 设置弹窗挂在这里（全局一次）；每次路由变化记下 lastLocation，/settings?… 深链开完弹窗后回到它。
 * - 右栏（对话页）与底部时间轴由各页自己管，外壳只管左边界；
 * - 全部边界尺寸存 store/uiLayout（localStorage），把手走 ResizeHandle + useDragResize。
 *
 * 结构约束（玻璃样式按直接子元素挂）：新会话按钮 `.cpm-glass-sidebar > .ant-btn.ant-btn-block`、搜索 `> .cpm-side-search`、导航 `> nav`。
 */
import { useEffect, type ReactNode } from 'react';
import { CodeOutlined, ExportOutlined, MenuFoldOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Tooltip, Typography } from 'antd';
import { CODING_FRONT_IN_NEW_TAB, openCodingFront, useCodingFrontAvailable } from '../codingFront';
import { useLocation, useNavigate } from 'react-router-dom';
import { SIDEBAR_WIDTH, useUiLayout } from '../store/uiLayout';
import { useDragResize } from '../hooks/useDragResize';
import { ResizeHandle } from './ResizeHandle';
import { SettingsModal } from '../components/settings/modal/SettingsModal';
import { useLastLocation } from '../store/lastLocation';
import { useNewSessionGroup } from '../store/newSessionGroup';
import { useDragRegionProps } from '../theme/appearance';
import { useMessages } from '../i18n/messages';
import { ACCENT, BG_LAYOUT, TEXT_SECONDARY } from '../theme/tokens';
import { SIDEBAR_BG, SIDEBAR_LINE } from '../components/sidebar/sidebarShared';
import { SidebarSessionList } from '../components/sidebar/SidebarSessionList';
import { SidebarRail } from '../components/sidebar/SidebarRail';
import { SidebarNav, SidebarStatus } from '../components/sidebar/SidebarNav';
import { AccountSidebarRow } from '../ext/account';
import { useRunningTasks } from '../components/sidebar/useSidebarLive';
import { ModelBestLogo } from '../components/brand/ModelBestLogo';
import { AiContentNotice, ComplianceFooter } from '../components/compliance/ComplianceNotice';

// 拆分前从这里导出的几样（测试与外部引用照旧可用）
export { SIDEBAR_BG } from '../components/sidebar/sidebarShared';
export { sessionRowMenuItems } from '../components/sidebar/SessionRow';
export { currentSidebarSession } from '../components/sidebar/sidebarGroups';

/** 收起态宽度：左右 12px 留白让 36×36 的图标按钮正好居中。 */
export const COLLAPSED_WIDTH = 60;

/** 主 logo = CPM-o Desktop 小钢炮图标，收起态图标栏同一个。 */
function SidebarLogo() {
  return (
    <span aria-hidden className="cpm-side-logo" style={{ width: 20, height: 20, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <ModelBestLogo height={16.5} />
    </span>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const m = useMessages();
  const codingFront = useCodingFrontAvailable();
  const sidebarWidth = useUiLayout((state) => state.sidebarWidth);
  const collapsed = useUiLayout((state) => state.sidebarCollapsed);
  // 全屏放大演示：整窗只留画面 + 黑边，左侧会话列表与顶部让出区一起收起来（components/chat/VideoPresentOverlay）
  const presentFullscreen = useUiLayout((state) => state.videoPresentFullscreen);
  const setLayout = useUiLayout((state) => state.set);
  const { activeCount: activeTasks } = useRunningTasks();

  const resize = useDragResize({
    value: sidebarWidth,
    min: SIDEBAR_WIDTH.min,
    max: SIDEBAR_WIDTH.max,
    axis: 'x',
    onChange: (next) => setLayout('sidebarWidth', next),
    onDoubleClick: () => setLayout('sidebarWidth', SIDEBAR_WIDTH.initial),
  });
  const width = collapsed ? COLLAPSED_WIDTH : resize.size;
  const dragRegion = useDragRegionProps();
  // 记住设置弹窗下面是哪一页（/settings 深链本身不记；见 store/lastLocation）
  const rememberLocation = useLastLocation((state) => state.remember);
  useEffect(() => {
    rememberLocation(location.pathname, location.search);
  }, [location.pathname, location.search, rememberLocation]);
  // 侧栏顶部「新会话」= 进默认分组（分组头上的「＋」才带分组）
  const startNew = (): void => {
    useNewSessionGroup.getState().reset();
    void navigate('/');
  };

  const asideClass = ['cpm-glass-sidebar', collapsed ? 'is-collapsed' : '', resize.dragging ? 'is-resizing' : ''].filter((item) => item !== '').join(' ');
  return (
    // 顶部让出 overlay 标题栏高度（--cpm-titlebar-inset，浏览器/标准界面为 0px；全屏演示时让出区也不要）
    <div className="cpm-shell" style={{ display: 'flex', height: '100vh', width: '100vw', overflow: 'hidden', background: BG_LAYOUT, paddingTop: presentFullscreen ? 0 : 'var(--cpm-titlebar-inset, 0px)' }}>
      <aside
        className={asideClass}
        style={{
          width,
          flex: 'none',
          background: SIDEBAR_BG,
          borderRight: `1px solid ${SIDEBAR_LINE}`,
          // 全屏演示：整条收起来（display:none 保住列表自己的状态，退出即原样回来）
          display: presentFullscreen ? 'none' : 'flex',
          flexDirection: 'column',
          padding: collapsed ? '12px 0 10px' : '14px 12px 12px',
          minWidth: 0,
          transition: resize.dragging ? 'none' : 'width .15s',
          position: 'relative',
        }}
      >
        {collapsed ? (
          <>
            <div {...dragRegion} className="cpm-side-rail-logo" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 32, marginBottom: 8, flex: 'none' }}>
              <SidebarLogo />
            </div>
            <SidebarRail onExpand={() => setLayout('sidebarCollapsed', false)} />
          </>
        ) : (
          <>
            <div {...dragRegion} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '2px 8px 14px' }}>
              <SidebarLogo />
              <Typography.Text strong style={{ fontSize: 13.5, flex: 1 }}>
                {m.common.appName}
              </Typography.Text>
              <Button type="text" size="small" aria-label={m.shell.sidebar.collapse} icon={<MenuFoldOutlined />} onClick={() => setLayout('sidebarCollapsed', true)} />
            </div>
            <Button
              type="default"
              icon={<PlusOutlined />}
              block
              style={{ justifyContent: 'flex-start', display: 'flex', alignItems: 'center' }}
              onClick={startNew}
            >
              {m.shell.sidebar.newSession}
            </Button>
            {codingFront && (
              <Tooltip title={m.shell.sidebar.openCodingHint} placement="right" mouseEnterDelay={0.4}>
                <Button type="text" icon={<CodeOutlined />} block onClick={openCodingFront} style={{ justifyContent: 'flex-start', display: 'flex', alignItems: 'center', marginTop: 6, color: TEXT_SECONDARY }}>
                  <span style={{ flex: 1, textAlign: 'left' }}>{m.shell.sidebar.openCoding}</span>
                  {CODING_FRONT_IN_NEW_TAB && <ExportOutlined style={{ fontSize: 11 }} />}
                </Button>
              </Tooltip>
            )}
            <div
              role="button"
              tabIndex={0}
              className="cpm-side-search"
              onClick={() => navigate('/artifacts')}
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', marginTop: 8, color: TEXT_SECONDARY, fontSize: 12.5, borderRadius: 8, cursor: 'pointer' }}
            >
              <SearchOutlined /> {m.shell.sidebar.searchSessionsAndArtifacts}
            </div>
            <SidebarSessionList />
          </>
        )}

        <SidebarNav collapsed={collapsed} activeTasks={activeTasks} />
        <SidebarStatus collapsed={collapsed} />
        <AccountSidebarRow collapsed={collapsed} />
        {!collapsed && (
          <ResizeHandle
            axis="x"
            dragging={resize.dragging}
            label={m.shell.sidebar.resizeHandle}
            onMouseDown={resize.handleProps.onMouseDown}
            onDoubleClick={resize.handleProps.onDoubleClick}
            style={{ position: 'absolute', top: 0, right: -3, bottom: 0, width: 6 }}
          />
        )}
      </aside>
      <main className="cpm-shell-main" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative', background: BG_LAYOUT }}>
        <AiContentNotice />
        <div className="cpm-shell-content" style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>{children}</div>
        <ComplianceFooter />
      </main>
      {/* 设置弹窗：全局一次，侧栏「设置」/ Cmd+, / /settings 深链都开它 */}
      <SettingsModal />
    </div>
  );
}
