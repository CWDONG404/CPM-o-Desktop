/**
 * 子任务（run_subtask）实时态面板的只读 + 单停路由：
 * - GET  /api/v1/tasks/:id/subtasks            透传 listPage({parentTaskId})（旧构建无 listPage 回落 list 客户端筛）；网关缺席 503；
 * - POST /api/v1/tasks/:id/subtasks/:childId/stop
 *     parentage 守卫（childId 必须确属该父任务，否则 404 not a subtask）→ 调 BrainGateway.stop(childId)；
 *     stop 回 false（已终态/不存在）→ 404 delegation not running；网关缺席 503。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { BrainGateway, DelegationTaskView } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(router: express.Router): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** 最小子任务视图（面板只读 status/rounds/进度即可；这里给足必填字段）。 */
function view(id: string, parentTaskId: string | undefined, extra: Partial<DelegationTaskView> = {}): DelegationTaskView {
  return {
    id,
    request: `goal ${id}`,
    mode: parentTaskId !== undefined ? 'subtask' : 'default',
    status: 'running',
    rounds: 2,
    createdAt: 1_000,
    updatedAt: 2_000,
    pendingSends: 0,
    openPipes: 0,
    ...(parentTaskId !== undefined ? { parentTaskId } : {}),
    ...extra,
  };
}

/** 最小假网关（本测只触达 list/listPage/getTask/stop，其余给上抛桩）。 */
function fakeGateway(overrides: Partial<BrainGateway> = {}): BrainGateway {
  const boom = (): never => {
    throw new Error('not under test');
  };
  return {
    list: () => [],
    listPage: () => [],
    getTask: () => undefined,
    stop: boom,
    delegate: boom,
    observe: boom,
    wait: boom,
    apiAuthKey: () => undefined,
    messages: boom,
    send: boom,
    ...overrides,
  };
}

describe('GET /api/v1/tasks/:id/subtasks', () => {
  it('透传 listPage({parentTaskId})：只给该父任务名下的子任务', async () => {
    const children = [view('task_c1', 'task_p'), view('task_c2', 'task_p', { status: 'pending', rounds: 0 })];
    const listPage = vi.fn((query: { parentTaskId?: string }) => (query.parentTaskId === 'task_p' ? children : []));
    const base = await listen(createApiRouter({ brain: fakeGateway({ listPage }) }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { code: number; data: DelegationTaskView[] };
    expect(body.code).toBe(0);
    expect(body.data.map((task) => task.id)).toEqual(['task_c1', 'task_c2']);
    expect(listPage).toHaveBeenCalledWith(expect.objectContaining({ parentTaskId: 'task_p' }));
  });

  it('旧构建无 listPage：回落 list() 客户端按 parentTaskId 筛', async () => {
    const all = [view('task_c1', 'task_p'), view('task_x', 'task_other'), view('task_p', undefined)];
    const legacy = fakeGateway({ list: () => all });
    delete (legacy as Partial<BrainGateway>).listPage;
    const base = await listen(createApiRouter({ brain: legacy }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks`);
    const body = (await response.json()) as { data: DelegationTaskView[] };
    expect(body.data.map((task) => task.id)).toEqual(['task_c1']);
  });

  it('网关缺席：503', async () => {
    const base = await listen(createApiRouter({}));
    expect((await fetch(`${base}/api/v1/tasks/task_p/subtasks`)).status).toBe(503);
  });
});

describe('POST /api/v1/tasks/:id/subtasks/:childId/stop', () => {
  it('确属该父任务 + stop 成功：200，调 stop(childId)，父任务不受影响', async () => {
    const stop = vi.fn(() => true);
    const getTask = vi.fn((id: string) => (id === 'task_c1' ? view('task_c1', 'task_p') : undefined));
    const base = await listen(createApiRouter({ brain: fakeGateway({ getTask, stop }) }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks/task_c1/stop`, { method: 'POST' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { parentTaskId: string; delegationId: string; stopped: boolean } };
    expect(body.data).toEqual({ parentTaskId: 'task_p', delegationId: 'task_c1', stopped: true });
    expect(stop).toHaveBeenCalledWith('task_c1');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('parentage 守卫：childId 属于别的父任务 → 404，不调 stop', async () => {
    const stop = vi.fn(() => true);
    const getTask = (id: string): DelegationTaskView | undefined => (id === 'task_c1' ? view('task_c1', 'task_other') : undefined);
    const base = await listen(createApiRouter({ brain: fakeGateway({ getTask, stop }) }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks/task_c1/stop`, { method: 'POST' });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { msg: string };
    expect(body.msg).toContain('not a subtask of task_p');
    expect(stop).not.toHaveBeenCalled();
  });

  it('childId 不存在 → 404，不调 stop', async () => {
    const stop = vi.fn(() => true);
    const base = await listen(createApiRouter({ brain: fakeGateway({ getTask: () => undefined, stop }) }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks/task_missing/stop`, { method: 'POST' });
    expect(response.status).toBe(404);
    expect(stop).not.toHaveBeenCalled();
  });

  it('子任务已终态：stop 回 false → 404 delegation not running', async () => {
    const getTask = (id: string): DelegationTaskView | undefined => (id === 'task_c1' ? view('task_c1', 'task_p', { status: 'done' }) : undefined);
    const base = await listen(createApiRouter({ brain: fakeGateway({ getTask, stop: () => false }) }));
    const response = await fetch(`${base}/api/v1/tasks/task_p/subtasks/task_c1/stop`, { method: 'POST' });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { msg: string };
    expect(body.msg).toContain('delegation not running');
  });

  it('网关缺席：503', async () => {
    const base = await listen(createApiRouter({}));
    expect((await fetch(`${base}/api/v1/tasks/task_p/subtasks/task_c1/stop`, { method: 'POST' })).status).toBe(503);
  });
});
