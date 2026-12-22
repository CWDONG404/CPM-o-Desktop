/**
 * GET /api/v1/memory/l2/:id（成果页详情全文）：网关在场透传 l2Detail；不存在 404；网关缺席 503。
 * 同时锁「没有演示数据」：/tasks /memory /rules /dashboard 缺 core 网关一律 503；
 * /dashboard 的计数全部从真实网关现算；旧的演示工具表 /tools 已移除（404）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { BrainGateway, DelegationTaskView, MemoryGateway, MemoryL2DetailView, RuleGateway } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(router: express.Router): Promise<string> {
  const app = express();
  app.use('/api/v1', router);
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const detail: MemoryL2DetailView = { id: 'l2_1', taskId: 'task_1', kind: 'artifact', title: '网页正文', preview: '正文'.repeat(10), createdAt: 1, body: '正文'.repeat(500), bytes: 3000 };
const gateway: MemoryGateway = {
  overview: () => ({ l1: [], events: [], l2: [] }),
  l2Detail: (id) => (id === 'l2_1' ? detail : undefined),
  search: async (query) => ({ query, hits: [] }),
};

describe('GET /api/v1/memory/l2/:id', () => {
  it('网关在场：返回全文 + 字节数', async () => {
    const base = await listen(createApiRouter({ memory: gateway }));
    const body = (await (await fetch(`${base}/api/v1/memory/l2/l2_1`)).json()) as { code: number; data: MemoryL2DetailView };
    expect(body.code).toBe(0);
    expect(body.data.body.length).toBe(1000);
    expect(body.data.bytes).toBe(3000);
  });
  it('不存在 404；网关缺席 503', async () => {
    const withGateway = await listen(createApiRouter({ memory: gateway }));
    expect((await fetch(`${withGateway}/api/v1/memory/l2/nope`)).status).toBe(404);
    const without = await listen(createApiRouter({}));
    expect((await fetch(`${without}/api/v1/memory/l2/l2_1`)).status).toBe(503);
  });
});

describe('没有演示数据：缺 core 网关即 503，接通后全是真实数据', () => {
  it('/tasks /tasks/:id /memory /rules /dashboard 缺网关 → 503；/tools 演示表已移除 → 404', async () => {
    const base = await listen(createApiRouter({}));
    for (const route of ['/tasks', '/tasks/task_1', '/memory', '/rules', '/dashboard']) {
      expect((await fetch(`${base}/api/v1${route}`)).status, route).toBe(503);
    }
    expect((await fetch(`${base}/api/v1/tools`)).status).toBe(404);
  });

  it('/dashboard：在线连接 / 进行中任务（只数顶层任务）/ 记忆条数 / 启用规则全部来自网关', async () => {
    const task = (id: string, status: DelegationTaskView['status']): DelegationTaskView => ({
      id,
      request: `任务 ${id}`,
      mode: 'default',
      status,
      rounds: 1,
      createdAt: 1,
      updatedAt: 2,
      pendingSends: 0,
      openPipes: 0,
    });
    const brain = {
      // t4 是 t1 派出的子任务（run_subtask）：父任务内部的事，不计进「进行中任务」
      list: () => [task('t1', 'running'), task('t2', 'done'), task('t3', 'pending'), { ...task('t4', 'running'), mode: 'subtask', parentTaskId: 't1' }],
    } as unknown as BrainGateway;
    const memory: MemoryGateway = {
      ...gateway,
      overview: () => ({
        l1: [],
        events: [{ id: 'mev_1', kind: 'fact', title: '称呼', summary: '水苏', status: 'unknown', time: null, sources: [], createdAt: 1, updatedAt: 1 }],
        l2: Array.from({ length: 100 }, (_, index) => ({
          id: `l2_${index}`,
          taskId: null,
          kind: 'note',
          title: `笔记 ${index}`,
          preview: '',
          createdAt: index,
        })),
      }),
    };
    const rules = {
      list: () => [{ enabled: true }, { enabled: false }, { enabled: true }],
    } as unknown as RuleGateway;
    const base = await listen(createApiRouter({ brain, memory, rules, liveSessionCount: () => 1 }));
    const body = (await (await fetch(`${base}/api/v1/dashboard`)).json()) as { data: Record<string, unknown> };
    expect(body.data).toEqual({
      sessionsActive: 1,
      tasksRunning: 2,
      memoryL1Count: 1,
      memoryL2Count: 100,
      memoryL2AtLeast: true,
      rulesEnabled: 2,
    });
  });
});
