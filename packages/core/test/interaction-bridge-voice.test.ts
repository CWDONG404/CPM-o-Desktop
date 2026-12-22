/**
 * 交互桥 × 音色（o5-adapter.voice）：
 * - semantic-v4 会话开始时定下音色：session.state.voice 带 id / 名字；wire note bridge.voice 记发出去的参考音频 sha；
 * - session.created 核对：对上 → check=ok；对不上 → replaced（认得出服务端用的是谁就带 actual）；没回报 → 选了音色才报 unreported，
 *   跟随模型设置时只记 wire note；每次核对都记 bridge.voice_check；
 * - 选的音色已删：拒绝开会话，errorField = o5-adapter.voice；
 * - 会话结束放掉定下的音色；通道被占时第二个会话不会改掉正在进行那场的音色；semantic-v3 会话不带 voice。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, SessionStateMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as voiceLibraryPlugin from '../src/plugins/voice-library';
import { encodePcm16Wav } from '../src/plugins/o5-adapter';
import type { LlmClient } from '../src/plugins/brain';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';
const V4 = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN };
const contexts: Context[] = [];
const tempDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tone(hz: number): Buffer {
  const samples = new Float32Array(16000 * 3);
  for (let index = 0; index < samples.length; index += 1) samples[index] = 0.3 * Math.sin((2 * Math.PI * hz * index) / 16000);
  return encodePcm16Wav(samples, 16000);
}

async function createStack(config: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-bridge-voice-'));
  tempDirs.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://o5.invalid/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  ctx.plugin(voiceLibraryPlugin, { root });
  await tick();
  contexts.push(ctx);
  const notes = (type: string): Array<Record<string, unknown>> =>
    (ctx.sqlite.db.prepare('SELECT event_json FROM wire_events WHERE event_type = ? ORDER BY id').all(`bridge.${type}`) as Array<{ event_json: string }>).map(
      (row) => JSON.parse(row.event_json) as Record<string, unknown>,
    );
  return { ctx, notes };
}

async function startSession(ctx: Context) {
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  const states = (): SessionStateMessage[] => messages.filter((message): message is SessionStateMessage => message.type === 'session.state');
  const created = async (resume?: Record<string, unknown>): Promise<void> => {
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'srv-1', ...(resume !== undefined ? { resume } : {}) });
    await tick();
  };
  return { duplex, messages, states, created };
}

async function addVoice(ctx: Context, name: string, hz: number): Promise<{ id: string; bytes: Buffer }> {
  const bytes = tone(hz);
  return { id: (await ctx.voiceLibrary.create({ name, source: 'record', audio: bytes.toString('base64') })).voice.id, bytes };
}

describe('交互桥 × 音色', () => {
  it('选了库里的音色：state 带 voice，created 对上 → check=ok，wire note 记 sha', async () => {
    const { ctx, notes } = await createStack(V4);
    const voice = await addVoice(ctx, '男声', 170);
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    const session = await startSession(ctx);
    expect(session.states().at(-1)?.voice).toEqual({ id: voice.id, name: '男声', builtin: false });
    expect(notes('voice')).toEqual([expect.objectContaining({ id: voice.id, name: '男声', sha256: { systemRef: sha(voice.bytes), ttsPrompt: sha(voice.bytes) } })]);
    await session.created({ tts_prompt_audio_sha256: sha(voice.bytes), system_audio_sha256: sha(voice.bytes) });
    expect(session.states().at(-1)?.voice).toEqual({ id: voice.id, name: '男声', builtin: false, check: 'ok' });
    expect(notes('voice_check')).toEqual([expect.objectContaining({ status: 'ok', connection: 'active', voiceId: voice.id })]);
  });

  it('服务端换回默认音色：check=replaced，actual 认出是默认音色', async () => {
    const { ctx, notes } = await createStack(V4);
    const voice = await addVoice(ctx, '男声', 170);
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    const session = await startSession(ctx);
    await session.created({ tts_prompt_audio_sha256: BUILTIN_SHA256, system_audio_sha256: BUILTIN_SHA256 });
    expect(session.states().at(-1)?.voice).toEqual({
      id: voice.id,
      name: '男声',
      builtin: false,
      check: 'replaced',
      actual: { id: BUILTIN, name: '默认 · 温柔女声', builtin: true },
    });
    expect(notes('voice_check')).toEqual([expect.objectContaining({ status: 'replaced', actualId: BUILTIN, reported: { systemRef: BUILTIN_SHA256, ttsPrompt: BUILTIN_SHA256 } })]);
  });

  it('G32 实测形状：tts 回报对上、system 回报是服务端自己算的另一个值 → 仍是 ok（不误报换回默认）', async () => {
    const { ctx } = await createStack(V4);
    const session = await startSession(ctx);
    await session.created({ tts_prompt_audio_sha256: BUILTIN_SHA256, system_audio_sha256: 'e589a3b89ba5cecfc83c121130b0fb69278ac4adf096013890f81676d3d634b6' });
    expect(session.states().at(-1)?.voice).toEqual({ id: '', check: 'ok' });
  });

  it('选了音色、服务端没回报：check=unreported；跟随模型设置时没回报只记 wire note', async () => {
    const selected = await createStack({ ...V4, voice: BUILTIN });
    const a = await startSession(selected.ctx);
    await a.created();
    expect(a.states().at(-1)?.voice).toEqual({ id: BUILTIN, name: '默认 · 温柔女声', builtin: true, check: 'unreported' });
    const follow = await createStack(V4);
    const b = await startSession(follow.ctx);
    await b.created();
    expect(b.states().at(-1)?.voice).toEqual({ id: '' });
    expect(follow.notes('voice_check')).toEqual([expect.objectContaining({ status: 'unreported', voiceId: '' })]);
  });

  it('选的音色已删：拒绝开会话，errorField = o5-adapter.voice；不连接', async () => {
    const { ctx } = await createStack({ ...V4, voice: 'v_0123456789abcdef' });
    const session = await startSession(ctx);
    const rejected = session.states().at(-1);
    expect(rejected).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.voice' });
    expect(rejected?.error).toContain('不在音色库里');
  });

  it('会话结束放掉定下的音色；通道被占时第二个会话不改正在进行那场的音色', async () => {
    const { ctx } = await createStack(V4);
    const a = await addVoice(ctx, 'A', 200);
    const b = await addVoice(ctx, 'B', 400);
    ctx.configCenter.set('o5-adapter', 'voice', a.id);
    const first = await startSession(ctx);
    ctx.configCenter.set('o5-adapter', 'voice', b.id);
    const second = await startSession(ctx);
    expect(second.states().at(-1)).toMatchObject({ active: false, errorKind: 'busy' });
    expect(ctx.o5.sessionVoice?.id).toBe(a.id);
    first.duplex.handleClientMessage({ type: 'session.end' });
    await tick();
    expect(ctx.o5.sessionVoice).toBeUndefined();
  });

  it('会话中途改选音色：中途换媒体模式的新一代连接（cutover）仍用会话开始时的音色，并对新一代再核对一次', async () => {
    const { ctx, notes } = await createStack(V4);
    const a = await addVoice(ctx, 'A', 200);
    const b = await addVoice(ctx, 'B', 400);
    ctx.configCenter.set('o5-adapter', 'voice', a.id);
    const hosts: Array<{ type: string; host?: { cutover: (carry: string, options: { trigger: 'media'; mediaMode: 'video' }) => Promise<unknown> } }> = [];
    ctx.interactionBridge.onRotationHost((event) => hosts.push(event as (typeof hosts)[number]));
    const inits: Array<{ tts?: string }> = [];
    ctx.o5.onOutbound((event) => {
      if (event.type === 'session.init') inits.push({ tts: event.tts_prompt_audio?.source === 'base64' ? sha(Buffer.from(event.tts_prompt_audio.data, 'base64')) : undefined });
    });
    const session = await startSession(ctx);
    await session.created({ tts_prompt_audio_sha256: sha(a.bytes), system_audio_sha256: sha(a.bytes) });
    ctx.configCenter.set('o5-adapter', 'voice', b.id);
    const host = hosts.find((event) => event.type === 'attach')?.host;
    expect(host).toBeDefined();
    const cut = host!.cutover('', { trigger: 'media', mediaMode: 'video' });
    await tick();
    await session.created({ tts_prompt_audio_sha256: sha(a.bytes), system_audio_sha256: sha(a.bytes) });
    await cut;
    expect(inits.map((item) => item.tts)).toEqual([sha(a.bytes), sha(a.bytes)]);
    expect(session.states().at(-1)?.voice).toMatchObject({ id: a.id, name: 'A', check: 'ok' });
    expect(notes('voice_check').map((note) => note.generation)).toEqual([1, 2]);
  });

  it('semantic-v3 会话：state 不带 voice，不核对', async () => {
    // 缺省方言已改为 semantic-v5：显式钉住 semantic-v3（参考音频 = 部署服务器路径）才是本用例要测的那档
    const { ctx, notes } = await createStack({ dialect: 'semantic-v3', systemRefAudioPath: '/srv/ref.wav', ttsPromptAudioPath: '/srv/ref.wav', voice: BUILTIN });
    const session = await startSession(ctx);
    await session.created();
    expect(session.states().some((state) => state.voice !== undefined)).toBe(false);
    expect(notes('voice')).toEqual([]);
    expect(notes('voice_check')).toEqual([]);
  });
});
