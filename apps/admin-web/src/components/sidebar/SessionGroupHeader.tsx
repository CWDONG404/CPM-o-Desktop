/**
 * 侧栏分组头：折叠箭头 + 名称 + 会话数（小号次要色）；悬停出两个小图标——「＋ 在此分组新建会话」与「⋯」（用户分组才有：重命名 / 删除分组）。
 * 整行点击 = 折叠 / 展开（aria-expanded）；小图标自己拦住冒泡，不会顺带折叠。
 */
import { useState } from 'react';
import { CaretDownOutlined, CaretRightOutlined, DeleteOutlined, EditOutlined, EllipsisOutlined, PlusOutlined } from '@ant-design/icons';
import { Dropdown, Tooltip, type MenuProps } from 'antd';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import { MiniIconButton } from './sidebarShared';

export interface SessionGroupHeaderProps {
  name: string;
  count: number;
  isDefault: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onNewSession: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function SessionGroupHeader({ name, count, isDefault, collapsed, onToggle, onNewSession, onRename, onDelete }: SessionGroupHeaderProps) {
  const words = useMessages().shell.sidebar.groups;
  const [menuOpen, setMenuOpen] = useState(false);
  const menu: MenuProps = {
    items: [
      { key: 'rename', label: words.rename, icon: <EditOutlined /> },
      { type: 'divider', key: 'divider' },
      { key: 'delete', label: words.delete, icon: <DeleteOutlined />, danger: true },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      setMenuOpen(false);
      if (key === 'rename') onRename();
      else if (key === 'delete') onDelete();
    },
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={!collapsed}
      aria-label={name}
      className={menuOpen ? 'cpm-side-group-head is-menu-open' : 'cpm-side-group-head'}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onToggle();
        }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        minHeight: 26,
        padding: '0 4px 0 2px',
        marginTop: 6,
        borderRadius: 7,
        cursor: 'pointer',
        color: TEXT_SECONDARY,
        fontSize: 11.5,
        userSelect: 'none',
      }}
    >
      <span aria-hidden className="cpm-side-group-caret" style={{ width: 14, display: 'inline-flex', justifyContent: 'center', fontSize: 9, flex: 'none' }}>
        {collapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
      </span>
      <span className="cpm-side-group-name" style={{ minWidth: 0, flex: '0 1 auto', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {name}
      </span>
      <span className="cpm-side-group-count" style={{ flex: 'none', fontSize: 10.5, fontFamily: FONT_UTILITY, opacity: 0.7 }}>
        {count}
      </span>
      <span style={{ flex: 1 }} />
      <span className="cpm-side-group-actions">
        <Tooltip title={words.newSessionInGroup} placement="top" mouseEnterDelay={0.3}>
          <MiniIconButton label={words.newSessionInGroup} onClick={onNewSession}>
            <PlusOutlined />
          </MiniIconButton>
        </Tooltip>
        {!isDefault && (
          <Dropdown trigger={['click']} placement="bottomRight" open={menuOpen} onOpenChange={setMenuOpen} menu={menu}>
            <MiniIconButton label={words.actions} aria-haspopup="menu" aria-expanded={menuOpen}>
              <EllipsisOutlined />
            </MiniIconButton>
          </Dropdown>
        )}
      </span>
    </div>
  );
}
