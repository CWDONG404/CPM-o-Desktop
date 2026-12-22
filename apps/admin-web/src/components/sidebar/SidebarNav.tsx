/**
 * 侧栏底部：六个页面入口 + 「设置」按钮（打开设置弹窗，不是页面）+ 就绪状态点（从 AppShell 拆出）。
 * 展开态 = 图标 + 文字的一行；收起态（rail）= 36×36 圆角方形图标按钮、水平居中，任务有进行中时图标右上角一个小角标点。
 * 底部状态点是全局唯一的就绪入口（评审 X1）：展开态一行、收起态圆点都可点，打开就绪中心抽屉（openReadiness）；
 * 颜色与一句话由 readiness/useReadinessIndicator 判定（语音链路 + 体检必需项，与抽屉同一份事实）。
 * 就绪中心抽屉（ReadinessDrawer）挂在 SidebarNav 里一次——展开 / 收起两态都渲染 SidebarNav。
 * <nav> 必须是侧栏 aside 的直接子元素（glass-a2.css 的 `.cpm-glass-sidebar > nav` 画顶部那条渐隐分隔线）。
 */
import type { KeyboardEvent, ReactNode } from 'react';
import { ApiOutlined, DatabaseOutlined, LayoutOutlined, SettingOutlined, ThunderboltOutlined, ToolOutlined, WalletOutlined } from '@ant-design/icons';
import { Badge, Tooltip } from 'antd';
import { NavLink } from 'react-router-dom';
import { useMessages, type Messages } from '../../i18n/messages';
import { openReadiness } from '../../store/readiness';
import { useSettingsModal } from '../../store/settingsModal';
import { useAccountKeyAction } from '../../ext/account';
import { ReadinessDrawer } from '../readiness/ReadinessDrawer';
import type { ReadinessIndicator } from '../readiness/readinessModel';
import { useReadinessIndicator } from '../readiness/useReadinessIndicator';
import {
  ACCENT,
  BG_CONTAINER,
  FONT_UTILITY,
  STATUS_OK_FILL,
  STATUS_WARNING,
  STATUS_WARNING_FILL,
  TEXT_PRIMARY,
  TEXT_SECONDARY,
  statusTint,
} from '../../theme/tokens';
import { Dot, SIDEBAR_LINE } from './sidebarShared';

/** 页面入口：label 按 key 从文案包 shell.nav 取。「设置」不是页面而是弹窗，单独渲染成按钮（SidebarSettingsButton）。 */
const NAV_ITEMS: ReadonlyArray<{ to: string; icon: ReactNode; key: keyof Messages['shell']['nav'] }> = [
  { to: '/tasks', icon: <ApiOutlined />, key: 'tasks' },
  { to: '/artifacts', icon: <WalletOutlined />, key: 'artifacts' },
  { to: '/canvases', icon: <LayoutOutlined />, key: 'canvases' },
  { to: '/memory', icon: <DatabaseOutlined />, key: 'memory' },
  { to: '/capabilities', icon: <ToolOutlined />, key: 'capabilities' },
  { to: '/automation', icon: <ThunderboltOutlined />, key: 'automation' },
];

/** 展开态一行的样式（选中 = 卡片底 + 细描边；玻璃外观由 glass-a2.css 的 .cpm-side-nav.active 接管）。 */
const rowStyle = (active: boolean) => ({
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '7px 8px',
  borderRadius: 8,
  color: active ? TEXT_PRIMARY : TEXT_SECONDARY,
  background: active ? BG_CONTAINER : 'transparent',
  boxShadow: active ? `0 0 0 1px ${SIDEBAR_LINE}` : undefined,
  fontSize: 12.5,
  textDecoration: 'none',
});

/** 侧栏「设置」：打开设置弹窗（不再 navigate 到页面）；弹窗开着时显示选中态（.cpm-side-nav.active 给玻璃 / 配色样式用）。 */
function SidebarSettingsButton({ collapsed }: { collapsed: boolean }) {
  const m = useMessages();
  const open = useSettingsModal((state) => state.open);
  const openSettings = useSettingsModal((state) => state.openSettings);
  const label = m.shell.nav.settings;
  const activate = (): void => openSettings();
  const button = (
    <a
      role="button"
      tabIndex={0}
      aria-pressed={open}
      aria-label={collapsed ? label : undefined}
      data-nav="settings"
      className={['cpm-side-nav', collapsed ? 'cpm-side-rail-btn' : '', open ? 'active' : ''].filter((item) => item !== '').join(' ')}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      }}
      style={collapsed ? { cursor: 'pointer' } : { ...rowStyle(open), cursor: 'pointer' }}
    >
      <SettingOutlined />
      {!collapsed && <span style={{ flex: 1 }}>{label}</span>}
    </a>
  );
  return collapsed ? (
    <Tooltip title={label} placement="right">
      {button}
    </Tooltip>
  ) : (
    button
  );
}

