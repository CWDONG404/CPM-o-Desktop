/**
 * 音色库（plugins/voice-library）：
 * - 规整：16k 单声道 PCM16 原样拷数据、头规整成标准 44 字节（多余块去掉、sha 稳定）；48k 双声道转换；
 *   拒绝：不是 WAV / 太短 / 太长 / 几乎静音（reason + 数值）；
 * - 库：新增落表 + 落文件（<root>/<sha256>.wav，id = v_ + sha 前 16 位）、同一段声音去重、与随包音色相同时直接回随包那条；
 *   列表随包在前、新 → 旧；改名 / 删除；随包音色不可改名删除；正在使用（o5-adapter.voice）不可删；findBySha / filePath；
 * - v33 迁移：新库有 voices 表。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as voiceLibraryPlugin from '../src/plugins/voice-library';
import { encodePcm16Wav } from '../src/plugins/o5-adapter';
import { VOICE_PRESETS, VoiceLibraryError, convertToWav, normalizeVoiceAudio, sniffContainer, trimRange, voicedSeconds } from '../src/plugins/voice-library';
import { VOICE_DEFAULT_ID, VOICE_PRESET_KEYS } from '@cpmo/protocol';
import { clearInitAudioCache, loadInitAudio } from '../src/plugins/o5-adapter';
import { execFileSync } from 'node:child_process';

const contexts: Context[] = [];
const tempDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';
const BUILTIN_FILE = path.join(__dirname, '../src/plugins/o5-adapter/assets/ref_minicpm_signature_fix.wav');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-voices-'));
  tempDirs.push(dir);
  return dir;
}

/** 正弦（振幅 amp，频率 hz）samples 个采样，float。 */
function tone(seconds: number, rate: number, amp = 0.3, hz = 220): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let index = 0; index < out.length; index += 1) out[index] = amp * Math.sin((2 * Math.PI * hz * index) / rate);
  return out;
}

/** 多声道 PCM16 WAV（可插一个额外块，测头规整）。 */
function pcm16Wav(channels: Float32Array[], rate: number, extraChunk?: Buffer): Buffer {
  const frames = channels[0]!.length;
  const data = Buffer.alloc(frames * channels.length * 2);
  for (let frame = 0; frame < frames; frame += 1) {
    channels.forEach((channel, index) => data.writeInt16LE(Math.round(channel[frame]! * 32767), (frame * channels.length + index) * 2));
  }
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(channels.length, 10);
  fmt.writeUInt32LE(rate, 12);
  fmt.writeUInt32LE(rate * channels.length * 2, 16);
  fmt.writeUInt16LE(channels.length * 2, 20);
  fmt.writeUInt16LE(16, 22);
  const dataHead = Buffer.alloc(8);
  dataHead.write('data', 0, 'ascii');
  dataHead.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmt, ...(extraChunk !== undefined ? [extraChunk] : []), dataHead, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

async function createLibrary(): Promise<{ ctx: Context; root: string }> {
  const root = tempDir();
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(voiceLibraryPlugin, { root });
  await ctx.start();
  await tick();
  contexts.push(ctx);
  return { ctx, root };
}

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return error instanceof VoiceLibraryError ? error.reason : `other:${String(error)}`;
  }
  return undefined;
};
const reasonOfAsync = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
  } catch (error) {
    return error instanceof VoiceLibraryError ? error.reason : `other:${String(error)}`;
  }
  return undefined;
};

