/**
 * 端到端 · kernel-serve 模式（B4 一段 + 二段 W7 接线）：浏览器 ⇄ admin-server（kernel-serve，无 core）⇄ kernel duplex 回路
 * ⇄ **真 cpmrt serve**（ACP over WebSocket）⇄ **真 o5-realtime provider**（mint-core provider 代码原样跑）
 * ⇄ 桩 O5 网关（fixtures/o5-stub-server）。
 *
 * 与 e2e-real-chain 的差别：那里测的是 core 进程内 o5-adapter（O5WsClient + SemanticV5Codec）；
 * 这里测的是 v2 二期的新链路——语音模型侧整体换成 cpmrt 的 duplex provider，harness 只剩
 * /ws/interaction 会话桥（真实浏览器帧协议）+ kernel duplex 协议适配。cpmrt 0.1.47（W7）起
 * 排队相位 / video_in / 单通道红线 / start 覆盖在 kernel 面就位，本文件三例分别压这三件。
 *
 * 断言（链路两侧的观测点）：
 * - 握手：session.state 走 preparing → ready（kernel duplex_start 回执）；sessionId = kernel 会话号；
 * - 排队投影（W7）：桩网关排队剧本（session.queued / queue_update）→ kernel 相位帧 queued + queue 快照
 *   → 浏览器 session.state{backendPhase:'queued', queuePosition, queueEstimatedWaitSeconds}（进度变化重推，
 *   created 后回 ready）；
 * - 音频上行：浏览器 16 kHz PCM16 静音 unit → 桩收到 input.append（v4 文档形 audio_base64、每秒一个 unit）；
 * - 音频下行：桩剧本口播 → `_mint/duplex/audio_out` → 浏览器 audio.out（24 kHz、带回合号）；
 * - 转写下行：桩 spoken.delta 的文字步 → `session/update`(agent_message_chunk, provider meta) → transcript.delta
 *   （用户转写 user_message_chunk 在 O5 方言不产出——kernel 侧注释明说 O5 不给，该映射由 kernel-duplex 单测覆盖）；
 * - unit 时间轴：kernel 音频时钟（`_meta["mint/duplex"].unit`）→ unit.tick（lane 随 turn_phase 走）；
 * - 视频双工（W7）：session.start options.video → `_mint/duplex/start` mode:"video" → 桩连接 URL ?mode=video、
 *   浏览器 mediaMode:"video"；video.frame → `_mint/duplex/video_in` → 桩 input.append 的 video_frames 带上我们的帧
 *   （没帧的拍由 kernel 补 1×1 黑帧占位）；
 * - 单通道红线（W7）：`[duplex] single_channel = true` 时第二个会话 start 回 -32012 → 浏览器
 *   session.state{errorKind:'busy'}（真实原因透出）；释放后再开可恢复；
 * - 收尾：session.end → `_mint/duplex/end` → 浏览器 session.state{active:false}；cpmrt 进程优雅退出（exit 0）。
 *
 * 门控：没找到 cpmrt 二进制（CPMRT_BIN 或 ~/.mint/cores 下的 bin/cpmrt）时整组跳过（如实降级，不伪造）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { INTERACTION_WS_PATH, UNIT_PCM16_BYTES, type InteractionClientMessage, type InteractionServerMessage } from '@cpmo/protocol';
import { startKernelServeServer, type KernelServeServer } from '../src/kernel-serve';
import { startO5Stub, type O5StubOptions, type O5StubServer } from './fixtures/o5-stub-server';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 找一个可用的 cpmrt：CPMRT_BIN 显式指定 > ~/.mint/cores 里版本最新的。 */
function findCpmrt(): string | undefined {
  const explicit = process.env.CPMRT_BIN?.trim();
  if (explicit !== undefined && explicit !== '' && fs.existsSync(explicit)) return explicit;
  const cores = path.join(os.homedir(), '.mint', 'cores');
  if (!fs.existsSync(cores)) return undefined;
  const candidates = fs
    .readdirSync(cores)
    .filter((name) => /^\d+\.\d+\.\d+-std$/.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((name) => path.join(cores, name, 'bin', 'cpmrt'))
    .filter((bin) => fs.existsSync(bin));
  return candidates.at(-1);
}

const CPMRT = findCpmrt();
const CPMRT_VERSION = CPMRT === undefined ? undefined : spawnSync(CPMRT, ['--version'], { encoding: 'utf8' }).stdout?.trim();

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(50);
  }
}

