/**
 * 混合形态（CPMO_MODE=hybrid，B4 第二段）端到端：startServer 拉起 @cpmo/core 全管理面 +
 * /ws/interaction 交互面经注入的 kernel duplex 工厂（mock cpmrt serve = kernel-serve-stub-server 夹具，
 * 独立端口 / port 0，不碰真 cpmrt——那条链路归 e2e-kernel-serve.test.ts）。
 *
 * 断言四组：
 * - REST 管理面在位：/config/registry、/tasks、/wire/sessions 全 200 + code 0（对照：kernel-serve
 *   纯内核形态同路由 503——两种形态的差别只在 core 是否装载，不在路由表）；
 * - 交互面走注入工厂：浏览器 session.start → kernel 桩握手（initialize → session/new →
 *   _mint/duplex/start）→ session.state ready 且 sessionId = kernel 桩会话号（ks-N）；
 *   下行 session/update（provider 口播）→ transcript.delta 原样到浏览器；
 * - core 的 o5 回路未创建（结构性裁剪）：o5-adapter 端点
 *   配成不可达地址（ws://127.0.0.1:1/），若 core 回路被创建会立即握手失败回 error 帧——
 *   全程没有任何 error 帧即证明 session bridge 恒取注入工厂；
 * - 两侧协作：GET /interaction/live 反映 kernel 会话（会话归属来自 kernel 下行帧）、
 *   /wire/sessions 出现 interaction-* 台账会话（kernel 会话帧照常落 core 的 wire 台账）。
 *
 * 另两组契约：
 * - startServer({ createDuplex }) 透传：mock 工厂逐连接各建一个回路，帧走注入回路（每连接独立实例）；
 * - runHybridMode 缺 CPM_KERNEL_SERVE_WS 时退码 2（不起服务、不装信号处理，如实拒绝）。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  INTERACTION_WS_PATH,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionServerMessage,
} from '@cpmo/protocol';
import { startHybridServer, startKernelServeServer, runHybridMode, type HybridServer, type KernelServeServer } from '../src/kernel-serve';
import { startServer, type StartedServer } from '../src/index';
import { ENV_KERNEL_SERVE_WS } from '../src/constants';
import { startKernelServeStub, type KernelServeStub } from './fixtures/kernel-serve-stub-server';

const E2E_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-hybrid-'));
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(20);
  }
}

interface JsonBody {
  code?: number;
  msg?: string;
  data?: unknown;
}

function getJson(port: number, pathname: string): Promise<{ status: number; body: JsonBody }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: text === '' ? {} : (JSON.parse(text) as JsonBody) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** 浏览器侧（真实 ws 客户端）：下行帧留痕 + 便捷上行。 */
class Browser {
  readonly frames: InteractionServerMessage[] = [];
  readonly ws: WebSocket;
  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${INTERACTION_WS_PATH}`);
    this.ws.on('message', (data) => this.frames.push(JSON.parse(String(data)) as InteractionServerMessage));
  }
  send(message: InteractionClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }
  ofType<T extends InteractionServerMessage['type']>(type: T): Array<Extract<InteractionServerMessage, { type: T }>> {
    return this.frames.filter((frame): frame is Extract<InteractionServerMessage, { type: T }> => frame.type === type);
  }
  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => this.ws.once('close', () => resolve()).terminate());
  }
}

/** 透传契约用的最小回路：session.start 即回一个 ready 态，帧里带自己的实例序号。 */
class FakeDuplex implements InteractionDuplex {
  private listener: ((message: InteractionServerMessage) => void) | undefined;
  readonly received: InteractionClientMessage[] = [];
  constructor(private readonly ordinal: number) {}
  onMessage(listener: (message: InteractionServerMessage) => void): void {
    this.listener = listener;
  }
  start(): void {}
  stop(): void {}
  handleClientMessage(message: InteractionClientMessage): void {
    this.received.push(message);
    if (message.type !== 'session.start') return;
    this.listener?.({
      type: 'session.state',
      active: true,
      muted: message.options.muteOnConnect,
      backendPhase: 'ready',
      sessionId: `fake-${this.ordinal}`,
    });
  }
}

/** 起一套隔离的 core 栈（临时库 / 临时工作区 / 配置文件；感知链关、brain 不预热）。 */
function coreAppOptions(caseName: string): { dbPath: string; workspacesRoot: string; configFile: string } {
  const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, `${caseName}-`));
  const configFile = path.join(caseDir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      // core 的 o5 端点配成不可达地址：混合形态下 core 回路不该被创建（§3 结构裁剪）——
      // 若被创建，握手会立刻失败并给浏览器回 error 帧，下面的「全程无 error 帧」断言即红
      'o5-adapter': { backendWsUrl: 'ws://127.0.0.1:1/core-loop-must-not-start' },
      brain: { endpoint: 'http://127.0.0.1:9/v1', model: 'stub-model', warmupEnabled: false },
      perception: { enabled: false },
    }),
  );
  return { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile };
}

describe('混合形态：core 全管理面 + /ws/interaction 交互面经 cpmrt（mock serve 桩）', () => {
  let kernel: KernelServeStub;
  let hybrid: HybridServer;
  let kernelOnly: KernelServeServer;
  let port = 0;
  let browser: Browser | undefined;

  beforeAll(async () => {
    kernel = await startKernelServeStub();
    const kernelUrl = `ws://127.0.0.1:${kernel.port}`;
    hybrid = await startHybridServer({ kernelUrl, port: 0, host: '127.0.0.1', appOptions: coreAppOptions('stack') });
    // 对照：纯内核形态（不起 core；REST 网关缺席项 503）
    kernelOnly = await startKernelServeServer({ kernelUrl, port: 0 });
    port = hybrid.admin.port;
  }, 120_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await hybrid?.close().catch(() => undefined);
    await kernelOnly?.close().catch(() => undefined);
    await kernel?.close().catch(() => undefined);
  });

  it('REST 管理面在位：配置中心 / 任务 / 台账全 200（kernel-serve 形态同路由 503）', { timeout: 20_000 }, async () => {
    for (const [pathname, checker] of [
      ['/api/v1/config/registry', (body: JsonBody) => Array.isArray(body.data)],
      ['/api/v1/tasks', (body: JsonBody) => Array.isArray(body.data)],
      ['/api/v1/wire/sessions', (body: JsonBody) => Array.isArray(body.data)],
    ] as const) {
      const res = await getJson(port, pathname);
      expect(res.status, pathname).toBe(200);
      expect(res.body.code, pathname).toBe(0);
      expect(checker(res.body), pathname).toBe(true);
    }
    // 对照：kernel-serve（无 core）同一批路由 503——混合形态补上的正是这块管理面
    const contrast = await getJson(kernelOnly.port, '/api/v1/config/registry');
    expect(contrast.status).toBe(503);
    const contrastTasks = await getJson(kernelOnly.port, '/api/v1/tasks');
    expect(contrastTasks.status).toBe(503);
  });

  it('/ws/interaction 走注入的 kernel 工厂：握手 → ready(kernel 会话号) → 口播转写 → 收尾；core 的 o5 回路未创建', { timeout: 30_000 }, async () => {
    browser = new Browser(port);
    await browser.open();
    browser.send({ type: 'session.start', options: { muteOnConnect: false } });
    // 握手：preparing → ready；sessionId 是 kernel 桩的会话号（ks-N），不是 core 回路的形态
    const ready = await waitFor('session.state ready', () => browser?.ofType('session.state').find((frame) => frame.active && frame.backendPhase === 'ready'));
    expect(ready.sessionId).toMatch(/^ks-\d+$/);
    expect(kernel.handled).toEqual(['initialize', 'session/new', '_mint/duplex/start']);
    // 下行：kernel 桩口播 → session/update(provider) → transcript.delta 到浏览器
    kernel.pushTranscript('混合形态冒烟', 1);
    const transcript = await waitFor('transcript.delta（kernel 口播）', () => browser?.ofType('transcript.delta').find((frame) => frame.text === '混合形态冒烟'));
    expect(transcript.role).toBe('assistant');
    // core 的 o5 回路未创建：端点被配成不可达地址，若 core 回路启动会立刻回 error 帧
    const errored = browser.frames.filter((frame) => 'error' in frame && frame.error !== undefined);
    expect(errored, '混合形态下不应出现任何 core 回路 / kernel 回路的 error 帧').toEqual([]);
    // 会话归属读端：GET /interaction/live 反映 kernel 会话（数据源是 kernel 下行帧）
    const live = await getJson(port, '/api/v1/interaction/live');
    expect(live.status).toBe(200);
    expect(live.body.data).toMatchObject({ active: true, sessionId: ready.sessionId });
    expect(String((live.body.data as { wireSessionId?: string }).wireSessionId)).toMatch(/^interaction-/);
    // wire 台账：kernel 会话的上下行帧照常落 core 的台账（两侧协作的观察面）
    const wires = await getJson(port, '/api/v1/wire/sessions');
    const sessions = (wires.body.data as Array<{ sessionId: string }>).map((entry) => entry.sessionId);
    expect(sessions.some((sessionId) => sessionId.startsWith('interaction-'))).toBe(true);
    // 收尾：session.end → kernel _mint/duplex/end → active:false
    browser.send({ type: 'session.end', keepBackground: false });
    await waitFor('会话结束', () => browser?.ofType('session.state').find((frame) => frame.active === false));
    expect(kernel.handled).toContain('_mint/duplex/end');
    await browser.close();
  });

  it('startServer({ createDuplex }) 透传契约：mock 工厂逐连接各建一个回路，帧走注入回路', { timeout: 120_000 }, async () => {
    const created: FakeDuplex[] = [];
    let stack: StartedServer | undefined;
    try {
      stack = await startServer({
        port: 0,
        host: '127.0.0.1',
        guard: false,
        appOptions: coreAppOptions('passthrough'),
        createDuplex: () => {
          const duplex = new FakeDuplex(created.length + 1);
          created.push(duplex);
          return duplex;
        },
      });
      // 两个浏览器连接 → 两个独立回路实例，各自拿到自己实例的会话号
      const first = new Browser(stack.admin.port);
      const second = new Browser(stack.admin.port);
      await Promise.all([first.open(), second.open()]);
      first.send({ type: 'session.start', options: { muteOnConnect: false } });
      second.send({ type: 'session.start', options: { muteOnConnect: false } });
      const firstReady = await waitFor('连接 1 的注入回路帧', () => first.ofType('session.state').find((frame) => frame.active && frame.sessionId === 'fake-1'));
      const secondReady = await waitFor('连接 2 的注入回路帧', () => second.ofType('session.state').find((frame) => frame.active && frame.sessionId === 'fake-2'));
      expect(firstReady.backendPhase).toBe('ready');
      expect(secondReady.backendPhase).toBe('ready');
      expect(created).toHaveLength(2);
      expect(created[0]?.received.map((message) => message.type)).toContain('session.start');
      await Promise.all([first.close(), second.close()]);
    } finally {
      await stack?.close();
    }
  });

  it('runHybridMode 缺 CPM_KERNEL_SERVE_WS：如实退码 2（不伪造后端）', async () => {
    const saved = process.env[ENV_KERNEL_SERVE_WS];
    delete process.env[ENV_KERNEL_SERVE_WS];
    try {
      await expect(runHybridMode()).resolves.toBe(2);
    } finally {
      if (saved !== undefined) process.env[ENV_KERNEL_SERVE_WS] = saved;
    }
  });
});