describe('normalizeVoiceAudio', () => {
  it('16k 单声道 PCM16 且头自洽：原字节保留（带 LIST 块也不动，sha 不变）', () => {
    const plain = encodePcm16Wav(tone(3, 16000), 16000);
    const listChunk = Buffer.concat([Buffer.from('LIST', 'ascii'), Buffer.from([4, 0, 0, 0]), Buffer.from('INFO', 'ascii')]);
    const withList = pcm16Wav([tone(3, 16000)], 16000, listChunk);
    const a = normalizeVoiceAudio(plain);
    const b = normalizeVoiceAudio(withList);
    expect(a.wav.equals(plain)).toBe(true);
    expect(b.wav.equals(withList)).toBe(true);
    expect(a.durationSec).toBe(3);
    expect(b.durationSec).toBe(3);
    expect(a.voicedSec).toBeGreaterThan(2.9);
  });

  it('16k 单声道 PCM16 但 data 块长度写 0（流式写出）：拷 PCM 数据、重写标准 44 字节头', () => {
    const plain = encodePcm16Wav(tone(2, 16000), 16000);
    const streamed = Buffer.from(plain);
    streamed.writeUInt32LE(0, 40);
    const out = normalizeVoiceAudio(streamed);
    expect(out.wav.equals(plain)).toBe(true);
  });

  it('48k 双声道：转成 16k 单声道 PCM16（时长不变）', () => {
    const out = normalizeVoiceAudio(pcm16Wav([tone(2, 48000), tone(2, 48000)], 48000));
    expect(out.wav.readUInt16LE(22)).toBe(1);
    expect(out.wav.readUInt32LE(24)).toBe(16000);
    expect(out.durationSec).toBe(2);
    expect(out.sourceFormat).toContain('48000 Hz 2 声道');
  });

  it('拒绝：不是 WAV / 太短 / 太长 / 几乎静音', () => {
    expect(reasonOf(() => normalizeVoiceAudio(Buffer.from('ID3 not a wav file at all')))).toBe('invalid_audio');
    expect(reasonOf(() => normalizeVoiceAudio(encodePcm16Wav(tone(0.5, 16000), 16000)))).toBe('too_short');
    expect(reasonOf(() => normalizeVoiceAudio(encodePcm16Wav(new Float32Array(16000 * 61), 16000)))).toBe('too_long');
    expect(reasonOf(() => normalizeVoiceAudio(encodePcm16Wav(new Float32Array(16000 * 5), 16000)))).toBe('silent');
    // 有声部分不足 1 秒（5 秒里只有 0.5 秒有声）
    const mostlySilent = new Float32Array(16000 * 5);
    mostlySilent.set(tone(0.5, 16000), 16000);
    let silent: VoiceLibraryError | undefined;
    try {
      normalizeVoiceAudio(encodePcm16Wav(mostlySilent, 16000));
    } catch (error) {
      silent = error as VoiceLibraryError;
    }
    expect(silent?.reason).toBe('silent');
    expect(silent?.detail?.voicedSec).toBeCloseTo(0.5, 1);
  });

  it('voicedSeconds：-45 dBFS 门限（-60 dBFS 的底噪不算有声）', () => {
    expect(voicedSeconds(tone(2, 16000, 0.001), 16000)).toBe(0);
    expect(voicedSeconds(tone(2, 16000, 0.1), 16000)).toBeCloseTo(2, 1);
  });
});

