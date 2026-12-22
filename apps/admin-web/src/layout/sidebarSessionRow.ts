/**
 * 侧栏会话行的「额外信息」与动作（components/sidebar/SessionRow）：行本身只画状态圆点 + 名称（+ 保留小旗标），
 * 起止时间 / 时长 / 任务数 / 是否保留 / 通道等收进悬停 Tooltip 与右键菜单头部——两处用同一份 sessionRowDetails；
 * 右键 / 「⋯」菜单动作由 sessionRowActions 构造，行尾悬停小图标由 sessionRowQuickActions 构造。
 * 纯函数（只按传入的文案包取词），便于单测。
 */
import type { SessionListItem } from '@cpmo/protocol';
import { formatClock, formatDurationShort, sessionDayLabel } from '../api/sessions';
import type { Messages } from '../i18n/messages';

/** 侧栏里一行代表的东西：当前会话 / 跟随（桌宠持有）/ 历史会话（含已归档）。name 是行上显示的名称（单行省略号前的全文）。 */
export type SidebarRowInfo =
  | { kind: 'current'; name: string; startedAt?: number; channels: string; backgroundRunning: number }
  | { kind: 'followed'; name: string; title?: string; startedAt?: number; channels: string }
  | {
      kind: 'history';
      name: string;
      session: Pick<SessionListItem, 'sessionId' | 'startedAt' | 'endedAt' | 'durationMs' | 'toolCallCount' | 'pinned'> &
        Partial<Pick<SessionListItem, 'groupId' | 'archived' | 'archivedAt' | 'traceId'>>;
      /** 这条会话名下仍在跑的后台顶层任务数。 */
      running: number;
    };

export type SidebarRowAction = 'open' | 'openChat' | 'move' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'copyId' | 'copyTraceId' | 'delete';

export interface SidebarRowActionItem {
  key: SidebarRowAction;
  label: string;
  /** 菜单项下面一行小字说明（保留 / 归档：两者语义不同，各带一句后果）。 */
  hint?: string;
  /** 危险动作（删除）：菜单里红字、前面加分隔线。 */
  danger?: boolean;
}

/** 行尾悬停小图标：一个动作，或「⋯」（点开即右键同款菜单）。 */
export type SidebarQuickAction = SidebarRowAction | 'more';

/** 月-日 时:分（已归档时间这类跨天的时刻）。 */
function dayClock(ts: number): string {
  return `${sessionDayLabel(ts)} ${formatClock(ts)}`;
}

/**
 * 行 → 详情行数组（首行恒为完整名称）。
 * - 历史：完整名称 / 日期 起止时间 · 时长 / 任务数 · 后台还在跑 N 个 / 已保留 / 归档于 …；
 *   （列表按分组而不再按天分组，日期挪进详情）
 * - 当前：名称（有标题用标题，否则即「14:05 起的会话」）/ 开始时间（名称是标题时补一行「14:05 起的会话」）/ 通道 / 后台 N 个任务；
 * - 跟随：名称 / 会话标题 / 开始时间（都没有时回落通道描述，同改版前的 meta 口径）。
 */
export function sessionRowDetails(info: SidebarRowInfo, m: Messages): string[] {
  const words = m.shell.sidebar;
  if (info.kind === 'current') {
    const since = info.startedAt !== undefined ? m.shell.session.sessionSince(formatClock(info.startedAt)) : undefined;
    return [
      info.name,
      ...(since !== undefined && since !== info.name ? [since] : []),
      info.channels,
      ...(info.backgroundRunning > 0 ? [words.backgroundTasks(info.backgroundRunning)] : []),
    ];
  }
  if (info.kind === 'followed') {
    const lines = [info.name];
    if (info.title !== undefined && info.title.trim() !== '' && info.title !== info.name) lines.push(info.title);
    if (info.startedAt !== undefined) lines.push(m.shell.session.sessionSince(formatClock(info.startedAt)));
    if (lines.length === 1) lines.push(info.channels);
    return lines;
  }
  const { session, running } = info;
  const endText = session.endedAt !== undefined ? `–${formatClock(session.endedAt)}` : '';
  const lines = [info.name, `${dayClock(session.startedAt)}${endText} · ${formatDurationShort(session.durationMs)}`];
  const tasks = [session.toolCallCount > 0 ? words.taskCount(session.toolCallCount) : null, running > 0 ? words.stillRunningCount(running) : null].filter(
    (item): item is string => item !== null,
  );
  if (tasks.length > 0) lines.push(tasks.join(' · '));
  if (session.pinned) lines.push(words.pinnedGroup);
  if (session.archived === true && session.archivedAt !== undefined) lines.push(words.archive.archivedOn(dayClock(session.archivedAt)));
  return lines;
}

/**
 * 右键 / 「⋯」菜单动作：
 * - 历史：打开 / 移动到分组 ▸ / 保留（或取消保留）/ 归档 / 复制会话 ID / 复制 Trace ID（有才出）/ ─ / 删除；
 *   「保留」「归档」各带一句说明：保留 = 不被自动清理（只写 pinned）；归档 = 从列表收起、随时可恢复、不影响自动清理（只写 archived_at）；
 * - 已归档：打开 / 取消归档 / 复制会话 ID / 复制 Trace ID（有才出）/ ─ / 删除；
 * - 当前与跟随：只有「打开对话页」（进行中的会话不能归档 / 删除）。
 */
export function sessionRowActions(info: SidebarRowInfo, m: Messages): SidebarRowActionItem[] {
  const words = m.shell.sidebar.menu;
  if (info.kind !== 'history') return [{ key: 'openChat', label: words.openChat }];
  const remove: SidebarRowActionItem = { key: 'delete', label: words.delete, danger: true };
  const copyTrace: SidebarRowActionItem[] =
    info.session.traceId !== undefined && info.session.traceId !== '' ? [{ key: 'copyTraceId', label: words.copyTraceId }] : [];
  if (info.session.archived === true) {
    return [{ key: 'open', label: words.open }, { key: 'unarchive', label: words.unarchive }, { key: 'copyId', label: words.copySessionId }, ...copyTrace, remove];
  }
  return [
    { key: 'open', label: words.open },
    { key: 'move', label: words.moveTo },
    info.session.pinned ? { key: 'unpin', label: words.unpin } : { key: 'pin', label: m.replay.actions.pin, hint: words.pinHint },
    { key: 'archive', label: words.archive, hint: words.archiveHint },
    { key: 'copyId', label: words.copySessionId },
    ...copyTrace,
    remove,
  ];
}

/** 行尾悬停小图标：历史 = 归档 + ⋯；已归档 = 取消归档 + 删除；当前 / 跟随 = 无。 */
export function sessionRowQuickActions(info: SidebarRowInfo, m: Messages): Array<{ key: SidebarQuickAction; label: string }> {
  const words = m.shell.sidebar.menu;
  if (info.kind !== 'history') return [];
  if (info.session.archived === true) {
    return [
      { key: 'unarchive', label: words.unarchive },
      { key: 'delete', label: words.delete },
    ];
  }
  return [
    { key: 'archive', label: words.archive },
    { key: 'more', label: words.more },
  ];
}
