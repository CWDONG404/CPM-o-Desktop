/**
 * 一条历史会话（分组列表与已归档列表共用）：把 SidebarRowInfo 的详情 / 菜单 / 行尾小图标接到 SessionRow 上，动作交给 useSidebarActions。
 */
import { useLocation } from 'react-router-dom';
import type { SessionGroupItem, SessionListItem } from '@cpmo/protocol';
import { sessionDisplayName } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { sessionRowActions, sessionRowDetails, sessionRowQuickActions, type SidebarRowInfo } from '../../layout/sidebarSessionRow';
import { STATUS_WARNING_FILL } from '../../theme/tokens';
import { SessionRow, sessionRowMenuItems } from './SessionRow';
import { sessionMoveTargets } from './sidebarGroups';
import { SIDEBAR_LINE } from './sidebarShared';

export interface HistoryRowProps {
  item: SessionListItem;
  /** 这条会话名下仍在跑的后台顶层任务数。 */
  running: number;
  groups: SessionGroupItem[];
  onAction: (item: SessionListItem, key: string) => void;
}

export function HistoryRow({ item, running, groups, onAction }: HistoryRowProps) {
  const m = useMessages();
  const location = useLocation();
  const info: SidebarRowInfo = { kind: 'history', name: sessionDisplayName(item), session: item, running };
  const details = sessionRowDetails(info, m);
  const targets = item.archived ? undefined : sessionMoveTargets(groups, item.groupId, m.shell.sidebar.groups);
  return (
    <SessionRow
      active={location.pathname === `/sessions/${item.sessionId}`}
      dotColor={running > 0 ? STATUS_WARNING_FILL : SIDEBAR_LINE}
      name={info.name}
      details={details}
      menuItems={sessionRowMenuItems(details, sessionRowActions(info, m), targets)}
      onMenuAction={(key) => onAction(item, key)}
      onClick={() => onAction(item, 'open')}
      quick={sessionRowQuickActions(info, m)}
      onQuick={(key) => onAction(item, key)}
      pinned={item.pinned}
    />
  );
}