describe('首尾静音修剪', () => {
  it('某侧静音超过 1 秒：剪到留 0.5 秒；不到 1 秒的一侧不动；全静音回全段', () => {
    const samples = new Float32Array(16000 * 5);
    samples.set(tone(2, 16000), 16000 * 1.5); // 1.5 秒静音 + 2 秒声音 + 1.5 秒静音
    const { start, end } = trimRange(samples, 16000);
    expect(start / 16000).toBeCloseTo(1.0, 2);
    expect(end / 16000).toBeCloseTo(4.0, 2);
    const short = new Float32Array(16000 * 3);
    short.set(tone(2.2, 16000), 16000 * 0.4); // 前 0.4 秒、后 0.4 秒静音：都不剪
    expect(trimRange(short, 16000)).toEqual({ start: 0, end: short.length });
    expect(trimRange(new Float32Array(16000), 16000)).toEqual({ start: 0, end: 16000 });
  });

  it('随包训练参考音频与常见录音（首尾零点几秒静音）不剪：原字节保留', () => {
    const builtin = fs.readFileSync(BUILTIN_FILE);
    const out = normalizeVoiceAudio(builtin);
    expect(out.wav.equals(builtin)).toBe(true);
    expect(out.trimmedSec).toBe(0);
  });

  it('normalize：16k 单声道 PCM16 剪掉长空白后无损拷贝（PCM 字节与原文件对应段一致），trimmedSec 记剪了多少', () => {
    const samples = new Float32Array(16000 * 5);
    samples.set(tone(2, 16000), 16000 * 1.5);
    const wav = encodePcm16Wav(samples, 16000);
    const out = normalizeVoiceAudio(wav);
    expect(out.durationSec).toBe(3);
    expect(out.trimmedSec).toBe(2);
    const startByte = 44 + 16000 * 2;
    expect(out.wav.subarray(44).equals(wav.subarray(startByte, startByte + out.wav.length - 44))).toBe(true);
  });
});

const hasAfconvert = fs.existsSync('/usr/bin/afconvert');
const ffmpegPath = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((file) => fs.existsSync(file));

