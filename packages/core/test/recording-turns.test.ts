/**
 * 录音按 spoken turn 聚合（guidebook ch2：`<|spoken_slot_eos|>` 只是本 unit 的片段结束、turn 未结束；
 * `<|spoken_turn_eos|>` 才是整个回合结束）。交互桥 + 录音插件真实接线：下行走 wire 帧（semantic-v3 codec 解码，
 * 形状同真机台账：每 unit 文字 delta → 音频 delta → spoken.end），上行走 audio.chunk（真实分帧出 unit + VAD）。
 * - slot_eos 不收、turn_eos 收（一回合一行：文字拼接、音频累加、unit 区间覆盖整段、turn 列 = 回合号）；
 * - 让位（slot_eos 后直接 listen）收、用户打断收（残留不进录音）、会话结束收；
 * - 用户插话切段：AI 前半 → 用户 → AI 后半（同一回合号）；
 * - TTS 音频尾巴并回所属回合那一行，不出空文字行；回合号变了先收上一段。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { OUTPUT_SAMPLE_RATE, UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as recordingPlugin from '../src/plugins/recording';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { pcm16ToFloat32Base64 } from '../src/plugins/o5-adapter/pcm';

type Duplex = ReturnType<Context['interactionBridge']['createDuplex']>;

const contexts: Context[] = [];
const roots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
let now = 1_791_110_719_434;

beforeEach(() => {
  now = 1_791_110_719_434;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * 录音插件按发行口径决定助手 WAV 带不带来源标识（aigl 块）。本套件缺省按「写标识」的发行版跑
 * （下面 wavBytes 的 aigl 断言据此成立）；不写标识那档由专门一例传 contentLabelling: false 覆盖。
 */
async function createHarness(
  options: { contentLabelling?: boolean } = {},
): Promise<{ ctx: Context; duplex: Duplex; root: string; sessionId: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rec-turns-'));
  roots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: '好的', toolCalls: [] }) } });
  ctx.plugin(recordingPlugin, { recordingsRoot: root, contentLabelling: options.contentLabelling ?? true });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  let sessionId: string | undefined;
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => {
    if (message.type === 'session.state' && message.sessionId !== undefined) sessionId = message.sessionId;
  });
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  if (sessionId === undefined) throw new Error('session not started');
  return { ctx, duplex, root, sessionId };
}

/** 每 unit 1 秒口播音频（24k PCM16 = 48000 字节）。 */
const UNIT_AUDIO_BYTES = OUTPUT_SAMPLE_RATE * 2;
const unitAudio = (bytes = UNIT_AUDIO_BYTES) => pcm16ToFloat32Base64(new Uint8Array(bytes));

/** 真机每 unit：文字 delta → 音频 delta → spoken.end(reason)；text='' 即只有音频的一拍（回合末尾常见）。 */
function speakUnit(ctx: Context, unitIndex: number, text: string, reason: 'slot_eos' | 'turn_eos', audioBytes = UNIT_AUDIO_BYTES): void {
  if (text !== '') ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: unitIndex, steps: [{ kind: 'text', text }] });
  ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: unitIndex, audio: unitAudio(audioBytes) });
  ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: unitIndex, reason });
}

const listenUnit = (ctx: Context, unitIndex: number) => ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: unitIndex, reason: 'listen' });

/**
 * 上行一整个 unit 的静音（墙钟走 1 秒，分帧出一拍 unit.tick → 录音 noteUnit；首拍 input_id=unit_001 即 unit 1）。
 * Fork 分发是异步泵（第二帧起要等上一帧处理完），所以每拍之后让出一次事件循环。
 */
let seq = 0;
async function pushSilentUnit(duplex: Duplex): Promise<void> {
  now += 1_000;
  duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: seq++ });
  await tick();
}

/** 用户说话：100ms 一块（16k，幅度 8000 ≈ -12dBFS），loud 块有声 + quiet 块静音。 */
const LOUD = Buffer.from(new Int16Array(1_600).fill(8_000).buffer).toString('base64');
const QUIET = Buffer.alloc(3_200).toString('base64');
function userChunks(duplex: Duplex, kind: 'loud' | 'quiet', count: number): void {
  for (let i = 0; i < count; i++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: kind === 'loud' ? LOUD : QUIET, seq: seq++ });
}