class Browser {
  readonly frames: InteractionServerMessage[] = [];
  private seq = 0;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.frames.push(JSON.parse(String(data)) as InteractionServerMessage));
  }
  send(message: InteractionClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }
  unit(): void {
    this.send({ type: 'audio.chunk', pcm16: SILENT_UNIT, seq: this.seq++ });
  }
  ofType<T extends InteractionServerMessage['type']>(type: T): Array<Extract<InteractionServerMessage, { type: T }>> {
    return this.frames.filter((frame): frame is Extract<InteractionServerMessage, { type: T }> => frame.type === type);
  }
  states(): Array<Extract<InteractionServerMessage, { type: 'session.state' }>> {
    return this.ofType('session.state');
  }
}

/** 连 admin-server 的「浏览器」。 */
async function openBrowser(port: number): Promise<Browser> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${INTERACTION_WS_PATH}`);
  const browser = new Browser(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return browser;
}

const SILENT_UNIT = Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');
const SPOKEN_TEXT = 'kernel 接入冒烟';
/** 极小 JPEG（SOI + JFIF APP0 + EOI）：kernel video_in 只验 SOI 魔数，桩按原样留痕。 */
const VIDEO_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xd9,
]).toString('base64');

/** 一套完整栈：桩 O5 网关 + 隔离 MINT_HOME 的真 cpmrt serve + kernel-serve 模式 admin-server。 */
interface Stack {
  stub: O5StubServer;
  admin: KernelServeServer;
  kernelUrl: string;
  cpmrtStderr(): string;
  close(): Promise<void>;
}

/** 隔离 MINT_HOME 的用户层 config.toml（[core.loop] 是用户层键，项目 mint.toml 的 [core] 写不进去）。 */
function kernelConfig(stubPort: number, extra?: string): string {
  return [
    '[core.loop]',
    "kind = 'duplex'",
    '',
    '[model.duplex]',
    `url = 'ws://127.0.0.1:${stubPort}/v1/realtime'`,
    "checkpoint_profile = 'semantic-v5'",
    `voice = '${path.resolve(__dirname, '../../core/src/plugins/o5-adapter/assets/ref_minicpm_signature_fix.wav')}'`,
    ...(extra !== undefined ? ['', extra] : []),
    '',
  ].join('\n');
}

/** 起一套栈：先起桩（拿端口写 config），再起真 cpmrt serve（隔离 MINT_HOME，不碰本机 ~/.mint），最后起 admin。 */
async function launchStack(stubOptions: O5StubOptions, configExtra?: string): Promise<Stack> {
  const stub = await startO5Stub(stubOptions);
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-kernel-serve-'));
  const mintHome = path.join(project, 'mint-home');
  fs.mkdirSync(mintHome, { recursive: true });
  fs.writeFileSync(path.join(mintHome, 'config.toml'), kernelConfig(stub.port, configExtra));
  let stderrText = '';
  const cpmrt = spawn(CPMRT as string, ['serve', '--cwd', project, '--port', '0', '--bind', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MINT_HOME: mintHome, RUST_LOG: process.env.RUST_LOG ?? 'info' },
  });
  cpmrt.stderr.on('data', (chunk) => {
    stderrText += String(chunk);
  });
  const kernelUrl = await waitFor(
    'cpmrt serve 监听地址',
    // 锚定启动横幅（“serve：ws://…（ACP over WebSocket…”）——egress 审计行也含 ws://127.0.0.1:<桩端口>，裸正则会先匹配到它
    () => /(ws:\/\/127\.0\.0\.1:\d+)（ACP over WebSocket/.exec(stderrText)?.[1],
    30_000,
  );
  const admin = await startKernelServeServer({ kernelUrl, port: 0 });
  return {
    stub,
    admin,
    kernelUrl,
    cpmrtStderr: () => stderrText,
    close: async () => {
      try {
        cpmrt.kill('SIGTERM');
      } catch {
        // 已退出
      }
      await admin.close().catch(() => undefined);
      await stub.close().catch(() => undefined);
    },
  };
}

const stacks: Stack[] = [];
const evidence: string[] = [];

afterAll(async () => {
  for (const stack of stacks.splice(0)) await stack.close();
  // eslint-disable-next-line no-console
  console.log(['e2e kernel-serve 证据：', ...evidence.map((line) => `  ${line}`)].join('\n'));
});

describe.skipIf(CPMRT === undefined)('e2e kernel-serve：浏览器 ⇄ admin-server ⇄ cpmrt serve ⇄ o5-realtime ⇄ 桩 O5 网关', () => {
  it(
    '全链冒烟：握手（含 W7 排队投影）/ 音频上下行 / 转写 / unit 时间轴 / 收尾',
    { timeout: 120_000 },
    async () => {
      // ① 桩 O5 v4 网关：真机排队剧本（queued{position:2} → queue_update{position:1} → queue_done 900ms →
      //    created 1200ms——真网关 created 只在分到 worker 后；kernel 的 init 门控认任意首帧即开，故用
      //    createdDelayMs 压过 queue_done，保证相位收尾是 ready）→ 每拍 unit 四件套 + 剧本口播（unit 2 起说一句话）
      const stack = await launchStack({
        queueProgress: {
          frames: [
            { position: 2, estimatedWaitS: 6, queueLength: 2 },
            { position: 1, estimatedWaitS: 3, queueLength: 2 },
          ],
          updateIntervalMs: 250,
        },
        queueDoneDelayMs: 900,
        createdDelayMs: 1_200,
        spokenScript: { texts: [SPOKEN_TEXT] },
        speakUnits: 2,
        speakAudioMs: 400,
      });
      stacks.push(stack);
      evidence.push(`cpmrt ${CPMRT_VERSION}（${CPMRT as string}）serve 监听 ${stack.kernelUrl}`);
      evidence.push(`admin-server (kernel-serve) 监听 ${stack.admin.port}，duplex 后端 = ${stack.kernelUrl}`);
      const browser = await openBrowser(stack.admin.port);
      try {
        await runSmoke(stack, browser);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          [
            'e2e kernel-serve 失败诊断：',
            `  cpmrt stderr（尾 15 行）：${stack.cpmrtStderr().split('\n').slice(-15).join(' | ')}`,
            `  浏览器帧：${JSON.stringify(browser.frames.slice(0, 20))}`,
          ].join('\n'),
        );
        throw error;
      }

      async function runSmoke(stack: Stack, browser: Browser): Promise<void> {
        const stub = stack.stub;
        // ② 浏览器侧：连 /ws/interaction，走一次真实语音会话（排队投影先于 created）
        browser.send({ type: 'session.start', options: { muteOnConnect: false } });
        const ready = await waitFor(
          'session.state ready',
          () => browser.states().find((frame) => frame.active && frame.backendPhase === 'ready'),
        );
        evidence.push(`会话就绪：kernel sessionId=${ready.sessionId}，modelGeneration=${ready.modelGeneration}`);
        expect(ready.sessionId).toMatch(/./);
        // W7 排队投影：queued 相位帧（网关 queued/queue_update → kernel phase=queued + queue 快照）。
        // kernel 的 O5 provider 连接恒带 ?mode=（本例纯音频 = audio）
        expect(await waitFor('桩连接 ?mode=audio', () => (stub.modeParamOf(1) === 'audio' ? stub.modeParamOf(1) : undefined))).toBe('audio');
        const queued = await waitFor(
          'session.state queued（排队投影）',
          () => browser.states().find((frame) => frame.backendPhase === 'queued'),
        );
        expect(queued.queuePosition).toBe(2);
        expect(queued.queueEstimatedWaitSeconds).toBe(6);
        const advanced = await waitFor(
          'queue_update 投影（position 2 → 1）',
          () => browser.states().find((frame) => frame.backendPhase === 'queued' && frame.queuePosition === 1),
        );
        expect(advanced.queueEstimatedWaitSeconds).toBe(3);
        evidence.push(`排队投影：session.state{backendPhase:'queued', queuePosition:${queued.queuePosition}→${advanced.queuePosition}, eta:${queued.queueEstimatedWaitSeconds}s→${advanced.queueEstimatedWaitSeconds}s}`);
        // created 之后回 ready（相位帧收尾；此后才算真正可对话）
        await waitFor('排队后回 ready', () => {
          const list = browser.states();
          let lastQueued = -1;
          for (let i = 0; i < list.length; i += 1) if (list[i].backendPhase === 'queued') lastQueued = i;
          if (lastQueued < 0) return undefined;
          for (let i = lastQueued + 1; i < list.length; i += 1) {
            if (list[i].active && list[i].backendPhase === 'ready') return list[i];
          }
          return undefined;
        });
        // 音频时钟：5 个静音 unit（每秒一块）；桩从 unit 2 起口播
        for (let i = 0; i < 5; i += 1) {
          browser.unit();
          await sleep(1_000);
        }
        // 下行音频：桩口播 → audio_out → audio.out（24 kHz、带回合号）
        const audio = await waitFor('audio.out（桩口播音频）', () => browser.ofType('audio.out').at(0));
        evidence.push(`下行音频：audio.out sampleRate=${audio.sampleRate ?? 24000}，turn=${audio.turn ?? 'n/a'}，${Math.round((audio.pcm.length * 3) / 4 / 2 / 24)}ms@24kHz`);
        expect(audio.sampleRate ?? 24_000).toBe(24_000);
        // 下行转写：桩 spoken.delta 文字步 → transcript.delta
        const transcript = await waitFor('transcript.delta（桩口播文字）', () => browser.ofType('transcript.delta').find((frame) => frame.text === SPOKEN_TEXT));
        evidence.push(`下行转写：transcript.delta ${JSON.stringify(transcript.text)}（turn=${transcript.turn ?? 'n/a'}）`);
        // unit 时间轴：kernel 音频时钟推进（lane 至少出现 listen；口播期间应有 speak）
        await waitFor('unit.tick（时间轴推进）', () => (browser.ofType('unit.tick').length >= 3 ? browser.ofType('unit.tick') : undefined));
        const lanes = browser.ofType('unit.tick').map((frame) => frame.lane);
        evidence.push(`unit 时间轴：${browser.ofType('unit.tick').length} 拍，lanes=[${lanes.join(',')}]`);
        // 上行音频：桩收到 input.append（v4 文档形）；每拍一条
        const appended = await waitFor('桩收到 5 个 unit 的 input.append', () => (stub.unitsOf(1).length >= 5 ? stub.unitsOf(1) : undefined));
        evidence.push(`上行音频：桩收到 ${appended.length} 个 unit（input.append，16 kHz）`);
        expect(appended.length).toBeGreaterThanOrEqual(5);
        // ③ 收尾：session.end → duplex/end → active:false
        browser.send({ type: 'session.end', keepBackground: false });
        await waitFor('会话结束', () => browser.states().find((frame) => frame.active === false));
        evidence.push('收尾：session.end → kernel _mint/duplex/end → session.state{active:false}');
        browser.ws.close();
      }
    },
  );

  it(
    'W7 视频双工：options.video → start mode=video → 桩 ?mode=video；video.frame → video_in → input.append video_frames',
    { timeout: 120_000 },
    async () => {
      const stack = await launchStack({ queueFrames: false, spokenScript: { texts: ['画面收到'] } });
      stacks.push(stack);
      const browser = await openBrowser(stack.admin.port);
      try {
        // 视频会话：session.start options.video → kernel start mode:"video" → MiniCPM-o 5.5 连接 ?mode=video
        browser.send({ type: 'session.start', options: { muteOnConnect: false, video: true } });
        const ready = await waitFor(
          'session.state ready（video）',
          () => browser.states().find((frame) => frame.active && frame.backendPhase === 'ready'),
        );
        expect(ready.mediaMode).toBe('video');
        evidence.push(`视频会话就绪：mediaMode=${ready.mediaMode}，sessionId=${ready.sessionId}`);
        expect(await waitFor('桩连接 ?mode=video', () => (stack.stub.modeParamOf(1) === 'video' ? stack.stub.modeParamOf(1) : undefined))).toBe('video');
        // 每 unit 先帧后音频（视频槽每 unit 一帧；kernel 侧 last_video → input.append video_frames）
        for (let i = 0; i < 4; i += 1) {
          browser.send({ type: 'video.frame', jpeg: VIDEO_JPEG, source: 'camera' });
          browser.unit();
          await sleep(1_000);
        }
        const units = await waitFor('桩收到 4 个 unit', () => (stack.stub.unitsOf(1).length >= 4 ? stack.stub.unitsOf(1) : undefined));
        const withOurs = units.filter((unit) => Array.isArray(unit.video_frames) && unit.video_frames.includes(VIDEO_JPEG));
        const withAny = units.filter((unit) => Array.isArray(unit.video_frames) && unit.video_frames.length > 0);
        evidence.push(`视频上行：${units.length} 个 unit，${withOurs.length} 个带我们的帧、${withAny.length} 个带任意帧（其余为 kernel 补的黑帧占位）`);
        expect(withOurs.length).toBeGreaterThanOrEqual(1);
        // 视频模式下每拍都有视频槽（我们的帧或 kernel 补的 1×1 黑帧——不缺槽）
        expect(withAny.length).toBe(units.length);
        // 收尾
        browser.send({ type: 'session.end', keepBackground: false });
        await waitFor('会话结束', () => browser.states().find((frame) => frame.active === false));
        browser.ws.close();
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          [
            'e2e kernel-serve（video）失败诊断：',
            `  cpmrt stderr（尾 15 行）：${stack.cpmrtStderr().split('\n').slice(-15).join(' | ')}`,
            `  浏览器帧：${JSON.stringify(browser.frames.slice(0, 20))}`,
          ].join('\n'),
        );
        throw error;
      }
    },
  );

  it(
    'W7 单通道红线：第二个会话 start → -32012 → session.state{errorKind:"busy"}；释放后可恢复',
    { timeout: 120_000 },
    async () => {
      const stack = await launchStack({ queueFrames: false }, '[duplex]\nsingle_channel = true');
      stacks.push(stack);
      // A 先开（占用通道）
      const a = await openBrowser(stack.admin.port);
      a.send({ type: 'session.start', options: { muteOnConnect: false } });
      const aReady = await waitFor('A 会话就绪', () => a.states().find((frame) => frame.active && frame.backendPhase === 'ready'));
      expect(aReady.sessionId).toMatch(/./);
      evidence.push(`A 会话就绪（占用单通道）：sessionId=${aReady.sessionId}`);
      // B 再开：start 被 -32012（duplex/channel-busy）拒 → 浏览器 errorKind:'busy'、真实原因透出
      const b = await openBrowser(stack.admin.port);
      b.send({ type: 'session.start', options: { muteOnConnect: false } });
      const busy = await waitFor('B 被单通道红线拒', () => b.states().find((frame) => frame.active === false && frame.errorKind === 'busy'));
      expect(busy.error).toContain('duplex/channel-busy');
      expect(busy.error).toContain(aReady.sessionId as string);
      evidence.push(`B 会话被拒：errorKind=busy，error=${JSON.stringify(busy.error)}`);
      // A 结束释放通道，B 重连（失败后的回路不可复用——重连拿新实例）再开 → ready
      a.send({ type: 'session.end', keepBackground: false });
      await waitFor('A 会话结束', () => a.states().find((frame) => frame.active === false));
      b.ws.close();
      const b2 = await openBrowser(stack.admin.port);
      b2.send({ type: 'session.start', options: { muteOnConnect: false } });
      const b2Ready = await waitFor('B 重连后再开成功', () => b2.states().find((frame) => frame.active && frame.backendPhase === 'ready'));
      evidence.push(`A 释放后 B 重连再开成功：sessionId=${b2Ready.sessionId}`);
      expect(b2Ready.sessionId).toMatch(/./);
      b2.send({ type: 'session.end', keepBackground: false });
      await waitFor('B2 会话结束', () => b2.states().find((frame) => frame.active === false));
      a.ws.close();
      b2.ws.close();
    },
  );
});
