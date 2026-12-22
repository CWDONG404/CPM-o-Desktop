/**
 * o5-adapter × 第三方前台模型 provider 集成测（真实 O5WsClient + codec 连本地 ws 桩，不连真实 API）：
 * - qwen-omni-realtime（OpenAI Realtime 形状，JSON 文本帧）：URL 带 model、Bearer 鉴权、首帧 session.update（嵌套工具）、
 *   session.updated 前音频缓冲 → 之后直发；工具调用 → pushToolResult → function_call_output + response.create；打断 → response.cancel；
 * - gemini-live（服务端以二进制帧下发 JSON）：x-goog-api-key 头、首帧 setup（functionDeclarations）、setupComplete 后推流、
 *   toolCall → toolResponse；
 * - moss-live（MOSS taggged-v1 二进制音视频 + JSON 控制帧）：Bearer 鉴权、attach_session → session.update（扁平 tools）→
 *   media.mode + media.configure → media.configured 才推流、function_call_output 回填、手动打断本地抑制。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer, type WebSocket as ServerWs } from 'ws';
import type { O5ServerEvent, ToolDefinition } from '@cpmo/protocol';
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

const DELEGATE: ToolDefinition = {
  type: 'function',
  function: { name: 'delegate_task', description: '交给后台', parameters: { type: 'object', properties: { message: { type: 'string' } } } },
};

interface Stub {
  url: string;
  received: Array<Record<string, any>>;
  requests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }>;
  send: (frame: Record<string, unknown>, binary?: boolean) => void;
  socket: () => ServerWs;
}

/** 本地桩：onFrame 收到每条上行 JSON 帧时回调（用于回 session.updated / setupComplete）。 */
async function startStub(path: string, onFrame: (frame: Record<string, any>, ws: ServerWs) => void): Promise<Stub> {
  const wss = new WebSocketServer({ port: 0 });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const received: Array<Record<string, any>> = [];
  const requests: Stub['requests'] = [];
  let current: ServerWs | undefined;
  wss.on('connection', (ws, request) => {
    current = ws;
    requests.push({ url: request.url ?? '', headers: request.headers });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const frame = { __binary: true, data: Buffer.from(data as Buffer) } as unknown as Record<string, any>;
        received.push(frame);
        onFrame(frame, ws);
        return;
      }
      const frame = JSON.parse(String(data)) as Record<string, any>;
      received.push(frame);
      onFrame(frame, ws);
    });
  });
  const { port } = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}${path}`,
    received,
    requests,
    send: (frame, binary = false) => current?.send(binary ? Buffer.from(JSON.stringify(frame)) : JSON.stringify(frame)),
    socket: () => current!,
  };
}

async function createCtx(settings: Record<string, unknown>): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries(settings)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(metricsPlugin);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(o5AdapterPlugin);
  await tick();
  contexts.push(ctx);
  return ctx;
}

const browserChunk = (): Uint8Array => {
  const buf = Buffer.alloc(2048 * 2);
  for (let i = 0; i < 2048; i += 1) buf.writeInt16LE(i % 2 === 0 ? 4000 : -4000, i * 2);
  return new Uint8Array(buf);
};
const pcm24k = (ms: number): string => Buffer.alloc(24 * ms * 2, 1).toString('base64');

describe('o5-adapter × qwen-omni-realtime（本地 ws 桩）', () => {
  it('URL / 鉴权 / session.update 先行 / updated 前缓冲音频 / 工具调用回填 / 打断', async () => {
    const stub = await startStub('/api-ws/v1/realtime', (frame, ws) => {
      if (frame.type === 'session.update') {
        setTimeout(() => ws.send(JSON.stringify({ type: 'session.updated', session: { id: 'sess_q' } })), 50);
      }
    });
    const ctx = await createCtx({ backendWsUrl: stub.url, backendToken: 'sk-qwen-test', dialect: 'qwen-omni-realtime', providerVoice: 'Ethan' });
    const adapter = ctx.o5;
    adapter.resetTransport({ mediaMode: 'video' });
    adapter.setSession('sess_qwen_1');
    expect(adapter.dialect).toBe('qwen-omni-realtime');
    expect(adapter.activeMediaMode).toBe('audio'); // 不支持视频：恒为纯语音
    expect(adapter.capabilities.foregroundTools).toBe(true);
    const events: O5ServerEvent[] = [];
    adapter.onServerEvent((event) => events.push(event));
    adapter.ws.send(adapter.buildInit({ taskPrompt: '你是前台语音助手。', tools: [DELEGATE] }));
    await adapter.connect();
    expect(stub.requests[0]!.url).toBe('/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime');
    expect(stub.requests[0]!.headers.authorization).toBe('Bearer sk-qwen-test');
    expect(stub.requests[0]!.headers.traceparent).toBeUndefined();

    for (let i = 0; i < 3; i += 1) adapter.pushAudio({ pcm16: browserChunk() });
    await sleep(15);
    expect(stub.received.map((frame) => frame.type)).toEqual(['session.update']);
    const session = stub.received[0]!.session;
    expect(session.voice).toBe('Ethan');
    expect(session.instructions).toContain('你是前台语音助手。');
    expect(session.tools.map((tool: any) => tool.function.name)).toContain('delegate_task');
    await waitFor(() => stub.received.filter((frame) => frame.type === 'input_audio_buffer.append').length === 3);
    expect(stub.received.some((frame) => frame.type === 'input.append')).toBe(false);

    // 模型开口 → 调工具 → 回填
    stub.send({ type: 'response.created', response: { id: 'r1' } });
    stub.send({ type: 'response.audio.delta', delta: pcm24k(40) });
    stub.send({ type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call_7', name: 'delegate_task' } });
    stub.send({ type: 'response.function_call_arguments.done', call_id: 'call_7', arguments: '{"message":"查天气"}' });
    stub.send({ type: 'response.done', response: { status: 'completed' } });
    await waitFor(() => events.some((event) => event.type === 'response.spoken.end'));
    expect(events.find((event) => event.type === 'response.tool_call.done')).toMatchObject({
      tool_call_id: 'call_7',
      name: 'delegate_task',
      args_raw: '{"message":"查天气"}',
    });
    adapter.pushToolResult('call_7', '明天晴。');
    await waitFor(() => stub.received.some((frame) => frame.type === 'response.create'));
    const output = stub.received.find((frame) => frame.type === 'conversation.item.create');
    expect(output).toMatchObject({ item: { type: 'function_call_output', call_id: 'call_7', output: '明天晴。' } });
    expect(stub.received.findIndex((frame) => frame.type === 'response.create')).toBeGreaterThan(stub.received.indexOf(output!));

    // 打断：进行中的 response → response.cancel
    stub.send({ type: 'response.created', response: { id: 'r2' } });
    await sleep(20);
    expect(adapter.interruptSpeech()).toBe(true);
    await waitFor(() => stub.received.some((frame) => frame.type === 'response.cancel'));
  });

  it('session.updated 之前的 error 帧 → 生命周期 closed（原因原文）', async () => {
    const stub = await startStub('/api-ws/v1/realtime', (frame, ws) => {
      if (frame.type === 'session.update') {
        ws.send(JSON.stringify({ type: 'error', error: { code: 'InvalidParameter', message: 'model not found' } }));
      }
    });
    const ctx = await createCtx({ backendWsUrl: stub.url, backendToken: 'k', dialect: 'qwen-omni-realtime' });
    ctx.o5.resetTransport({});
    const closed: Array<{ reason: string; message?: string }> = [];
    ctx.o5.ws.onLifecycle((event) => { if (event.type === 'session.closed') closed.push(event); });
    ctx.o5.ws.send(ctx.o5.buildInit({ taskPrompt: 'x', tools: [] }));
    await ctx.o5.connect();
    expect(stub.requests[0]!.url).toBe('/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime');
    await waitFor(() => closed.length === 1);
    expect(closed[0]).toMatchObject({ reason: 'InvalidParameter', message: 'model not found' });
  });
});

describe('o5-adapter × gemini-live（本地 ws 桩，下行二进制 JSON 帧）', () => {
  it('x-goog-api-key / setup 先行 / setupComplete 后推流 / toolCall → toolResponse / 回合收尾', async () => {
    const stub = await startStub('/ws/BidiGenerateContent', (frame, ws) => {
      if (frame.setup !== undefined) setTimeout(() => ws.send(Buffer.from(JSON.stringify({ setupComplete: {} }))), 30);
    });
    const ctx = await createCtx({ backendWsUrl: stub.url, backendToken: 'g-key-test', dialect: 'gemini-live' });
    const adapter = ctx.o5;
    adapter.resetTransport({});
    adapter.setSession('sess_gem_1');
    const events: O5ServerEvent[] = [];
    adapter.onServerEvent((event) => events.push(event));
    adapter.ws.send(adapter.buildInit({ taskPrompt: '你是前台语音助手。', tools: [DELEGATE] }));
    await adapter.connect();
    expect(stub.requests[0]!.url).toBe('/ws/BidiGenerateContent');
    expect(stub.requests[0]!.headers['x-goog-api-key']).toBe('g-key-test');
    expect(stub.requests[0]!.headers.authorization).toBeUndefined();

    adapter.pushAudio({ pcm16: browserChunk() });
    await sleep(10);
    expect(stub.received).toHaveLength(1);
    expect(stub.received[0]!.setup.model).toBe('models/gemini-4-live');
    expect(stub.received[0]!.setup.tools[0].functionDeclarations.map((fn: any) => fn.name)).toContain('delegate_task');
    expect(stub.received[0]!.setup.systemInstruction.parts[0].text).toContain('你是前台语音助手。');
    await waitFor(() => stub.received.some((frame) => frame.realtimeInput?.audio !== undefined));
    expect(stub.received.find((frame) => frame.realtimeInput !== undefined)!.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');

    stub.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k(40) } }] } } }, true);
    stub.send({ toolCall: { functionCalls: [{ id: 'fc_1', name: 'delegate_task', args: { message: '订票' } }] } }, true);
    stub.send({ serverContent: { turnComplete: true } }, true);
    await waitFor(() => events.some((event) => event.type === 'response.spoken.end'));
    expect(events.find((event) => event.type === 'response.tool_call.done')).toMatchObject({ tool_call_id: 'fc_1', name: 'delegate_task' });
    expect(events.filter((event) => event.type === 'response.spoken.end')).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
    adapter.pushToolResult('fc_1', '已订好。');
    await waitFor(() => stub.received.some((frame) => frame.toolResponse !== undefined));
    expect(stub.received.find((frame) => frame.toolResponse !== undefined)!.toolResponse.functionResponses[0]).toEqual({
      id: 'fc_1',
      name: 'delegate_task',
      response: { result: '已订好。' },
      scheduling: 'WHEN_IDLE',
    });
    // 打断：Live API 没有取消帧，adapter 仍按「已处理」返回（bridge 不再等 force_listen）
    expect(adapter.interruptSpeech()).toBe(true);
  });
});


describe('o5-adapter × moss-live（本地 ws 桩，tagged-v1 二进制音频与 JSON 控制帧）', () => {
  it('URL / Bearer 鉴权 / 握手门控 / 实时音频直发 / 工具调用回填 / 打断抑制', async () => {
    const stub = await startStub('/v1/realtime', (frame, ws) => {
      if (frame.__binary === true) return;
      if (frame.action === 'attach_session') {
        ws.send(JSON.stringify({ action: 'session.attached', data: {} }));
        ws.send(JSON.stringify({ action: 'session_attached', data: { session_id: 'sess_m', actual_model_id: 'moss-live-1.1' } }));
        return;
      }
      if (frame.action === 'session.update') {
        setTimeout(() => ws.send(JSON.stringify({ action: 'session.updated', data: { error: '', tools: ['delegate_task'] } })), 10);
        return;
      }
      if (frame.action === 'media.configure') {
        setTimeout(() => ws.send(JSON.stringify({ action: 'media.configured', data: { error: '', playback: 'server' } })), 10);
      }
    });
    const ctx = await createCtx({ backendWsUrl: stub.url, backendToken: 'moss-key-test', dialect: 'moss-live' });
    const adapter = ctx.o5;
    adapter.resetTransport({});
    adapter.setSession('sess_moss_1');
    expect(adapter.dialect).toBe('moss-live');
    expect(adapter.capabilities.foregroundTools).toBe(true);
    expect(adapter.capabilities.video).toBe(true);
    expect(adapter.capabilities.forceListen).toBe(false);
    const events: O5ServerEvent[] = [];
    adapter.onServerEvent((event) => events.push(event));
    adapter.ws.send(adapter.buildInit({ taskPrompt: '你是前台语音助手。', tools: [DELEGATE] }));
    await adapter.connect();
    const first = stub.requests[0]!;
    expect(first.url).toBe('/v1/realtime?model=moss-live-1.0');
    expect(first.headers.authorization).toBe('Bearer moss-key-test');
    expect(first.headers.traceparent).toBeUndefined();

    // 音频块在会话建立前先缓冲；握手完成（media.configured）后才上 wire
    adapter.pushAudio({ pcm16: browserChunk() }); // 4096B -> 6 个 20ms 帧（3840B），余 256B 留待下一块
    await waitFor(() => stub.received.some((frame) => frame.action === 'mic_state'));
    const update = stub.received.find((frame) => frame.action === 'session.update');
    expect(update?.session.persona.prompt).toContain('你是前台语音助手。');
    expect(update?.session.tools.map((tool: any) => tool.name)).toContain('delegate_task');
    expect(update?.session.tools[0]).toMatchObject({ type: 'function', name: 'delegate_task' });
    expect(stub.received.find((frame) => frame.action === 'media.mode')).toEqual({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    expect(stub.received.find((frame) => frame.action === 'media.configure')).toEqual({ action: 'media.configure', playback: 'server' });
    await waitFor(() => stub.received.filter((frame) => frame.__binary === true).length >= 6);
    const tagged = stub.received.filter((frame) => frame.__binary === true);
    for (const frame of tagged.slice(0, 6)) {
      expect((frame.data as Buffer).length).toBe(641);
      expect((frame.data as Buffer)[0]).toBe(0x00);
    }
    // 不再把 1 秒 unit 或 f32 音频当 JSON/二进制重复发
    expect(stub.received.some((frame) => frame.action === 'input.append' || frame.type === 'input.append')).toBe(false);

    // 函数调用（含别名换回原名）→ 回填 conversation.item.create + response.create
    stub.send({ action: 'response.function_call_arguments.done', data: { call_id: 'call_m', name: 'delegate_task', arguments: '{"message":"查天气"}' } });
    await waitFor(() => events.some((event) => event.type === 'response.tool_call.done'));
    expect(events.find((event) => event.type === 'response.tool_call.done')).toMatchObject({
      tool_call_id: 'call_m',
      name: 'delegate_task',
      args_raw: '{"message":"查天气"}',
    });
    adapter.pushToolResult('call_m', '晴，22度。');
    await waitFor(() => stub.received.some((frame) => frame.action === 'response.create'));
    const outputIndex = stub.received.findIndex((frame) => frame.action === 'conversation.item.create');
    const createIndex = stub.received.findIndex((frame) => frame.action === 'response.create');
    expect(outputIndex).toBeGreaterThanOrEqual(0);
    expect(createIndex).toBeGreaterThan(outputIndex);
    expect(stub.received[outputIndex]).toEqual({
      action: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_m', output: '晴，22度。' },
    });
    expect(stub.received[createIndex]).toEqual({ action: 'response.create', response: { call_ids: ['call_m'] } });

    // 口播中被手动打断：本地丢弃剩余音频，response.ended(completed) 按 listen 收尾，不确认播放完成
    stub.send({ action: 'response.audio.context', data: { chunk_id: 'c1', run_id: 'r1', turn_id: 't1' } });
    stub.socket().send(Buffer.from(new Uint8Array(9600))); // 100ms @ 48kHz
    await waitFor(() => events.some((event) => event.type === 'response.spoken.delta'));
    expect(adapter.interruptSpeech()).toBe(true);
    // 打断本身不发未知 wire 帧（服务端没有客户端取消帧）
    await sleep(20);
    expect(stub.received.some((frame) => frame.action === 'response.cancel' || frame.type === 'input.interrupt')).toBe(false);
    stub.send({ action: 'response.audio.context', data: { chunk_id: 'c2', run_id: 'r1', turn_id: 't1' } });
    stub.socket().send(Buffer.from(new Uint8Array(9600)));
    stub.send({ action: 'output.transcript.updated', data: { text: '残留字幕', run_id: 'r1', turn_id: 't1' } });
    stub.send({ action: 'response.ended', data: { status: 'completed', run_id: 'r1', turn_id: 't1' } });
    await waitFor(() => events.some((event) => event.type === 'response.spoken.end'));
    const spoken = events.filter((event) => event.type === 'response.spoken.delta' || event.type === 'response.spoken.end');
    expect(spoken.some((event) => event.type === 'response.spoken.delta' && 'text' in event && event.text.includes('残留'))).toBe(false);
    expect(events.filter((event) => event.type === 'response.spoken.delta')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'response.spoken.end')).toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
    await sleep(20);
    expect(stub.received.some((frame) => frame.action === 'playback.completed')).toBe(false);
  });

  it('会话配置被拒（media.configured error）→ 生命周期 closed（原因原文），不推流', async () => {
    const stub = await startStub('/v1/realtime', (frame, ws) => {
      if (frame.__binary === true) return;
      if (frame.action === 'attach_session') {
        ws.send(JSON.stringify({ action: 'session_attached', data: { session_id: 'sess_bad' } }));
      } else if (frame.action === 'session.update') {
        ws.send(JSON.stringify({ action: 'session.updated', data: { error: '' } }));
      } else if (frame.action === 'media.configure') {
        ws.send(JSON.stringify({ action: 'media.configured', data: { error: 'unsupported_playback' } }));
      }
    });
    const ctx = await createCtx({ backendWsUrl: stub.url, backendToken: 'k', dialect: 'moss-live' });
    ctx.o5.resetTransport({});
    const closed: Array<{ reason: string; message?: string }> = [];
    ctx.o5.ws.onLifecycle((event) => { if (event.type === 'session.closed') closed.push(event); });
    ctx.o5.ws.send(ctx.o5.buildInit({ taskPrompt: 'x', tools: [] }));
    ctx.o5.pushAudio({ pcm16: browserChunk() });
    await ctx.o5.connect();
    await waitFor(() => closed.length === 1);
    expect(closed[0]).toMatchObject({ reason: 'media_configure_failed', message: 'unsupported_playback' });
    expect(stub.received.some((frame) => frame.__binary === true)).toBe(false);
  });
});
