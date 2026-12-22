/**
 * o5-adapter × gpt-live 集成测（真实 O5WsClient + GptLiveCodec 连本地 ws 桩，帧形状照 GPT-Live 规格 §1）：
 * - 首帧必须是 session.start；session.started 之前的麦克风块缓冲、之后保序冲刷；浏览器块到达即直发（24k、偶数字节），
 *   1 秒 unit 照分帧但 input.append 不上 wire；
 * - 下行：连续 100ms 音频帧（含静音）→ 一个口播回合（spoken.delta… + turn_eos）；用户字幕 → delegation.created →
 *   tool_call.done(delegate_task) → pushToolResult → 桩收到 session.commentary.append（delegation_id 对得上）；
 * - 打断：interruptSpeech 发 instructions.append；
 * - 关闭握手：stop 先发 session.close，等 session.closed 拿最终用量（落指标 / 台账），台账里没有 base64 音频。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer, type WebSocket as ServerWs } from 'ws';
import { METRIC_KIND, UNIT_PCM16_BYTES, type O5ServerEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';

const contexts: Context[] = [];
const servers: WebSocketServer[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await sleep(10);
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const server of servers.splice(0)) server.close();
});

/** 24k PCM16 100ms 帧：0 = 空闲静音，否则方波。 */
const frame24k = (amplitude: number): string => {
  const buf = Buffer.alloc(2400 * 2);
  for (let i = 0; i < 2400; i += 1) buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return buf.toString('base64');
};

interface LiveStub {
  url: string;
  received: Array<Record<string, unknown>>;
  headers: Array<Record<string, string | string[] | undefined>>;
  socket: () => ServerWs;
  send: (frame: Record<string, unknown>) => void;
  closedSockets: () => number;
}