export function SidebarNav({ collapsed, activeTasks }: { collapsed: boolean; activeTasks: number }) {
  const m = useMessages();
  return (
    <nav
      className={collapsed ? 'cpm-side-rail-nav' : undefined}
      style={
        collapsed
          ? { marginTop: 'auto', marginInline: 10, borderTop: `1px solid ${SIDEBAR_LINE}`, paddingTop: 8, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }
          : { marginTop: 'auto', borderTop: `1px solid ${SIDEBAR_LINE}`, paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 1 }
      }
    >
      {NAV_ITEMS.map((item) => {
        const label = m.shell.nav[item.key];
        const busy = item.to === '/tasks' && activeTasks > 0;
        if (collapsed) {
          return (
            <Tooltip key={item.to} title={busy ? m.shell.sidebar.rail.tasksRunning(label, activeTasks) : label} placement="right">
              <NavLink to={item.to} aria-label={label} className="cpm-side-nav cpm-side-rail-btn">
                {item.icon}
                {busy && <span aria-hidden className="cpm-side-rail-badge" style={{ background: ACCENT }} />}
              </NavLink>
            </Tooltip>
          );
        }
        return (
          <NavLink key={item.to} to={item.to} className="cpm-side-nav" style={({ isActive }) => rowStyle(isActive)}>
            {item.icon}
            <span style={{ flex: 1 }}>{label}</span>
            {busy && <Badge className="cpm-side-badge" count={activeTasks} size="small" color={ACCENT} style={{ fontFamily: FONT_UTILITY }} />}
          </NavLink>
        );
      })}
      <SidebarSettingsButton collapsed={collapsed} />
      <ReadinessDrawer />
    </nav>
  );
}

/** 状态点颜色：正常色 / 告警色 / 次要色（连接中、链路状态未知）。 */
const TONE_COLOR: Record<ReadinessIndicator['tone'], string> = { ok: STATUS_OK_FILL, warn: STATUS_WARNING_FILL, muted: TEXT_SECONDARY };

export interface SidebarStatusViewProps {
  collapsed: boolean;
  indicator: ReadinessIndicator;
  /** 悬停补一句「点开查看就绪中心」。 */
  hint: string;
  onOpen: () => void;
}

/**
 * 就绪状态点（纯视图，单测直接调）：展开态 = 一行（状态点 + 一句话，整行可点）；收起态 = 居中的圆点按钮（悬停看一句话 + 提示）。
 * 告警时挂 is-warn（玻璃外观 glass.css / palettes.css 按它换底色）。
 */
export function SidebarStatusView({ collapsed, indicator, hint, onOpen }: SidebarStatusViewProps) {
  const warn = indicator.tone === 'warn';
  const color = TONE_COLOR[indicator.tone];
  if (collapsed) {
    return (
      <Tooltip
        title={
          <>
            <div>{indicator.text}</div>
            <div style={{ fontSize: 11, opacity: 0.75 }}>{hint}</div>
          </>
        }
        placement="right"
      >
        <button type="button" aria-label={indicator.text} className={warn ? 'cpm-side-rail-status is-warn' : 'cpm-side-rail-status'} aria-haspopup="dialog" onClick={onOpen}>
          <Dot color={color} />
        </button>
      </Tooltip>
    );
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen();
    }
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-haspopup="dialog"
      title={hint}
      className={warn ? 'cpm-side-status is-warn' : 'cpm-side-status'}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      style={{
        marginTop: 10,
        padding: '8px 10px',
        borderRadius: 8,
        background: warn ? statusTint('warning', '#FDF4E3') : BG_CONTAINER,
        fontSize: 11,
        color: warn ? STATUS_WARNING : TEXT_SECONDARY,
        display: 'flex',
        gap: 7,
        alignItems: 'center',
        lineHeight: 1.3,
        cursor: 'pointer',
      }}
    >
      <Dot color={color} />
      <span>{indicator.text}</span>
    </div>
  );
}

/** 就绪状态点（取数）：点了打开就绪中心；只缺账户提供方那一项时直达它给的落点（与开始页行尾动作同一处）。 */
export function SidebarStatus({ collapsed }: { collapsed: boolean }) {
  const m = useMessages();
  const indicator = useReadinessIndicator();
  const keyAction = useAccountKeyAction();
  if (indicator.target === 'account-key' && keyAction !== undefined) {
    return <SidebarStatusView collapsed={collapsed} indicator={indicator} hint={keyAction.hint} onOpen={keyAction.open} />;
  }
  return <SidebarStatusView collapsed={collapsed} indicator={indicator} hint={m.readiness.entry.open} onOpen={openReadiness} />;
}
