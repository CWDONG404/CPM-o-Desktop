/**
 * wire 台账 API（/api/v1/wire/*，类型直接复用 @cpmo/protocol，type-only 零运行时依赖）。
 *
 * 台账内媒体已在 core 侧摘要化（__media 占位），前端拿到的永远是安全 JSON。
 */
import type { WireEventFilter, WireEventRecord, WireSessionStats, WireSessionSummary } from '@cpmo/protocol';
import { apiGet } from './http';

export type { WireDirection, WireEventRecord, WireMediaSummary, WireSessionStats, WireSessionSummary } from '@cpmo/protocol';

/** surface='coding'：只要 coding 前台发起的会话（服务端按台账 session.state 的 surface 筛）。 */
export const fetchWireSessions = (limit?: number, surface?: 'coding'): Promise<WireSessionSummary[]> => {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set('limit', String(limit));
  if (surface !== undefined) params.set('surface', surface);
  const query = params.toString();
  return apiGet(`/wire/sessions${query !== '' ? `?${query}` : ''}`);
};

export const fetchWireEvents = (filter: WireEventFilter): Promise<WireEventRecord[]> => {
  const params = new URLSearchParams({ sessionId: filter.sessionId });
  if (filter.generation !== undefined) params.set('generation', String(filter.generation));
  if (filter.direction !== undefined) params.set('direction', filter.direction);
  if (filter.eventType !== undefined) params.set('eventType', filter.eventType);
  if (filter.sinceOrdinal !== undefined) params.set('sinceOrdinal', String(filter.sinceOrdinal));
  if (filter.limit !== undefined) params.set('limit', String(filter.limit));
  return apiGet(`/wire/events?${params.toString()}`);
};

export const fetchWireStats = (sessionId: string): Promise<WireSessionStats> =>
  apiGet(`/wire/stats?sessionId=${encodeURIComponent(sessionId)}`);

/** 台账单页上限（服务端 WIRE_EVENTS_MAX_LIMIT）。 */
export const WIRE_PAGE_LIMIT = 2_000;
/** 翻页护栏（10 万行量级）。 */
const WIRE_MAX_PAGES = 50;

/**
 * 按过滤条件翻页取台账行：从 sinceOrdinal（缺省从头）起按 ordinal 游标翻页，一页不满即到底。
 * 依赖服务端单页上限 = WIRE_PAGE_LIMIT（请求多少给多少，不足即末页）；maxPages 是护栏（到顶就停，不再往后取）。
 */
export async function fetchWireEventsPaged(
  filter: Omit<WireEventFilter, 'limit'>,
  maxPages: number = WIRE_MAX_PAGES,
): Promise<WireEventRecord[]> {
  const all: WireEventRecord[] = [];
  let sinceOrdinal = filter.sinceOrdinal;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchWireEvents({ ...filter, limit: WIRE_PAGE_LIMIT, ...(sinceOrdinal !== undefined ? { sinceOrdinal } : {}) });
    all.push(...rows);
    const last = rows[rows.length - 1];
    if (rows.length < WIRE_PAGE_LIMIT || last === undefined || (sinceOrdinal !== undefined && last.ordinal <= sinceOrdinal)) break;
    sinceOrdinal = last.ordinal;
  }
  return all;
}

/** 某类台账行全量（回放页：不再只取前 2000 行）。 */
export const fetchAllWireEvents = (sessionId: string, eventType: string, maxPages: number = WIRE_MAX_PAGES): Promise<WireEventRecord[]> =>
  fetchWireEventsPaged({ sessionId, eventType }, maxPages);
