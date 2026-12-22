/**
 * 侧栏主列表（未归档的会话，按分组展示）：顶部「当前会话 / 桌宠持有」一行（逻辑同拆分前）→ 默认分组 → 用户分组（服务端 sortOrder 顺序）
 * → 末尾「已归档 (n)」折叠组（ArchivedSessionGroup；没有已归档的会话时不出）。
 * 组内按开始时间倒序；分组折叠状态存 uiLayout.sidebarCollapsedGroups（localStorage）。空的分组展开时显示一行淡色「暂无会话」。
 */
import { Typography } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import type { SessionGroupItem } from '@cpmo/protocol';
import { useSessionList } from '../../hooks/useSessions';
import { useMessages } from '../../i18n/messages';
import { sessionRowActions, sessionRowDetails } from '../../layout/sidebarSessionRow';
import { useUiLayout } from '../../store/uiLayout';
import { STATUS_CRITICAL_FILL, TEXT_SECONDARY } from '../../theme/tokens';
import { ArchivedSessionGroup } from './ArchivedSessionGroup';
import { HistoryRow } from './HistoryRow';
import { SessionGroupHeader } from './SessionGroupHeader';
import { SessionListHeader } from './SessionListHeader';
import { SessionRow, sessionRowMenuItems } from './SessionRow';
import { SIDEBAR_SESSION_LIMIT, groupSidebarSessions, toggleCollapsedGroup } from './sidebarGroups';
import { GroupLabel } from './sidebarShared';
import type { SidebarActions } from './useSidebarActions';
import { useRunningTasks, useSidebarLive } from './useSidebarLive';

export interface GroupedSessionListProps {
  actions: SidebarActions;
  onNavigate?: () => void;
  /** 滚动区的最大高度（收起态弹层用；展开态撑满侧栏剩余高度）。 */
  maxHeight?: string;
}

export function GroupedSessionList({ actions, onNavigate, maxHeight }: GroupedSessionListProps) {
  const m = useMessages();
  const words = m.shell.sidebar;
  const navigate = useNavigate();
  const location = useLocation();
  const live = useSidebarLive();
  const running = useRunningTasks();
  const sessions = useSessionList(SIDEBAR_SESSION_LIMIT, 'exclude');
  const collapsedGroups = useUiLayout((state) => state.sidebarCollapsedGroups);
  const setLayout = useUiLayout((state) => state.set);
  const groups = groupSidebarSessions(sessions.data ?? [], actions.groups, words.groups.defaultName, live.exclude);
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  // 首次加载中不出空态（免得「还没有会话」闪一下）；加载失败照旧落到空态提示
  const loading = sessions.isPending && !sessions.isError;
  const nothing = live.info === null && total === 0 && actions.groups.length === 0;
  const openChat = (): void => {
    void navigate('/chat');
    onNavigate?.();
  };
  const groupItem = (id: string): SessionGroupItem | undefined => actions.groups.find((group) => group.id === id);

  return (
    <>
      <SessionListHeader onCreateGroup={actions.openCreateGroup} />
      <div className="cpm-side-scroll" style={{ flex: 1, minHeight: 0, maxHeight, overflowY: 'auto', overflowX: 'hidden', paddingRight: 2, paddingBottom: 6 }}>
        {live.info !== null && (
          <>
            <GroupLabel>{words.currentSession}</GroupLabel>
            <SessionRow
              active={location.pathname === '/chat'}
              dotColor={STATUS_CRITICAL_FILL}
              pulse
              name={live.info.name}
              details={sessionRowDetails(live.info, m)}
              menuItems={sessionRowMenuItems(sessionRowDetails(live.info, m), sessionRowActions(live.info, m))}
              onMenuAction={openChat}
              onClick={openChat}
            />
          </>
        )}
        {loading ? null : nothing ? (
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', padding: '12px 8px' }}>
            {words.empty}
          </Typography.Text>
        ) : (
          groups.map((group) => {
            const collapsed = collapsedGroups.includes(group.id);
            const item = groupItem(group.id);
            return (
              <div key={group.id} className="cpm-side-group" data-group-id={group.id}>
                <SessionGroupHeader
                  name={group.name}
                  count={group.items.length}
                  isDefault={group.isDefault}
                  collapsed={collapsed}
                  onToggle={() => setLayout('sidebarCollapsedGroups', toggleCollapsedGroup(collapsedGroups, group.id))}
                  onNewSession={() => actions.newSessionInGroup(group.id)}
                  onRename={() => item !== undefined && actions.openRenameGroup(item)}
                  onDelete={() => item !== undefined && actions.confirmDeleteGroup(item, group.items.length)}
                />
                {!collapsed &&
                  (group.items.length > 0 ? (
                    group.items.map((session) => (
                      <HistoryRow key={session.sessionId} item={session} running={running.bySession.get(session.sessionId) ?? 0} groups={actions.groups} onAction={actions.runRowAction} />
                    ))
                  ) : (
                    <div className="cpm-side-group-empty" style={{ fontSize: 11.5, color: TEXT_SECONDARY, opacity: 0.6, padding: '4px 8px 6px 24px' }}>
                      {words.groups.empty}
                    </div>
                  ))}
              </div>
            );
          })
        )}
        <ArchivedSessionGroup actions={actions} runningBySession={running.bySession} />
      </div>
    </>
  );
}
