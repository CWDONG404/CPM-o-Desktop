/**
 * 端到端 · GPT-Live 前台（o5-adapter.dialect = gpt-live）：
 *   浏览器（ws 客户端）⇄ admin-server /ws/interaction ⇄ core interaction-bridge
 *     ⇄ o5-adapter（真实 O5WsClient + GptLiveCodec）⇄ 桩 GPT-Live（fixtures/gpt-live-stub-server，§1 实测帧形状）
 *     └ 委派（session.delegation.created → delegate_task）→ brain（真实 OpenAiLlmClient）⇄ 桩 LLM（fixtures/llm-stub-server）
 * 整栈经 startServer() 拉起，配置只走配置文件层；数据全落临时目录。写法照 e2e-real-chain.test.ts。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { INTERACTION_WS_PATH, OUTPUT_SAMPLE_RATE } from '@cpmo/protocol';
import type { InteractionClientMessage, InteractionServerMessage } from '@cpmo/protocol';
import { startServer, type StartedServer } from '../src/index';
import { DEFAULT_STUB_LLM_REPLY, messageText, startLlmStub } from './fixtures/llm-stub-server';
import { startGptLiveStub } from './fixtures/gpt-live-stub-server';

const E2E_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-e2e-live-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE', 'BRAIN_API_KEY', 'O5_BACKEND_TOKEN'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(E2E_ROOT, 'data');
process.env.CPM_DB_FILE = path.join(E2E_ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });
delete process.env.BRAIN_API_KEY;
delete process.env.O5_BACKEND_TOKEN;

const TOKEN = 'sk-stub-live-0123456789';
const API_KEY = 'e2e-test-key';
const CONCLUSION = DEFAULT_STUB_LLM_REPLY; // 「明天北京晴，最高 26 度。」
const USER_WORDS = ['帮我', '查一下', '明天', '北京', '的', '天气'];
const DELEGATE_MESSAGE = USER_WORDS.join('');
/** 128ms 16k PCM16 浏览器块（AudioWorklet 一块）。 */
const CHUNK_PCM16_B64 = Buffer.alloc(2048 * 2).toString('base64');

type FrameOf<T extends InteractionServerMessage['type']> = Extract<InteractionServerMessage, { type: T }>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(25);
  }
}

class BrowserClient {
  readonly frames: InteractionServerMessage[] = [];
  private seq = 0;
  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => this.frames.push(JSON.parse(String(data)) as InteractionServerMessage));
  }
  send(message: InteractionClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }
  sendChunk(): void {
    this.send({ type: 'audio.chunk', pcm16: CHUNK_PCM16_B64, seq: this.seq++ });
  }
  get chunksSent(): number {
    return this.seq;
  }
  ofType<T extends InteractionServerMessage['type']>(type: T): Array<FrameOf<T>> {
    return this.frames.filter((frame): frame is FrameOf<T> => frame.type === type);
  }
  firstActive(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.active);
  }
  firstError(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.errorKind !== undefined);
  }
  assistantText(): string {
    return this.ofType('transcript.delta')
      .filter((frame) => frame.role === 'assistant')
      .map((frame) => frame.text)
      .join('');
  }
  async hangUp(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close(1000);
    });
  }
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => this.ws.once('close', () => resolve()).terminate());
  }
}

/** 按浏览器节奏推 128ms 块（不必真等 128ms），直到条件成立或超时。 */
async function pumpUntil(browser: BrowserClient, label: string, done: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`推流等待超时（${timeoutMs}ms）：${label}`);
    browser.sendChunk();
    await sleep(30);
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

async function startStack(options: { liveUrl: string; token?: string; llmEndpoint?: string; video?: boolean }): Promise<{ browser: BrowserClient; server: StartedServer }> {
  const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, 'case-'));
  const configFile = path.join(caseDir, 'config.json');
  const config = {
    'o5-adapter': {
      backendWsUrl: options.liveUrl,
      dialect: 'gpt-live',
      standaloneEnabled: true, // 键入文字 → instructions.append 用例：总开关打开（默认关）
      ...(options.token !== undefined ? { backendToken: options.token } : {}),
      // 残留的 O5 配方（切到 gpt-live 前用过 O5）：不得混进 session.start
      systemSegments: ['<MiniCPM-o 5.5 训练壳原文>'],
      ttsPromptAudioPath: '/stub/ref.wav',
    },
    brain: { endpoint: options.llmEndpoint ?? 'http://127.0.0.1:9/v1', model: 'stub-model', apiKey: API_KEY, warmupEnabled: false },
    perception: { enabled: false },
  };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const appOptions = { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile };
  const server = track(await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions }));
  const ws = new WebSocket(`ws://127.0.0.1:${server.admin.port}${INTERACTION_WS_PATH}`);
  const browser = new BrowserClient(ws);
  cleanups.push(async () => {
    await browser.close();
    await waitFor('服务端交互连接清空', () => (server.admin.interactionWss.clients.size === 0 ? true : undefined), 3_000);
  });
  await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
  browser.send({ type: 'session.start', options: { muteOnConnect: false, ...(options.video === true ? { video: true } : {}) } });
  return { browser, server };
}