interface Row {
  id: string;
  role: string;
  started_at: number;
  duration_ms: number;
  audio_path: string;
  text: string;
  text_source: string;
  unit_from: number | null;
  unit_to: number | null;
  turn: number | null;
}
const rowsOf = (ctx: Context, sessionId: string): Row[] =>
  ctx.sqlite.db.prepare('SELECT * FROM utterances WHERE session_id = ? ORDER BY started_at ASC, id ASC').all(sessionId) as Row[];
const assistantRows = (ctx: Context, sessionId: string) => rowsOf(ctx, sessionId).filter((row) => row.role === 'assistant');
/** WAV 的 RIFF 块表（id → 负载字节数）：助手 WAV 在 data 之后还带 aigl 来源标识块，文件体积不再等于 44 + PCM。 */
function wavChunks(root: string, row: Row): Map<string, number> {
  const bytes = fs.readFileSync(path.join(root, row.audio_path));
  const chunks = new Map<string, number>();
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4);
    chunks.set(bytes.toString('ascii', offset, offset + 4), size);
    offset += 8 + size + (size % 2);
  }
  return chunks;
}
/** 助手段 PCM 字节数（data 块），顺带断言 AI 语音已内嵌来源标识。 */
function wavBytes(root: string, row: Row): number {
  const chunks = wavChunks(root, row);
  expect(chunks.has('aigl')).toBe(true);
  return chunks.get('data') ?? 0;
}

