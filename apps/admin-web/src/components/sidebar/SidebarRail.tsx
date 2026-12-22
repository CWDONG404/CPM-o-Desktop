/**
 * 收起态图标栏（参考 Codex / Claude Desktop 的收起侧栏）：统一 36×36 圆角方形图标按钮、水平居中、等距。
 * 自上而下：展开 → 新会话（浅强调色；开始页上也不满色——首页只留「开始说话」一个主操作）→ 搜索（同展开态的搜索入口：跳成果页）
 * →「会话」（点开弹层：展开态同款的分组列表紧凑版，点会话即跳转并关掉弹层）
 * → 有当前会话 / 桌宠持有时一个带脉冲红点的按钮直达 /chat。其下的弹性空白、分隔线、导航与链路状态点由 AppShell 接着摆（SidebarNav）。
 * 不再给每个历史会话画一个点（点阵没有信息量）。
 */
import { forwardRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { AudioOutlined, CodeOutlined, CommentOutlined, MenuUnfoldOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { Popover, Tooltip } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import { openCodingFront, useCodingFrontAvailable } from '../../codingFront';
import { useMessages } from '../../i18n/messages';
import { useNewSessionGroup } from '../../store/newSessionGroup';
import { ON_ACCENT, STATUS_CRITICAL_FILL } from '../../theme/tokens';
import { SidebarSessionList } from './SidebarSessionList';
import { useSidebarLive } from './useSidebarLive';

type RailButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  icon: ReactNode;
  active?: boolean;
  /** 强调色按钮（新会话）：常态浅着色，active 时满色。 */
  accent?: boolean;
  /** 右上角一个脉冲红点（进行中的会话）。 */
  live?: boolean;
};

/** 36×36 图标按钮（原生 button，不吃 antd 玻璃按钮族的胶囊；样式见 ./sidebar.css 与 glass-a2.css 第 2 节 .cpm-side-rail-btn）。 */
export const RailButton = forwardRef<HTMLButtonElement, RailButtonProps>(function RailButton({ label, icon, active = false, accent = false, live = false, className, style, ...rest }, ref) {
  const classes = ['cpm-side-rail-btn', active ? 'is-active' : '', accent ? 'is-accent' : '', className ?? ''].filter((item) => item !== '').join(' ');
  // 满色强调底上的字色随配色（暗色方案的浅强调色上是深字）：CSS 变量给不出这个判断，内联 ON_ACCENT
  const mergedStyle = accent && active ? { color: ON_ACCENT, ...style } : style;
  return (
    <button ref={ref} type="button" aria-label={label} className={classes} style={mergedStyle} {...rest}>
      {icon}
      {live && <span aria-hidden className="cpm-side-rail-live-dot" style={{ background: STATUS_CRITICAL_FILL }} />}
    </button>
  );
});

export function SidebarRail({ onExpand }: { onExpand: () => void }) {
  const m = useMessages();
  const words = m.shell.sidebar;
  const navigate = useNavigate();
  const location = useLocation();
  const codingFront = useCodingFrontAvailable();
  const live = useSidebarLive();
  const [listOpen, setListOpen] = useState(false);
  const startNew = (): void => {
    // 侧栏顶部「新会话」= 进默认分组（分组头上的「＋」才带分组）
    useNewSessionGroup.getState().reset();
    void navigate('/');
  };
  return (
    <div className="cpm-side-rail" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      <Tooltip title={words.expand} placement="right">
        <RailButton label={words.expand} icon={<MenuUnfoldOutlined />} onClick={onExpand} />
      </Tooltip>
      <Tooltip title={words.newSession} placement="right">
        <RailButton label={words.newSession} icon={<PlusOutlined />} accent onClick={startNew} />
      </Tooltip>
      <Tooltip title={words.searchSessionsAndArtifacts} placement="right">
        <RailButton label={words.searchSessionsAndArtifacts} icon={<SearchOutlined />} onClick={() => void navigate('/artifacts')} />
      </Tooltip>
      {codingFront && (
        <Tooltip title={words.openCodingHint} placement="right">
          <RailButton label={words.openCoding} icon={<CodeOutlined />} onClick={openCodingFront} />
        </Tooltip>
      )}
      <Tooltip title={listOpen ? null : words.rail.sessions} placement="right">
        <Popover
          open={listOpen}
          onOpenChange={setListOpen}
          trigger="click"
          placement="rightTop"
          arrow={false}
          overlayClassName="cpm-side-rail-popover"
          content={<SidebarSessionList variant="compact" onNavigate={() => setListOpen(false)} />}
        >
          <RailButton
            label={words.rail.sessions}
            icon={<CommentOutlined />}
            aria-haspopup="dialog"
            aria-expanded={listOpen}
            active={listOpen || location.pathname.startsWith('/sessions/')}
          />
        </Popover>
      </Tooltip>
      {live.info !== null && (
        <Tooltip title={`${words.rail.backToLive} · ${live.info.name}`} placement="right">
          <RailButton label={words.rail.backToLive} icon={<AudioOutlined />} live active={location.pathname === '/chat'} onClick={() => void navigate('/chat')} />
        </Tooltip>
      )}
    </div>
  );
}
