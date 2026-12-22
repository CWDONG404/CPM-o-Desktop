/**
 * 语音转写路由（/asr/status、/asr/models/:id/download、DELETE /asr/models/:id）：网关替身，验证形状与错误映射——
 * 未接 core → 503；未知模型 → 400（中文 msg 原样）；download 的 force 透传；delete 等网关兑现后回状态。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { AsrGateway, AsrStatus } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(asr?: AsrGateway): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(asr !== undefined ? { asr } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

const STATUS = { enabled: true, provider: 'local', models: [] } as unknown as AsrStatus;

function fakeGateway(calls: string[]): AsrGateway {
  return {
    status: () => STATUS,
    downloadModel: (id, options) => {
      if (id !== 'sensevoice-small') throw new Error(`未知的本机转写模型：${id}`);
      calls.push(`download:${id}:${options?.force === true}`);
      return STATUS;
    },
    deleteModel: async (id) => {
      if (id !== 'sensevoice-small') throw new Error(`未知的本机转写模型：${id}`);
      calls.push(`delete:${id}`);
      return STATUS;
    },
    verifyModel: async (id) => {
      if (id !== 'sensevoice-small') throw new Error(`未知的本机转写模型：${id}`);
      calls.push(`verify:${id}`);
      return { id, ok: true, dir: '/models/asr/x', files: [] };
    },
  };
}

describe('/asr 路由', () => {
  it('status / download（force 透传）/ delete', async () => {
    const calls: string[] = [];
    const base = await listen(fakeGateway(calls));
    const status = await fetch(`${base}/asr/status`).then((res) => res.json() as Promise<{ code: number; data: AsrStatus }>);
    expect(status).toMatchObject({ code: 0, data: { provider: 'local' } });
    const post = (body: unknown) => fetch(`${base}/asr/models/sensevoice-small/download`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post({})).status).toBe(200);
    expect((await post({ force: true })).status).toBe(200);
    expect((await fetch(`${base}/asr/models/sensevoice-small`, { method: 'DELETE' })).status).toBe(200);
    const verify = await fetch(`${base}/asr/models/sensevoice-small/verify`, { method: 'POST' }).then((res) => res.json() as Promise<{ code: number; data: { ok: boolean } }>);
    expect(verify).toMatchObject({ code: 0, data: { ok: true } });
    expect(calls).toEqual(['download:sensevoice-small:false', 'download:sensevoice-small:true', 'delete:sensevoice-small', 'verify:sensevoice-small']);
  });

  it('未知模型 400 并带中文原因；未接 core 503', async () => {
    const base = await listen(fakeGateway([]));
    const bad = await fetch(`${base}/asr/models/whisper/download`, { method: 'POST' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { msg: string }).msg).toContain('未知的本机转写模型');
    expect((await fetch(`${base}/asr/models/whisper`, { method: 'DELETE' })).status).toBe(400);
    expect((await fetch(`${base}/asr/models/whisper/verify`, { method: 'POST' })).status).toBe(400);
    const bare = await listen();
    expect((await fetch(`${bare}/asr/status`)).status).toBe(503);
  });
});
