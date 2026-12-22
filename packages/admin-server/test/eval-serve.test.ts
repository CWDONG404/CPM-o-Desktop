/**
 * 评测前门（本机监听）端到端：整栈经 startServer() 拉起（含 core 全部插件），配置文件层开 evalServe + token，内部语音模型 = 桩 O5。
 * 平台侧用真实 ws 客户端按评测平台 Go 适配器的顺序讲 O5 v3 / GPT-Live：
 * - GET /eval/<profile>/status 探活（Bearer；未知档位 404、无 token 401）；
 * - WS /eval/<profile>/v1/realtime?mode=audio：queue_done → init → created → 逐 unit 即时 committed → close → closed（服务端 2 s 后关）；
 *   期间第二条连接回 error{worker_busy} 并 1013 关；
 * - WS /eval/<profile>/v1/live/sessions：start → started → 连续 100 ms output_audio.delta → close → closed；
 * - 鉴权失败 401、未知档位 404、evalServe 关闭时不监听。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import WebSocket from 'ws';
import { startServer, type StartedServer } from '../src/index';
import { startO5Stub, type O5StubServer } from './fixtures/o5-stub-server';

const E2E_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-eval-serve-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE', 'BRAIN_API_KEY', 'O5_BACKEND_TOKEN'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(E2E_ROOT, 'data');
process.env.CPM_DB_FILE = path.join(E2E_ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });
delete process.env.BRAIN_API_KEY;
delete process.env.O5_BACKEND_TOKEN;

afterAll(() => {
  fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const TOKEN = 'eval-serve-test-token';
type Frame = Record<string, unknown>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(20);
  }
}

/** 假平台客户端（真实 ws 客户端）：下行帧留痕，记录 HTTP 拒绝码与关闭码。 */
class PlatformClient {
  readonly frames: Frame[] = [];
  readonly ws: WebSocket;
  opened = false;
  closeCode: number | undefined;
  rejectedStatus: number | undefined;
  error: Error | undefined;
  /** token=null：不带 Authorization 头。 */
  constructor(url: string, token: string | null) {
    this.ws = new WebSocket(url, token !== null ? { headers: { Authorization: `Bearer ${token}` } } : {});
    this.ws.on('open', () => {
      this.opened = true;
    });
    this.ws.on('message', (data) => this.frames.push(JSON.parse(String(data)) as Frame));
    this.ws.on('unexpected-response', (_req, res) => {
      this.rejectedStatus = res.statusCode;
      res.resume();
    });
    this.ws.on('error', (error) => {
      this.error = error;
    });
    this.ws.on('close', (code) => {
      this.closeCode = code;
    });
  }
  send(frame: Frame): void {
    this.ws.send(JSON.stringify(frame));
  }
  ofType(type: string): Frame[] {
    return this.frames.filter((frame) => frame.type === type);
  }
  /** 等某型帧；期间来了 error 帧直接抛（别把协议错误等成超时）。 */
  async expectFrame(type: string, timeoutMs = 15_000): Promise<Frame> {
    return waitFor(type, () => {
      const error = this.ofType('error')[0];
      if (error !== undefined) throw new Error(`等 ${type} 时收到 error 帧：${JSON.stringify(error)}`);
      return this.ofType(type)[0];
    }, timeoutMs);
  }
  types(): string[] {
    return this.frames.map((frame) => String(frame.type));
  }
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => this.ws.once('close', () => resolve()).terminate());
  }
}

function getJson(port: number, pathname: string, token?: string): Promise<{ status: number; body: Frame }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'GET', headers: token !== undefined ? { Authorization: `Bearer ${token}` } : {} },
      (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: text === '' ? {} : (JSON.parse(text) as Frame) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function unitF32(): string {
  return Buffer.from(new Float32Array(16_000).buffer).toString('base64');
}

async function startStack(options: { o5Url: string; evalServe?: Record<string, unknown> }): Promise<StartedServer> {
  const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, 'case-'));
  const configFile = path.join(caseDir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      'o5-adapter': { backendWsUrl: options.o5Url, ttsPromptAudioPath: '/stub/ref.wav' },
      brain: { endpoint: 'http://127.0.0.1:9/v1', model: 'stub-model', warmupEnabled: false },
      perception: { enabled: false },
      ...(options.evalServe !== undefined ? { evalServe: options.evalServe } : {}),
    }),
  );
  return startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions: { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile } });
}

