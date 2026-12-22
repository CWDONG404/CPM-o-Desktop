/**
 * eval-bridge 端到端（真实链路）：
 *   假评测平台（本文件的 ws 服务端，讲 eval_bridge_v1）⇄ eval-bridge 插件 ⇄ interaction-bridge（浏览器同一条回路）
 *     ⇄ o5-adapter（真实 O5WsClient + SemanticV3Codec）⇄ 桩 O5（admin-server e2e 夹具，semantic-v3 wire）
 *     └ delegate_task → brain（真实 OpenAiLlmClient）⇄ 桩 LLM（OpenAI 兼容 HTTP 夹具）
 * 产品侧不注入任何替身：只有链路两端（评测平台 / O5 / LLM）是测试服务器。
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
import { startO5Stub } from '../../admin-server/test/fixtures/o5-stub-server';
import { DEFAULT_STUB_LLM_REPLY, startLlmStub } from '../../admin-server/test/fixtures/llm-stub-server';

const DELEGATE_MESSAGE = '帮我查一下明天北京的天气';
const CONCLUSION = DEFAULT_STUB_LLM_REPLY;
const TOOL_CALL_ID = 'call_eval_1';
const DELEGATE_CALL = { id: TOOL_CALL_ID, name: 'delegate_task', arguments: { message: DELEGATE_MESSAGE } };
const SYSTEM_PROMPT = '你是评测场景里的语音助手，只用一句话回答。';
const FRAME_MS = 100;
const FRAME_BYTES = (UNIT_PCM16_BYTES * FRAME_MS) / 1000;
const SILENT_FRAME = Buffer.alloc(FRAME_BYTES).toString('base64');

type Frame = Record<string, unknown>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 前 10 帧 440Hz 正弦（1 秒），之后静音。 */
function userFrame(seq: number): string {
  if (seq >= 10) return SILENT_FRAME;
  const samples = FRAME_BYTES / 2;
  const buf = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * (seq * samples + i)) / 16_000)), i * 2);
  return buf.toString('base64');
}

/** 假评测平台的一条连接：收帧留痕；收到 hello 自动回 ready（autoReady）。 */
class HubConn {
  readonly frames: Frame[] = [];
  closed = false;
  closeCode = 0;
  constructor(
    readonly ws: WebSocket,
    private readonly ready: Frame | undefined,
  ) {
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      this.frames.push(frame);
      if (frame.type === 'hello' && this.ready !== undefined) this.send(this.ready);
    });
    ws.on('close', (code) => {
      this.closed = true;
      this.closeCode = code;
    });
  }
  send(frame: Frame): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(frame));
  }
  ofType<T extends Frame = Frame>(type: string): T[] {
    return this.frames.filter((frame) => frame.type === type) as T[];
  }
  types(): string[] {
    return this.frames.map((frame) => String(frame.type));
  }
}

interface FakeHub {
  url: string;
  conns: HubConn[];
  waitConn(index: number): Promise<HubConn>;
  close(): Promise<void>;
}

