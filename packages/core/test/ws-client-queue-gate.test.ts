/**
 * ws-client 网关队列门控单测。
 *
 * 依据 MiniCPM-o-Demo@cjp/o5-fc-dev gateway.py：连接后网关先发
 * session.queued / session.queue_update 排队进度，worker 分配成功
 * 无条件发 session.queue_done——queue_done 前 init 必须缓存不发。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerWs } from 'ws';
import type { O5ClientEvent } from '@cpmo/protocol';
import { O5WsClient } from '../src/plugins/o5-adapter/ws-client';
import { RealtimePlainCodec, SemanticV3Codec, type WireLifecycleEvent } from '../src/plugins/o5-adapter/wire-dialect';

const INIT: O5ClientEvent = {
  type: 'session.init',
  protocol_version: '3',
  mode: 'full_duplex',
  fc_duplex: true,
  generate_audio: false,
  system: { segments: [], tools: [] },
};

interface Harness {
  url: string;
  received: Array<Record<string, unknown>>;
  socket: () => ServerWs;
  close: () => void;
}

/** 起一个本地 WS 服务，收集客户端上行帧。 */
async function startServer(): Promise<Harness> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const received: Array<Record<string, unknown>> = [];
  let current: ServerWs | undefined;
  wss.on('connection', (ws) => {
    current = ws;
    ws.on('message', (data) => received.push(JSON.parse(String(data))));
  });
  const { port } = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}`,
    received,
    socket: () => {
      if (!current) throw new Error('no connection yet');
      return current;
    },
    close: () => wss.close(),
  };
}

function waitConnection(harness: Harness): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      try {
        harness.socket();
        clearInterval(timer);
        resolve();
      } catch {
        /* 等连接 */
      }
    }, 5);
  });
}

/** 一个音频 unit 的上行事件（input_id = unit_NNN）。 */
function unitEvent(index: number): Extract<O5ClientEvent, { type: 'input.append' }> {
  const inputId = `unit_${String(index).padStart(3, '0')}`;
  return { type: 'input.append', input_id: inputId, input: { audio: '', input_id: inputId } };
}

async function settle(ms = 50): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('O5WsClient 队列门控（semantic-v3）', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it('queue_done 前 init 缓存不发，queue_done 后按序冲刷', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec() });
    cleanups.push(() => client.close());
    client.send(INIT); // 连接前排队
    await client.connect();
    await waitConnection(harness);
    expect(client.isQueueGated).toBe(true);
    // 排队进度帧：门保持关闭
    harness.socket().send(JSON.stringify({ type: 'session.queued', position: 1, ticket_id: 't1' }));
    harness.socket().send(JSON.stringify({ type: 'session.queue_update', position: 0 }));
    await settle();
    expect(harness.received).toHaveLength(0); // init 仍在缓存
    // queue_done：开门冲刷
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    expect(client.isQueueGated).toBe(false);
    expect(harness.received.map((frame) => frame.type)).toEqual(['session.init']);
  });

  it('超时未见 queue_done：session.closed(queue_gate_timeout) 上抛并断开，init 不发', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, {
      codec: new SemanticV3Codec(),
      queueDoneTimeoutMs: 60,
    });
    cleanups.push(() => client.close());
    const lifecycles: WireLifecycleEvent[] = [];
    client.onLifecycle((event) => lifecycles.push(event));
    client.send(INIT);
    await client.connect();
    await settle(150);
    expect(harness.received).toHaveLength(0);
    expect(client.isConnected).toBe(false);
    const closed = lifecycles.find((event) => event.type === 'session.closed');
    expect(closed).toMatchObject({ type: 'session.closed', reason: 'queue_gate_timeout' });
    // 一条排队帧都没收到：说明指向「端点可能不是网关」
    expect((closed as { message?: string }).message).toContain('session.queue_done');
    expect((closed as { message?: string }).message).toContain('端点可能不是网关');
  });

  it('排队进度续期：进度一直在来就一直等（总时长远超超时），queue_done 才放行 init', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec(), queueDoneTimeoutMs: 300 });
    cleanups.push(() => client.close());
    const lifecycles: WireLifecycleEvent[] = [];
    client.onLifecycle((event) => lifecycles.push(event));
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    // 网关形状（gateway.py）：queued 带编号，之后 queue_update 不带编号；间隔远小于超时，总时长 ≈ 2.5 倍超时
    harness.socket().send(JSON.stringify({ type: 'session.queued', position: 3, estimated_wait_s: 40, ticket_id: 'q_1', queue_length: 3 }));
    for (const position of [3, 3, 2, 2, 2, 1, 1]) {
      await settle(100);
      harness.socket().send(JSON.stringify({ type: 'session.queue_update', position, estimated_wait_s: position * 10, queue_length: position }));
    }
    await settle(100);
    expect(client.isConnected).toBe(true);
    expect(client.isQueueGated).toBe(true);
    expect(harness.received).toHaveLength(0); // 还在排队：init 照旧缓存
    expect(lifecycles.some((event) => event.type === 'session.closed')).toBe(false);
    expect(lifecycles.filter((event) => event.type === 'session.queue')).toHaveLength(8);
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    expect(client.isQueueGated).toBe(false);
    expect(harness.received.map((frame) => frame.type)).toEqual(['session.init']);
  });

  it('排队进度停了：从最后一条进度起算静默超时，报 queue_gate_timeout（说明带最后位置），init 不发', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec(), queueDoneTimeoutMs: 300 });
    cleanups.push(() => client.close());
    const lifecycles: WireLifecycleEvent[] = [];
    client.onLifecycle((event) => lifecycles.push(event));
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    await settle(150);
    harness.socket().send(JSON.stringify({ type: 'session.queued', position: 2, ticket_id: 'q_1', queue_length: 2 }));
    await settle(200);
    // 从连上算已过了超时，但从上一条进度算还没到：续期生效，连接还在
    expect(client.isConnected).toBe(true);
    harness.socket().send(JSON.stringify({ type: 'session.queue_update', position: 1, queue_length: 1 }));
    await settle(500);
    expect(client.isConnected).toBe(false);
    expect(harness.received).toHaveLength(0);
    const closed = lifecycles.filter((event) => event.type === 'session.closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ type: 'session.closed', reason: 'queue_gate_timeout' });
    const message = (closed[0] as { message?: string }).message ?? '';
    expect(message).toContain('排队进度已 300ms 没有更新');
    expect(message).toContain('最后一次报第 1 位');
    expect(message).not.toContain('端点可能不是网关');
  });

  it('门已开后迟到的排队帧不再起计时：会话中途不会误报 queue_gate_timeout', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec(), queueDoneTimeoutMs: 100 });
    cleanups.push(() => client.close());
    const lifecycles: WireLifecycleEvent[] = [];
    client.onLifecycle((event) => lifecycles.push(event));
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    harness.socket().send(JSON.stringify({ type: 'session.queue_update', position: 3 }));
    await settle(300);
    expect(client.isConnected).toBe(true);
    expect(lifecycles.some((event) => event.type === 'session.closed')).toBe(false);
    expect(harness.received.map((frame) => frame.type)).toEqual(['session.init']);
  });

  it('网关排队中只留最近 3 个音频 unit：进入排队时修剪已攒下的，之后每来一个丢最旧；init 不丢；queue_done 后按序冲刷', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const dropped: Array<[string, string]> = [];
    const client = new O5WsClient(harness.url, {
      codec: new SemanticV3Codec(),
      onOutboxDropped: (event, reason) => dropped.push([event.input_id, reason]),
    });
    cleanups.push(() => client.close());
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    // 连上到第一条进度之间：还不算排队，照常缓存
    for (let index = 1; index <= 5; index += 1) client.send(unitEvent(index));
    expect(client.isQueued).toBe(false);
    expect(client.queuedInputUnits).toBe(5);
    harness.socket().send(JSON.stringify({ type: 'session.queued', position: 2, estimated_wait_s: 30, ticket_id: 'q_9', queue_length: 2 }));
    await settle();
    expect(client.isQueued).toBe(true);
    expect(client.queuedInputUnits).toBe(3); // 进入排队：修剪到最近 3 个
    for (let index = 6; index <= 12; index += 1) client.send(unitEvent(index));
    expect(client.queuedInputUnits).toBe(3);
    expect(dropped.every(([, reason]) => reason === 'queue_hold')).toBe(true);
    expect(dropped.map(([id]) => id)).toEqual(['unit_001', 'unit_002', 'unit_003', 'unit_004', 'unit_005', 'unit_006', 'unit_007', 'unit_008', 'unit_009']);
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    expect(client.isQueued).toBe(false);
    // init 永远在最前、不丢；只剩排队末尾的 3 个 unit
    expect(harness.received.map((frame) => (frame.type === 'input.append' ? (frame.input as { input_id: string }).input_id : frame.type))).toEqual([
      'session.init',
      'unit_010',
      'unit_011',
      'unit_012',
    ]);
  });

  it('没排队（网关有空闲 worker 直接 queue_done）不收紧：门控期间攒下的照常冲刷', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec() });
    cleanups.push(() => client.close());
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    for (let index = 1; index <= 6; index += 1) client.send(unitEvent(index));
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    expect(harness.received.filter((frame) => frame.type === 'input.append')).toHaveLength(6);
  });

  it('直连 worker 兜底：session.created 也开门（无队列帧的端点不误伤）', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec() });
    cleanups.push(() => client.close());
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    harness.socket().send(JSON.stringify({ type: 'session.created', session_id: 'sess_1' }));
    await settle();
    expect(client.isQueueGated).toBe(false);
    expect(harness.received.map((frame) => frame.type)).toEqual(['session.init']);
  });

  it('关闭队列门控（直连 worker，无队列帧）：连接即冲刷，不等 queue_done', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, { codec: new SemanticV3Codec(), queueGate: false });
    cleanups.push(() => client.close());
    client.send(INIT);
    await client.connect();
    await waitConnection(harness);
    await settle();
    expect(client.isQueueGated).toBe(false);
    expect(harness.received.map((frame) => frame.type)).toEqual(['session.init']);
  });
});

describe('O5WsClient created 门控（realtime-plain）', () => {
  let cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });

  const UNIT: O5ClientEvent = {
    type: 'input.append',
    input_id: 'unit_001',
    input: { audio: 'QUJD', input_id: 'unit_001' },
  };

  it('queue_done 只放行 init；session.created 后才冲刷音频 unit（保序）', async () => {
    const harness = await startServer();
    cleanup.push(harness.close);
    const client = new O5WsClient(harness.url, {
      codec: new RealtimePlainCodec(),
      queueGate: true,
      holdInputUntilCreated: true,
    });
    cleanup.push(() => client.close());
    await client.connect();
    client.send(INIT);
    client.send(UNIT);
    await waitConnection(harness);
    await settle();
    expect(harness.received).toHaveLength(0); // queue_done 前全部缓存

    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle();
    expect(harness.received.map((f) => f.type)).toEqual(['session.init']); // unit 仍被 created 门控住

    harness.socket().send(JSON.stringify({ type: 'session.created', session_id: 's1' }));
    await settle();
    expect(harness.received.map((f) => f.type)).toEqual(['session.init', 'input.append']);
    // created 后新 unit 直发
    client.send(UNIT);
    await settle();
    expect(harness.received).toHaveLength(3);
  });

  it('created 超时：session.closed(created_gate_timeout) 上抛并断开', async () => {
    const harness = await startServer();
    cleanup.push(harness.close);
    const lifecycles: WireLifecycleEvent[] = [];
    const client = new O5WsClient(harness.url, {
      codec: new RealtimePlainCodec(),
      queueGate: true,
      holdInputUntilCreated: true,
      queueDoneTimeoutMs: 150,
    });
    cleanup.push(() => client.close());
    client.onLifecycle((event) => lifecycles.push(event));
    await client.connect();
    client.send(INIT);
    await waitConnection(harness);
    harness.socket().send(JSON.stringify({ type: 'session.queue_done' }));
    await settle(300);
    const closed = lifecycles.find((e) => e.type === 'session.closed');
    expect(closed).toMatchObject({ type: 'session.closed', reason: 'created_gate_timeout' });
    expect(client.isConnected).toBe(false);
  });
});
