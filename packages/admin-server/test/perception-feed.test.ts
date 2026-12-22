/**
 * 会话外感知音频通道 /ws/perception（桌宠「喊名字开始对话」，唯一契约 docs/desktop-pet.md §11）：真 admin-server（port 0）+ 测试替身：
 * - 连上即回 perception.ready：武装 → 二进制 PCM16 帧原样交给感知网关 feedAudio；
 *   全程不建交互回路（createDuplex 不被调用）、不落 wire 台账（record 不被调用）——不开 O5；
 * - 唤醒词命中（网关 subscribe，kind=wake）→ 下行 perception.wake{keyword, ts}，只发给正在喂的那一路；人脸命中不发；
 * - 同一时刻只收一路：第二条连接回 armed=false / feed_taken 并被关闭；先来的那条断开后可以重新武装；
 * - 不能武装的原因：没有网关 / 网关不支持喂音频 → unavailable；唤醒词引擎没在跑 → kws_not_running；
 * - 单通道红线：有语音会话（/ws/interaction 在线连接）时新连接回 session_active；正在喂的那一路下一块上行即被打回
 *   （这块不喂）、会话中的命中不往这里推；
 * - 武装期间唤醒词引擎不在跑了 → 周期复查打回 kws_not_running（直接起 createPerceptionFeed 缩短复查间隔）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  INTERACTION_WS_PATH,
  PERCEPTION_WS_PATH,
  perceptionFeedServerMessageSchema,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionServerMessage,
  type PerceptionEvent,
  type PerceptionFeedServerMessage,
  type PerceptionGateway,
  type PerceptionStatus,
  type WireLedgerGateway,
} from '@cpmo/protocol';
import { createAdminServer, type AdminServer } from '../src/index';
import { createPerceptionFeed, type PerceptionFeed } from '../src/perception-feed';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(10);
  }
}

/** 测试替身感知网关：记下喂进来的字节，用例手动发命中事件、切换引擎是否在跑。 */
class FakePerception implements PerceptionGateway {
  kwsRunning = true;
  readonly fed: Buffer[] = [];
  private readonly listeners = new Set<(event: PerceptionEvent) => void>();
  status(): PerceptionStatus {
    const engine = { enabled: true, modelsPresent: true, missingModels: [], running: this.kwsRunning };
    return { kws: engine, face: { ...engine, running: false }, galleryCount: 0 };
  }
  listPersons(): [] {
    return [];
  }
  async registerPerson(): Promise<never> {
    throw new Error('not used');
  }
  deletePerson(): boolean {
    return false;
  }
  feedAudio(pcm16: Uint8Array): void {
    this.fed.push(Buffer.from(pcm16));
  }
  subscribe(listener: (event: PerceptionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  emit(event: PerceptionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** 交互回路替身：只为制造「有语音会话在连」。 */
class IdleDuplex implements InteractionDuplex {
  handleClientMessage(_message: InteractionClientMessage): void {}
  onMessage(_listener: (message: InteractionServerMessage) => void): void {}
  start(): void {}
  stop(): void {}
}

/** 一条感知通道客户端：收到的下行帧（按序）+ 关闭事件。 */
interface FeedClient {
  socket: WebSocket;
  frames: PerceptionFeedServerMessage[];
  closed: boolean;
}

const servers: AdminServer[] = [];
const sockets: WebSocket[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function openFeed(port: number): Promise<FeedClient> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${PERCEPTION_WS_PATH}`);
  sockets.push(socket);
  const client: FeedClient = { socket, frames: [], closed: false };
  socket.on('message', (raw, isBinary) => {
    expect(isBinary).toBe(false);
    client.frames.push(perceptionFeedServerMessageSchema.parse(JSON.parse(String(raw))));
  });
  socket.on('close', () => {
    client.closed = true;
  });
  await waitFor('perception.ready', () => (client.frames.length > 0 ? true : undefined));
  return client;
}

/** 一块 16kHz PCM16（n 个样本，按下标填值，便于核对字节原样到达）。 */
function pcmChunk(samples: number, base = 0): Buffer {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = (base + i) % 3000;
  return Buffer.from(pcm.buffer);
}

interface Harness {
  admin: AdminServer;
  perception: FakePerception;
  duplexCount(): number;
  wireRecords(): number;
}

async function startHarness(options: { perception?: FakePerception | null } = {}): Promise<Harness> {
  const perception = options.perception === null ? undefined : (options.perception ?? new FakePerception());
  let duplexes = 0;
  let records = 0;
  const wire: WireLedgerGateway = {
    record: () => {
      records += 1;
      return undefined;
    },
    listSessions: () => [],
    findSessionByCoreId: () => undefined,
    listEvents: () => [],
    stats: (sessionId) => ({ sessionId, eventCount: 0, upCount: 0, downCount: 0, totalBytes: 0, byEventType: {}, byGeneration: [], firstAt: 0, lastAt: 0 }),
  };
  const admin = await createAdminServer(0, {
    host: '127.0.0.1',
    wire,
    ...(perception !== undefined ? { perception } : {}),
    createDuplex: () => {
      duplexes += 1;
      return new IdleDuplex();
    },
  });
  servers.push(admin);
  return { admin, perception: perception ?? new FakePerception(), duplexCount: () => duplexes, wireRecords: () => records };
}

describe('/ws/perception 会话外感知音频通道', () => {
  it('武装后二进制 PCM16 原样喂给感知网关；不建交互回路、不落 wire 台账', async () => {
    const harness = await startHarness();
    const client = await openFeed(harness.admin.port);
    expect(client.frames[0]).toEqual({ type: 'perception.ready', armed: true });
    const first = pcmChunk(2048, 1);
    const second = pcmChunk(2048, 7);
    client.socket.send(first);
    client.socket.send(second);
    // 文本帧不认（以后的控制帧位）
    client.socket.send(JSON.stringify({ type: 'audio.chunk', pcm16: 'AAAA' }));
    await waitFor('两块上行到达', () => (harness.perception.fed.length >= 2 ? true : undefined));
    await sleep(30);
    expect(harness.perception.fed).toHaveLength(2);
    expect(harness.perception.fed[0]?.equals(first)).toBe(true);
    expect(harness.perception.fed[1]?.equals(second)).toBe(true);
    expect(harness.duplexCount()).toBe(0);
    expect(harness.wireRecords()).toBe(0);
  });

  it('唤醒词命中推给正在喂的那一路；人脸命中不推；断开后退订', async () => {
    const harness = await startHarness();
    const client = await openFeed(harness.admin.port);
    expect(harness.perception.listenerCount).toBe(1);
    harness.perception.emit({ kind: 'face', personId: 'p1', personName: '张三', confidence: 0.9, ts: 1 });
    harness.perception.emit({ kind: 'wake', keyword: '小助手', confidence: 1, ts: 1_700_000_000_000 });
    await waitFor('perception.wake', () => (client.frames.length >= 2 ? true : undefined));
    await sleep(30);
    expect(client.frames.slice(1)).toEqual([{ type: 'perception.wake', keyword: '小助手', ts: 1_700_000_000_000 }]);
    client.socket.close();
    await waitFor('断开后退订', () => (harness.perception.listenerCount === 0 ? true : undefined));
  });

  it('同一时刻只收一路：第二条回 feed_taken 并被关闭；先来的断开后可重新武装', async () => {
    const harness = await startHarness();
    const first = await openFeed(harness.admin.port);
    expect(first.frames[0]).toEqual({ type: 'perception.ready', armed: true });
    const second = await openFeed(harness.admin.port);
    expect(second.frames[0]).toEqual({ type: 'perception.ready', armed: false, reason: 'feed_taken' });
    await waitFor('第二条被关闭', () => (second.closed ? true : undefined));
    // 先来的那条不受影响
    expect(first.closed).toBe(false);
    first.socket.close();
    await waitFor('先来的断开', () => (first.closed ? true : undefined));
    await sleep(20);
    const third = await openFeed(harness.admin.port);
    expect(third.frames[0]).toEqual({ type: 'perception.ready', armed: true });
  });

  it('没有感知网关 → unavailable；网关不支持喂音频 → unavailable；唤醒词引擎没在跑 → kws_not_running', async () => {
    const bare = await startHarness({ perception: null });
    const noGateway = await openFeed(bare.admin.port);
    expect(noGateway.frames[0]).toEqual({ type: 'perception.ready', armed: false, reason: 'unavailable' });
    await waitFor('关闭', () => (noGateway.closed ? true : undefined));

    // 老网关：只有 status / persons，没有 feedAudio / subscribe
    const legacy = new FakePerception();
    const legacyGateway: PerceptionGateway = {
      status: () => legacy.status(),
      listPersons: () => [],
      registerPerson: async () => {
        throw new Error('not used');
      },
      deletePerson: () => false,
    };
    const legacyAdmin = await createAdminServer(0, { host: '127.0.0.1', perception: legacyGateway });
    servers.push(legacyAdmin);
    const legacyClient = await openFeed(legacyAdmin.port);
    expect(legacyClient.frames[0]).toEqual({ type: 'perception.ready', armed: false, reason: 'unavailable' });

    const stopped = new FakePerception();
    stopped.kwsRunning = false;
    const harness = await startHarness({ perception: stopped });
    const client = await openFeed(harness.admin.port);
    expect(client.frames[0]).toEqual({ type: 'perception.ready', armed: false, reason: 'kws_not_running' });
    await waitFor('关闭', () => (client.closed ? true : undefined));
    expect(stopped.listenerCount).toBe(0);
  });

  it('有语音会话时：新连接回 session_active；正在喂的那一路下一块即被打回且不喂；会话中的命中不推', async () => {
    const harness = await startHarness();
    const feeder = await openFeed(harness.admin.port);
    expect(feeder.frames[0]).toEqual({ type: 'perception.ready', armed: true });

    // 主面板开始会话：一条 /ws/interaction 在线连接
    const interaction = new WebSocket(`ws://127.0.0.1:${harness.admin.port}${INTERACTION_WS_PATH}`);
    sockets.push(interaction);
    await waitFor('交互回路建好', () => (harness.duplexCount() === 1 ? true : undefined));

    // 会话中的命中（来自会话自己的上行）不往感知通道推
    harness.perception.emit({ kind: 'wake', keyword: '小助手', confidence: 1, ts: 2 });
    await sleep(30);
    expect(feeder.frames).toHaveLength(1);

    feeder.socket.send(pcmChunk(2048));
    await waitFor('被打回', () => (feeder.frames.length >= 2 ? true : undefined));
    expect(feeder.frames[1]).toEqual({ type: 'perception.ready', armed: false, reason: 'session_active' });
    await waitFor('被关闭', () => (feeder.closed ? true : undefined));
    expect(harness.perception.fed).toHaveLength(0);
    expect(harness.perception.listenerCount).toBe(0);

    const late = await openFeed(harness.admin.port);
    expect(late.frames[0]).toEqual({ type: 'perception.ready', armed: false, reason: 'session_active' });

    // 会话结束（交互连接断开）后可以重新武装
    interaction.close();
    await sleep(50);
    const again = await openFeed(harness.admin.port);
    expect(again.frames[0]).toEqual({ type: 'perception.ready', armed: true });
  });

  it('GET /perception/status 带 wakeFeed.armed：引擎在跑 ≠ 有人在听——只有一路在喂时才是 true', async () => {
    const harness = await startHarness();
    const readStatus = async (): Promise<PerceptionStatus> => {
      const response = await fetch(`http://127.0.0.1:${harness.admin.port}/api/v1/perception/status`);
      const body = (await response.json()) as { data: PerceptionStatus };
      return body.data;
    };
    const idle = await readStatus();
    expect(idle.kws.running).toBe(true);
    expect(idle.wakeFeed).toEqual({ armed: false });

    const client = await openFeed(harness.admin.port);
    expect(client.frames[0]).toEqual({ type: 'perception.ready', armed: true });
    expect((await readStatus()).wakeFeed).toEqual({ armed: true });

    // 被拒的第二路不算在听的那一路
    const second = await openFeed(harness.admin.port);
    expect(second.frames[0]).toMatchObject({ armed: false, reason: 'feed_taken' });
    expect((await readStatus()).wakeFeed).toEqual({ armed: true });

    client.socket.close();
    await waitFor('断开', () => (client.closed ? true : undefined));
    await sleep(30);
    expect((await readStatus()).wakeFeed).toEqual({ armed: false });
  });
});

describe('createPerceptionFeed 引擎复查', () => {
  it('武装期间唤醒词引擎不在跑了 → 打回 kws_not_running 并关闭、退订', async () => {
    const perception = new FakePerception();
    const feed: PerceptionFeed = createPerceptionFeed({ perception, voiceSessionActive: () => false, statusPollMs: 20 });
    const server = http.createServer();
    server.on('upgrade', (request, socket, head) => feed.handleUpgrade(request, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          feed.close();
          server.close(() => resolve());
        }),
    );
    const client = await openFeed((server.address() as AddressInfo).port);
    expect(client.frames[0]).toEqual({ type: 'perception.ready', armed: true });
    expect(feed.armedCount()).toBe(1);
    perception.kwsRunning = false;
    await waitFor('复查打回', () => (client.frames.length >= 2 ? true : undefined));
    expect(client.frames[1]).toEqual({ type: 'perception.ready', armed: false, reason: 'kws_not_running' });
    await waitFor('关闭', () => (client.closed ? true : undefined));
    expect(feed.armedCount()).toBe(0);
    expect(perception.listenerCount).toBe(0);
  });
});
