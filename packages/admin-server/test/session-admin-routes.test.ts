/**
 * 会话分组 / 归档 / 删除路由（routes-session-admin.ts + GET /sessions?archived=）：
 * 真 express 路由 + 记录型网关替身，断言各状态码、响应壳（ApiResponse{code,msg,data}）与传给网关的参数。
 */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import {
  API_CODE,
  type InteractionBridgeGateway,
  type SessionArchivedFilter,
  type SessionGroupItem,
  type SessionMutationResult,
} from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import { MSG_DEFAULT_GROUP_IMMUTABLE, MSG_SESSION_ACTIVE_ARCHIVE, MSG_SESSION_ACTIVE_DELETE, MSG_SESSION_RUNNING_TASKS } from '../src/routes-session-admin';

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function listen(routerOptions: Parameters<typeof createApiRouter>[0]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(routerOptions));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}/api/v1`;
}

async function call(base: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: { code: number; msg: string; data: unknown } }> {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: (await response.json()) as { code: number; msg: string; data: unknown } };
}

const GROUP: SessionGroupItem = { id: 'grp_1', name: '工作', sortOrder: 1, createdAt: 1, updatedAt: 1 };

/** 记录型网关：按会话 id 前缀决定结果（sess_missing / sess_live / sess_busy），分组按 grp_1 存在。 */
function fakeGateway(): { gateway: InteractionBridgeGateway; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const resultOf = (sessionId: string): SessionMutationResult =>
    sessionId === 'sess_missing' ? 'not_found' : sessionId === 'sess_live' ? 'active' : sessionId === 'sess_busy' ? 'running_tasks' : 'ok';
  const gateway: InteractionBridgeGateway = {
    createDuplex: () => {
      throw new Error('not used');
    },
    listSessions: (limit?: number, archived?: SessionArchivedFilter) => {
      calls.push(['listSessions', limit, archived]);
      return [];
    },
    sessionDetail: () => undefined,
    setPinned: () => true,
    setTitle: () => true,
    setArchived: (sessionId, archived) => {
      calls.push(['setArchived', sessionId, archived]);
      return resultOf(sessionId);
    },
    setSessionGroup: (sessionId, groupId) => {
      calls.push(['setSessionGroup', sessionId, groupId]);
      if (sessionId === 'sess_missing') return 'not_found';
      return groupId === 'default' || groupId === GROUP.id ? 'ok' : 'group_not_found';
    },
    deleteSession: (sessionId) => {
      calls.push(['deleteSession', sessionId]);
      return resultOf(sessionId);
    },
    listSessionGroups: () => [GROUP],
    createSessionGroup: (name) => {
      calls.push(['createSessionGroup', name]);
      return name.toLowerCase() === '工作' ? { ok: false, reason: 'duplicate' } : { ok: true, group: { ...GROUP, id: 'grp_2', name, sortOrder: 2 } };
    },
    renameSessionGroup: (groupId, name) => {
      calls.push(['renameSessionGroup', groupId, name]);
      if (groupId !== GROUP.id) return { ok: false, reason: 'not_found' };
      return name === '重名' ? { ok: false, reason: 'duplicate' } : { ok: true, group: { ...GROUP, name, updatedAt: 2 } };
    },
    deleteSessionGroup: (groupId) => {
      calls.push(['deleteSessionGroup', groupId]);
      return groupId === GROUP.id ? { movedSessions: 3 } : undefined;
    },
    listForegroundTools: () => [],
    previewForegroundPrompt: () => {
      throw new Error('not used');
    },
  };
  return { gateway, calls };
}

describe('GET /sessions?archived=', () => {
  it('exclude / only 透传；缺省与非法值当 all', async () => {
    const { gateway, calls } = fakeGateway();
    const base = await listen({ interaction: gateway });
    for (const query of ['?archived=exclude&limit=5', '?archived=only', '', '?archived=bogus']) {
      const { status, json } = await call(base, 'GET', `/sessions${query}`);
      expect(status).toBe(200);
      expect(json).toEqual({ code: API_CODE.OK, msg: 'ok', data: [] });
    }
    expect(calls).toEqual([
      ['listSessions', 5, 'exclude'],
      ['listSessions', undefined, 'only'],
      ['listSessions', undefined, 'all'],
      ['listSessions', undefined, 'all'],
    ]);
  });
});

describe('PUT /sessions/:id/archive · PUT /sessions/:id/group · DELETE /sessions/:id', () => {
  it('归档：400 非布尔、404、409 进行中（中文 msg）、200 回显', async () => {
    const { gateway } = fakeGateway();
    const base = await listen({ interaction: gateway });
    expect((await call(base, 'PUT', '/sessions/sess_1/archive', { archived: 'yes' })).status).toBe(400);
    const missing = await call(base, 'PUT', '/sessions/sess_missing/archive', { archived: true });
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe(API_CODE.NOT_FOUND);
    const live = await call(base, 'PUT', '/sessions/sess_live/archive', { archived: true });
    expect(live.status).toBe(409);
    expect(live.json).toEqual({ code: API_CODE.CONFLICT, msg: MSG_SESSION_ACTIVE_ARCHIVE, data: null });
    const done = await call(base, 'PUT', '/sessions/sess_1/archive', { archived: false });
    expect(done).toEqual({ status: 200, json: { code: API_CODE.OK, msg: 'ok', data: { sessionId: 'sess_1', archived: false } } });
  });

  it('移动分组：400 非法 groupId、404 会话 / 分组不存在、200 回显（default 回默认）', async () => {
    const { gateway, calls } = fakeGateway();
    const base = await listen({ interaction: gateway });
    expect((await call(base, 'PUT', '/sessions/sess_1/group', { groupId: '' })).status).toBe(400);
    expect((await call(base, 'PUT', '/sessions/sess_1/group', { groupId: 'x'.repeat(65) })).status).toBe(400);
    expect((await call(base, 'PUT', '/sessions/sess_missing/group', { groupId: 'grp_1' })).status).toBe(404);
    const noGroup = await call(base, 'PUT', '/sessions/sess_1/group', { groupId: 'grp_nope' });
    expect(noGroup.status).toBe(404);
    expect(noGroup.json.msg).toContain('分组不存在');
    const moved = await call(base, 'PUT', '/sessions/sess_1/group', { groupId: 'grp_1' });
    expect(moved).toEqual({ status: 200, json: { code: API_CODE.OK, msg: 'ok', data: { sessionId: 'sess_1', groupId: 'grp_1' } } });
    const back = await call(base, 'PUT', '/sessions/sess_1/group', { groupId: 'default' });
    expect(back.json.data).toEqual({ sessionId: 'sess_1', groupId: 'default' });
    expect(calls.filter((entry) => entry[0] === 'setSessionGroup').at(-1)).toEqual(['setSessionGroup', 'sess_1', 'default']);
  });

  it('删除：404、409 进行中 / 后台任务未结束（两种 msg）、200 {sessionId, deleted:true}', async () => {
    const { gateway } = fakeGateway();
    const base = await listen({ interaction: gateway });
    expect((await call(base, 'DELETE', '/sessions/sess_missing')).status).toBe(404);
    const live = await call(base, 'DELETE', '/sessions/sess_live');
    expect(live).toEqual({ status: 409, json: { code: API_CODE.CONFLICT, msg: MSG_SESSION_ACTIVE_DELETE, data: null } });
    const busy = await call(base, 'DELETE', '/sessions/sess_busy');
    expect(busy).toEqual({ status: 409, json: { code: API_CODE.CONFLICT, msg: MSG_SESSION_RUNNING_TASKS, data: null } });
    const ok = await call(base, 'DELETE', '/sessions/sess_1');
    expect(ok).toEqual({ status: 200, json: { code: API_CODE.OK, msg: 'ok', data: { sessionId: 'sess_1', deleted: true } } });
  });
});

describe('/session-groups', () => {
  it('列表 / 新建（trim、400 空 / 超长、409 重名）/ 改名（400 默认分组、404、409）/ 删除（400 默认分组、404、200）', async () => {
    const { gateway, calls } = fakeGateway();
    const base = await listen({ interaction: gateway });
    expect(await call(base, 'GET', '/session-groups')).toEqual({ status: 200, json: { code: API_CODE.OK, msg: 'ok', data: [GROUP] } });

    expect((await call(base, 'POST', '/session-groups', { name: '   ' })).status).toBe(400);
    expect((await call(base, 'POST', '/session-groups', { name: '字'.repeat(41) })).status).toBe(400);
    expect((await call(base, 'POST', '/session-groups', {})).status).toBe(400);
    const dup = await call(base, 'POST', '/session-groups', { name: '工作' });
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe(API_CODE.CONFLICT);
    const created = await call(base, 'POST', '/session-groups', { name: '  生活  ' });
    expect(created.status).toBe(200);
    expect(created.json.data).toMatchObject({ id: 'grp_2', name: '生活', sortOrder: 2 });
    expect(calls).toContainEqual(['createSessionGroup', '生活']);

    const renameDefault = await call(base, 'PUT', '/session-groups/default', { name: 'x' });
    expect(renameDefault).toEqual({ status: 400, json: { code: API_CODE.BAD_REQUEST, msg: MSG_DEFAULT_GROUP_IMMUTABLE, data: null } });
    expect((await call(base, 'PUT', '/session-groups/grp_1', { name: '' })).status).toBe(400);
    expect((await call(base, 'PUT', '/session-groups/grp_nope', { name: '新名' })).status).toBe(404);
    expect((await call(base, 'PUT', '/session-groups/grp_1', { name: '重名' })).status).toBe(409);
    const renamed = await call(base, 'PUT', '/session-groups/grp_1', { name: ' 新名 ' });
    expect(renamed.json.data).toMatchObject({ id: 'grp_1', name: '新名' });

    const deleteDefault = await call(base, 'DELETE', '/session-groups/default');
    expect(deleteDefault.status).toBe(400);
    expect(calls.some((entry) => entry[0] === 'deleteSessionGroup' && entry[1] === 'default')).toBe(false);
    expect((await call(base, 'DELETE', '/session-groups/grp_nope')).status).toBe(404);
    expect(await call(base, 'DELETE', '/session-groups/grp_1')).toEqual({
      status: 200,
      json: { code: API_CODE.OK, msg: 'ok', data: { id: 'grp_1', movedSessions: 3 } },
    });
  });

  it('core 未接 → 503', async () => {
    const base = await listen({});
    for (const [method, url] of [
      ['GET', '/session-groups'],
      ['POST', '/session-groups'],
      ['DELETE', '/sessions/sess_1'],
      ['PUT', '/sessions/sess_1/archive'],
    ] as const) {
      expect((await call(base, method, url, method === 'GET' || method === 'DELETE' ? undefined : {})).status, `${method} ${url}`).toBe(503);
    }
  });
});
