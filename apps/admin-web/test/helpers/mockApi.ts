/**
 * 假 /api/v1 服务端（测试里替换全局 fetch）：按路径分发到处理函数，回 ApiResponse 壳；
 * 处理函数拿到 URL（含 query：after / limit / sinceOrdinal / eventType…）自己决定分页。
 * 没有路由的请求回 404 壳——调用方的 .catch 回落路径照常生效。
 */
import { vi } from 'vitest';

export const NOT_FOUND = Symbol('not-found');
export type RouteHandler = (url: URL) => unknown;

export interface MockApi {
  /** 已发出的请求（path + query），按时间先后。 */
  calls: string[];
  restore(): void;
}

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function mockApi(routes: Record<string, RouteHandler>): MockApi {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input), 'http://127.0.0.1:46399');
    calls.push(`${url.pathname}${url.search}`);
    const handler = routes[url.pathname];
    if (handler === undefined) return respond(404, { code: 404, msg: `no route: ${url.pathname}`, data: null });
    const data = handler(url);
    if (data === NOT_FOUND) return respond(404, { code: 404, msg: `not found: ${url.pathname}`, data: null });
    return respond(200, { code: 0, msg: 'ok', data });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, restore: () => vi.unstubAllGlobals() };
}

/** 按 after 游标切页（id 升序；next = 本页最后一条 id，没有新行回传 after 原值）——与后端回放接口同契约。 */
export function pageAfter<T extends { id: number }>(rows: readonly T[], url: URL, sessionId: string): { sessionId: string; items: T[]; next: number } {
  const after = Number(url.searchParams.get('after') ?? '0');
  const limit = Number(url.searchParams.get('limit') ?? '500');
  const items = rows.filter((row) => row.id > after).slice(0, limit);
  return { sessionId, items, next: items.length > 0 ? items[items.length - 1]!.id : after };
}

/** 按 sinceOrdinal 切页（ordinal 升序）——与 /wire/events 同契约。 */
export function pageSinceOrdinal<T extends { ordinal: number; eventType: string }>(rows: readonly T[], url: URL): T[] {
  const since = Number(url.searchParams.get('sinceOrdinal') ?? '-1');
  const limit = Number(url.searchParams.get('limit') ?? '200');
  const type = url.searchParams.get('eventType');
  return rows.filter((row) => row.ordinal > since && (type === null || row.eventType === type)).slice(0, limit);
}
