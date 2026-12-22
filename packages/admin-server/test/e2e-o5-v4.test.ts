/**
 * 端到端 · semantic-v4：浏览器 ⇄ admin-server ⇄ core（真实 o5-adapter + SemanticV4Codec）
 * ⇄ 桩 O5（fixtures/o5-stub-server 的 v4 分支）⇄ 桩 LLM。只有链路两端是桩，配置只走配置文件层，数据落临时目录。
 * - FC 会话：init 是 v4（protocol_version '4'、随包参考音频原字节 base64、decoding_policy）；unit 文档形 audio_base64 +
 *   sample_rate；回填 content 是字符串；键入文字 → input.standalone_event（下一拍回执）；wire 台账里 init 已摘要化；
 * - fc=false：init 额外带 system_prompt + voice 垫片，plain 下行照常口播；
 * - 部署只认 v4、产品还是 v3：session.closed 的诊断原文如实报给浏览器，并提示切到 semantic-v4；
 * - v4 真机 ACK 形状（committed 不带 input_id）：排队期丢帧之后、会话中途开视频换代（unit 号续接）之后都持续推进；
 * - 结束会话发 session.close，桩回 session.closed(client_closed) 后连接关闭；参考音频读不出来的报错带 errorField。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { INTERACTION_WS_PATH, UNIT_PCM16_BYTES } from '@cpmo/protocol';
import type { InteractionClientMessage, InteractionServerMessage } from '@cpmo/protocol';
import { startServer, type StartedServer } from '../src/index';
import { DEFAULT_STUB_LLM_REPLY, startLlmStub } from './fixtures/llm-stub-server';
import { startO5Stub } from './fixtures/o5-stub-server';

const E2E_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-e2e-v4-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE', 'BRAIN_API_KEY', 'O5_BACKEND_TOKEN'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(E2E_ROOT, 'data');
process.env.CPM_DB_FILE = path.join(E2E_ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });
delete process.env.BRAIN_API_KEY;
delete process.env.O5_BACKEND_TOKEN;

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';
const V4_CONFIG = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN, standaloneEnabled: true };
const TOOL_CALL_ID = 'call_e2e_v4';
const DELEGATE_CALL = { id: TOOL_CALL_ID, name: 'delegate_task', arguments: { message: '帮我查一下明天北京的天气' } };
const SILENT_UNIT = Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');
/** 1×1 JPEG（会话中途开视频用例：浏览器正采集的最近一帧）。 */
const FRAME_JPEG =
  '/9j/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AKoH/2Q==';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (b64: string): string => createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
type FrameOf<T extends InteractionServerMessage['type']> = Extract<InteractionServerMessage, { type: T }>;

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(25);
  }
}

class Browser {
  readonly frames: InteractionServerMessage[] = [];
  /** 每帧到达浏览器的时刻（与 frames 同序；与桩的 frames[].at 同一进程时钟）。 */
  readonly frameAt: number[] = [];
  private seq = 0;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.frames.push(JSON.parse(String(data)) as InteractionServerMessage);
      this.frameAt.push(Date.now());
    });
  }
  send(message: InteractionClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }
  unit(): void {
    this.send({ type: 'audio.chunk', pcm16: SILENT_UNIT, seq: this.seq++ });
  }
  ofType<T extends InteractionServerMessage['type']>(type: T): Array<FrameOf<T>> {
    return this.frames.filter((frame): frame is FrameOf<T> => frame.type === type);
  }
  active(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.active);
  }
  error(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.errorKind !== undefined);
  }
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => this.ws.once('close', () => resolve()).terminate());
  }
}

async function pumpUntil(browser: Browser, label: string, done: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`推流等待超时（${timeoutMs}ms）：${label}`);
    browser.unit();
    await sleep(120);
  }
}

