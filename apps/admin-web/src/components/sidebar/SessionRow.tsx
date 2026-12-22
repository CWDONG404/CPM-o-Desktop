/**
 * 侧栏会话行：状态圆点 + 名称（单行省略号，行高 30）+ 保留小旗标；悬停行尾出两个小图标（历史 = 归档 / ⋯，已归档 = 取消归档 / 删除），
 * 额外信息悬停看（Tooltip），右键（或点「⋯」）出详情头 + 动作菜单。
 * 右键只开菜单，不触发行的 onClick（contextmenu 不派发 click；菜单在 portal 里，点菜单项也不冒泡到行；小图标自己拦住冒泡）。
 */
import { useState, type ReactNode } from 'react';
import {
  ArrowRightOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  EllipsisOutlined,
  FlagFilled,
  FlagOutlined,
  FolderAddOutlined,
  FolderOutlined,
  InboxOutlined,
  MessageOutlined,
  RollbackOutlined,
} from '@ant-design/icons';
import { Dropdown, Tooltip, type MenuProps } from 'antd';
import type { SidebarQuickAction, SidebarRowAction, SidebarRowActionItem } from '../../layout/sidebarSessionRow';
import { BG_CONTAINER, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { MOVE_TO_NEW_GROUP, type MoveTarget } from './sidebarGroups';
import { Dot, MiniIconButton, SIDEBAR_LINE } from './sidebarShared';

/** 会话行详情（悬停 Tooltip 与右键菜单头部共用）：首行完整名称，其余为小一号的次要信息。 */
export function SessionRowDetails({ lines, inMenu = false }: { lines: string[]; inMenu?: boolean }) {
  const [name, ...rest] = lines;
  return (
    <div className="cpm-side-row-details" style={{ maxWidth: inMenu ? 260 : undefined, whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.45 }}>
      <div style={{ fontSize: 12.5, fontWeight: 500, color: inMenu ? TEXT_PRIMARY : undefined }}>{name}</div>
      {rest.map((line, index) => (
        <div key={index} style={{ fontSize: 11.5, opacity: inMenu ? 1 : 0.8, color: inMenu ? TEXT_SECONDARY : undefined }}>
          {line}
        </div>
      ))}
    </div>
  );
}

export const ACTION_ICONS: Record<SidebarQuickAction, ReactNode> = {
  open: <ArrowRightOutlined />,
  openChat: <MessageOutlined />,
  move: <FolderOutlined />,
  pin: <FlagOutlined />,
  unpin: <FlagFilled />,
  archive: <InboxOutlined />,
  unarchive: <RollbackOutlined />,
  copyId: <CopyOutlined />,
  copyTraceId: <CopyOutlined />,
  delete: <DeleteOutlined />,
  more: <EllipsisOutlined />,
};

/** 菜单项文字：带说明（hint）时下面再出一行小字（样式见 sidebar.css .cpm-side-menu-hint）。 */
function actionLabel(action: SidebarRowActionItem): ReactNode {
  if (action.hint === undefined) return action.label;
  return (
    <span className="cpm-side-menu-label">
      <span>{action.label}</span>
      <span className="cpm-side-menu-hint">{action.hint}</span>
    </span>
  );
}

/**
 * 右键 / 「⋯」菜单：头部 = 详情（不可点的分组标题），分隔线下是动作；危险动作（删除）前再加一条分隔线；保留 / 归档带一行小字说明。
 * 「移动到分组」带子菜单（moveTargets：当前所在组打勾并禁用，末尾「新建分组…」前有分隔线）；不给 moveTargets 时是一个普通项。
 */
export function sessionRowMenuItems(details: string[], actions: SidebarRowActionItem[], moveTargets?: MoveTarget[]): NonNullable<MenuProps['items']> {
  const items: NonNullable<MenuProps['items']> = [
    { type: 'group', key: 'details', label: <SessionRowDetails lines={details} inMenu /> },
    { type: 'divider', key: 'details-divider' },
  ];
  for (const action of actions) {
    if (action.danger === true) items.push({ type: 'divider', key: `${action.key}-divider` });
    if (action.key === 'move' && moveTargets !== undefined) {
      items.push({
        key: action.key,
        label: action.label,
        icon: ACTION_ICONS.move,
        popupClassName: 'cpm-side-move-menu',
        children: moveTargets.flatMap((target) => [
          ...(target.key === MOVE_TO_NEW_GROUP ? [{ type: 'divider' as const, key: 'move-new-divider' }] : []),
          {
            key: target.key,
            label: target.label,
            disabled: target.current,
            icon: target.current ? <CheckOutlined /> : target.key === MOVE_TO_NEW_GROUP ? <FolderAddOutlined /> : <span aria-hidden className="cpm-side-menu-icon-gap" />,
          },
        ]),
      });
      continue;
    }
    items.push({ key: action.key, label: actionLabel(action), icon: ACTION_ICONS[action.key], danger: action.danger });
  }
  return items;
}

export interface SessionRowProps {
  active: boolean;
  dotColor: string;
  pulse?: boolean;
  name: string;
  details: string[];
  menuItems: NonNullable<MenuProps['items']>;
  /** 菜单项被点（key 可能是 SidebarRowAction，也可能是 `move:<分组 id>`）。 */
  onMenuAction: (key: string) => void;
  onClick: () => void;
  /** 行尾悬停小图标（空 = 不出）；'more' 点开即同款菜单。 */
  quick?: Array<{ key: SidebarQuickAction; label: string }>;
  onQuick?: (key: SidebarRowAction) => void;
  /** 已保留：行尾常驻一个小旗标（悬停出小图标时让位）。 */
  pinned?: boolean;
}

export function SessionRow({ active, dotColor, pulse, name, details, menuItems, onMenuAction, onClick, quick = [], onQuick, pinned = false }: SessionRowProps) {
  const [tipOpen, setTipOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [overActions, setOverActions] = useState(false);
  const menu: MenuProps = {
    items: menuItems,
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      setMenuOpen(false);
      setMoreOpen(false);
      onMenuAction(key);
    },
  };
  const classes = ['cpm-side-row', active ? 'is-active' : '', menuOpen || moreOpen ? 'is-menu-open' : '', quick.length > 0 ? 'has-actions' : ''].filter((item) => item !== '').join(' ');
  const row = (
    <div
      role="button"
      tabIndex={0}
      aria-label={name}
      className={classes}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onClick();
        }
      }}
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'center',
        minHeight: 30,
        boxSizing: 'border-box',
        padding: '0 4px 0 8px',
        borderRadius: 8,
        cursor: 'pointer',
        background: active ? BG_CONTAINER : undefined,
        boxShadow: active ? `0 0 0 1px ${SIDEBAR_LINE}` : undefined,
        color: active ? TEXT_PRIMARY : TEXT_SECONDARY,
        minWidth: 0,
      }}
    >
      <Dot color={dotColor} pulse={pulse} />
      <span className="cpm-side-row-name" style={{ minWidth: 0, flex: 1, fontSize: 12.5, lineHeight: '18px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {name}
      </span>
      {pinned && <FlagFilled aria-hidden className="cpm-side-row-flag" />}
      {quick.length > 0 && (
        <span className="cpm-side-row-actions" onMouseEnter={() => setOverActions(true)} onMouseLeave={() => setOverActions(false)}>
          {quick.map((action) =>
            action.key === 'more' ? (
              <Dropdown key={action.key} trigger={['click']} placement="bottomRight" open={moreOpen} onOpenChange={setMoreOpen} menu={menu}>
                <MiniIconButton label={action.label} aria-haspopup="menu" aria-expanded={moreOpen}>
                  {ACTION_ICONS.more}
                </MiniIconButton>
              </Dropdown>
            ) : (
              <Tooltip key={action.key} title={action.label} placement="top" mouseEnterDelay={0.3}>
                <MiniIconButton label={action.label} danger={action.key === 'delete'} onClick={() => onQuick?.(action.key as SidebarRowAction)}>
                  {ACTION_ICONS[action.key]}
                </MiniIconButton>
              </Tooltip>
            ),
          )}
        </span>
      )}
    </div>
  );
  return (
    <Dropdown
      trigger={['contextMenu']}
      open={menuOpen}
      onOpenChange={(next) => {
        setMenuOpen(next);
        if (next) setTipOpen(false);
      }}
      menu={menu}
    >
      {/* Dropdown 不把悬停事件透传给子节点，套一层块级容器再挂 Tooltip（菜单开着 / 指针在小图标上时不出 Tooltip，免得两层叠在一起） */}
      <div>
        <Tooltip
          title={<SessionRowDetails lines={details} />}
          placement="right"
          mouseEnterDelay={0.4}
          open={tipOpen && !menuOpen && !moreOpen && !overActions}
          onOpenChange={setTipOpen}
        >
          {row}
        </Tooltip>
      </div>
    </Dropdown>
  );
}