describe('录音：助手口播按 spoken turn 一回合一行', () => {
  it('slot_eos 不收、turn_eos 收：文字拼接、音频累加（含回合末只有音频的一拍）、unit 区间覆盖整段、turn 列 = 回合号', async () => {
    const { ctx, duplex, root, sessionId } = await createHarness();
    await pushSilentUnit(duplex); // unit 1
    speakUnit(ctx, 1, '地球到月球', 'slot_eos');
    expect(rowsOf(ctx, sessionId)).toHaveLength(0); // slot_eos：turn 未结束，不落行
    await pushSilentUnit(duplex); // unit 2
    speakUnit(ctx, 2, '的平均距离', 'slot_eos');
    await pushSilentUnit(duplex); // unit 3
    speakUnit(ctx, 3, '约三十八万公里。', 'slot_eos');
    await pushSilentUnit(duplex); // unit 4
    speakUnit(ctx, 4, '', 'turn_eos', UNIT_AUDIO_BYTES / 2); // 回合末尾只有音频的半拍 + turn_eos
    listenUnit(ctx, 5);
    const rows = rowsOf(ctx, sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: 'assistant', text: '地球到月球的平均距离约三十八万公里。', text_source: 'model', duration_ms: 3_500, unit_from: 1, unit_to: 4, turn: 1 });
    expect(wavBytes(root, rows[0]!)).toBe(UNIT_AUDIO_BYTES * 3.5);
    // gateway 查询面带上回合号
    expect(ctx.recording.listUtterances(sessionId)[0]).toMatchObject({ turn: 1, durationMs: 3_500, hasAudio: true });
  });

  it('让位（slot_eos 之后直接 listen，没有 turn_eos）收段；下一回合另起一行（回合号 +1）', async () => {
    const { ctx, sessionId } = await createHarness();
    speakUnit(ctx, 1, '我先给你讲讲', 'slot_eos');
    speakUnit(ctx, 2, '代入法', 'slot_eos');
    listenUnit(ctx, 3);
    expect(assistantRows(ctx, sessionId)).toMatchObject([{ text: '我先给你讲讲代入法', turn: 1 }]);
    now += 2_000;
    speakUnit(ctx, 5, '你想先看哪种？', 'turn_eos');
    expect(assistantRows(ctx, sessionId)).toMatchObject([{ text: '我先给你讲讲代入法', turn: 1 }, { text: '你想先看哪种？', turn: 2 }]);
  });

  it('用户打断：被打断回合落一行，残留口播不进录音；收束后的新回合另起一行', async () => {
    const { ctx, duplex, sessionId } = await createHarness();
    speakUnit(ctx, 1, '这是一段很长的', 'slot_eos');
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(assistantRows(ctx, sessionId)).toMatchObject([{ text: '这是一段很长的', duration_ms: 1_000, turn: 1 }]);
    speakUnit(ctx, 2, '残留的话', 'slot_eos'); // 模型还没处理到 force_listen，同一回合又吐了一拍
    speakUnit(ctx, 3, '', 'turn_eos');
    now += 1_000;
    speakUnit(ctx, 4, '你想问什么？', 'turn_eos');
    expect(assistantRows(ctx, sessionId)).toMatchObject([
      { text: '这是一段很长的', duration_ms: 1_000, turn: 1 },
      { text: '你想问什么？', turn: 2 },
    ]);
  });

  it('用户插话切段：AI 前半 → 用户 → AI 后半（同一回合号），回合内后续口播不丢', async () => {
    const { ctx, duplex, sessionId } = await createHarness();
    speakUnit(ctx, 1, '二元一次方程组', 'slot_eos');
    now += 1_000;
    speakUnit(ctx, 2, '就是两个方程', 'slot_eos');
    now += 1_000;
    userChunks(duplex, 'loud', 6); // VAD 开段 → 助手前半段先落一行
    expect(assistantRows(ctx, sessionId)).toMatchObject([{ text: '二元一次方程组就是两个方程', turn: 1 }]);
    now += 500;
    speakUnit(ctx, 3, '两个未知数。', 'slot_eos'); // 模型没停，同一回合继续讲
    now += 500;
    userChunks(duplex, 'quiet', 9); // VAD 收段 → 用户行
    now += 1_000;
    speakUnit(ctx, 4, '你想先看哪种？', 'slot_eos');
    speakUnit(ctx, 5, '', 'turn_eos');
    const rows = rowsOf(ctx, sessionId);
    expect(rows.map((row) => [row.role, row.text, row.turn])).toEqual([
      ['assistant', '二元一次方程组就是两个方程', 1],
      ['user', '', null],
      ['assistant', '两个未知数。你想先看哪种？', 1],
    ]);
    expect(rows[2]!.duration_ms).toBe(3_000);
    expect(rows.some((row) => row.role === 'assistant' && row.text === '')).toBe(false);
  });

  it('turn_eos 之后才到的音频尾巴并回所属回合那一行（重写 WAV、时长累加），不另起空文字行', async () => {
    const { ctx, duplex, root, sessionId } = await createHarness();
    await pushSilentUnit(duplex); // unit 1
    speakUnit(ctx, 1, '好，我拿画布给你演示一下。', 'turn_eos');
    const [first] = assistantRows(ctx, sessionId);
    expect(first).toMatchObject({ duration_ms: 1_000, turn: 1 });
    await pushSilentUnit(duplex); // unit 2
    // 尾巴：只有音频（交互桥按「没在说」记成下一个回合号），随后收束
    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 2, audio: unitAudio(UNIT_AUDIO_BYTES / 4) });
    ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: 2, reason: 'turn_eos' });
    const rows = assistantRows(ctx, sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first!.id, text: '好，我拿画布给你演示一下。', duration_ms: 1_250, unit_from: 1, unit_to: 2, turn: 1 });
    expect(wavBytes(root, rows[0]!)).toBe(UNIT_AUDIO_BYTES * 1.25);
    expect(fs.readdirSync(path.join(root, sessionId)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('会话结束收尾：没等到 turn_eos 的口播段随会话结束落行', async () => {
    const { ctx, duplex, sessionId } = await createHarness();
    speakUnit(ctx, 1, '还在办，', 'slot_eos');
    speakUnit(ctx, 2, '第五轮了', 'slot_eos');
    expect(rowsOf(ctx, sessionId)).toHaveLength(0);
    duplex.stop();
    expect(assistantRows(ctx, sessionId)).toMatchObject([{ text: '还在办，第五轮了', duration_ms: 2_000, turn: 1 }]);
  });
});

