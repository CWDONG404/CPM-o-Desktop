/**
 * 隧道模式真实链路：假评测平台 ⇄ eval-bridge（hello.protocol 协商）⇄ interaction-bridge ⇄ 真实 O5 适配器 ⇄ 桩 O5（semantic-v3 wire）；
 * delegate_task → 真实 brain ⇄ 桩 LLM。ready 之后这条 WS 切为所协商的协议，harness 当服务端、假平台按平台侧 Go 客户端的顺序讲话
 * （o5：等 queue_done → init → 等 created → 逐 unit 等 committed → 收 spoken.delta/end → close → closed；gpt_live：start → started →
 * input_audio.append → 连续 output_audio.delta → delegation.created → commentary → close → closed）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer, type WebSocket } from 'ws';
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as evalBridgePlugin from '../src/plugins/eval-bridge';
import { EVAL_BRIDGE_EXIT } from '../src/plugins/eval-bridge';
import { float32Base64ToPcm16 } from '../src/plugins/o5-adapter/pcm';
import { startO5Stub } from '../../admin-server/test/fixtures/o5-stub-server';
import { DEFAULT_STUB_LLM_REPLY, startLlmStub } from '../../admin-server/test/fixtures/llm-stub-server';

const DELEGATE_MESSAGE = '帮我查一下明天北京的天气';
const CONCLUSION = DEFAULT_STUB_LLM_REPLY;
const TOOL_CALL_ID = 'call_face_1';
const DELEGATE_CALL = { id: TOOL_CALL_ID, name: 'delegate_task', arguments: { message: DELEGATE_MESSAGE } };
const SYSTEM_PROMPT = '你是评测场景里的语音助手，只用一句话回答。';
type Frame = Record<string, unknown>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 一个 unit 的 f32 音频（16000 样本）：首个 unit 440Hz 正弦，其余静音。 */
function unitF32(index: number): string {
  const f32 = new Float32Array(16_000);
  if (index === 0) for (let i = 0; i < f32.length; i += 1) f32[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 16_000);
  return Buffer.from(f32.buffer).toString('base64');
}
/** 100 ms 16k pcm16 块（前 10 块正弦，其余静音）。 */
function pcm16Chunk(index: number): string {
  const buf = Buffer.alloc(3_200);
  if (index < 10) for (let i = 0; i < 1_600; i += 1) buf.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * (index * 1_600 + i)) / 16_000)), i * 2);
  return buf.toString('base64');
}

class HubConn {
  readonly frames: Frame[] = [];
  closed = false;
  constructor(
    readonly ws: WebSocket,
    ready: Frame | undefined,
  ) {
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      this.frames.push(frame);
      if (frame.type === 'hello' && ready !== undefined) this.send(ready);
    });
    ws.on('close', () => {
      this.closed = true;
    });
  }
  send(frame: Frame): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(frame));
  }
  ofType(type: string): Frame[] {
    return this.frames.filter((frame) => frame.type === type);
  }
  types(): string[] {
    return this.frames.map((frame) => String(frame.type));
  }
}

