/**
 * 会话导出与保留 API 测试：
 * - zip.ts：CRC32 标准校验值 + STORE zip 组包/解包往返；
 * - GET /sessions/:id/export：真 express 路由 → zip 下载，解包断言 manifest.json
 *   与 WAV 条目字节一致；读不到的音频条目跳过（X-Export-Skipped）而非 500；
 *   未知会话 404、网关缺席 503；
 * - PUT /sessions/:id/pin：{pinned} 布尔校验（400）、未知会话 404、成功回显。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type {
  InteractionBridgeGateway,
  SessionExportGateway,
  SessionExportManifest,
} from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import { buildStoredZip, crc32, readStoredZipEntries } from '../src/zip';

const servers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 起一个只挂 /api/v1 路由的真 express（返回 baseUrl）。 */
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

/** 最小 manifest（形状完整，内容只填断言所需）。 */
function minimalManifest(sessionId: string): SessionExportManifest {
  return {
    topic: { id: null, topic_id: sessionId, user_id: null, title: `t-${sessionId}`, label: '', last_seq: 0 },
    sessions: [],
    messages: [],
    voice_utterances: [],
    tool_call_logs: [],
    session_events: [],
    session_events_truncated: false,
    units: [],
    o5_snapshots: [],
    model_protocol_history: [],
    transcript: [],
    tasks: [],
    task_events: [],
    _compat: { source: 'cpm-harness', bundle_ref: 'bundle.go', nulled_fields: {}, missing_data: [], extensions: [], notes: [] },
  };
}

function fakeInteractionGateway(known: Set<string>): InteractionBridgeGateway {
  return {
    createDuplex: () => {
      throw new Error('not used in this test');
    },
    listSessions: () => [],
    sessionDetail: () => undefined,
    setPinned: (sessionId) => known.has(sessionId),
    setTitle: (sessionId) => known.has(sessionId),
    setArchived: (sessionId) => (known.has(sessionId) ? 'ok' : 'not_found'),
    setSessionGroup: (sessionId) => (known.has(sessionId) ? 'ok' : 'not_found'),
    deleteSession: (sessionId) => (known.has(sessionId) ? 'ok' : 'not_found'),
    listSessionGroups: () => [],
    createSessionGroup: () => ({ ok: false, reason: 'duplicate' }),
    renameSessionGroup: () => ({ ok: false, reason: 'not_found' }),
    deleteSessionGroup: () => undefined,
    listForegroundTools: () => [],
    previewForegroundPrompt: () => ({
      systemSegments: [],
      taskPromptTemplate: '',
      renderedTaskPrompt: '',
      runtimeContext: '',
      generatedToolHints: '',
      policySegments: [],
      finalTaskPrompt: '',
      enabledTools: [],
      runtime: {
        sessionId: 'preview',
        timezone: 'UTC',
        locale: 'zh-CN',
        utcOffsetMinutes: 0,
        sessionStartedAt: '',
        currentTimeIso: '',
        enabledTools: [],
      },
      variables: [],
    }),
  };
}

describe('zip.ts / STORE zip', () => {
  it('CRC32 标准校验值 + 组包/解包往返一致', () => {
    expect(crc32(Buffer.from('123456789', 'ascii'))).toBe(0xcbf43926);
    const entries = [
      { name: 'manifest.json', data: Buffer.from('{"ok":true}', 'utf8') },
      { name: 'recordings/u1.wav', data: Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3]) },
    ];
    const zip = buildStoredZip(entries);
    expect(zip.readUInt32LE(0)).toBe(0x04034b50); // local header 签名
    const unpacked = readStoredZipEntries(zip);
    expect(unpacked.map((entry) => entry.name)).toEqual(['manifest.json', 'recordings/u1.wav']);
    expect(unpacked[0]?.data.toString('utf8')).toBe('{"ok":true}');
    expect(unpacked[1]?.data.equals(entries[1]!.data)).toBe(true);
    // EOCD 条目数
    const eocdOffset = zip.length - 22;
    expect(zip.readUInt32LE(eocdOffset)).toBe(0x06054b50);
    expect(zip.readUInt16LE(eocdOffset + 10)).toBe(2);
  });
});

describe('GET /sessions/:id/export', () => {
  it('zip 下载：解包 manifest.json 与 WAV 一致；读不到的音频跳过计数', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-export-api-'));
    tmpDirs.push(dir);
    const wavPath = path.join(dir, 'u1.wav');
    const wavBytes = Buffer.from('RIFFfakewav', 'ascii');
    fs.writeFileSync(wavPath, wavBytes);
    const gateway: SessionExportGateway = {
      buildExport: (sessionId) =>
        sessionId === 'sess-1'
          ? {
              manifest: minimalManifest(sessionId),
              audioFiles: [
                { zipPath: 'recordings/u1.wav', absPath: wavPath, data: wavBytes },
                { zipPath: 'recordings/gone.wav', absPath: path.join(dir, 'gone.wav') }, // 竞态删除
              ],
            }
          : undefined,
    };
    const base = await listen({ sessionExport: gateway });
    const response = await fetch(`${base}/sessions/sess-1/export`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/zip');
    expect(response.headers.get('content-disposition')).toContain('cpm-session-sess-1.zip');
    expect(response.headers.get('x-export-skipped')).toBe('1');
    const zip = Buffer.from(await response.arrayBuffer());
    const entries = readStoredZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', 'recordings/u1.wav']);
    const manifest = JSON.parse(entries[0]!.data.toString('utf8')) as SessionExportManifest;
    expect(manifest.topic.topic_id).toBe('sess-1');
    expect(manifest.o5_snapshots).toEqual([]);
    expect(manifest._compat.source).toBe('cpm-harness');
    expect(entries[1]!.data.equals(wavBytes)).toBe(true);

    const missing = await fetch(`${base}/sessions/sess-nope/export`);
    expect(missing.status).toBe(404);
  });

  it('网关缺席 → 503（独立起 admin-server 未接 core）', async () => {
    const base = await listen({});
    const response = await fetch(`${base}/sessions/sess-1/export`);
    expect(response.status).toBe(503);
  });
});

describe('PUT /sessions/:id/pin', () => {
  it('布尔校验 400 / 未知会话 404 / 成功回显 {sessionId, pinned}', async () => {
    const base = await listen({ interaction: fakeInteractionGateway(new Set(['sess-1'])) });
    const put = (id: string, body: unknown) =>
      fetch(`${base}/sessions/${id}/pin`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const bad = await put('sess-1', { pinned: 'yes' });
    expect(bad.status).toBe(400);
    const missing = await put('sess-nope', { pinned: true });
    expect(missing.status).toBe(404);
    const okResp = await put('sess-1', { pinned: true });
    expect(okResp.status).toBe(200);
    const body = (await okResp.json()) as { code: number; data: { sessionId: string; pinned: boolean } };
    expect(body.code).toBe(0);
    expect(body.data).toEqual({ sessionId: 'sess-1', pinned: true });
  });
});
