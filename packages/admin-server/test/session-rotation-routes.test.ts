/**
 * 会话切换与记忆延续路由（GET /sessions/:id/rotation、GET /sessions/:id/rotations、POST /sessions/:id/rotation/trigger）：
 * 网关替身，验证形状与错误映射——未接 core → 503；`:id`=current 翻成「当前活跃会话」（网关收到 undefined）；
 * 手动触发未被接受仍 200（accepted=false + reason 让前端提示原因）；网关抛错 → 500。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { RotationStatusView, SessionRotationGateway, SessionRotationRecord } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(sessionRotation?: SessionRotationGateway): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(sessionRotation !== undefined ? { sessionRotation } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

const STATUS: RotationStatusView = {
  enabled: true,
  sessionId: 'sess_a',
  generation: 2,
  phase: 'idle',
  ratio: 0.42,
  tokensEst: 13762,
  contextTokens: 32768,
  elapsedSec: 311,
  strategy: 'text',
  lastSwitchAt: 1_760_000_000_000,
};

const RECORD: SessionRotationRecord = {
  id: 'rot_1',
  sessionId: 'sess_a',
  fromGeneration: 1,
  toGeneration: 2,
  trigger: 'ratio',
  strategy: 'text',
  outcome: 'switched',
  ratioAtTrigger: 0.81,
  tokensEstAtTrigger: 26543,
  contextTokens: 32768,
  cutTs: 1_760_000_000_000,
  cutUnitIndex: 1180,
  memoryText: '[历史记忆]总览：…',
  deltaText: '- [19:58] 用户：…',
  tasksText: '',
  carryoverText: '[历史记忆]总览：…\n- [19:58] 用户：…',
  memoryChars: 12,
  deltaChars: 14,
  compressMs: 2300,
  cutoverMs: 1800,
  model: 'deepseek-v4.1-flash',
  transcriptMissing: false,
  createdAt: 1_760_000_002_000,
};

function fakeGateway(calls: string[]): SessionRotationGateway {
  return {
    status: async (sessionId) => {
      calls.push(`status:${sessionId ?? '<current>'}`);
      return sessionId === 'sess_missing' ? undefined : STATUS;
    },
    list: async (sessionId) => {
      calls.push(`list:${sessionId}`);
      return sessionId === 'sess_a' ? [RECORD] : [];
    },
    trigger: async (sessionId) => {
      calls.push(`trigger:${sessionId ?? '<current>'}`);
      if (sessionId === 'sess_boom') throw new Error('网关内部出错');
      return sessionId === undefined
        ? { accepted: false, phase: 'idle', reason: '当前没有进行中的会话' }
        : { accepted: true, phase: 'armed' };
    },
  };
}

type Envelope<T> = { code: number; msg: string; data: T };

describe('/sessions/:id/rotation 路由', () => {
  it('状态 / 记录列表 / 手动触发：形状与网关参数透传', async () => {
    const calls: string[] = [];
    const base = await listen(fakeGateway(calls));
    const status = (await fetch(`${base}/sessions/sess_a/rotation`).then((res) => res.json())) as Envelope<RotationStatusView>;
    expect(status).toMatchObject({ code: 0, data: { generation: 2, phase: 'idle', ratio: 0.42 } });
    const list = (await fetch(`${base}/sessions/sess_a/rotations`).then((res) => res.json())) as Envelope<SessionRotationRecord[]>;
    expect(list.code).toBe(0);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ fromGeneration: 1, toGeneration: 2, strategy: 'text', outcome: 'switched' });
    const empty = (await fetch(`${base}/sessions/sess_b/rotations`).then((res) => res.json())) as Envelope<SessionRotationRecord[]>;
    expect(empty.data).toEqual([]);
    const trigger = await fetch(`${base}/sessions/sess_a/rotation/trigger`, { method: 'POST' });
    expect(trigger.status).toBe(200);
    expect((await trigger.json()) as Envelope<unknown>).toMatchObject({ code: 0, data: { accepted: true, phase: 'armed' } });
    expect(calls).toEqual(['status:sess_a', 'list:sess_a', 'list:sess_b', 'trigger:sess_a']);
  });

  it('`:id`=current 翻成当前活跃会话（网关收 undefined）；未被接受仍 200 带 reason；无状态回 null', async () => {
    const calls: string[] = [];
    const base = await listen(fakeGateway(calls));
    const status = await fetch(`${base}/sessions/current/rotation`);
    expect(status.status).toBe(200);
    expect(((await status.json()) as Envelope<RotationStatusView>).data.sessionId).toBe('sess_a');
    const trigger = await fetch(`${base}/sessions/current/rotation/trigger`, { method: 'POST' });
    expect(trigger.status).toBe(200);
    expect((await trigger.json()) as Envelope<unknown>).toMatchObject({
      code: 0,
      data: { accepted: false, phase: 'idle', reason: '当前没有进行中的会话' },
    });
    const missing = (await fetch(`${base}/sessions/sess_missing/rotation`).then((res) => res.json())) as Envelope<unknown>;
    expect(missing).toMatchObject({ code: 0, data: null });
    expect(calls).toEqual(['status:<current>', 'trigger:<current>', 'status:sess_missing']);
  });

  it('未接 core 三条都 503；网关抛错 500 带原因', async () => {
    const bare = await listen();
    expect((await fetch(`${bare}/sessions/current/rotation`)).status).toBe(503);
    expect((await fetch(`${bare}/sessions/sess_a/rotations`)).status).toBe(503);
    expect((await fetch(`${bare}/sessions/current/rotation/trigger`, { method: 'POST' })).status).toBe(503);
    const base = await listen(fakeGateway([]));
    const boom = await fetch(`${base}/sessions/sess_boom/rotation/trigger`, { method: 'POST' });
    expect(boom.status).toBe(500);
    expect(((await boom.json()) as Envelope<unknown>).msg).toContain('网关内部出错');
  });
});