async function startFakeHub(options: { ready?: Frame } = {}): Promise<{ url: string; conns: HubConn[]; waitConn(i: number): Promise<HubConn>; close(): Promise<void> }> {
  const conns: HubConn[] = [];
  // 隧道模式下平台的 ready 仍原样带 context / tool_gateway：harness 必须忽略（提示词只认 init / session.start.instructions）
  const ready: Frame = options.ready ?? { type: 'ready', session_id: 'ses_face', frame_ms: 100, tool_gateway: { url: 'https://eval.example/tool-gateway/v1/t/call' }, context: { system_prompt: '【平台 ready 里的提示词，隧道模式必须忽略】', tools: [{ name: 'x' }], locale: 'zh-CN' } };
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws: WebSocket) => conns.push(new HubConn(ws, ready)));
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/bridge/v1/sessions/tok_face_abcdef`,
    conns,
    waitConn: (index) => waitFor(`第 ${index + 1} 条平台连接`, () => conns[index]),
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of conns) conn.ws.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(20);
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function createHarness(options: { o5Url?: string; llmEndpoint?: string } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  if (options.o5Url !== undefined) ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.o5Url);
  ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', '/stub/ref.wav');
  if (options.llmEndpoint !== undefined) {
    ctx.configCenter.set('brain', 'endpoint', options.llmEndpoint);
    ctx.configCenter.set('brain', 'model', 'stub-model');
    ctx.configCenter.set('brain', 'apiKey', 'eval-test-key');
  }
  ctx.configCenter.set('brain', 'warmupEnabled', false);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin);
  ctx.plugin(bridgePlugin);
  ctx.plugin(evalBridgePlugin);
  await new Promise((resolve) => setImmediate(resolve));
  if (!ctx.evalBridge || !ctx.interactionBridge || !ctx.o5) throw new Error('plugins failed to load');
  cleanups.push(() => ctx.stop());
  return ctx;
}

describe('eval-bridge 隧道模式（hello.protocol 协商 → harness 当服务端）', () => {
  it('o5_semantic_v3：queue_done → init → created → 逐 unit 即时 committed → spoken.delta/end{turn_eos,full_text} → close → closed，平台关 socket 后退出码 0', async () => {
    const llm = await startLlmStub();
    cleanups.push(() => llm.close());
    const o5 = await startO5Stub({ toolCall: DELEGATE_CALL, speakText: (text) => (text.includes(CONCLUSION) ? CONCLUSION : text) });
    cleanups.push(() => o5.close());
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url, llmEndpoint: llm.endpoint });
    ctx.evalBridge.start({ url: hub.url, protocol: 'o5_semantic_v3', profile: 'full' });
    const conn = await hub.waitConn(0);
    const hello = await waitFor('hello', () => conn.ofType('hello')[0]);
    expect(hello).toMatchObject({ protocol: 'o5_semantic_v3', harness: { name: 'cpm-harness', mode: 'full', profile: 'full' } });
    // ready 之后 harness 当 O5 网关：立刻 queue_done
    await waitFor('queue_done', () => conn.ofType('session.queue_done')[0]);
    conn.send({
      type: 'session.init',
      payload: {
        protocol_version: '3',
        mode: 'full_duplex',
        fc_duplex: true,
        generate_audio: true,
        system: { segments: [{ kind: 'text', text: '<shell>\n' }, { kind: 'text', text: SYSTEM_PROMPT }], tools: [{ type: 'function', function: { name: 'show_card', parameters: {} } }] },
        tts_prompt_audio: { source: 'path', file_path: '/abs/ref.wav' },
      },
    });
    const created = await waitFor('session.created', () => conn.ofType('session.created')[0], 20_000);
    expect(typeof created.session_id).toBe('string');
    expect(conn.ofType('response.warning').some((frame) => frame.code === 'tools_ignored')).toBe(true);
    // 平台提示词来自 init 的最后一个 text 段，不是 ready.context
    const init = o5.framesOfType('session.init')[0] as { payload: { system: { segments: Array<{ kind: string; text?: string }> } } };
    const texts = init.payload.system.segments.filter((segment) => segment.kind === 'text').map((segment) => segment.text ?? '');
    expect(texts.some((text) => text.includes(SYSTEM_PROMPT))).toBe(true);
    expect(texts.some((text) => text.includes('隧道模式必须忽略'))).toBe(false);
    // Go 客户端的锁步喂法：每个 unit 等 committed 再发下一个；committed 收到即回（不等内部处理）
    const has = (type: string): boolean => conn.ofType(type).length > 0;
    const turnEos = (): Frame | undefined => conn.ofType('response.spoken.end').find((frame) => frame.reason === 'turn_eos' && String(frame.full_text).includes(CONCLUSION));
    let units = 0;
    const deadline = Date.now() + 40_000;
    while (turnEos() === undefined) {
      if (Date.now() >= deadline) throw new Error(`等待口播回合超时；已收 ${conn.types().join(',')}`);
      const inputId = `unit_${String(units + 1).padStart(3, '0')}`;
      const before = conn.ofType('response.unit.committed').length;
      conn.send({ type: 'input.append', input: { audio: unitF32(units), input_id: inputId } });
      const committed = await waitFor(`committed ${inputId}`, () => conn.ofType('response.unit.committed')[before], 5_000);
      expect(committed).toMatchObject({ input_id: inputId, unit_index: units });
      units += 1;
      await sleep(120);
    }
    expect(units).toBeGreaterThanOrEqual(3);
    // 平台音频进了内部语音模型（桩 O5 收到 16k f32 unit）；首个 unit 的正弦没被当成全零
    expect(o5.unitCount()).toBeGreaterThanOrEqual(2);
    // 下行形状：音频 delta 为 24k f32 + sample_rate；文字 delta 为 steps 批；unit.started 透传（tool_events 清空）；绝无 response.tool_call.*
    const audioDelta = conn.ofType('response.spoken.delta').find((frame) => typeof frame.audio === 'string')!;
    expect(audioDelta).toMatchObject({ sample_rate: 24_000 });
    expect(float32Base64ToPcm16(String(audioDelta.audio)).length).toBe((24_000 / 1000) * 200 * 2);
    expect(conn.ofType('response.spoken.delta').some((frame) => Array.isArray(frame.steps) && (frame.steps as Array<{ text?: string }>).some((step) => (step.text ?? '').includes(CONCLUSION)))).toBe(true);
    expect(conn.ofType('response.unit.started').every((frame) => Array.isArray(frame.tool_events) && frame.tool_events.length === 0)).toBe(true);
    expect(has('response.unit.started')).toBe(true);
    expect(has('response.non_spoken.end')).toBe(true);
    expect(conn.types().some((type) => type.startsWith('response.tool_call'))).toBe(false);
    expect(conn.types().filter((type) => ['audio.out', 'speech.start', 'transcript', 'tool.call', 'span', 'state'].includes(type))).toEqual([]);
    // 关闭：平台 session.close → session.closed{client_close}；平台关 socket → 退出码 0
    conn.send({ type: 'session.close', reason: 'user_stop' });
    const closed = await waitFor('session.closed', () => conn.ofType('session.closed')[0]);
    expect(closed).toMatchObject({ reason: 'client_close', session_id: created.session_id });
    conn.ws.close(1000, 'bye');
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.OK, reason: 'platform_close' });
    await waitFor('语音模型连接关闭', () => (o5.openConnectionCount() === 0 ? true : undefined));
  }, 90_000);

  it('gpt_live：start → started → 连续 100 ms output_audio.delta → delegation.created → commentary 回执 → close → closed；对端不关 2 s 后自己关，退出码 0', async () => {
    const llm = await startLlmStub();
    cleanups.push(() => llm.close());
    const o5 = await startO5Stub({ toolCall: DELEGATE_CALL, speakText: (text) => (text.includes(CONCLUSION) ? CONCLUSION : text) });
    cleanups.push(() => o5.close());
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url, llmEndpoint: llm.endpoint });
    ctx.evalBridge.start({ url: hub.url, protocol: 'gpt_live' });
    const conn = await hub.waitConn(0);
    const hello = await waitFor('hello', () => conn.ofType('hello')[0]);
    expect(hello).toMatchObject({ protocol: 'gpt_live', harness: { mode: 'full', profile: 'full' } });
    await sleep(100);
    expect(conn.frames.filter((frame) => frame.type !== 'hello')).toEqual([]); // GPT-Live 口 ready 之后不先发话
    conn.send({ type: 'session.start', event_id: 'evt_start', session: { model: 'gpt-live-1', instructions: SYSTEM_PROMPT, audio: { format: { type: 'audio/pcm', rate: 16_000 }, output: { voice: 'marin' } }, delegation: { type: 'client' } } });
    const started = await waitFor('session.started', () => conn.ofType('session.started')[0], 20_000);
    expect(started).toMatchObject({ client_event_id: 'evt_start', session: { model: 'gpt-live-1', instructions: SYSTEM_PROMPT, audio: { format: { type: 'audio/pcm', rate: 16_000 }, output: { voice: 'marin' } }, delegation: { type: 'client' }, status: 'active' } });
    const init = o5.framesOfType('session.init')[0] as { payload: { system: { segments: Array<{ kind: string; text?: string }> } } };
    expect(init.payload.system.segments.some((segment) => segment.kind === 'text' && (segment.text ?? '').includes(SYSTEM_PROMPT))).toBe(true);
    // 恒速推 16k pcm16（100 ms 一块），直到委派 + 口播字幕出现
    const transcript = (): Frame | undefined => conn.ofType('session.output_transcript.delta').find((frame) => String(frame.delta).includes(CONCLUSION.slice(0, 2)));
    let chunk = 0;
    const deadline = Date.now() + 40_000;
    while (transcript() === undefined || conn.ofType('session.delegation.created').length === 0) {
      if (Date.now() >= deadline) throw new Error(`等待委派 / 字幕超时；已收 ${[...new Set(conn.types())].join(',')}`);
      conn.send({ type: 'session.input_audio.append', audio: pcm16Chunk(chunk) });
      chunk += 1;
      await sleep(20);
    }
    const delegation = conn.ofType('session.delegation.created')[0]!;
    expect(delegation).toMatchObject({ delegation: { id: TOOL_CALL_ID, type: 'delegation', target: 'client' } });
    expect(typeof delegation.offset_ms).toBe('number');
    const piece = transcript()!;
    expect((piece.end_ms as number) - (piece.start_ms as number)).toBe(200);
    // 连续实时流：每帧恰好 100 ms（16k → 3200 B），静音帧全零、口播期间有声
    await waitFor('≥10 帧下行音频', () => (conn.ofType('session.output_audio.delta').length >= 10 ? true : undefined));
    const frames = conn.ofType('session.output_audio.delta');
    expect(frames.every((frame) => Buffer.from(String(frame.delta), 'base64').length === 3_200)).toBe(true);
    expect(Buffer.from(String(frames[0]!.delta), 'base64').every((byte) => byte === 0)).toBe(true); // started 之后、模型开口前 = 全零静音帧
    // 模型音频确实经回路进了下行缓冲（桩 O5 的口播音频是 f32 静音，字节上看不出有声，按用量计数核对）
    await waitFor('模型音频流过', () => ((ctx.evalBridge.usage().output_ms as number) > 0 ? true : undefined));
    // 平台回填（Go 客户端 SendToolResult → commentary.append）→ 回执；桩方言不支持文本通道，不进模型
    conn.send({ type: 'session.commentary.append', event_id: 'evt_result', delegation_id: TOOL_CALL_ID, content: '平台侧查到的结果' });
    const receipt = await waitFor('commentary.appended', () => conn.ofType('session.commentary.appended')[0]);
    expect(receipt).toMatchObject({ client_event_id: 'evt_result' });
    expect(typeof receipt.start_ms).toBe('number');
    // 关闭：session.close → session.closed{close_requested, usage.seconds}；平台不关 socket → 2 s 后 harness 自己关，退出码 0
    conn.send({ type: 'session.close', event_id: 'evt_close' });
    const closed = await waitFor('session.closed', () => conn.ofType('session.closed')[0]);
    expect(closed).toMatchObject({ client_event_id: 'evt_close', reason: 'close_requested', usage: { seconds: expect.any(Number) } });
    const closedAt = Date.now();
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.OK, reason: 'platform_close' });
    await waitFor('平台侧连接关闭', () => (conn.closed ? true : undefined));
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(1_500);
    const sinceClosed = conn.frames.slice(conn.frames.indexOf(closed) + 1);
    expect(sinceClosed.filter((frame) => frame.type === 'session.output_audio.delta')).toEqual([]); // closed 之后节拍已停
  }, 90_000);

  it('平台在 ready 之前发 error{code:protocol_mismatch} 并 1008 关闭 → 退出码 1、不重连；未知档位 / 协议 → 退出码 2、不连平台', async () => {
    const o5 = await startO5Stub();
    cleanups.push(() => o5.close());
    const hub = await startFakeHub({ ready: { type: 'error', code: 'protocol_mismatch', message: 'target expects gpt_live' } });
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url });
    ctx.evalBridge.start({ url: hub.url, protocol: 'o5_semantic_v3', reconnect: true });
    const conn = await hub.waitConn(0);
    await waitFor('hello', () => conn.ofType('hello')[0]);
    setTimeout(() => conn.ws.close(1008, 'protocol mismatch'), 50);
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.FATAL, reason: 'handshake_rejected:protocol_mismatch' });
    await sleep(1_500);
    expect(hub.conns).toHaveLength(1);
    await ctx.stop();

    const bad = await createHarness({ o5Url: o5.url });
    bad.evalBridge.start({ url: hub.url, profile: 'no-such-profile' });
    expect(await bad.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'unknown_profile' });
    await bad.stop();
    const worse = await createHarness({ o5Url: o5.url });
    worse.evalBridge.start({ url: hub.url, protocol: 'bogus' });
    expect(await worse.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'bad_face_options' });
    expect(hub.conns).toHaveLength(1);
  }, 30_000);
});