async function startFakeHub(options: { systemPrompt?: string; autoReady?: boolean } = {}): Promise<FakeHub> {
  const conns: HubConn[] = [];
  const ready: Frame | undefined =
    options.autoReady === false
      ? undefined
      : { type: 'ready', session_id: 'ses_test', frame_ms: FRAME_MS, tool_gateway: { url: 'https://eval.example/tool-gateway/v1/t/call' }, context: { system_prompt: options.systemPrompt ?? '', tools: [], locale: 'zh-CN' } };
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws: WebSocket) => conns.push(new HubConn(ws, ready)));
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url ?? '').startsWith('/bridge/v1/sessions/')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/bridge/v1/sessions/tok_test_abcdef`,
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

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(20);
  }
}

/** 按帧节奏推用户音频（加速：15ms 一帧），直到条件成立。 */
async function pumpUntil(conn: HubConn, label: string, done: () => boolean, timeoutMs = 30_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let seq = 0;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`推流等待超时（${timeoutMs}ms）：${label}；已收 ${conn.types().join(',')}`);
    conn.send({ type: 'audio.frame', seq, t_ms: seq * FRAME_MS, pcm: userFrame(seq) });
    seq += 1;
    await sleep(15);
  }
  return seq;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/** 装配 core 插件（与浏览器会话完全相同的一组），O5 / LLM 端点走配置中心。 */
async function createHarness(options: { o5Url?: string; llmEndpoint?: string } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  if (options.o5Url !== undefined) ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.o5Url);
  // 桩 O5 说的是 semantic-v3 wire（上行 input.append 的音频在 input.audio；参考音频 = 部署服务器路径）：
  // 缺省方言已改为 semantic-v5（上行改 input.audio_base64、参考音频走 URL 的 ref_audio_lang），显式钉住 v3。
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v3');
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

describe('eval-bridge 真实链路（假评测平台 + 桩 MiniCPM-o 5.5 + 桩 LLM）', () => {
  it('hello/ready → 音频帧喂进 MiniCPM-o 5.5 → tool.call/tool.done/span → audio.out/speech/transcript/state → control close → bye，退出码 0', async () => {
    const llm = await startLlmStub();
    cleanups.push(() => llm.close());
    const o5 = await startO5Stub({ toolCall: DELEGATE_CALL, speakText: (text) => (text.includes(CONCLUSION) ? CONCLUSION : text) });
    cleanups.push(() => o5.close());
    const hub = await startFakeHub({ systemPrompt: SYSTEM_PROMPT });
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url, llmEndpoint: llm.endpoint });

    ctx.evalBridge.start({ url: hub.url, sessionId: 'ses_test' });
    const conn = await hub.waitConn(0);
    // ① hello：自报 harness 名、tools=self、转写 / span / 回合边界能力、16k 进 24k 出
    const hello = await waitFor('hello', () => conn.ofType('hello')[0]);
    expect(hello).toMatchObject({
      harness: { name: 'cpm-harness' },
      capabilities: { tools: 'self', transcript: true, spans: true, speech_boundary: true },
      audio: { in_rate: 16_000, out_rate: 24_000, format: 'pcm_s16le' },
    });
    expect(typeof (hello.harness as { version: string }).version).toBe('string');

    // ② 推用户音频直到整条链路走完：前台 delegate_task → brain → 桩 LLM → 回填 → 口播
    const has = (type: string): boolean => conn.ofType(type).length > 0;
    const finalTranscript = (): Frame | undefined =>
      conn.ofType('transcript').find((frame) => frame.role === 'assistant' && frame.final === true && String(frame.text).includes(CONCLUSION));
    const framesSent = await pumpUntil(
      conn,
      '全链路',
      () =>
        has('tool.call') && has('tool.done') && has('audio.out') && has('speech.start') && has('speech.end') && finalTranscript() !== undefined &&
        conn.ofType('span').some((span) => span.name === 'model_call' && (span.attrs as { surface: string }).surface === 'background'),
    );
    expect(framesSent).toBeGreaterThanOrEqual(20); // 至少 2 个 unit 才有 tool_call

    // ③ 平台音频确实进了语音模型：桩 O5 收到 1 秒 16k f32le unit；init 任务段带着平台下发的 system_prompt
    expect(o5.unitCount()).toBeGreaterThanOrEqual(2);
    const init = o5.framesOfType('session.init')[0] as { payload: { system: { segments: Array<{ kind: string; text?: string }> } } };
    expect(init.payload.system.segments.some((segment) => segment.kind === 'text' && segment.text?.includes(SYSTEM_PROMPT))).toBe(true);
    const firstUnit = o5.framesOfType('input.append')[0] as { input: { audio: string } };
    expect(Buffer.from(firstUnit.input.audio, 'base64').length).toBe((UNIT_PCM16_BYTES / 2) * 4);

    // ④ 工具归因：tool.call{mode:self} 带解析后的参数；tool.done ok 带时延
    const toolCall = conn.ofType('tool.call')[0]!;
    expect(toolCall).toMatchObject({ call_id: TOOL_CALL_ID, name: 'delegate_task', mode: 'self', arguments: { message: DELEGATE_MESSAGE } });
    const toolDone = conn.ofType('tool.done')[0]!;
    expect(toolDone).toMatchObject({ call_id: TOOL_CALL_ID, status: 'ok' });
    expect(toolDone.latency_ms as number).toBeGreaterThanOrEqual(0);
    // span：后台大脑 LLM 调用 + 前台工具执行段，时间用桥时钟（相对就绪时刻、单调）
    // model_call 必带 attrs.surface：后台大脑一次 LLM 调用 = background；前台语音模型 unit RTT = frontend（平台据此算 harness 开销）
    const modelCall = conn.ofType('span').find((span) => span.name === 'model_call' && (span.attrs as { surface: string }).surface === 'background')!;
    expect(modelCall.start_ms as number).toBeLessThanOrEqual(modelCall.end_ms as number);
    expect(modelCall.attrs).toMatchObject({ task_id: expect.any(String), surface: 'background' });
    expect(conn.ofType('span').some((span) => span.name === 'model_call' && (span.attrs as { surface: string; kind: string }).surface === 'frontend')).toBe(true);
    expect(conn.ofType('span').some((span) => span.name === 'tool_exec' && (span.attrs as { surface: string }).surface === 'frontend')).toBe(true);
    // 逐回合首响（D25）：这条链路里模型对用户那句话的首个反应是 tool_call、口播由回填触发 → 没有 first_response；
    // 旧「回填完成 → 首个 spoken token」只作 planning{backfill_to_speech}，不再是 model_call（否则与逐回合窗口重叠、平台双重扣减）
    const kinds = conn.ofType('span').map((span) => (span.attrs as { kind?: string }).kind);
    expect(kinds).not.toContain('first_response');
    expect(conn.ofType('span').some((span) => span.name === 'planning' && (span.attrs as { phase: string }).phase === 'backfill_to_speech')).toBe(true);

    // ⑤ 口播：audio.out 为 24k s16le（桩每拍 200ms）；回合边界成对、同 segment_id；final 转写含结论；状态经过 speak
    const audio = conn.ofType('audio.out')[0]!;
    expect(Buffer.from(String(audio.pcm), 'base64').length).toBe((24_000 / 1000) * 200 * 2);
    expect(typeof audio.t_ms).toBe('number');
    const start = conn.ofType('speech.start')[0]!;
    const end = conn.ofType('speech.end').find((frame) => frame.segment_id === start.segment_id);
    expect(end).toBeDefined();
    expect(conn.types().indexOf('speech.start')).toBeLessThan(conn.types().indexOf('speech.end'));
    expect(finalTranscript()).toMatchObject({ segment_id: start.segment_id });
    expect(conn.ofType('state').map((frame) => frame.state)).toContain('speak');
    expect(conn.ofType('error')).toHaveLength(0);

    // ⑥ 平台关会话：bye{usage} → 连接关闭 → 退出码 0；语音模型连接随之关闭
    conn.send({ type: 'control', action: 'close' });
    const bye = await waitFor('bye', () => conn.ofType('bye')[0]);
    expect(bye.usage).toMatchObject({ input_frames: framesSent, tool_calls: 1, session_id: 'ses_test' });
    expect((bye.usage as { output_ms: number }).output_ms).toBeGreaterThan(0);
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.OK, reason: 'platform_close' });
    await waitFor('平台侧连接关闭', () => (conn.closed ? true : undefined));
    await waitFor('语音模型连接关闭', () => (o5.openConnectionCount() === 0 ? true : undefined));
  }, 60_000);

  it('逐回合前台首响：用户说完（入站帧能量 VAD）→ 该回合 speech.start 报一条 model_call{surface:frontend,kind:first_response,segment_id}', async () => {
    // 桩 O5 不等回填、从第 8 拍起剧本口播（两段 slot_eos + 一拍 turn_eos）：推流 15 ms 一帧，1 秒正弦（10 帧）后全静音，
    // 到第 80 帧至少过了 1 s 墙钟，VAD 挂起 500 ms 早已判出「说完」
    const o5 = await startO5Stub({ spokenScript: { texts: ['明天', '晴。'], onUnit: 8 } });
    cleanups.push(() => o5.close());
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url });
    ctx.evalBridge.start({ url: hub.url });
    const conn = await hub.waitConn(0);
    await waitFor('hello', () => conn.ofType('hello')[0]);
    await pumpUntil(conn, '剧本口播回合结束', () => conn.ofType('speech.end').length > 0);
    const start = conn.ofType('speech.start')[0]!;
    const firstResponses = conn.ofType('span').filter((span) => span.name === 'model_call' && (span.attrs as { kind?: string }).kind === 'first_response');
    expect(firstResponses).toHaveLength(1);
    const span = firstResponses[0]!;
    expect(span.attrs).toMatchObject({ surface: 'frontend', kind: 'first_response', segment_id: start.segment_id, turn: expect.any(Number) });
    expect(span.end_ms).toBe(start.t_ms); // 终点 = 该回合首个 spoken delta
    expect(span.start_ms as number).toBeLessThan(span.end_ms as number);
    expect(span.start_ms as number).toBeGreaterThan(0); // 起点 = 用户最后一个有声帧到达时刻（1 s 正弦之后）
    expect(conn.ofType('span').some((span) => (span.attrs as { kind?: string }).kind === 'first_tool_call')).toBe(false);
    conn.send({ type: 'control', action: 'close' });
    const bye = await waitFor('bye', () => conn.ofType('bye')[0]);
    expect(bye.usage).toMatchObject({ first_responses: 1, user_speech_segments: 1, turns: 1 });
    expect((await ctx.evalBridge.whenFinished()).code).toBe(EVAL_BRIDGE_EXIT.OK);
  }, 30_000);

  it('text 帧走文本通道：bridge 回显为用户字幕 → transcript{role:user,final}', async () => {
    const o5 = await startO5Stub();
    cleanups.push(() => o5.close());
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const ctx = await createHarness({ o5Url: o5.url });
    ctx.evalBridge.start({ url: hub.url });
    const conn = await hub.waitConn(0);
    await waitFor('hello', () => conn.ofType('hello')[0]);
    await waitFor('语音会话建立', () => (o5.connectionCount() > 0 ? true : undefined));
    conn.send({ type: 'text', text: '你好，这是文本通道。' });
    const user = await waitFor('用户字幕', () => conn.ofType('transcript').find((frame) => frame.role === 'user'));
    expect(user).toMatchObject({ text: '你好，这是文本通道。', final: true });
    conn.send({ type: 'control', action: 'close' });
    expect((await ctx.evalBridge.whenFinished()).code).toBe(EVAL_BRIDGE_EXIT.OK);
  }, 30_000);

  it('语音模型未配置：会话被拒 → error 帧（code=unconfigured）+ bye，退出码 1', async () => {
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const ctx = await createHarness({});
    ctx.evalBridge.start({ url: hub.url });
    const conn = await hub.waitConn(0);
    const error = await waitFor('error 帧', () => conn.ofType('error')[0]);
    expect(error).toMatchObject({ code: 'unconfigured', message: expect.stringContaining('语音模型未配置') });
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.FATAL, reason: 'fatal:unconfigured' });
    expect(conn.ofType('bye')).toHaveLength(1);
  }, 30_000);

  it('平台侧断开：reconnect=false 直接退出码 3；reconnect=true 重连一次再发 hello、会话继续', async () => {
    const o5 = await startO5Stub();
    cleanups.push(() => o5.close());
    const hub = await startFakeHub();
    cleanups.push(() => hub.close());
    const lost = await createHarness({ o5Url: o5.url });
    lost.evalBridge.start({ url: hub.url, reconnect: false });
    const first = await hub.waitConn(0);
    await waitFor('hello', () => first.ofType('hello')[0]);
    first.ws.terminate();
    const outcome = await lost.evalBridge.whenFinished();
    expect(outcome.code).toBe(EVAL_BRIDGE_EXIT.CONNECTION_LOST);
    expect(outcome.reason).toContain('connection_lost');
    await lost.stop();

    const again = await createHarness({ o5Url: o5.url });
    again.evalBridge.start({ url: hub.url, reconnect: true });
    const conn1 = await hub.waitConn(1);
    await waitFor('hello #1', () => conn1.ofType('hello')[0]);
    conn1.ws.terminate();
    const conn2 = await hub.waitConn(2);
    await waitFor('hello #2', () => conn2.ofType('hello')[0], 5_000);
    conn2.send({ type: 'control', action: 'close' });
    const bye = await waitFor('bye', () => conn2.ofType('bye')[0]);
    expect(bye.usage).toMatchObject({ reconnects: 1 });
    expect((await again.evalBridge.whenFinished()).code).toBe(EVAL_BRIDGE_EXIT.OK);
  }, 30_000);

  it('缺少平台地址：不发起连接，退出码 2', async () => {
    const ctx = await createHarness({});
    const env = ctx.evalBridge.resolveOptions();
    expect(env.url).toBe('');
    ctx.evalBridge.start();
    expect(await ctx.evalBridge.whenFinished()).toEqual({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'missing_url' });
  });
});
