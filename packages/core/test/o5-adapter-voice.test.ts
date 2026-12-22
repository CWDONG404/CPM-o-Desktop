/**
 * o5-adapter × 音色（o5-adapter.voice）：
 * - semantic-v4 选了音色：生成音频时 tts_prompt_audio 换成它；模型设置本来带 System 参考音频（sysalign）时音频段一并换，
 *   task_only（System 参考音频留空）不加音频段；不生成音频时不带 TTS；选了音色就不再要求 ttsPromptAudioPath；
 * - 读不到（被删 / 认不出 / 文件丢了）→ InitAudioError(field=o5-adapter.voice)；semantic-v3 不读音色（照旧部署路径）；
 * - 会话内固定：pinSessionAudio 定下后改设置 / 删音色都不影响这一场的 buildInit，releaseSessionAudio 后按新配置；
 * - 核对：checkVoiceEcho（ok / replaced / unreported / 没发 TTS 不核对）；当前连接与预热连接 session.created 各报一次。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { SessionInitEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as voiceLibraryPlugin from '../src/plugins/voice-library';
import { checkVoiceEcho, encodePcm16Wav, type VoiceCheckResult } from '../src/plugins/o5-adapter';

const contexts: Context[] = [];
const tempDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';
const SYSALIGN = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN };

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tone(seconds: number, hz: number): Buffer {
  const samples = new Float32Array(16000 * seconds);
  for (let index = 0; index < samples.length; index += 1) samples[index] = 0.3 * Math.sin((2 * Math.PI * hz * index) / 16000);
  return encodePcm16Wav(samples, 16000);
}
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const sha64 = (data: string): string => sha(Buffer.from(data, 'base64'));

async function createCtx(config: Record<string, unknown>, withLibrary = true): Promise<Context> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-voice-adapter-'));
  tempDirs.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(o5AdapterPlugin);
  if (withLibrary) ctx.plugin(voiceLibraryPlugin, { root });
  await tick();
  contexts.push(ctx);
  return ctx;
}

async function addVoice(ctx: Context, name: string, hz: number): Promise<{ id: string; bytes: Buffer }> {
  const bytes = tone(3, hz);
  const { voice } = await ctx.voiceLibrary.create({ name, source: 'import', audio: bytes.toString('base64') });
  return { id: voice.id, bytes };
}

const init = (ctx: Context): SessionInitEvent => ctx.o5.buildInit({ taskPrompt: '任务', tools: [] });
const audioSegments = (event: SessionInitEvent) => event.system.segments.filter((segment) => segment.kind === 'audio');
const ttsSha = (event: SessionInitEvent): string | undefined =>
  event.tts_prompt_audio?.source === 'base64' ? sha64(event.tts_prompt_audio.data) : undefined;
const segmentSha = (event: SessionInitEvent): string | undefined => {
  const segment = audioSegments(event)[0];
  return segment?.kind === 'audio' && segment.audio.source === 'base64' ? sha64(segment.audio.data) : undefined;
};

describe('o5-adapter.voice 生效规则', () => {
  it('跟随模型设置（空）：照旧用两个音频键；sessionVoice 带 id=""', async () => {
    const ctx = await createCtx(SYSALIGN);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    const event = init(ctx);
    expect(ttsSha(event)).toBe(BUILTIN_SHA256);
    expect(segmentSha(event)).toBe(BUILTIN_SHA256);
    expect(ctx.o5.sessionVoice).toEqual({ id: '' });
    expect(ctx.o5.sessionAudioSha256).toEqual({ systemRef: BUILTIN_SHA256, ttsPrompt: BUILTIN_SHA256 });
  });

  it('sysalign + 库里的音色：TTS 与 System 参考音频段都换成它（原字节上传）', async () => {
    const ctx = await createCtx(SYSALIGN);
    const voice = await addVoice(ctx, '男声', 180);
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    const event = init(ctx);
    expect(ttsSha(event)).toBe(sha(voice.bytes));
    expect(segmentSha(event)).toBe(sha(voice.bytes));
    expect(audioSegments(event)).toHaveLength(1);
    expect(ctx.o5.sessionVoice).toEqual({ id: voice.id, name: '男声', builtin: false });
  });

  it('task_only（System 参考音频留空）+ 音色：不加音频段，只换 TTS；ttsPromptAudioPath 留空也不报错', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', systemRefAudioPath: '', ttsPromptAudioPath: '' });
    const voice = await addVoice(ctx, 'A', 260);
    expect(ctx.o5.initAudioIssue()?.field).toBe('o5-adapter.ttsPromptAudioPath');
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    expect(ctx.o5.initAudioIssue()).toBeUndefined();
    const event = init(ctx);
    expect(audioSegments(event)).toHaveLength(0);
    expect(ttsSha(event)).toBe(sha(voice.bytes));
  });

  it('随包默认音色可直接选（不依赖音色库插件）；不生成音频时不带 TTS、System 段照换', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', systemRefAudioPath: '/no/such/ref.wav', ttsPromptAudioPath: '/no/such/tts.wav', voice: BUILTIN }, false);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    expect(ttsSha(init(ctx))).toBe(BUILTIN_SHA256);
    expect(ctx.o5.sessionVoice).toEqual({ id: BUILTIN, name: '默认 · 温柔女声', builtin: true });
    ctx.configCenter.set('o5-adapter', 'generateAudio', false);
    ctx.o5.releaseSessionAudio();
    const event = init(ctx);
    expect(event.tts_prompt_audio).toBeUndefined();
    expect(segmentSha(event)).toBe(BUILTIN_SHA256);
  });

  it('预置音色（英式男声）：TTS 与 System 段换成它，sha 与清单一致；没装音色库也能起名字', async () => {
    const ctx = await createCtx({ ...SYSALIGN, voice: 'builtin:en-male.wav' }, false);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    const event = init(ctx);
    expect(ttsSha(event)).toBe('a62c4da698ef01aa01c327d78577cabe8f9286946aece73e6b6478d2804d1090');
    expect(segmentSha(event)).toBe('a62c4da698ef01aa01c327d78577cabe8f9286946aece73e6b6478d2804d1090');
    expect(ctx.o5.sessionVoice).toEqual({ id: 'builtin:en-male.wav', name: '英式男声', builtin: true });
  });

  it('读不到：被删 / 认不出 / 文件丢了 / 音色库没装 → field = o5-adapter.voice，不定下', async () => {
    const ctx = await createCtx(SYSALIGN);
    const voice = await addVoice(ctx, 'A', 300);
    ctx.configCenter.set('o5-adapter', 'voice', 'v_0000000000000000');
    expect(ctx.o5.pinSessionAudio()).toMatchObject({ field: 'o5-adapter.voice' });
    expect(ctx.o5.sessionVoice).toBeUndefined();
    ctx.configCenter.set('o5-adapter', 'voice', 'not-a-voice');
    expect(ctx.o5.initAudioIssue()?.message).toContain('认不出来');
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    fs.rmSync(ctx.voiceLibrary.filePath(voice.id)!);
    const issue = ctx.o5.initAudioIssue();
    expect(issue?.field).toBe('o5-adapter.voice');
    expect(issue?.message).toContain('「A」');
    expect(() => init(ctx)).toThrow(/音频文件找不到了/);
    const bare = await createCtx({ ...SYSALIGN, voice: voice.id }, false);
    expect(bare.o5.initAudioIssue()).toMatchObject({ field: 'o5-adapter.voice' });
  });

  it('semantic-v3：音色不生效（照旧部署服务器路径），sessionVoice 为空', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v3', systemRefAudioPath: '/srv/ref.wav', ttsPromptAudioPath: '/srv/ref.wav' });
    ctx.configCenter.set('o5-adapter', 'voice', (await addVoice(ctx, 'A', 200)).id);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    expect(init(ctx).tts_prompt_audio).toEqual({ source: 'path', file_path: '/srv/ref.wav' });
    expect(ctx.o5.sessionVoice).toBeUndefined();
  });
});

describe('会话内固定（pinSessionAudio）', () => {
  it('定下后改设置 / 删音色不影响这一场；release 后按新配置', async () => {
    const ctx = await createCtx(SYSALIGN);
    const a = await addVoice(ctx, 'A', 200);
    const b = await addVoice(ctx, 'B', 400);
    ctx.configCenter.set('o5-adapter', 'voice', a.id);
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    ctx.configCenter.set('o5-adapter', 'voice', b.id);
    ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', '/changed/elsewhere.wav');
    ctx.voiceLibrary.remove(a.id);
    // 换代（切换 / 预热）组装的 init 仍是 A
    expect(ttsSha(init(ctx))).toBe(sha(a.bytes));
    expect(segmentSha(init(ctx))).toBe(sha(a.bytes));
    expect(ctx.o5.sessionVoice?.name).toBe('A');
    ctx.o5.releaseSessionAudio();
    expect(ctx.o5.sessionVoice).toBeUndefined();
    expect(ttsSha(init(ctx))).toBe(sha(b.bytes));
  });
});

describe('音色核对', () => {
  it('checkVoiceEcho：只按 TTS 判 ok / replaced / unreported（system 回报只记录）；没发 TTS 不核对', () => {
    const sent = { systemRef: 'aa', ttsPrompt: 'bb' };
    expect(checkVoiceEcho(sent, { resume: { tts_prompt_audio_sha256: 'BB', system_audio_sha256: 'aa' } })?.status).toBe('ok');
    expect(checkVoiceEcho(sent, { resume: { tts_prompt_audio_sha256: 'cc' } })?.status).toBe('replaced');
    // 服务端的 system_audio_sha256 按它处理过的音频算（G32 实测与文件 sha 不同），不参与判定
    expect(checkVoiceEcho(sent, { resume: { tts_prompt_audio_sha256: 'bb', system_audio_sha256: 'zz' } })).toEqual({
      status: 'ok',
      sent,
      reported: { systemRef: 'zz', ttsPrompt: 'bb' },
    });
    expect(checkVoiceEcho(sent, {})?.status).toBe('unreported');
    expect(checkVoiceEcho(sent, { resume: { tts_prompt_audio_sha256: '' } })?.status).toBe('unreported');
    expect(checkVoiceEcho({ systemRef: 'aa' }, { resume: {} })).toBeUndefined();
  });

  it('当前连接：session.created 回报 → onVoiceCheck(active)；预热连接同样核对(prepared)', async () => {
    const ctx = await createCtx(SYSALIGN);
    const voice = await addVoice(ctx, 'A', 250);
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    ctx.o5.pinSessionAudio();
    const results: VoiceCheckResult[] = [];
    ctx.o5.onVoiceCheck((result) => results.push(result));
    ctx.o5.resetTransport({ fc: true });
    ctx.o5.ws.send(init(ctx));
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 's1', resume: { tts_prompt_audio_sha256: sha(voice.bytes), system_audio_sha256: sha(voice.bytes) } });
    expect(results).toEqual([{ connection: 'active', status: 'ok', sent: { systemRef: sha(voice.bytes), ttsPrompt: sha(voice.bytes) }, reported: { systemRef: sha(voice.bytes), ttsPrompt: sha(voice.bytes) } }]);
    const prepared = ctx.o5.createPreparedSession();
    prepared.ws.send(init(ctx));
    prepared.ws.dispatch({ type: 'session.created', session_id: 's2', resume: { tts_prompt_audio_sha256: BUILTIN_SHA256 } });
    expect(results[1]).toMatchObject({ connection: 'prepared', status: 'replaced', reported: { ttsPrompt: BUILTIN_SHA256 } });
    prepared.close();
  });
});