describe('录音插件：回合号归属（直接调用喂入面）', () => {
  it('回合号变了（上一回合没等到收束信号）→ 先把上一段收掉；不带回合号的老调用方照旧按收束信号切段', async () => {
    const { ctx } = await createHarness();
    const sessionId = 'sess-direct-1';
    ctx.recording.feedAssistantText(sessionId, '第一回合', 1);
    now += 1_000;
    ctx.recording.feedAssistantText(sessionId, '第二回合', 2);
    ctx.recording.endAssistantTurn(sessionId);
    now += 1_000;
    ctx.recording.feedAssistantText(sessionId, '老调用方');
    ctx.recording.feedAssistantText(sessionId, '不带回合号');
    now += 1_000;
    ctx.recording.endAssistantTurn(sessionId);
    expect(assistantRows(ctx, sessionId).map((row) => [row.text, row.turn])).toEqual([
      ['第一回合', 1],
      ['第二回合', 2],
      ['老调用方不带回合号', null],
    ]);
  });

  it('同一回合的音频尾巴越过用户的话也并回本回合；别的回合越过用户的话不并（单独落行）', async () => {
    const { ctx } = await createHarness();
    const sessionId = 'sess-direct-2';
    const pcm = (ms: number) => new Uint8Array((OUTPUT_SAMPLE_RATE / 1_000) * ms * 2);
    const loud = new Uint8Array(new Int16Array(1_600).fill(8_000).buffer);
    ctx.recording.feedAssistantText(sessionId, '再代进另一个方程', 1);
    ctx.recording.feedAssistantAudio(sessionId, pcm(1_000), 1);
    now += 1_000;
    for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loud); // 用户开口：前半段落行
    now += 300;
    ctx.recording.feedAssistantAudio(sessionId, pcm(500), 1); // 同一回合只剩音频的尾巴
    ctx.recording.endAssistantTurn(sessionId);
    now += 300;
    ctx.recording.feedAssistantAudio(sessionId, pcm(200), 2); // 下一回合只有音频（用户已开过口）
    ctx.recording.endAssistantTurn(sessionId);
    const rows = assistantRows(ctx, sessionId);
    expect(rows.map((row) => [row.text, row.duration_ms, row.turn])).toEqual([
      ['再代进另一个方程', 1_500, 1],
      ['', 200, 2],
    ]);
  });
});

describe('录音插件：来源标识按发行口径', () => {
  it('写标识的发行版：助手 WAV 落盘即带 aigl，下载面取到的字节与落盘件一致（不二次改写）', async () => {
    const { ctx, root, sessionId } = await createHarness({ contentLabelling: true });
    speakUnit(ctx, 1, '地球到月球', 'turn_eos');
    const [row] = assistantRows(ctx, sessionId);
    expect(wavChunks(root, row!).has('aigl')).toBe(true);
    const onDisk = fs.readFileSync(path.join(root, row!.audio_path));
    expect(Buffer.from(ctx.recording.audioFileBytes(row!.id)!)).toEqual(onDisk);
  });

  it('不写标识的发行版：助手 WAV 无 aigl 块、PCM 字节不变，下载面也不补标识（关的是标识，不是字节通路）', async () => {
    const { ctx, root, sessionId } = await createHarness({ contentLabelling: false });
    speakUnit(ctx, 1, '地球到月球', 'turn_eos');
    const [row] = assistantRows(ctx, sessionId);
    const chunks = wavChunks(root, row!);
    expect(chunks.has('aigl')).toBe(false);
    expect(chunks.get('data')).toBe(UNIT_AUDIO_BYTES);
    const onDisk = fs.readFileSync(path.join(root, row!.audio_path));
    expect(onDisk.length).toBe(44 + UNIT_AUDIO_BYTES);
    // 下载面照常给出字节（admin-server 的「读不到就 503」不受影响），只是不补标识
    expect(Buffer.from(ctx.recording.audioFileBytes(row!.id)!)).toEqual(onDisk);
  });
});
