/**
 * 会话 / 任务历史读取层（回放页、任务页共用）：
 * - GET /sessions/:id/transcript?after=&limit=    对话全文（打字 / 语音转写 / 模型口播 / 思考 / 系统提示）；
 * - GET /sessions/:id/task-events?after=&limit=   本会话全部后台任务的过程消息（按 id 升序）；
 * - GET /delegations/:id/messages?after=          单任务中间消息（服务端有库回落：重启后也取得到）。
 * 三者都是 after 游标增量页，drainPages 翻到底（空页 / 游标不前进即停，maxPages 护栏防死循环）。
 *
 * 前两个接口的类型取自 @cpmo/protocol session-replay（后端契约：按行 id 升序，next=本页最后一行 id，
 * 没有新行时回传 after 原值；transcript 一回合 / 一段思考 / 一条提示一行，不是每个增量一行）。
 * 升级前产生的老会话两个接口都回空数组——调用方据此回落 wire 台账重建。
 */
import type { BrainTaskMessage, SessionTaskEventItem, SessionTaskEventPage, SessionTranscriptItem, SessionTranscriptPage } from '@cpmo/protocol';
import { apiGet } from './http';
import { fetchDelegationMessages } from './admin';

export type { SessionTaskEventItem, SessionTranscriptItem, SessionTranscriptRole, SessionTranscriptSource } from '@cpmo/protocol';

/** 单页条数（后端上限 1000）。 */
export const HISTORY_PAGE_LIMIT = 1_000;
/** 翻页护栏：最多翻这么多页（20 万条量级，远超单会话正常规模）。 */
export const HISTORY_MAX_PAGES = 200;

/** 增量页翻到底：空页、游标为空或不前进即停；超过 maxPages 停止（返回已取到的部分）。 */
export async function drainPages<T>(
  fetchPage: (after: number | undefined) => Promise<{ items: T[]; next: number | null | undefined }>,
  maxPages: number = HISTORY_MAX_PAGES,
): Promise<T[]> {
  const all: T[] = [];
  let after: number | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await fetchPage(after);
    const items = Array.isArray(result.items) ? result.items : [];
    all.push(...items);
    const next = result.next;
    if (items.length === 0 || next === null || next === undefined || (after !== undefined && next <= after)) break;
    after = next;
  }
  return all;
}

function historyQuery(after: number | undefined, limit: number): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (after !== undefined) params.set('after', String(after));
  return params.toString();
}

export const fetchTranscriptPage = (sessionId: string, after?: number, limit = HISTORY_PAGE_LIMIT): Promise<SessionTranscriptPage> =>
  apiGet(`/sessions/${encodeURIComponent(sessionId)}/transcript?${historyQuery(after, limit)}`);

export const fetchTaskEventsPage = (sessionId: string, after?: number, limit = HISTORY_PAGE_LIMIT): Promise<SessionTaskEventPage> =>
  apiGet(`/sessions/${encodeURIComponent(sessionId)}/task-events?${historyQuery(after, limit)}`);

/** 会话对话全文（全部页）。 */
export const fetchSessionTranscript = (sessionId: string): Promise<SessionTranscriptItem[]> =>
  drainPages((after) => fetchTranscriptPage(sessionId, after));

/** 会话全部后台任务的过程消息（全部页）。 */
export const fetchSessionTaskEvents = (sessionId: string): Promise<SessionTaskEventItem[]> =>
  drainPages((after) => fetchTaskEventsPage(sessionId, after));

/**
 * 单任务中间消息全量（任务页首屏 / 已结束任务一次取完）：after 游标翻到底。
 * 返回 next 供进行中任务继续增量轮询；任务不存在照常抛错（404）。
 */
export async function fetchAllDelegationMessages(id: string, after = 0, maxPages: number = HISTORY_MAX_PAGES): Promise<{ messages: BrainTaskMessage[]; next: number }> {
  const messages: BrainTaskMessage[] = [];
  let cursor = after;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await fetchDelegationMessages(id, cursor);
    messages.push(...result.messages);
    if (result.messages.length === 0 || result.next <= cursor) break;
    cursor = result.next;
  }
  return { messages, next: cursor };
}
