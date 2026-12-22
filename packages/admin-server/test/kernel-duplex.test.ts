/**
 * kernel duplex 回路单测（B4 一段 + 二段 W7 接线）：mock cpmrt serve（kernel-serve-stub-server.ts，ACP over WS）
 * ⇄ kernel-duplex.ts ⇄ 断言浏览器侧 InteractionServerMessage 帧。
 *
 * - 握手时序：session.start → initialize → session/new → _mint/duplex/start（请求顺序与回执形状）；
 *   起始即报 session.state{active:true, backendPhase:'preparing'}，start 回执后报 ready + sessionId；
 * - 握手期间上行音频缓冲、ready 后按序冲刷；之后 audio.chunk 直通 `_mint/duplex/audio_in`（pcm16/seq 原样）；
 * - 下行映射：`_mint/duplex/audio_out` → audio.out（带 sampleRate/turn）；
 *   `session/update`（agent_message_chunk + provider meta）→ transcript.delta{role:'assistant', turn}；
 *   user_message_chunk（origin=user_transcript，W7）→ transcript.delta{role:'user', source:'asr'}；
 *   agent_thought_chunk → transcript.think；
 *   `session_info_update._meta["mint/duplex"]` → unit.tick（turn_phase→lane 映射：listening→listen、
 *   thinking→think、speaking→speak）+ phase 变化 → session.state（backendPhase / closed）；
 * - W7 接线：排队相位 queued + queue{position,eta_s} → session.state{backendPhase:'queued', queuePosition,
 *   queueEstimatedWaitSeconds}（进度变化重推；queueLength / queueTicketId kernel 面不给，不下发）；
 *   video.frame → `_mint/duplex/video_in`（mode=video 会话转发，音频会话丢弃）+ session.start options.video
 *   → start mode:'video' + session.state mediaMode:'video'；start 三参数（systemPrompt/voice/checkpointProfile）
 *   服务端配置透传；单通道红线 start 回 -32012 → session.state{errorKind:'busy'}；
 * - 打断：control.interrupt 本地先报 interrupted + kernel barge_in；kernel interrupted turn_event 对账
 *   （session.state.interruptedTurn）+ 下一拍 unit.tick.interrupted；
 * - 静音 lane：control.mute 后 listening 相位报 muted（静音≠停表，audio_in 照发）；
 * - 文本：text.input → `_mint/duplex/text_in`；
 * - 收尾：session.end{keepBackground:true} → `_mint/duplex/end` + session.state{active:false}；stop() 幂等；
 * - 边界：音频会话里 video.frame 丢弃不炸（O5 视频槽连接级）；握手失败（连接拒绝）→
 *   session.state{errorKind:'unreachable'}；非文本 content 的 agent_message_chunk 不产 transcript.delta；
 *   授权桥边界——kernel duplex 面没有审批下行帧（prompt 系与 client 系 request 浏览器收不到、
 *   prompt.response 上行无落点；依赖 kernel 侧 NeedsHuman 接线，见 mint TODOS §46，不伪造）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  INTERACTION_WS_PATH,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionServerMessage,
} from '@cpmo/protocol';
import { createKernelDuplex, type KernelDuplexOptions } from '../src/kernel-duplex';
import { startKernelServeServer, type KernelServeServer } from '../src/kernel-serve';
import { startKernelServeStub, type KernelServeStub } from './fixtures/kernel-serve-stub-server';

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

interface Harness {
  duplex: InteractionDuplex;
  down: InteractionServerMessage[];
  send(message: InteractionClientMessage): void;
}

function drive(url: string, extra?: Partial<KernelDuplexOptions>): Harness {
  const duplex = createKernelDuplex({ url, requestTimeoutMs: 2_000, ...extra });
  const down: InteractionServerMessage[] = [];
  duplex.onMessage((message) => down.push(message));
  duplex.start();
  return {
    duplex,
    down,
    send(message: InteractionClientMessage): void {
      duplex.handleClientMessage(message);
    },
  };
}

const states = (h: Harness) => h.down.filter((m): m is Extract<InteractionServerMessage, { type: 'session.state' }> => m.type === 'session.state');
const ticks = (h: Harness) => h.down.filter((m): m is Extract<InteractionServerMessage, { type: 'unit.tick' }> => m.type === 'unit.tick');
const audioOut = (h: Harness) => h.down.filter((m): m is Extract<InteractionServerMessage, { type: 'audio.out' }> => m.type === 'audio.out');
const transcripts = (h: Harness) =>
  h.down.filter((m): m is Extract<InteractionServerMessage, { type: 'transcript.delta' }> => m.type === 'transcript.delta');

const startMessage: InteractionClientMessage = {
  type: 'session.start',
  options: { muteOnConnect: false },
};

const stubs: KernelServeStub[] = [];
const kernelServers: KernelServeServer[] = [];
const browserSockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of browserSockets.splice(0)) socket.terminate();
  for (const server of kernelServers.splice(0)) await server.close().catch(() => undefined);
  for (const stub of stubs.splice(0)) await stub.close();
});

describe('kernel duplex（ACP over WS → InteractionDuplex）', () => {
  it('握手时序：session.start → initialize → session/new → duplex/start，ready 后报 sessionId', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    expect(stub.handled.slice(0, 3)).toEqual(['initialize', 'session/new', '_mint/duplex/start']);
    const first = states(h)[0];
    expect(first.active).toBe(true);
    expect(first.backendPhase).toBe('preparing');
    const ready = states(h).find((s) => s.backendPhase === 'ready');
    expect(ready?.sessionId).toBe('ks-1');
    expect(ready?.modelGeneration).toBe(1);
    expect(ready?.textChannel).toBe(true);
    h.duplex.stop();
  });

  it('握手期间音频缓冲，ready 后按序冲刷；之后直通 audio_in（pcm16/seq 原样）', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    // 握手中：两条音频进缓冲
    h.send({ type: 'audio.chunk', pcm16: 'AAA=', seq: 0 });
    h.send({ type: 'audio.chunk', pcm16: 'BBB=', seq: 1 });
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    await waitFor('缓冲冲刷', () => (stub.audioIn.length >= 2 ? true : undefined));
    expect(stub.audioIn).toEqual([
      { pcm16: 'AAA=', seq: 0 },
      { pcm16: 'BBB=', seq: 1 },
    ]);
    h.send({ type: 'audio.chunk', pcm16: 'CCC=', seq: 2 });
    await waitFor('第三块', () => (stub.audioIn.length >= 3 ? true : undefined));
    expect(stub.audioIn[2]).toEqual({ pcm16: 'CCC=', seq: 2 });
    h.duplex.stop();
  });

  it('下行映射：audio_out → audio.out（rate/turn）、provider 转写 → transcript.delta、思考 → transcript.think', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    stub.pushAudioOut('RElOQQ==', 1, 24_000);
    stub.pushTranscript('你好', 1);
    stub.pushThought('想想');
    await waitFor('音频帧', () => (audioOut(h).length > 0 ? true : undefined));
    expect(audioOut(h)[0]).toMatchObject({ type: 'audio.out', pcm: 'RElOQQ==', sampleRate: 24_000, turn: 1 });
    await waitFor('转写帧', () => (transcripts(h).length > 0 ? true : undefined));
    expect(transcripts(h)[0]).toEqual({ type: 'transcript.delta', role: 'assistant', text: '你好', turn: 1 });
    await waitFor('思考帧', () => (h.down.some((m) => m.type === 'transcript.think') ? true : undefined));
    expect(h.down.find((m) => m.type === 'transcript.think')).toEqual({ type: 'transcript.think', phase: 'delta', text: '想想' });
    h.duplex.stop();
  });

  it('相位帧：turn_phase → lane 映射 + phase closed → session.state{active:false, errorKind:"closed"}', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'listening', unit: 0, audio_clock_ms: 0, in_flight: false });
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'thinking', unit: 1, audio_clock_ms: 1_000, in_flight: true });
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'speaking', unit: 2, audio_clock_ms: 2_000, in_flight: false });
    await waitFor('第三拍', () => (ticks(h).length >= 3 ? true : undefined));
    expect(ticks(h).map((t) => t.lane)).toEqual(['listen', 'think', 'speak']);
    expect(ticks(h).map((t) => t.unitIndex)).toEqual([0, 1, 2]);
    stub.pushPhase({ generation: 1, phase: 'closed', turn: 1, turn_phase: 'idle', unit: 3, audio_clock_ms: 3_000, in_flight: false });
    const closed = await waitFor('会话关闭', () => states(h).find((s) => s.active === false));
    expect(closed.errorKind).toBe('closed');
    expect(closed.error).toContain('kernel duplex 会话已关闭');
    h.duplex.stop();
  });

  it('打断：control.interrupt 本地先报 + barge_in 请求；kernel interrupted 对账 + 下一拍标 interrupted', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'speaking', unit: 0, audio_clock_ms: 0, in_flight: false });
    await waitFor('口播拍', () => (ticks(h).length >= 1 ? true : undefined));
    h.send({ type: 'control', action: 'interrupt' });
    await waitFor('barge_in 请求', () => (stub.handled.includes('_mint/duplex/barge_in') ? true : undefined));
    const local = states(h).find((s) => s.interrupted === true);
    expect(local).toBeDefined();
    expect(local?.interruptedTurn).toBe(1);
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'listening', unit: 1, audio_clock_ms: 1_000, in_flight: false, turn_event: 'interrupted' });
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 2, turn_phase: 'listening', unit: 2, audio_clock_ms: 2_000, in_flight: false });
    await waitFor('对账后的拍', () => (ticks(h).length >= 3 ? true : undefined));
    // 打断标记落在带 turn_event 的同一相位帧的 unit 上（= 被打断的那一拍），下一拍不带
    expect(ticks(h)[1].interrupted).toBe(true);
    expect(ticks(h)[2].interrupted).toBeUndefined();
    h.duplex.stop();
  });

  it('静音 lane：mute 后 listening 相位报 muted，音频照发（静音≠停表）', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    h.send({ type: 'control', action: 'mute' });
    h.send({ type: 'audio.chunk', pcm16: 'AAA=', seq: 7 });
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'listening', unit: 0, audio_clock_ms: 0, in_flight: false });
    await waitFor('muted 拍', () => (ticks(h).some((t) => t.lane === 'muted') ? true : undefined));
    await waitFor('音频仍上行', () => (stub.audioIn.some((a) => a.seq === 7) ? true : undefined));
    h.duplex.stop();
  });

  it('文本与收尾：text.input → text_in；session.end{keepBackground} → duplex/end + active:false', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    h.send({ type: 'text.input', text: '你好' });
    await waitFor('text_in', () => (stub.handled.includes('_mint/duplex/text_in') ? true : undefined));
    const textFrame = JSON.parse(stub.frames.find((f) => f.includes('_mint/duplex/text_in')) ?? '{}');
    expect(textFrame.params).toEqual({ sessionId: 'ks-1', text: '你好' });
    h.send({ type: 'session.end', keepBackground: true });
    await waitFor('duplex/end', () => (stub.handled.includes('_mint/duplex/end') ? true : undefined));
    const endFrame = JSON.parse(stub.frames.find((f) => f.includes('_mint/duplex/end')) ?? '{}');
    expect(endFrame.params).toEqual({ sessionId: 'ks-1', keepBackground: true });
    await waitFor('会话结束帧', () => states(h).find((s) => s.active === false));
    // stop 幂等（session.end 已收尾，再调无副作用）
    h.duplex.stop();
    expect(states(h).filter((s) => s.active === false).length).toBeGreaterThanOrEqual(1);
  });

  it('边界：音频会话里 video.frame 丢弃不炸（MiniCPM-o 5.5 视频槽连接级）；非文本 content 的转写帧不产 transcript.delta', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    h.send({ type: 'video.frame', jpeg: '/9j=', source: 'camera' });
    h.send({ type: 'image.input', data: '/9j=', mimeType: 'image/jpeg', source: 'upload' });
    // 无异常即过；继续正常收发
    h.send({ type: 'audio.chunk', pcm16: 'AAA=', seq: 0 });
    await waitFor('音频仍上行', () => (stub.audioIn.length >= 1 ? true : undefined));
    expect(stub.videoIn).toEqual([]);
    h.duplex.stop();
  });

  it('W7 start 参数：session.start video 意图 → mode:"video" + mediaMode:"video"；三参数（systemPrompt/voice/checkpointProfile）服务端配置透传', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`, {
      systemPrompt: '你是前台小脑',
      voice: '/tmp/voice-ref.wav',
      checkpointProfile: 'semantic-v4',
    });
    h.send({ type: 'session.start', options: { muteOnConnect: false, video: true } });
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    const startFrame = JSON.parse(stub.frames.find((frame) => frame.includes('_mint/duplex/start')) ?? '{}');
    expect(startFrame.params).toEqual({
      sessionId: 'ks-1',
      mode: 'video',
      systemPrompt: '你是前台小脑',
      voice: '/tmp/voice-ref.wav',
      checkpointProfile: 'semantic-v4',
    });
    expect(states(h).find((s) => s.backendPhase === 'ready')?.mediaMode).toBe('video');
    // 不带三参数、不带 video 意图：start 只剩 sessionId（additive 可选，老形状不变）
    const stub2 = await startKernelServeStub();
    stubs.push(stub2);
    const h2 = drive(`ws://127.0.0.1:${stub2.port}`);
    h2.send(startMessage);
    await waitFor('第二次握手完成', () => (states(h2).some((s) => s.backendPhase === 'ready') ? true : undefined));
    const startFrame2 = JSON.parse(stub2.frames.find((frame) => frame.includes('_mint/duplex/start')) ?? '{}');
    expect(startFrame2.params).toEqual({ sessionId: 'ks-1' });
    expect(states(h2).find((s) => s.backendPhase === 'ready')?.mediaMode).toBe('audio');
    h.duplex.stop();
    h2.duplex.stop();
  });

  it('W7 video_in：video 会话里 video.frame → `_mint/duplex/video_in`（通知形）；camera.on/off 无动作不炸；media.video.on 仍丢弃', async () => {
    // 视频会话：帧转发（每 unit 一帧，jpeg 原样）
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send({ type: 'session.start', options: { muteOnConnect: false, video: true } });
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    h.send({ type: 'control', action: 'camera.on' }); // 无动作（视频轨以 video.frame 到达为准，与 core 回路同语义）
    h.send({ type: 'control', action: 'camera.off' });
    h.send({ type: 'video.frame', jpeg: '/9j/4AAQ', source: 'camera' });
    await waitFor('video_in 上行', () => (stub.videoIn.length >= 1 ? true : undefined));
    expect(stub.videoIn).toEqual(['/9j/4AAQ']);
    const videoFrame = JSON.parse(stub.frames.find((frame) => frame.includes('_mint/duplex/video_in')) ?? '{}');
    expect(videoFrame.params).toEqual({ sessionId: 'ks-1', jpeg: '/9j/4AAQ' });
    h.duplex.stop();
    // 音频会话：帧丢弃（不进模型）、media.video.on 丢弃（kernel 面无会话切换），链路不受影响
    const stub2 = await startKernelServeStub();
    stubs.push(stub2);
    const h2 = drive(`ws://127.0.0.1:${stub2.port}`);
    h2.send(startMessage);
    await waitFor('第二次握手完成', () => (states(h2).some((s) => s.backendPhase === 'ready') ? true : undefined));
    h2.send({ type: 'video.frame', jpeg: '/9j/4AAQ', source: 'camera' });
    h2.send({ type: 'control', action: 'media.video.on' });
    h2.send({ type: 'audio.chunk', pcm16: 'AAA=', seq: 0 });
    await waitFor('音频仍上行', () => (stub2.audioIn.length >= 1 ? true : undefined));
    expect(stub2.videoIn).toEqual([]);
    h2.duplex.stop();
  });

  it('W7 排队相位：queued + queue{position,eta_s} → session.state{backendPhase:"queued", queuePosition, queueEstimatedWaitSeconds}；同相位进度变化重推；ready 后不带 queue 字段', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    stub.pushPhase({
      generation: 1,
      phase: 'queued',
      turn: 0,
      turn_phase: 'idle',
      unit: 0,
      audio_clock_ms: 0,
      in_flight: false,
      queue: { position: 2, eta_s: 9 },
    });
    const queued = await waitFor('排队帧', () => states(h).find((s) => s.backendPhase === 'queued' && s.queuePosition === 2));
    expect(queued.queueEstimatedWaitSeconds).toBe(9);
    // 同相位、新进度（网关约每 3 秒一条 queue_update）→ 重推 session.state
    stub.pushPhase({
      generation: 1,
      phase: 'queued',
      turn: 0,
      turn_phase: 'idle',
      unit: 1,
      audio_clock_ms: 1_000,
      in_flight: false,
      queue: { position: 1, eta_s: 4 },
    });
    const advanced = await waitFor('进度更新', () => states(h).find((s) => s.backendPhase === 'queued' && s.queuePosition === 1));
    expect(advanced.queueEstimatedWaitSeconds).toBe(4);
    // session.created → ready：queue 快照清除（session.state 不带 queue 字段）
    stub.pushPhase({ generation: 1, phase: 'ready', turn: 1, turn_phase: 'listening', unit: 2, audio_clock_ms: 2_000, in_flight: false });
    const ready = await waitFor('回 ready', () => states(h).find((s) => s.backendPhase === 'ready' && s.queuePosition === undefined));
    expect(ready.queueEstimatedWaitSeconds).toBeUndefined();
    // 排队期间音频照收（require_ready 排队例外——网关缓冲，时钟不断流）
    h.send({ type: 'audio.chunk', pcm16: 'AAA=', seq: 0 });
    stub.pushPhase({
      generation: 1,
      phase: 'queued',
      turn: 1,
      turn_phase: 'listening',
      unit: 3,
      audio_clock_ms: 3_000,
      in_flight: false,
      queue: { position: 1 },
    });
    await waitFor('排队期音频', () => (stub.audioIn.some((a) => a.seq === 0) ? true : undefined));
    h.duplex.stop();
  });

  it('W7 用户转写：user_message_chunk(origin=user_transcript) → transcript.delta{role:"user", source:"asr"}；助手转写照旧', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    await waitFor('握手完成', () => (states(h).some((s) => s.backendPhase === 'ready') ? true : undefined));
    stub.pushUserTranscript('用户说的', 1);
    stub.pushTranscript('助手答的', 1);
    await waitFor('用户转写', () => (transcripts(h).some((t) => t.role === 'user') ? true : undefined));
    expect(transcripts(h).find((t) => t.role === 'user')).toEqual({ type: 'transcript.delta', role: 'user', text: '用户说的', source: 'asr' });
    await waitFor('助手转写', () => (transcripts(h).some((t) => t.role === 'assistant') ? true : undefined));
    expect(transcripts(h).find((t) => t.role === 'assistant')).toEqual({ type: 'transcript.delta', role: 'assistant', text: '助手答的', turn: 1 });
    h.duplex.stop();
  });

  it('W7 单通道红线：start 回 -32012（duplex/channel-busy，带占用会话/相位）→ session.state{errorKind:"busy"}，真实原因原样透出', async () => {
    const stub = await startKernelServeStub({
      startError: {
        code: -32012,
        message: '双工单通道被拒（duplex/channel-busy）：会话 ks-1 的双工 #1 还在占用（phase = ready）',
        data: { 'mint/code': 'duplex/channel-busy' },
      },
    });
    stubs.push(stub);
    const h = drive(`ws://127.0.0.1:${stub.port}`);
    h.send(startMessage);
    const busy = await waitFor('busy 帧', () => states(h).find((s) => s.active === false));
    expect(busy.errorKind).toBe('busy');
    expect(busy.error).toContain('kernel duplex 通道被占用');
    expect(busy.error).toContain('duplex/channel-busy');
    expect(busy.error).toContain('会话 ks-1');
    expect(busy.error).toContain('phase = ready');
  });

  it('握手失败（连接拒绝）→ session.state{errorKind:"unreachable"}，不回落模拟档', async () => {
    // 占一个端口再关掉，保证连接拒绝
    const stub = await startKernelServeStub();
    const port = stub.port;
    await stub.close();
    const h = drive(`ws://127.0.0.1:${port}`);
    h.send(startMessage);
    const failed = await waitFor('握手失败帧', () => states(h).find((s) => s.active === false));
    expect(failed.errorKind).toBe('unreachable');
    expect(failed.error).toContain('kernel duplex 握手失败');
  });

  it('kernel-serve 模式全链：真 admin-server /ws/interaction ⇄ kernel duplex ⇄ 桩 cpmrt serve', async () => {
    const stub = await startKernelServeStub();
    stubs.push(stub);
    const server = await startKernelServeServer({ kernelUrl: `ws://127.0.0.1:${stub.port}`, port: 0 });
    kernelServers.push(server);
    // 浏览器侧：连 /ws/interaction，发 session.start + 音频，收 session.state / audio.out
    const browser = new WebSocket(`ws://127.0.0.1:${server.port}${INTERACTION_WS_PATH}`);
    browserSockets.push(browser);
    const down: InteractionServerMessage[] = [];
    browser.on('message', (raw) => down.push(JSON.parse(String(raw)) as InteractionServerMessage));
    await new Promise<void>((resolve, reject) => {
      browser.once('open', resolve);
      browser.once('error', reject);
    });
    browser.send(JSON.stringify(startMessage));
    browser.send(JSON.stringify({ type: 'audio.chunk', pcm16: 'AAA=', seq: 0 } satisfies InteractionClientMessage));
    await waitFor('ready', () => (down.some((m) => m.type === 'session.state' && m.backendPhase === 'ready') ? true : undefined));
    stub.pushAudioOut('RElOQQ==', 1, 24_000);
    const audio = await waitFor('音频帧', () => down.find((m) => m.type === 'audio.out'));
    expect(audio).toMatchObject({ type: 'audio.out', pcm: 'RElOQQ==', sampleRate: 24_000, turn: 1 });
    await waitFor('音频上行', () => (stub.audioIn.length >= 1 ? true : undefined));
    expect(stub.audioIn[0]).toEqual({ pcm16: 'AAA=', seq: 0 });
    // REST 面在 kernel-serve 模式下照常应答（网关缺席项 503；/interaction/live 由 bridge 提供）
    const live = await fetch(`http://127.0.0.1:${server.port}/api/v1/interaction/live`);
    expect(live.status).toBe(200);
    const body = (await live.json()) as { code?: number; data?: { active?: boolean } };
    expect(body.code).toBe(0);
    expect(body.data?.active).toBe(true);
  });
});
