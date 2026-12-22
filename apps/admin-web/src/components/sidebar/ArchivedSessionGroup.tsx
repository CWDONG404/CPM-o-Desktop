/**
 * 侧栏会话列表底部的「已归档 (n)」折叠组（展开态侧栏与收起态「会话」弹层共用，挂在 GroupedSessionList 滚动区的末尾）：
 * - n：挂载时按 archived=only 取一次（折叠时不轮询）；本窗口归档 / 取消归档后 useSidebarActions 会 invalidate ['sessions']，n 跟着刷新；
 * - 点组头才展开：展开时再拉一次最新列表，展开期间照主列表的节奏轮询；展开状态只放组件内存（默认折叠，不持久化）；
 * - n=0（或还没取到）时整组不出，免得留一个点开也是空的组；
 * - 行按归档时间倒序（sortArchivedSessions）；行尾小图标 = 取消归档 / 删除，右键 = 打开 / 取消归档 / 复制 ID / 删除（见 HistoryRow）。
 */
import { useEffect, useState } from 'react';
import { CaretDownOutlined, CaretRightOutlined, InboxOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { fetchSessions } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import { HistoryRow } from './HistoryRow';
import { SIDEBAR_SESSION_LIMIT, sortArchivedSessions } from './sidebarGroups';
import type { SidebarActions } from './useSidebarActions';

/** 展开期间的轮询间隔（同 hooks/useSessions 主列表的 5 秒）。 */
const ARCHIVED_REFRESH_MS = 5_000;

/** 已归档列表：与 useSessionList(SIDEBAR_SESSION_LIMIT, 'only') 同一个缓存键；折叠时只在挂载（与 invalidate）时取，展开时立即重取并轮询。 */
export function useArchivedSessions(expanded: boolean) {
  const query = useQuery({
    queryKey: ['sessions', SIDEBAR_SESSION_LIMIT, 'only'],
    queryFn: () => fetchSessions(SIDEBAR_SESSION_LIMIT, 'only'),
    refetchInterval: expanded ? ARCHIVED_REFRESH_MS : false,
    refetchOnWindowFocus: expanded,
    retry: false,
  });
  const { refetch } = query;
  useEffect(() => {
    if (expanded) void refetch();
  }, [expanded, refetch]);
  return query;
}

/** 组头上的条数：拉满一页（SIDEBAR_SESSION_LIMIT）时写成 `200+`，不冒充精确数。 */
export function archivedCountLabel(n: number): string {
  return n >= SIDEBAR_SESSION_LIMIT ? `${SIDEBAR_SESSION_LIMIT}+` : String(n);
}

export interface ArchivedSessionGroupProps {
  actions: SidebarActions;
  /** 会话 id → 名下仍在跑的后台顶层任务数（GroupedSessionList 已算好，传进来不重复订阅）。 */
  runningBySession: ReadonlyMap<string, number>;
  /** 测试 / 预览用：初始是否展开（默认折叠）。 */
  defaultExpanded?: boolean;
}

export function ArchivedSessionGroup({ actions, runningBySession, defaultExpanded = false }: ArchivedSessionGroupProps) {
  const words = useMessages().shell.sidebar;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const archived = useArchivedSessions(expanded);
  const items = sortArchivedSessions(archived.data ?? []);
  if (items.length === 0) return null;
  const toggle = (): void => setExpanded((value) => !value);
  return (
    <div className="cpm-side-group cpm-side-archived" data-group-id="archived">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        className="cpm-side-group-head is-archived"
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            toggle();
          }
        }}
        style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 26, padding: '0 4px 0 2px', borderRadius: 7, cursor: 'pointer', color: TEXT_SECONDARY, fontSize: 11.5, userSelect: 'none' }}
      >
        <span aria-hidden className="cpm-side-group-caret" style={{ width: 14, display: 'inline-flex', justifyContent: 'center', fontSize: 9, flex: 'none' }}>
          {expanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
        </span>
        <InboxOutlined aria-hidden style={{ fontSize: 11, flex: 'none' }} />
        <span className="cpm-side-group-name" style={{ minWidth: 0, flex: '0 1 auto', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {words.archive.title}
        </span>
        <span className="cpm-side-group-count" style={{ flex: 'none', fontSize: 10.5, fontFamily: FONT_UTILITY, opacity: 0.7 }}>
          ({archivedCountLabel(items.length)})
        </span>
      </div>
      {expanded &&
        items.map((item) => (
          <HistoryRow key={item.sessionId} item={item} running={runningBySession.get(item.sessionId) ?? 0} groups={actions.groups} onAction={actions.runRowAction} />
        ))}
    </div>
  );
}
