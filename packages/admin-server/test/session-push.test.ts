/**
 * POST /sessions/:id/push 路由测试（可插拔推送目标的通用接缝，契约见 @cpmo/protocol session-push.ts）：
 * - 成功透传 SessionPushResult（信封 code=0）；
 * - SessionPushError.kind → HTTP 映射：session_not_found→404、disabled/not_configured→409、
 *   auth_failed/unreachable/format_rejected/import_failed→502（msg 即指路文案）；
 * - **目标自有的失败形态**（开放联合的自定义字符串）同样落 502，不需要改公共代码；
 * - 没装任何推送目标 → 503（本发行就是没有这个能力，不是坏了）。
 */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionPushError, type SessionPushGateway, type SessionPushResult } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import express from 'express';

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

const doneResult = (sessionId: string): SessionPushResult => ({
  sessionId,
  jobId: 'job_ok',
  status: 'done',
  jobStatus: 'done',
  url: 'https://corpus.example.com/editor/prj_1',
  detail: '已导入语料库（job job_ok）',
  warnings: [],
});

function gatewayOf(handler: (sessionId: string) => Promise<SessionPushResult>): SessionPushGateway {
  return { targetId: 'demo-corpus', pushSession: handler };
}

const push = (base: string, id: string) =>
  fetch(`${base}/sessions/${id}/push`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });

describe('POST /sessions/:id/push', () => {
  it('成功 → 200 透传 SessionPushResult', async () => {
    const base = await listen({ sessionPush: gatewayOf(async (id) => doneResult(id)) });
    const response = await push(base, 'sess-1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { code: number; data: SessionPushResult };
    expect(body.code).toBe(0);
    expect(body.data.sessionId).toBe('sess-1');
    expect(body.data.url).toContain('/editor/prj_1');
  });

  it('错误分类映射：404 / 409 / 502（msg 即指路文案）', async () => {
    const kinds: Array<[SessionPushError['kind'], number]> = [
      ['session_not_found', 404],
      ['disabled', 409],
      ['not_configured', 409],
      ['auth_failed', 502],
      ['unreachable', 502],
      ['format_rejected', 502],
      ['import_failed', 502],
    ];
    for (const [kind, status] of kinds) {
      const base = await listen({
        sessionPush: gatewayOf(async () => {
          throw new SessionPushError(kind, `指路文案：${kind}`);
        }),
      });
      const response = await push(base, 'sess-1');
      expect(response.status, kind).toBe(status);
      const body = (await response.json()) as { code: number; msg: string };
      expect(body.msg).toBe(`指路文案：${kind}`);
    }
  });

  it('目标自有的失败形态（开放联合）→ 502，不需要改公共代码', async () => {
    const base = await listen({
      sessionPush: gatewayOf(async () => {
        throw new SessionPushError('quota_exhausted', '目标侧配额用尽，明天再试');
      }),
    });
    const response = await push(base, 'sess-1');
    expect(response.status).toBe(502);
    expect(((await response.json()) as { msg: string }).msg).toBe('目标侧配额用尽，明天再试');
  });

  it('非分类异常 → 500 兜底（sendWriteError）', async () => {
    const base = await listen({
      sessionPush: gatewayOf(async () => {
        throw new Error('boom');
      }),
    });
    const response = await push(base, 'sess-1');
    expect(response.status).toBe(500);
  });

  it('没装任何推送目标 → 503', async () => {
    const base = await listen({});
    const response = await push(base, 'sess-1');
    expect(response.status).toBe(503);
  });
});