describe('格式转换（服务端唯一的解码点）', () => {
  it('sniffContainer：按文件头认 wav / mp3 / m4a / ogg / flac / caf / aiff / webm', () => {
    expect(sniffContainer(encodePcm16Wav(tone(0.1, 16000), 16000))).toBe('wav');
    expect(sniffContainer(Buffer.from('ID3\u0004\u0000rest'))).toBe('mp3');
    expect(sniffContainer(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe('mp3');
    expect(sniffContainer(Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A ')]))).toBe('m4a');
    expect(sniffContainer(Buffer.from('OggS\u0000'))).toBe('ogg');
    expect(sniffContainer(Buffer.from('fLaC\u0000'))).toBe('flac');
    expect(sniffContainer(Buffer.from('caff\u0000'))).toBe('caf');
    expect(sniffContainer(Buffer.from('FORM\u0000\u0000\u0000\u0000AIFF'))).toBe('aiff');
    expect(sniffContainer(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe('webm');
    expect(sniffContainer(Buffer.from('hello'))).toBeUndefined();
  });

  it('解得了的 WAV 不起子进程（original）；没有任何工具时非 WAV 如实拒绝 unsupported_format', async () => {
    const wav = encodePcm16Wav(tone(2, 16000), 16000);
    expect(await convertToWav(wav, 'a.wav', { afconvert: null, ffmpeg: null })).toMatchObject({ original: true, container: 'wav' });
    await expect(convertToWav(Buffer.from('ID3\u0004\u0000xx'), 'a.mp3', { afconvert: null, ffmpeg: null })).rejects.toMatchObject({ reason: 'unsupported_format' });
  });

  it.runIf(hasAfconvert)('afconvert：m4a（AAC）与 44.1k 双声道 WAV 都转成 16k 单声道 PCM16；乱码文件 invalid_audio', async () => {
    const dir = tempDir();
    const source = path.join(dir, 'src.wav');
    fs.writeFileSync(source, encodePcm16Wav(tone(3, 16000, 0.3, 200), 16000));
    execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', source, path.join(dir, 'a.m4a')]);
    const m4a = await convertToWav(fs.readFileSync(path.join(dir, 'a.m4a')), 'a.m4a', { ffmpeg: null });
    expect(m4a).toMatchObject({ original: false, via: 'afconvert', container: 'm4a' });
    const normalized = normalizeVoiceAudio(m4a.wav);
    expect(normalized.wav.readUInt32LE(24)).toBe(16000);
    expect(normalized.durationSec).toBeGreaterThan(2.5);
    await expect(convertToWav(Buffer.from('definitely not audio'), 'x.mp3', { ffmpeg: null })).rejects.toMatchObject({ reason: 'invalid_audio' });
  });

  it.runIf(ffmpegPath !== undefined)('ffmpeg 兜底：afconvert 不可用时 ogg/opus 也能转', async () => {
    const dir = tempDir();
    const source = path.join(dir, 'src.wav');
    fs.writeFileSync(source, encodePcm16Wav(tone(3, 16000, 0.3, 200), 16000));
    execFileSync(ffmpegPath!, ['-nostdin', '-loglevel', 'error', '-y', '-i', source, '-c:a', 'libopus', path.join(dir, 'a.ogg')]);
    const ogg = await convertToWav(fs.readFileSync(path.join(dir, 'a.ogg')), 'a.ogg', { afconvert: null, ffmpeg: ffmpegPath! });
    expect(ogg).toMatchObject({ via: 'ffmpeg', container: 'ogg' });
    expect(normalizeVoiceAudio(ogg.wav).durationSec).toBeGreaterThan(2.5);
  });
});

describe('VoiceLibrary', () => {
  it('7 个预置音色：清单与 protocol 键表一致；init-audio 都能原字节读出，sha 与清单一致；都过得了音色库校验且不被修剪', () => {
    expect(VOICE_PRESETS.map((preset) => preset.key)).toEqual([...VOICE_PRESET_KEYS]);
    expect(VOICE_PRESETS.filter((preset) => preset.isDefault).map((preset) => `builtin:${preset.file}`)).toEqual([VOICE_DEFAULT_ID]);
    clearInitAudioCache();
    for (const preset of VOICE_PRESETS) {
      const audio = loadInitAudio(`builtin:${preset.file}`);
      expect(audio.converted, preset.key).toBe(false);
      expect(audio.sha256, preset.key).toBe(preset.sha256);
      expect(audio.durationSec, preset.key).toBeGreaterThan(5);
      const normalized = normalizeVoiceAudio(Buffer.from(audio.data, 'base64'));
      expect(normalized.trimmedSec, preset.key).toBe(0);
      expect(sha(normalized.wav), preset.key).toBe(preset.sha256);
    }
    expect(fs.existsSync(path.join(__dirname, '../src/plugins/o5-adapter/assets/VOICES-NOTICE.txt'))).toBe(true);
  });

  it('随包音色：7 个预置按清单顺序排最前（默认在第一）、带性别 / 语种 / 来源许可；不可改名 / 删除；文件与 sha 对得上', async () => {
    const { ctx } = await createLibrary();
    const list = ctx.voiceLibrary.list();
    expect(list.map((voice) => voice.preset?.key)).toEqual([...VOICE_PRESET_KEYS]);
    const [first] = list;
    expect(first).toMatchObject({
      id: BUILTIN,
      name: '默认 · 温柔女声',
      source: 'builtin',
      builtin: true,
      durationSec: 6,
      sha256: BUILTIN_SHA256,
      preset: { key: 'o5-signature', gender: 'female', language: 'zh-CN', isDefault: true, license: '' },
    });
    expect(list.find((voice) => voice.preset?.key === 'zh-male-deep')).toMatchObject({
      id: 'builtin:zh-male-deep.wav',
      name: '低沉男声',
      preset: { gender: 'male', language: 'zh-CN', isDefault: false, license: 'Apache-2.0', sourceUrl: 'https://www.openslr.org/93/' },
    });
    expect(list.find((voice) => voice.preset?.key === 'en-female')?.preset).toMatchObject({ language: 'en-GB', license: 'CC0-1.0' });
    expect(reasonOf(() => ctx.voiceLibrary.rename('builtin:en-male.wav', 'x'))).toBe('builtin');
    expect(reasonOf(() => ctx.voiceLibrary.remove('builtin:en-male.wav'))).toBe('builtin');
    expect(ctx.voiceLibrary.filePath(BUILTIN)).toBe(path.resolve(BUILTIN_FILE));
    expect(reasonOf(() => ctx.voiceLibrary.rename(BUILTIN, 'x'))).toBe('builtin');
    expect(reasonOf(() => ctx.voiceLibrary.remove(BUILTIN))).toBe('builtin');
    expect(ctx.voiceLibrary.findBySha(BUILTIN_SHA256)?.id).toBe(BUILTIN);
  });

  it('新增：落表 + 落文件（id = v_ + sha 前 16 位）、去重、列表新 → 旧、改名、删除', async () => {
    const { ctx, root } = await createLibrary();
    const wavA = encodePcm16Wav(tone(4, 16000), 16000);
    const created = await ctx.voiceLibrary.create({ name: ' 男声 ', source: 'import', audio: wavA.toString('base64') });
    expect(created.duplicate).toBe(false);
    expect(created.voice).toMatchObject({ id: `v_${sha(wavA).slice(0, 16)}`, name: '男声', source: 'import', builtin: false, durationSec: 4, sha256: sha(wavA) });
    const file = path.join(root, `${sha(wavA)}.wav`);
    expect(fs.readFileSync(file).equals(wavA)).toBe(true);
    expect(ctx.voiceLibrary.filePath(created.voice.id)).toBe(file);
    // 同一段声音再传：不新增，回已有那条（名字不变）
    const again = await ctx.voiceLibrary.create({ name: '另一个名字', source: 'record', audio: wavA.toString('base64') });
    expect(again).toMatchObject({ duplicate: true, voice: { id: created.voice.id, name: '男声' } });
    // 与随包音色字节相同：直接回随包那条，不在库目录里另存
    const builtinBytes = fs.readFileSync(BUILTIN_FILE);
    const same = await ctx.voiceLibrary.create({ name: '抄一份', source: 'import', audio: builtinBytes.toString('base64') });
    expect(same).toMatchObject({ duplicate: true, voice: { id: BUILTIN } });
    expect(fs.existsSync(path.join(root, `${BUILTIN_SHA256}.wav`))).toBe(false);
    // 第二个音色排在第一个前面（新 → 旧），随包始终在最前
    await new Promise((resolve) => setTimeout(resolve, 5));
    const wavB = encodePcm16Wav(tone(3, 16000, 0.2, 330), 16000);
    const second = (await ctx.voiceLibrary.create({ name: '录的', source: 'record', audio: wavB.toString('base64') })).voice;
    expect(ctx.voiceLibrary.list().map((voice) => voice.id).slice(VOICE_PRESETS.length)).toEqual([second.id, created.voice.id]);
    expect(ctx.voiceLibrary.list()[0]!.id).toBe(BUILTIN);
    expect(ctx.voiceLibrary.rename(second.id, '我的声音').name).toBe('我的声音');
    expect(reasonOf(() => ctx.voiceLibrary.rename(second.id, '   '))).toBe('bad_name');
    expect(reasonOf(() => ctx.voiceLibrary.rename(second.id, 'x'.repeat(41)))).toBe('bad_name');
    ctx.voiceLibrary.remove(second.id);
    expect(ctx.voiceLibrary.get(second.id)).toBeUndefined();
    expect(fs.existsSync(path.join(root, `${sha(wavB)}.wav`))).toBe(false);
    expect(reasonOf(() => ctx.voiceLibrary.remove(second.id))).toBe('not_found');
  });

  it('check：转换 + 修剪 + 校验但不存', async () => {
    const { ctx, root } = await createLibrary();
    const samples = new Float32Array(16000 * 5);
    samples.set(tone(2, 16000), 16000 * 1.5);
    const result = await ctx.voiceLibrary.check({ audio: encodePcm16Wav(samples, 16000).toString('base64'), filename: 'rec.wav' });
    expect(result).toMatchObject({ durationSec: 3, trimmedSec: 2 });
    expect(ctx.voiceLibrary.list()).toHaveLength(VOICE_PRESETS.length);
    expect(fs.existsSync(root) ? fs.readdirSync(root) : []).toEqual([]);
    expect(await reasonOfAsync(() => ctx.voiceLibrary.check({ audio: encodePcm16Wav(new Float32Array(48000), 16000).toString('base64') }))).toBe('silent');
  });

  it('正在使用的音色（o5-adapter.voice）不能删；换掉之后可以删', async () => {
    const { ctx } = await createLibrary();
    const voice = (await ctx.voiceLibrary.create({ name: 'A', source: 'import', audio: encodePcm16Wav(tone(2, 16000), 16000).toString('base64') })).voice;
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    expect(reasonOf(() => ctx.voiceLibrary.remove(voice.id))).toBe('in_use');
    ctx.configCenter.set('o5-adapter', 'voice', '');
    ctx.voiceLibrary.remove(voice.id);
    expect(ctx.voiceLibrary.list()).toHaveLength(VOICE_PRESETS.length);
  });

  it('上传校验：空数据 / 太大 / 名字非法 / 音频不合格', async () => {
    const { ctx } = await createLibrary();
    expect(await reasonOfAsync(() => ctx.voiceLibrary.create({ name: 'A', source: 'import', audio: '' }))).toBe('invalid_audio');
    expect(await reasonOfAsync(() => ctx.voiceLibrary.create({ name: 'A', source: 'import', audio: Buffer.alloc(13 * 1024 * 1024).toString('base64') }))).toBe('too_large');
    expect(await reasonOfAsync(() => ctx.voiceLibrary.create({ name: '', source: 'import', audio: encodePcm16Wav(tone(2, 16000), 16000).toString('base64') }))).toBe('bad_name');
    expect(await reasonOfAsync(() => ctx.voiceLibrary.create({ name: 'A', source: 'record', audio: encodePcm16Wav(new Float32Array(32000), 16000).toString('base64') }))).toBe('silent');
    expect(ctx.voiceLibrary.list()).toHaveLength(VOICE_PRESETS.length);
  });

  it('文件丢了：filePath 回 undefined（开会话据此如实报错）；再传同一段补回文件', async () => {
    const { ctx, root } = await createLibrary();
    const wav = encodePcm16Wav(tone(2, 16000), 16000);
    const voice = (await ctx.voiceLibrary.create({ name: 'A', source: 'import', audio: wav.toString('base64') })).voice;
    fs.rmSync(path.join(root, `${voice.sha256}.wav`));
    expect(ctx.voiceLibrary.filePath(voice.id)).toBeUndefined();
    expect((await ctx.voiceLibrary.create({ name: 'A', source: 'import', audio: wav.toString('base64') })).duplicate).toBe(true);
    expect(ctx.voiceLibrary.filePath(voice.id)).toBe(path.join(root, `${voice.sha256}.wav`));
  });

  it('v33 守卫式补跑：库版本已 ≥33 却没有 voices 表（只跑过别的开发线）→ 重开补建', async () => {
    const file = path.join(tempDir(), 'harness.db');
    const open = async (): Promise<Context> => {
      const ctx = new Context();
      ctx.plugin(SqliteService, { path: file });
      await ctx.start();
      return ctx;
    };
    const first = await open();
    first.sqlite.db.exec('DROP TABLE voices');
    await first.stop();
    await new Promise((resolve) => setImmediate(resolve));
    const second = await open();
    contexts.push(second);
    expect(second.sqlite.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voices'").get()).toBeTruthy();
  });

  it('v33 迁移：新库有 voices 表；id 形状不对的查询不碰库', async () => {
    const { ctx } = await createLibrary();
    expect(ctx.sqlite.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voices'").get()).toBeTruthy();
    expect(ctx.voiceLibrary.get('v_../../etc')).toBeUndefined();
    expect(ctx.voiceLibrary.filePath('default')).toBeUndefined();
  });
});