const cleanups: Array<() => Promise<void>> = [];
function track<T extends { close(): Promise<void> }>(resource: T): T {
  cleanups.push(() => resource.close());
  return resource;
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});
afterAll(() => {
  fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function startStack(o5Url: string, o5Config: Record<string, unknown>, options: { llmEndpoint?: string; fc?: boolean } = {}) {
  const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, 'case-'));
  const configFile = path.join(caseDir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      'o5-adapter': { backendWsUrl: o5Url, ttsPromptAudioPath: '/stub/ref.wav', ...o5Config },
      brain: { endpoint: options.llmEndpoint ?? 'http://127.0.0.1:9/v1', model: 'stub-model', apiKey: 'e2e-test-key', warmupEnabled: false },
      // 开场引子默认开、会在 session.created 抢先注入一条 standalone（typed-1），打乱本文件对 standalone_event / 回执的精确断言；
      // 本文件测 v4 基础流程、不测开场引子（它另有 interaction-bridge-session-opener 专测），统一关掉。
      interaction: { sessionOpenerEnabled: false },
      perception: { enabled: false },
    }),
  );
  const appOptions = { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile };
  const server: StartedServer = track(await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions }));
  const browser = new Browser(new WebSocket(`ws://127.0.0.1:${server.admin.port}${INTERACTION_WS_PATH}`));
  cleanups.push(async () => {
    await browser.close();
    await waitFor('服务端交互连接清空', () => (server.admin.interactionWss.clients.size === 0 ? true : undefined), 3_000);
  });
  await new Promise<void>((resolve, reject) => browser.ws.once('open', () => resolve()).once('error', reject));
  browser.send({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
  return { browser, server };
}

describe('e2e · semantic-v4', () => {
  it('FC 会话：v4 init / 文档形 unit / 字符串回填 / standalone_event 回执，台账里 init 已摘要化', async () => {
    const llm = track(await startLlmStub());
    const speakText = (text: string): string => (text.includes(DEFAULT_STUB_LLM_REPLY) ? DEFAULT_STUB_LLM_REPLY : text);
    const o5 = track(await startO5Stub({ path: '/e/demo/v1/realtime', toolCall: DELEGATE_CALL, speakText, requireProtocolVersion: '4' }));
    const { browser, server } = await startStack(`${o5.url}?mode=audio`, V4_CONFIG, { llmEndpoint: llm.endpoint });
    const active = await waitFor('session.state(active)', () => browser.active());
    expect(active).toMatchObject({ textChannel: true });
    expect(browser.error()).toBeUndefined();

    // init：v4 信封、随包参考音频原字节（sha 不变）、decoding_policy
    const init = await waitFor('桩收到 init', () => o5.framesOfType('session.init')[0]);
    const payload = init.payload as Record<string, any>;
    expect(payload).toMatchObject({ protocol_version: '4', fc_duplex: true, config: { non_spoken_scheduling: 'quality', decoding_policy: 'constrained_decoding' } });
    const ref = payload.system.segments.find((segment: { kind: string }) => segment.kind === 'audio').audio;
    expect(ref).toMatchObject({ source: 'base64', format: 'wav' });
    expect(sha256(ref.data)).toBe(BUILTIN_SHA256);
    expect(sha256(payload.tts_prompt_audio.data)).toBe(BUILTIN_SHA256);
    expect(o5.protocolVersionOf(1)).toBe('4');

    // 委派闭环：口播出结论
    await pumpUntil(browser, '口播结论', () =>
      browser.ofType('transcript.delta').some((frame) => frame.role === 'assistant' && frame.text.includes(DEFAULT_STUB_LLM_REPLY)),
    );
    const unit = o5.unitsOf(1)[0]!;
    expect(unit).toMatchObject({ input_id: 'unit_001', sample_rate: 16_000 });
    expect(unit).not.toHaveProperty('audio');
    expect(Buffer.from(String(unit.audio_base64), 'base64').length).toBe((UNIT_PCM16_BYTES / 2) * 4);
    const toolResult = o5.framesOfType('input.tool_result').find((frame) => frame.tool_call_id === TOOL_CALL_ID);
    expect(typeof toolResult?.content).toBe('string');
    expect(String(toolResult?.content)).toContain(DEFAULT_STUB_LLM_REPLY);

    // 键入文字 → standalone_event（typed-1；content 带【用户文字输入】包装，裸文本模型多半不回），下一拍 unit.started 回执
    browser.send({ type: 'text.input', text: '顺便看看后天' });
    await waitFor('桩收到 standalone_event', () => (o5.standaloneEventsOf(1).length > 0 ? true : undefined));
    expect(o5.standaloneEventsOf(1)).toEqual([
      { content: '【用户文字输入】「顺便看看后天」。请当作用户在跟你说话，立刻口头回应。', eventId: 'typed-1' },
    ]);
    await pumpUntil(browser, 'standalone 回执', () =>
      o5.sent.some((frame) => frame.type === 'response.unit.started' && Array.isArray(frame.standalone_events)),
    );
    const receipt = o5.sent.find((frame) => frame.type === 'response.unit.started' && Array.isArray(frame.standalone_events));
    expect(receipt?.standalone_events).toEqual([{ event_id: 'typed-1' }]);

    // wire 台账：上行 init 的 base64 WAV 已摘要化（不落 ~520KB 原文）
    const rows = server.ctx.wireLedger.listEvents({ sessionId: active.sessionId!, eventType: 'session.init' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.eventJson).not.toContain(String(ref.data).slice(100, 400));
    expect(rows[0]!.eventJson.length).toBeLessThan(40_000);
    expect(browser.error()).toBeUndefined();
  }, 45_000);

  it('fc=false：init 带 system_prompt + voice 垫片（float32），plain 下行照常口播；文本通道关', async () => {
    const reply = '嗨，我是AI助手。';
    const o5 = track(await startO5Stub({ plainWhenFcOff: { text: reply, responseDone: true } }));
    const { browser } = await startStack(o5.url, V4_CONFIG, { fc: false });
    const active = await waitFor('session.state(active)', () => browser.active());
    expect(active).toMatchObject({ fcEnabled: false, textChannel: false });
    const init = await waitFor('桩收到 init', () => o5.framesOfType('session.init')[0]);
    const payload = init.payload as Record<string, any>;
    expect(payload).toMatchObject({ protocol_version: '4', fc_duplex: false, system: { tools: [] } });
    expect(typeof payload.system_prompt).toBe('string');
    expect(payload.system_prompt.length).toBeGreaterThan(0);
    // 6 秒 16k float32 = 384000 字节（WAV 是 PCM16：192KB）
    expect(Buffer.from(payload.voice.ref_audio_base64, 'base64').length).toBeGreaterThan(380_000);
    expect(Buffer.from(payload.voice.tts_ref_audio_base64, 'base64').length).toBeGreaterThan(380_000);
    await pumpUntil(browser, '口播转写', () => browser.ofType('transcript.delta').some((frame) => frame.role === 'assistant' && frame.text === reply));
    expect(browser.error()).toBeUndefined();
  }, 30_000);

  it('部署只认 v4、产品还是 v3：session.closed 的诊断原文如实报给浏览器，并提示切到 semantic-v4', async () => {
    const o5 = track(await startO5Stub({ requireProtocolVersion: '4' }));
    // 缺省协议已改成 semantic-v5：要测「产品还是 v3」这一档，夹具得显式钉住 v3
    const { browser } = await startStack(o5.url, { dialect: 'semantic-v3' });
    const state = await waitFor('session.state(errorKind)', () => browser.error());
    expect(state).toMatchObject({ active: false, errorKind: 'closed' });
    expect(state.error).toContain("requires protocol_version='4'");
    // 面向用户的文案里「方言」已统一改叫「协议」（配置键与内部类型仍是 dialect / WireDialect）
    expect(state.error).toContain(`提示：这是 v4 部署：把后端协议切到 semantic-v4，参考音频填本机 WAV 或 ${BUILTIN}`);
  }, 30_000);

  it('v4 参考音频读不出来：session.start 直接报 unconfigured，桩收不到连接', async () => {
    const o5 = track(await startO5Stub());
    const { browser } = await startStack(o5.url, { dialect: 'semantic-v4', ttsPromptAudioPath: '/no/such/ref.wav' });
    const state = await waitFor('session.state(errorKind)', () => browser.error());
    expect(state).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath' });
    expect(state.error).toContain('找不到本机文件 /no/such/ref.wav');
    await sleep(200);
    expect(o5.connectionCount()).toBe(0);
  }, 30_000);

  it('v4 真机 ACK 形状（committed 不带 input_id）：网关排队期丢帧之后 in-flight 照样释放，每拍持续上 wire', async () => {
    const o5 = track(
      await startO5Stub({
        committedWithoutInputId: true,
        queueDoneDelayMs: 1_500,
        queueProgress: { updateIntervalMs: 150, frames: [{ position: 2, estimatedWaitS: 20, queueLength: 2 }, { position: 1, estimatedWaitS: 8, queueLength: 1 }] },
      }),
    );
    const { browser } = await startStack(o5.url, { ...V4_CONFIG, queueDoneTimeoutMs: 500 });
    await waitFor('session.state(queued)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'queued'));
    for (let index = 0; index < 10; index += 1) {
      browser.unit();
      await sleep(60);
    }
    await waitFor('session.state(ready)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'ready'));
    // 排队中只留最近 3 个：服务端收到的 id 不连续（unit_001 在途，unit_002–007 丢了），之后照样逐拍推进
    await pumpUntil(browser, '丢帧之后继续上 wire', () => o5.unitCount(1) >= 10);
    const ids = o5.unitsOf(1).map((input) => input.input_id);
    expect(ids.slice(0, 4)).toEqual(['unit_001', 'unit_008', 'unit_009', 'unit_010']);
    expect(ids.slice(4, 6)).toEqual(['unit_011', 'unit_012']);
    expect(o5.sent.filter((frame) => frame.type === 'response.unit.committed').every((frame) => !('input_id' in frame))).toBe(true);
    expect(browser.error()).toBeUndefined();
  }, 30_000);

  it('v4 真机 ACK 形状：会话中途开视频换代（新连接 unit 号续接上一代、服务端 unit_index 从 0 起）之后照样推进', async () => {
    const o5 = track(await startO5Stub({ committedWithoutInputId: true }));
    const { browser } = await startStack(o5.url, V4_CONFIG);
    await waitFor('session.state(active)', () => browser.active());
    await pumpUntil(browser, '第 1 条连接推进几拍', () => o5.unitCount(1) >= 3);
    browser.send({ type: 'video.frame', jpeg: FRAME_JPEG, source: 'camera' });
    await sleep(50);
    browser.send({ type: 'control', action: 'media.video.on' });
    await pumpUntil(browser, '切换到视频会话', () => browser.ofType('session.rotation').some((frame) => frame.phase === 'switched'), 20_000);
    await pumpUntil(browser, '新连接持续推进', () => o5.unitCount(2) >= 6, 15_000);
    expect(o5.modeParamOf(2)).toBe('video');
    const lastOfFirst = Number(String(o5.unitsOf(1).at(-1)!.input_id).slice('unit_'.length));
    const ids = o5.unitsOf(2).map((input) => Number(String(input.input_id).slice('unit_'.length)));
    expect(ids[0]).toBeGreaterThan(lastOfFirst); // 续号：不是从 unit_001 重来
    expect(ids.every((id, index) => index === 0 || id === ids[index - 1]! + 1)).toBe(true);
    expect(browser.error()).toBeUndefined();
  }, 45_000);

  it('v4 结束会话：先发 session.close，桩回 session.closed(client_closed) 后关连接（共享 Worker 及时释放）', async () => {
    const o5 = track(await startO5Stub());
    const { browser, server } = await startStack(o5.url, V4_CONFIG);
    const active = await waitFor('session.state(active)', () => browser.active());
    await waitFor('session.state(ready)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'ready'));
    await pumpUntil(browser, '推进一拍', () => o5.unitCount(1) >= 1);
    browser.send({ type: 'session.end', keepBackground: false });
    await waitFor('模型连接已关闭', () => (o5.openConnectionCount() === 0 ? true : undefined), 3_000);
    expect(o5.framesOfType('session.close')).toEqual([{ type: 'session.close' }]);
    expect(o5.sent).toContainEqual({ type: 'session.closed', session_id: 'stub-sess-1', reason: 'client_closed' });
    // 关闭握手里迟到的 session.closed 按本会话落账（会话已结束、adapter 已清 sessionId，也不掉进伪会话 o5-adapter）
    await waitFor('台账记下 session.closed', () =>
      server.ctx.wireLedger.listEvents({ sessionId: active.sessionId!, eventType: 'session.closed' }).length > 0 ? true : undefined,
    );
    expect(server.ctx.wireLedger.listEvents({ sessionId: 'o5-adapter', eventType: 'session.closed' })).toEqual([]);
    expect(browser.error()).toBeUndefined();
  }, 30_000);

  it('冷启动追帧：created 晚到、上行压在 ACK 冷启动缓冲 → created 后照报准备中 + 进度，积压追平才报就绪；发给模型的 unit 一拍不少', async () => {
    const o5 = track(
      await startO5Stub({
        path: '/e/demo/v1/realtime',
        requireProtocolVersion: '4',
        committedWithoutInputId: true,
        createdDelayMs: 1_500,
        holdUnitsUntilCreated: true,
        unitProcessMs: 40, // 快速追帧
      }),
    );
    const { browser } = await startStack(`${o5.url}?mode=audio`, V4_CONFIG);
    await waitFor('session.state(active)', () => browser.active());
    // 等 created 的 1.5 秒里推 8 拍：unit_001 在途（桩压着不回），其余 7 拍压在产品侧 ACK 冷启动缓冲
    for (let index = 0; index < 8; index += 1) {
      browser.unit();
      await sleep(60);
    }
    const states = () => browser.ofType('session.state');
    const catchingUp = await waitFor('created 之后的追帧状态', () => states().find((frame) => frame.catchUp !== undefined));
    expect(catchingUp).toMatchObject({ active: true, backendPhase: 'preparing' });
    expect(catchingUp.catchUp!.units).toBeGreaterThanOrEqual(5);
    const ready = await waitFor('追平后的就绪', () => states().find((frame) => frame.backendPhase === 'ready'));
    expect(ready).not.toHaveProperty('catchUp');
    // 追平前不报就绪：第一帧 ready 到达时，桩已收到 ≥7 拍（8 拍里只剩 ≤1 拍排队）
    const readyAt = browser.frameAt[browser.frames.indexOf(ready)]!;
    const unitsBeforeReady = o5.frames.filter((entry) => entry.frame.type === 'input.append' && entry.at <= readyAt).length;
    expect(unitsBeforeReady).toBeGreaterThanOrEqual(7);
    expect(states().indexOf(ready)).toBeGreaterThan(states().indexOf(catchingUp));
    // 发给模型的帧不变：8 拍按序一拍不少（追帧只改对外宣布就绪的时机）
    await waitFor('8 拍都上了 wire', () => (o5.unitCount(1) >= 8 ? true : undefined));
    expect(o5.unitsOf(1).map((input) => input.input_id)).toEqual(Array.from({ length: 8 }, (_, index) => `unit_${String(index + 1).padStart(3, '0')}`));
    expect(browser.error()).toBeUndefined();
  }, 30_000);
});
