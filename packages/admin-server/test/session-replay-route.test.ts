/**
 * 会话回放与任务台账翻页路由：
 * - GET /sessions/:id/transcript、/task-events：after/limit 解析（缺省 500、上限 1000、非法回缺省）、
 *   ok 信封原样透传网关的 { sessionId, items, next }、网关缺席 503；
 * - GET /tasks：无参数仍回内存台账原样；带 before/beforeId/limit/sessionId/parentTaskId 走 listPage（limit 上限 200）；
 * - GET /tasks/:id：走 getTask（库回落），不存在 404。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type {
  BrainGateway,
  BrainTaskPageQuery,
  DelegationTaskView,
  SessionReplayGateway,
  SessionTaskEventPage,
  SessionTranscriptPage,
} from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(options: Parameters<typeof createApiRouter>[0]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(options));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

async function getJson<T>(url: string): Promise<{ status: number; body: { code: number; msg: string; data: T } }> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as { code: number; msg: string; data: T } };
}

function fakeReplay(calls: Array<[string, string, number | undefined, number | undefined]>): SessionReplayGateway {
  return {
    transcript: (sessionId, after, limit): SessionTranscriptPage => {
      calls.push(['transcript', sessionId, after, limit]);
      return {
        sessionId,
        items: [{ id: 7, seq: 1, ts: 1, role: 'assistant', source: 'model', text: '你好', unitIndex: 3 }],
        next: 7,
      };
    },
    taskEvents: (sessionId, after, limit): SessionTaskEventPage => {
      calls.push(['taskEvents', sessionId, after, limit]);
      return {
        sessionId,
        items: [
          { id: 9, taskId: 'task_1', sessionId, seq: 2, role: 'assistant', kind: 'tool_call', content: 'web_search {}', iteration: 1, ts: 2, tool: { name: 'web_search', callId: 'c1' } },
        ],
        next: 9,
      };
    },
  };
}

describe('会话回放路由', () => {
  it('转写与任务事件：参数解析 + 信封透传', async () => {
    const calls: Array<[string, string, number | undefined, number | undefined]> = [];
    const base = await listen({ replay: fakeReplay(calls) });
    const transcript = await getJson<SessionTranscriptPage>(`${base}/sessions/sess_1/transcript?after=5&limit=20`);
    expect(transcript.status).toBe(200);
    expect(transcript.body.code).toBe(0);
    expect(transcript.body.data).toEqual({
      sessionId: 'sess_1',
      items: [{ id: 7, seq: 1, ts: 1, role: 'assistant', source: 'model', text: '你好', unitIndex: 3 }],
      next: 7,
    });
    const events = await getJson<SessionTaskEventPage>(`${base}/sessions/sess_1/task-events`);
    expect(events.body.data.items[0]).toMatchObject({ id: 9, taskId: 'task_1', kind: 'tool_call', tool: { name: 'web_search' } });
    await getJson(`${base}/sessions/sess_1/task-events?after=-3&limit=5000`);
    await getJson(`${base}/sessions/sess_1/transcript?after=abc&limit=0`);
    expect(calls).toEqual([
      ['transcript', 'sess_1', 5, 20],
      ['taskEvents', 'sess_1', 0, 500],
      ['taskEvents', 'sess_1', 0, 1_000],
      ['transcript', 'sess_1', 0, 500],
    ]);
  });

  it('网关缺席 503', async () => {
    const base = await listen({});
    expect((await getJson(`${base}/sessions/sess_1/transcript`)).status).toBe(503);
    expect((await getJson(`${base}/sessions/sess_1/task-events`)).status).toBe(503);
  });
});

describe('任务台账翻页与单任务回落', () => {
  const view = (id: string, createdAt: number): DelegationTaskView => ({
    id,
    request: 'r',
    mode: 'default',
    status: 'done',
    rounds: 1,
    createdAt,
    updatedAt: createdAt,
    pendingSends: 0,
    openPipes: 0,
  });

  function fakeBrain(pages: BrainTaskPageQuery[]): BrainGateway {
    return {
      list: () => [view('task_live', 9)],
      listPage: (query) => {
        pages.push(query);
        return [view('task_old', 1)];
      },
      getTask: (id) => (id === 'task_old' ? view('task_old', 1) : undefined),
    } as unknown as BrainGateway;
  }

  it('无参数回内存台账原样；带 before/beforeId/limit 走库翻页（limit 上限 200）', async () => {
    const pages: BrainTaskPageQuery[] = [];
    const base = await listen({ brain: fakeBrain(pages) });
    expect((await getJson<DelegationTaskView[]>(`${base}/tasks`)).body.data.map((item) => item.id)).toEqual(['task_live']);
    const paged = await getJson<DelegationTaskView[]>(`${base}/tasks?before=100&beforeId=task_x&limit=999`);
    expect(paged.body.data.map((item) => item.id)).toEqual(['task_old']);
    await getJson(`${base}/tasks?limit=30`);
    expect(pages).toEqual([{ before: 100, beforeId: 'task_x', limit: 200 }, { limit: 30 }]);
  });

  it('sessionId / parentTaskId 单独出现也走库翻页（会话回放、子任务面板：内存台账之外的老任务也查得全）', async () => {
    const pages: BrainTaskPageQuery[] = [];
    const base = await listen({ brain: fakeBrain(pages) });
    expect((await getJson<DelegationTaskView[]>(`${base}/tasks?sessionId=sess_a`)).body.data.map((item) => item.id)).toEqual(['task_old']);
    await getJson(`${base}/tasks?parentTaskId=task_p&limit=200`);
    await getJson(`${base}/tasks?sessionId=&parentTaskId=`); // 空值不算过滤：回内存台账
    expect(pages).toEqual([{ sessionId: 'sess_a' }, { parentTaskId: 'task_p', limit: 200 }]);
  });

  it('GET /tasks/:id 走 getTask（不在内存也能查到），不存在 404', async () => {
    const base = await listen({ brain: fakeBrain([]) });
    const found = await getJson<DelegationTaskView>(`${base}/tasks/task_old`);
    expect(found.status).toBe(200);
    expect(found.body.data.id).toBe('task_old');
    expect((await getJson(`${base}/tasks/task_missing`)).status).toBe(404);
  });
});
