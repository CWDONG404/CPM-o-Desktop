/**
 * 侧栏会话列表的纯函数（components/sidebar/*）：会话 + 分组 → 渲染用的分组数组、已归档列表排序、「移动到分组」子菜单目标、
 * 「当前会话」判定。不碰 store / 网络，便于单测（test/sidebar-session-row.test.tsx）。
 */
import type { SessionGroupItem, SessionListItem } from '@cpmo/protocol';
import { DEFAULT_SESSION_GROUP_ID } from '../../api/sessions';
import type { InteractionStatus } from '../../store/interactionSession';

/** 侧栏一次拉多少条会话（主列表 / 已归档各一份；分组展示需要比按天分组时更全）。 */
export const SIDEBAR_SESSION_LIMIT = 200;

/** 渲染用的一个分组：默认分组 isDefault=true（不可改名 / 删除）；items 已按开始时间倒序。 */
export interface SidebarGroup<T> {
  id: string;
  name: string;
  isDefault: boolean;
  items: T[];
}

type GroupedSession = Pick<SessionListItem, 'sessionId' | 'startedAt' | 'groupId'>;

/**
 * 会话 + 用户分组 → 分组数组：
 * - 默认分组恒在最前（名字由调用方按语言给），其后是用户分组（保持服务端给的 sortOrder 顺序）；
 * - groupId 指向不存在的分组（刚被删 / 列表还没刷新）→ 归默认分组；
 * - 组内按 startedAt 倒序；exclude 里的会话（顶部「当前会话 / 桌宠持有」那一行）不重复出现；
 * - 空的用户分组保留（展开时显示「暂无会话」）。
 */
export function groupSidebarSessions<T extends GroupedSession>(
  sessions: readonly T[],
  groups: ReadonlyArray<Pick<SessionGroupItem, 'id' | 'name'>>,
  defaultName: string,
  exclude: Iterable<string> = [],
): Array<SidebarGroup<T>> {
  const skip = new Set(exclude);
  const result: Array<SidebarGroup<T>> = [
    { id: DEFAULT_SESSION_GROUP_ID, name: defaultName, isDefault: true, items: [] },
    ...groups.filter((group) => group.id !== DEFAULT_SESSION_GROUP_ID).map((group) => ({ id: group.id, name: group.name, isDefault: false, items: [] as T[] })),
  ];
  const byId = new Map(result.map((group) => [group.id, group]));
  const fallback = result[0] as SidebarGroup<T>;
  for (const item of sessions) {
    if (skip.has(item.sessionId)) continue;
    (byId.get(item.groupId) ?? fallback).items.push(item);
  }
  for (const group of result) group.items.sort((a, b) => b.startedAt - a.startedAt);
  return result;
}

/** 已归档视图：按归档时间倒序（刚归档的在最上面，找得到「刚才收起来的那条」）；缺归档时间的按开始时间排在后面。 */
export function sortArchivedSessions<T extends Pick<SessionListItem, 'startedAt' | 'archivedAt'>>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || b.startedAt - a.startedAt);
}

/** 「移动到分组」子菜单的一项；key = `move:<分组 id>`，末尾「新建分组…」的 key = MOVE_TO_NEW_GROUP。 */
export interface MoveTarget {
  key: string;
  label: string;
  /** 会话当前就在这个分组（打勾 + 禁用）。 */
  current: boolean;
}

export const MOVE_KEY_PREFIX = 'move:';
export const MOVE_TO_NEW_GROUP = 'move:__new__';

/** 子菜单目标：默认分组 + 全部用户分组（当前所在组标 current），末尾「新建分组…」。groupId 指向已删分组时按默认分组算。 */
export function sessionMoveTargets(
  groups: ReadonlyArray<Pick<SessionGroupItem, 'id' | 'name'>>,
  currentGroupId: string,
  words: { defaultName: string; newGroupEllipsis: string },
): MoveTarget[] {
  const known = groups.some((group) => group.id === currentGroupId) ? currentGroupId : DEFAULT_SESSION_GROUP_ID;
  return [
    { key: `${MOVE_KEY_PREFIX}${DEFAULT_SESSION_GROUP_ID}`, label: words.defaultName, current: known === DEFAULT_SESSION_GROUP_ID },
    ...groups
      .filter((group) => group.id !== DEFAULT_SESSION_GROUP_ID)
      .map((group) => ({ key: `${MOVE_KEY_PREFIX}${group.id}`, label: group.name, current: group.id === known })),
    { key: MOVE_TO_NEW_GROUP, label: words.newGroupEllipsis, current: false },
  ];
}

/** 菜单 key → 目标分组 id（不是移动项返回 null；「新建分组…」返回 MOVE_TO_NEW_GROUP 本身由调用方判）。 */
export function moveTargetGroupId(key: string): string | null {
  return key.startsWith(MOVE_KEY_PREFIX) && key !== MOVE_TO_NEW_GROUP ? key.slice(MOVE_KEY_PREFIX.length) : null;
}

/** 折叠集合的切换（uiLayout.sidebarCollapsedGroups）：在里面就去掉，不在就加上。 */
export function toggleCollapsedGroup(collapsed: readonly string[], groupId: string): string[] {
  return collapsed.includes(groupId) ? collapsed.filter((id) => id !== groupId) : [...collapsed, groupId];
}

/**
 * 侧栏「当前会话」判定：连接期间、且服务端没宣告这条会话已结束（session.active=false）才算。
 * 会话结束后 store 仍留着 session（对话页继续展示刚结束的会话），但它已是历史，必须回到历史列表；
 * 连接新会话时 connect 已清掉上一条会话的 session（新会话的 session.state 到达前为 null），不会把上一条当成当前会话；
 * 这里仍按 active 判，防的是 store 里留着已结束会话的任何情形。
 * （e8eec64 起这里只取 session 不看 status：会话一结束，到刷新 / 开新会话之前侧栏里找不到它。）
 */
export function currentSidebarSession<T extends { active: boolean }>(status: InteractionStatus, session: T | null): T | null {
  return status !== 'idle' && session !== null && session.active ? session : null;
}