describe('评测前门 /eval/<profile>/…（evalServe 开启）', () => {
  let o5: O5StubServer;
  let server: StartedServer;
  let port: number;
  const clients: PlatformClient[] = [];
  const connect = (pathname: string, token: string | null = TOKEN): PlatformClient => {
    const client = new PlatformClient(`ws://127.0.0.1:${port}${pathname}`, token);
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    o5 = await startO5Stub({ spokenScript: { texts: ['你好', '我在'], onUnit: 2 } });
    server = await startStack({ o5Url: o5.url, evalServe: { enabled: true, token: TOKEN } });
    port = server.admin.port;
  }, 60_000);
  afterAll(async () => {
    for (const client of clients) await client.close();
    await server?.close();
    await o5?.close();
  }, 30_000);

  it('GET /eval/<profile>/status：Bearer 探活（MiniCPM-o 5.5 网关 /status 同形 + harness 自述）；无 / 错 token 401；未知或非法档位 404', async () => {
    expect((await getJson(port, '/eval/full/status')).status).toBe(401);
    expect((await getJson(port, '/eval/full/status', 'wrong')).status).toBe(401);
    const ok = await getJson(port, '/eval/full/status', TOKEN);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ busy_workers: 0, idle_workers: 1, total_workers: 1, max_workers: 1, queue_length: 0, harness: { name: 'cpm-harness', profile: 'full', mode: 'full' } });
    const duplexOnly = await getJson(port, '/eval/duplex-only/status', TOKEN);
    expect(duplexOnly.body).toMatchObject({ harness: { profile: 'duplex-only', mode: 'duplex-only' } });
    expect((await getJson(port, '/eval/no-such-profile/status', TOKEN)).status).toBe(404);
    expect((await getJson(port, '/eval/Bad%20Name/status', TOKEN)).status).toBe(404);
    // 平台 O5 探活打的是 <httpBase>/status：根路径同形（profile 经 ?profile= 指定，缺省 full）
    const root = await getJson(port, '/status?profile=full', TOKEN);
    expect(root.status).toBe(200);
    expect(root.body).toMatchObject({ busy_workers: 0, harness: { profile: 'full' } });
  });

  it('MiniCPM-o 5.5 v3 口：queue_done → init → created → unit 即时 committed → 第二连接 worker_busy(1013) → close → closed → 服务端 2 s 后关', async () => {
    const client = connect('/eval/full/v1/realtime?mode=audio');
    await client.expectFrame('session.queue_done');
    client.send({ type: 'session.init', payload: { protocol_version: '3', mode: 'full_duplex', fc_duplex: true, generate_audio: true, system: { segments: [{ kind: 'text', text: '只用一句话回答。' }], tools: [] } } });
    const created = await client.expectFrame('session.created', 20_000);
    expect(typeof created.session_id).toBe('string');
    expect(created).toMatchObject({ mode: 'full_duplex', harness: { profile: 'full' } });
    expect((await getJson(port, '/eval/full/status', TOKEN)).body).toMatchObject({ busy_workers: 1, idle_workers: 0 });
    // 并发第二条：error{worker_busy} + 1013
    const second = connect('/eval/full/v1/realtime');
    await waitFor('第二连接被拒', () => (second.closeCode !== undefined ? true : undefined));
    expect(second.ofType('error')[0]).toEqual({ type: 'error', error: { code: 'worker_busy', type: 'server_error', message: expect.any(String) } });
    expect(second.closeCode).toBe(1013);
    // 锁步喂 unit（Go 客户端口径：等 committed 再发下一个）：committed 收到即回；内部模型按剧本从第 2 拍起口播两句，再一拍 turn_eos
    const turnEos = (): Frame | undefined => client.ofType('response.spoken.end').find((frame) => frame.reason === 'turn_eos');
    let units = 0;
    while (turnEos() === undefined) {
      if (units >= 30) throw new Error(`喂了 ${units} 个 unit 仍没等到 turn_eos；已收 ${[...new Set(client.types())].join(',')}`);
      const inputId = `unit_${String(units + 1).padStart(3, '0')}`;
      client.send({ type: 'input.append', input: { audio: unitF32(), input_id: inputId } });
      const committed = await waitFor(`committed ${inputId}`, () => client.ofType('response.unit.committed')[units], 5_000);
      expect(committed).toMatchObject({ input_id: inputId, unit_index: units });
      units += 1;
      await sleep(150);
    }
    expect(units).toBeGreaterThanOrEqual(4);
    expect(client.ofType('response.spoken.delta').some((frame) => typeof frame.audio === 'string' && frame.sample_rate === 24_000)).toBe(true);
    expect(client.ofType('response.spoken.end').find((frame) => frame.reason === 'turn_eos')).toMatchObject({ full_text: expect.stringContaining('你好') });
    expect(o5.unitCount()).toBeGreaterThanOrEqual(2);
    client.send({ type: 'session.close', reason: 'user_stop' });
    const closed = await waitFor('session.closed', () => client.ofType('session.closed')[0]);
    expect(closed).toMatchObject({ reason: 'client_close', session_id: created.session_id });
    const closedAt = Date.now();
    await waitFor('服务端关连接', () => (client.closeCode !== undefined ? true : undefined), 5_000);
    expect(client.closeCode).toBe(1000);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(1_500);
    await waitFor('槽位释放', () => (o5.openConnectionCount() === 0 ? true : undefined));
    expect((await getJson(port, '/eval/full/status', TOKEN)).body).toMatchObject({ busy_workers: 0 });
  }, 60_000);

  it('GPT-Live 口：start → started → 连续 100 ms output_audio.delta（全零静音帧）→ 字幕 → close → closed{close_requested,usage}', async () => {
    const client = connect('/eval/duplex-only/v1/live/sessions');
    await waitFor('open', () => (client.opened ? true : undefined));
    client.send({ type: 'session.start', event_id: 'evt_start', session: { model: 'gpt-live-1', instructions: '只用一句话回答。', audio: { format: { type: 'audio/pcm', rate: 24_000 }, output: { voice: 'marin' } }, delegation: { type: 'client' } } });
    const started = await client.expectFrame('session.started', 20_000);
    expect(started).toMatchObject({ client_event_id: 'evt_start', session: { status: 'active', audio: { format: { rate: 24_000 } }, harness: { profile: 'duplex-only', mode: 'duplex-only' } } });
    const chunk = Buffer.alloc(4_800).toString('base64'); // 100 ms @24k pcm16
    for (let i = 0; i < 30; i += 1) {
      client.send({ type: 'session.input_audio.append', audio: chunk });
      await sleep(20);
    }
    await waitFor('≥5 帧下行音频', () => (client.ofType('session.output_audio.delta').length >= 5 ? true : undefined));
    expect(client.ofType('session.output_audio.delta').every((frame) => Buffer.from(String(frame.delta), 'base64').length === 4_800)).toBe(true);
    const piece = await waitFor('口播字幕', () => client.ofType('session.output_transcript.delta')[0], 20_000);
    expect(piece).toMatchObject({ delta: expect.any(String), start_ms: expect.any(Number), end_ms: expect.any(Number) });
    client.send({ type: 'session.close', event_id: 'evt_close' });
    const closed = await waitFor('session.closed', () => client.ofType('session.closed')[0]);
    expect(closed).toMatchObject({ client_event_id: 'evt_close', reason: 'close_requested', usage: { seconds: expect.any(Number) } });
    client.ws.close(1000, 'bye');
    await waitFor('关闭', () => (client.closeCode !== undefined ? true : undefined));
    await waitFor('槽位释放', () => (o5.openConnectionCount() === 0 ? true : undefined));
  }, 60_000);

  it('鉴权 / 路由：无 Bearer 401、错 token 401、未知档位 404、非评测路径不接管', { timeout: 20_000 }, async () => {
    const noAuth = connect('/eval/full/v1/realtime', null);
    await waitFor('401', () => noAuth.rejectedStatus);
    expect(noAuth.rejectedStatus).toBe(401);
    const badToken = connect('/eval/full/v1/live/sessions', 'nope');
    await waitFor('401', () => badToken.rejectedStatus);
    expect(badToken.rejectedStatus).toBe(401);
    const unknown = connect('/eval/no-such-profile/v1/realtime');
    await waitFor('404', () => unknown.rejectedStatus);
    expect(unknown.rejectedStatus).toBe(404);
    const other = connect('/eval/full/v2/nothing');
    await waitFor('拒绝', () => (other.error !== undefined || other.closeCode !== undefined ? true : undefined));
    expect(other.opened).toBe(false);
  });
});

describe('评测前门（evalServe 关闭 = 默认）', () => {
  it('不监听：status 404，升级请求不接管', async () => {
    const o5 = await startO5Stub();
    const server = await startStack({ o5Url: o5.url });
    try {
      expect((await getJson(server.admin.port, '/eval/full/status', TOKEN)).status).toBe(404);
      const client = new PlatformClient(`ws://127.0.0.1:${server.admin.port}/eval/full/v1/realtime`, TOKEN);
      await waitFor('拒绝', () => (client.error !== undefined || client.closeCode !== undefined ? true : undefined));
      expect(client.opened).toBe(false);
      await client.close();
    } finally {
      await server.close();
      await o5.close();
    }
  }, 60_000);
});