/** GPT-Live 桩：收到 session.start 后延迟 startedDelayMs 回 session.started；收到 session.close 回 closed（带最终用量）。 */
async function startLiveStub(startedDelayMs = 60): Promise<LiveStub> {
  const wss = new WebSocketServer({ port: 0 });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const received: Array<Record<string, unknown>> = [];
  const headers: Array<Record<string, string | string[] | undefined>> = [];
  let current: ServerWs | undefined;
  let closed = 0;
  wss.on('connection', (ws, request) => {
    current = ws;
    headers.push(request.headers);
    ws.on('close', () => (closed += 1));
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      received.push(frame);
      if (frame.type === 'session.start') {
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'session.started',
            client_event_id: frame.event_id,
            session: { id: 'live_stub_1', model: 'gpt-live-1', audio: { format: { type: 'audio/pcm', rate: 24000 } }, status: 'active' },
          }));
        }, startedDelayMs);
      } else if (frame.type === 'session.close') {
        ws.send(JSON.stringify({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 27 }, client_event_id: frame.event_id }));
      }
    });
  });
  const { port } = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}/v1/live/sessions`,
    received,
    headers,
    socket: () => {
      if (current === undefined) throw new Error('还没有连接');
      return current;
    },
    send: (frame) => current?.send(JSON.stringify(frame)),
    closedSockets: () => closed,
  };
}

async function createCtx(url: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', url);
  ctx.configCenter.set('o5-adapter', 'backendToken', 'sk-live-test');
  ctx.configCenter.set('o5-adapter', 'dialect', 'gpt-live');
  ctx.configCenter.set('o5-adapter', 'liveVoice', 'cedar');
  ctx.plugin(metricsPlugin);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(o5AdapterPlugin);
  await tick();
  contexts.push(ctx);
  return ctx;
}

/** 128ms 16k 浏览器块（满幅一半的方波，非静音）。 */
const browserChunk = (): Uint8Array => {
  const buf = Buffer.alloc(2048 * 2);
  for (let i = 0; i < 2048; i += 1) buf.writeInt16LE(i % 2 === 0 ? 4000 : -4000, i * 2);
  return new Uint8Array(buf);
};

describe('o5-adapter × gpt-live（本地 ws 桩）', () => {
  it('全链路：start 先行 → started 前缓冲音频 → 实时直发 → 口播回合 → 委派 → commentary 回填 → 打断 → 关闭握手', async () => {
    const stub = await startLiveStub();
    const ctx = await createCtx(stub.url);
    const adapter = ctx.o5;
    adapter.resetTransport({ mediaMode: 'video' });
    adapter.setSession('sess_live_1');
    expect(adapter.dialect).toBe('gpt-live');
    expect(adapter.activeMediaMode).toBe('audio'); // 不支持视频：恒为纯语音
    expect(adapter.capabilities.foregroundTools).toBe(false);
    const events: O5ServerEvent[] = [];
    adapter.onServerEvent((event) => events.push(event));
    adapter.ws.send(adapter.buildInit({ taskPrompt: '你是前台语音助手。', tools: [] }));
    await adapter.connect();
    expect(stub.headers[0]?.authorization).toBe('Bearer sk-live-test');

    // session.started 之前：浏览器块进缓冲（不能送音频）
    for (let i = 0; i < 3; i += 1) adapter.pushAudio({ pcm16: browserChunk() });
    await sleep(20);
    expect(stub.received.map((frame) => frame.type)).toEqual(['session.start']);
    expect((stub.received[0]!.session as Record<string, any>).audio.output.voice).toBe('cedar');
    await waitFor(() => stub.received.filter((frame) => frame.type === 'session.input_audio.append').length === 3);

    // started 之后：块到达即发；凑满 1 秒 unit 照分帧，但 input.append 不上 wire
    for (let i = 0; i < 6; i += 1) adapter.pushAudio({ pcm16: browserChunk() });
    const units = adapter.pushAudio({ pcm16: new Uint8Array(UNIT_PCM16_BYTES) });
    expect(units.length).toBeGreaterThan(0);
    await waitFor(() => stub.received.filter((frame) => frame.type === 'session.input_audio.append').length === 10);
    const appends = stub.received.filter((frame) => frame.type === 'session.input_audio.append');
    for (const frame of appends) expect(Buffer.from(String(frame.audio), 'base64').length % 2).toBe(0);
    const totalSamples = appends.reduce((sum, frame) => sum + Buffer.from(String(frame.audio), 'base64').length / 2, 0);
    const inputSamples = 9 * 2048 + UNIT_PCM16_BYTES / 2;
    expect(Math.abs(totalSamples - inputSamples * 1.5)).toBeLessThanOrEqual(1);
    expect(stub.received.some((frame) => frame.type === 'input.append')).toBe(false);

    // 下行：静音 → 说两帧 → 7 帧静音（回合收尾）
    const audio = (amplitude: number) => stub.send({ type: 'session.output_audio.delta', delta: frame24k(amplitude) });
    for (const amplitude of [0, 0, 0, 7000, 7000, 0, 0, 0, 0, 0, 0, 0, 0]) audio(amplitude);
    stub.send({ type: 'session.output_transcript.delta', start_ms: 900, end_ms: 1100, delta: '你好' });
    await waitFor(() => events.some((event) => event.type === 'response.spoken.end'));
    const spokenAudio = events.filter((event) => event.type === 'response.spoken.delta' && event.audio !== undefined);
    expect(spokenAudio).toHaveLength(2 + 6);
    expect(events.filter((event) => event.type === 'response.spoken.end')).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);

    // 用户字幕 → 委派 → 回填
    stub.send({ type: 'session.input_transcript.delta', start_ms: 1400, end_ms: 1600, delta: '帮我查' });
    stub.send({ type: 'session.input_transcript.delta', start_ms: 1600, end_ms: 1800, delta: '明天天气' });
    stub.send({ type: 'session.delegation.created', offset_ms: 1800, delegation: { id: 'item_live_1', type: 'delegation', target: 'client' } });
    await waitFor(() => events.some((event) => event.type === 'response.tool_call.done'));
    const call = events.find((event) => event.type === 'response.tool_call.done') as Extract<O5ServerEvent, { type: 'response.tool_call.done' }>;
    expect(call).toMatchObject({ tool_call_id: 'item_live_1', name: 'delegate_task' });
    expect(JSON.parse(call.args_raw)).toEqual({ message: '帮我查明天天气' });
    adapter.pushToolResult(call.tool_call_id, '明天晴，最高 25 度。');
    await waitFor(() => stub.received.some((frame) => frame.type === 'session.commentary.append'));
    expect(stub.received.find((frame) => frame.type === 'session.commentary.append')).toMatchObject({
      delegation_id: 'item_live_1',
      content: '明天晴，最高 25 度。',
    });
    stub.send({ type: 'session.commentary.appended', start_ms: 8400, end_ms: 8600, client_event_id: 'evt_commentary_2' });
    stub.send({ type: 'session.usage.updated', usage: { seconds: 15 }, context_window: { usage_ratio: 0.01 } });

    // 打断：没有 force_listen 的方言改发系统级指示
    expect(adapter.interruptSpeech()).toBe(true);
    await waitFor(() => stub.received.some((frame) => frame.type === 'session.instructions.append'));

    // 关闭握手：先发 session.close，收到 closed（最终用量）才断开
    adapter.stop();
    await waitFor(() => stub.closedSockets() === 1);
    expect(stub.received.at(-1)).toMatchObject({ type: 'session.close' });
    const usage = ctx.metrics.recent({ kind: METRIC_KIND.MODEL_METRICS, sessionId: 'sess_live_1' });
    expect(usage.map((metric) => metric.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'gpt-live', usage_seconds: 15, context_usage_ratio: 0.01 }),
        expect.objectContaining({ source: 'gpt-live', usage_seconds: 27, final: true }),
      ]),
    );
    ctx.wireLedger.flushMedia();
    const rows = ctx.wireLedger.listEvents({ sessionId: 'sess_live_1', limit: 1000 });
    const types = rows.map((row) => row.eventType);
    expect(types).toEqual(expect.arrayContaining(['session.started', 'session.commentary.appended', 'session.usage.updated', 'session.closed']));
    // 台账不落 base64 音频：最长的字符串字段也远短于一帧音频的 base64
    for (const row of rows) expect(row.eventJson).not.toMatch(/[A-Za-z0-9+/]{400,}/);
  });

  it('会话没建立（还没 started）就关闭：不发 session.close，直接断开', async () => {
    const stub = await startLiveStub(5_000);
    const ctx = await createCtx(stub.url);
    ctx.o5.resetTransport({});
    ctx.o5.ws.send(ctx.o5.buildInit({ taskPrompt: '', tools: [] }));
    await ctx.o5.connect();
    await waitFor(() => stub.received.length === 1);
    ctx.o5.stop();
    await waitFor(() => stub.closedSockets() === 1);
    expect(stub.received.map((frame) => frame.type)).toEqual(['session.start']);
  });

  it('关闭握手上限：网关不回 session.closed 时到点断开', async () => {
    const stub = await startLiveStub(0);
    const ctx = await createCtx(stub.url);
    ctx.o5.resetTransport({});
    const client = ctx.o5.ws;
    client.send(ctx.o5.buildInit({ taskPrompt: '', tools: [] }));
    await ctx.o5.connect();
    await waitFor(() => stub.received.length === 1);
    await sleep(30); // started 已到
    stub.socket().removeAllListeners('message'); // 网关不再回帧
    (client as unknown as { closeHandshakeTimeoutMs: number }).closeHandshakeTimeoutMs = 80;
    client.close();
    expect(client.isDraining).toBe(true);
    await waitFor(() => stub.closedSockets() === 1, 2_000);
    expect(client.isDraining).toBe(false);
  });
});
