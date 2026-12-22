/**
 * 会话（语音会话真表）与任务的用户端读取层：侧栏会话列表、回放页、任务分组共用。
 */
import type {
  SessionArchivedFilter,
  SessionDetailPayload,
  SessionGroupItem,
  SessionListItem,
  UtteranceItem,
  WireSessionSummary,
} from '@cpmo/protocol';
import { apiDelete, apiGet, apiPost, apiPut } from './http';
import { intlTag, useLocaleStore, type Locale } from '../i18n/locale';
import { getMessages, type Messages } from '../i18n/messages';

/** 当前界面语言（纯函数里同步取；调用组件自身订阅 useMessages 时会随语言切换重算）。 */
function currentLocale(): Locale {
  return useLocaleStore.getState().locale;
}
function currentMessages(): Messages {
  return getMessages(currentLocale());
}

export type { SessionListItem, SessionDetailPayload, SessionGroupItem, UtteranceItem };

/** 虚拟「默认分组」id（与 @cpmo/protocol DEFAULT_SESSION_GROUP_ID 一致；前端只类型依赖 protocol，此处写死）。 */
export const DEFAULT_SESSION_GROUP_ID = 'default';

/** archived 缺省 = 'all'（服务端老口径：已归档的也在内）；侧栏主列表传 'exclude'，「已归档」视图传 'only'。 */
export const fetchSessions = (limit?: number, archived?: SessionArchivedFilter): Promise<SessionListItem[]> => {
  const query = [limit !== undefined ? `limit=${limit}` : null, archived !== undefined && archived !== 'all' ? `archived=${archived}` : null].filter(
    (item): item is string => item !== null,
  );
  return apiGet(`/sessions${query.length > 0 ? `?${query.join('&')}` : ''}`);
};
export const fetchSessionDetail = (id: string): Promise<SessionDetailPayload> =>
  apiGet(`/sessions/${encodeURIComponent(id)}`);
export const fetchSessionUtterances = (id: string): Promise<UtteranceItem[]> =>
  apiGet(`/sessions/${encodeURIComponent(id)}/utterances`);
export const setSessionPinned = (id: string, pinned: boolean): Promise<{ sessionId: string; pinned: boolean }> =>
  apiPut(`/sessions/${encodeURIComponent(id)}/pin`, { pinned });
/** 归档 / 取消归档（进行中的会话服务端回 409）。 */
export const setSessionArchived = (id: string, archived: boolean): Promise<{ sessionId: string; archived: boolean }> =>
  apiPut(`/sessions/${encodeURIComponent(id)}/archive`, { archived });
/** 移动到分组（DEFAULT_SESSION_GROUP_ID = 回默认分组）。 */
export const setSessionGroup = (id: string, groupId: string): Promise<{ sessionId: string; groupId: string }> =>
  apiPut(`/sessions/${encodeURIComponent(id)}/group`, { groupId });
/** 删除会话（不可恢复；进行中 / 后台任务未结束服务端回 409）。 */
export const deleteSession = (id: string): Promise<{ sessionId: string; deleted: true }> => apiDelete(`/sessions/${encodeURIComponent(id)}`);

/** 用户自建分组（不含虚拟的默认分组）。 */
export const fetchSessionGroups = (): Promise<SessionGroupItem[]> => apiGet('/session-groups');
export const createSessionGroup = (name: string): Promise<SessionGroupItem> => apiPost('/session-groups', { name });
export const renameSessionGroup = (id: string, name: string): Promise<SessionGroupItem> =>
  apiPut(`/session-groups/${encodeURIComponent(id)}`, { name });
/** 删除分组：组内会话回默认分组。 */
export const deleteSessionGroup = (id: string): Promise<{ id: string; movedSessions: number }> =>
  apiDelete(`/session-groups/${encodeURIComponent(id)}`);

export const sessionExportUrl = (id: string): string => `/api/v1/sessions/${encodeURIComponent(id)}/export`;
export const recordingUrl = (uttId: string): string => `/api/v1/recordings/${encodeURIComponent(uttId)}.wav`;

/** 会话展示名：有标题用标题（自动起 / 用户改），否则按开始时间兜底（带日期，见 sessionFallbackWhen）。 */
export function sessionDisplayName(session: Pick<SessionListItem, 'sessionId' | 'startedAt'> & { title?: string }, now = Date.now()): string {
  if (session.title !== undefined && session.title.trim() !== '') return session.title;
  return currentMessages().shell.session.sessionAt(sessionFallbackWhen(session.startedAt, now));
}

/**
 * 进行中会话的名字（对话页头部、侧栏「当前会话」行、会话舱同一口径）：有标题用标题（自动起 / 用户改），
 * 否则「14:05 起的会话」；两样都没有回 undefined（调用方各自兜底：连接中 / 未连上 / 上一会话…）。
 */
export function liveSessionName(
  session: { title?: string | undefined; startedAt?: number | undefined } | null | undefined,
  m: Messages = currentMessages(),
): string | undefined {
  if (session === null || session === undefined) return undefined;
  if (session.title !== undefined && session.title.trim() !== '') return session.title;
  return session.startedAt !== undefined ? m.shell.session.sessionSince(formatClock(session.startedAt)) : undefined;
}

/**
 * 兜底名里的时刻：当天 `14:05`；非当天 `10-15 14:05`；不在今年 `2025-12-31 14:05`。
 * 只用数字日期（不随「昨天」这类相对说法变），同一条会话的名字过了当天就固定下来。
 */
export function sessionFallbackWhen(ts: number, now = Date.now()): string {
  const clock = formatClock(ts);
  if (localDayIndex(now) - localDayIndex(ts) <= 0) return clock;
  const date = new Date(ts);
  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return date.getFullYear() === new Date(now).getFullYear() ? `${monthDay} ${clock}` : `${date.getFullYear()}-${monthDay} ${clock}`;
}
export const setSessionTitle = (id: string, title: string): Promise<{ sessionId: string; title: string }> =>
  apiPut(`/sessions/${encodeURIComponent(id)}/title`, { title });
/** 按 core 会话 id 反查交互台账会话（回放页五轨重建入口）。 */
export const lookupWireSession = (coreSessionId: string): Promise<WireSessionSummary> =>
  apiGet(`/wire/sessions/lookup?coreSessionId=${encodeURIComponent(coreSessionId)}`);

/** 本地时区下的「第几天」序号（今天 / 昨天 / 非当天的判断；sessionDayLabel 与兜底名共用）。 */
function localDayIndex(value: number): number {
  return Math.floor((value + new Date(value).getTimezoneOffset() * -60_000) / 86_400_000);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 会话在列表里的日期分组标签（今天 / 昨天 / 更早的 M-D）。 */
export function sessionDayLabel(ts: number, now = Date.now()): string {
  const diff = localDayIndex(now) - localDayIndex(ts);
  const m = currentMessages();
  if (diff <= 0) return m.common.day.today;
  if (diff === 1) return m.common.day.yesterday;
  const date = new Date(ts);
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')}`;
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString(intlTag(currentLocale()), { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatDurationShort(ms: number): string {
  const { duration } = currentMessages().common;
  if (ms < 60_000) return duration.seconds(Math.max(1, Math.round(ms / 1000)));
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return duration.minutes(minutes);
  return duration.hoursMinutes(Math.floor(minutes / 60), minutes % 60);
}