describe('e2e GPT-Live 前台（桩 GPT-Live + 桩 LLM，产品适配器全走生产路径）', () => {
  it('全闭环：session.start → 实时音频直发 → 委派 → 后台结论 → commentary.append → 口播 audio.out / 转写 → 打断 / 键入 → 关闭握手', async () => {
    const llm = track(await startLlmStub());
    const live = track(await startGptLiveStub({ token: TOKEN, userWords: USER_WORDS, delegationId: 'item_EY1N7uI74DaMf89JZ1oL2' }));
    const { browser } = await startStack({ liveUrl: live.url, token: TOKEN, llmEndpoint: llm.endpoint, video: true });

    // ① 会话建立；不支持视频 → 纯语音并如实提示；文本通道可用
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    expect([active.error, active.errorKind]).toEqual([undefined, undefined]);
    expect(active.mediaMode).toBe('audio');
    expect(active.textChannel).toBe(true);
    const videoNotice = await waitFor('视频降级提示', () => browser.ofType('session.rotation').find((frame) => frame.trigger === 'media'));
    expect(videoNotice).toMatchObject({ phase: 'failed', mediaMode: 'video' });
    expect(videoNotice.error).toContain('不支持视频');

    // ② 首帧 session.start：模型 / 音色 / 24k / client 委派；只有任务段 + 委派口径，没有工具面与 O5 配方
    const start = await waitFor('桩收到 session.start', () => live.framesOfType('session.start')[0]);
    expect(live.frames[0]?.frame.type).toBe('session.start');
    const session = start.session as Record<string, any>;
    expect(session.model).toBe('gpt-live-1');
    expect(session.audio).toEqual({ format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } });
    expect(session.delegation).toEqual({ type: 'client' });
    expect(session.instructions).toContain('交给后台');
    expect(session.instructions).not.toContain('MiniCPM-o 5.5 训练壳');
    expect(session.instructions).not.toContain('[委派协议');
    expect(JSON.stringify(start)).not.toContain('ref.wav');
    expect(start).not.toHaveProperty('tools');

    // ③ 推流 → 桩按剧本委派 → brain 调桩 LLM → 回填成 commentary（不包口播指令）
    await pumpUntil(browser, 'commentary.append', () => live.framesOfType('session.commentary.append').length > 0);
    const commentary = live.framesOfType('session.commentary.append')[0]!;
    expect(commentary.delegation_id).toBe('item_EY1N7uI74DaMf89JZ1oL2');
    expect(String(commentary.content)).toContain(CONCLUSION);
    expect(String(commentary.content)).not.toContain('请立即用一句话');
    const chat = llm.chatRequests().find((request) => request.body?.messages?.some((m) => m.role === 'user' && messageText(m).includes(DELEGATE_MESSAGE)));
    expect(chat, '后台拿到的委派 message = 用户字幕拼接').toBeDefined();
    const delegation = browser.ofType('delegation.update').find((update) => update.status === 'running');
    expect(delegation).toBeDefined();

    // ④ 桩口播结论 → 浏览器收到 24k audio.out 与助手转写（垫场句 + 结论）
    await pumpUntil(browser, '口播结论转写', () => browser.assistantText().includes(CONCLUSION));
    expect(browser.assistantText()).toContain('等我看看。');
    const audioOut = browser.ofType('audio.out');
    expect(audioOut.length).toBeGreaterThan(0);
    expect(audioOut.every((frame) => frame.sampleRate === OUTPUT_SAMPLE_RATE)).toBe(true);
    expect(audioOut.length).toBeLessThan(live.voicedFramesSent() + 7 * 3); // 空闲静音帧没有灌给浏览器

    // ⑤ 上行：浏览器块到达即直发（24k、偶数字节），1 秒 unit 照分帧（unit.tick），但 input.append 从不上 wire
    expect(live.framesOfType('input.append')).toHaveLength(0);
    const appends = live.framesOfType('session.input_audio.append');
    expect(appends.length).toBeGreaterThan(0);
    expect(appends.every((frame) => frame.even === true)).toBe(true);
    await pumpUntil(browser, 'unit.tick（凑满 1 秒 unit）', () => browser.ofType('unit.tick').length > 0);
    expect(live.framesOfType('input.append')).toHaveLength(0);
    // 上行时长守恒：16k 块插值成 24k 后时长不变（块尾最多差一个样本）
    expect(Math.abs(live.inputAudioMs() - browser.chunksSent * 128)).toBeLessThan(browser.chunksSent * 0.1);

    // ⑥ 打断 → instructions.append「立刻停下」；键入文字 → instructions.append「像用户说了这句一样回应」
    browser.send({ type: 'control', action: 'interrupt' });
    browser.send({ type: 'text.input', text: '顺便看看后天' });
    const instructions = await waitFor('两条 instructions.append', () => {
      const frames = live.framesOfType('session.instructions.append');
      return frames.length >= 2 ? frames : undefined;
    });
    expect(String(instructions[0]!.content)).toContain('立刻停下');
    expect(String(instructions[1]!.content)).toContain('顺便看看后天');

    // ⑦ 结束会话 → session.close → 桩回 session.closed 后断开
    browser.send({ type: 'session.end' });
    await browser.hangUp();
    await waitFor('桩收到 session.close', () => live.framesOfType('session.close')[0]);
    await waitFor('连接关闭', () => (live.openConnectionCount() === 0 ? true : undefined), 6_000);
  }, 60_000);

  it('Token 不对：握手 401，会话如实报「连不上」并带 401，不回落', async () => {
    const live = track(await startGptLiveStub({ token: TOKEN }));
    const { browser } = await startStack({ liveUrl: live.url, token: 'sk-wrong-0123456789' });
    const state = await waitFor('session.state(errorKind)', () => browser.firstError());
    expect(state).toMatchObject({ active: false, errorKind: 'unreachable' });
    expect(state.error).toContain('401');
    expect(live.rejectedHandshakes()).toBe(1);
    expect(live.frames).toHaveLength(0);
  }, 30_000);
});
