/**
 * semantic-v4 init 音频加载器单测（init-audio.ts）：builtin / 绝对路径 / ~/ 解析、16k 单声道 PCM16 原字节直通（保 sha，要求头自洽）、
 * 其它格式转换 + warn（命中缓存也告警）、缓存、坏文件 / 超限（时长 60 秒、文件 64MB stat 即拒）的可读报错、InitAudioError.field。
 * 全部用临时目录里现造的 WAV，不碰网络。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_REF_AUDIO,
  INIT_AUDIO_MAX_BYTES,
  INIT_AUDIO_MAX_FILE_BYTES,
  InitAudioError,
  builtinAudioDir,
  clearInitAudioCache,
  decodeWavMono,
  encodePcm16Wav,
  listBuiltinAudio,
  loadInitAudio,
  parseWav,
  resampleMono,
  resolveInitAudioPath,
  wavBase64ToFloat32Base64,
} from '../src/plugins/o5-adapter/init-audio';

/** 随包训练参考音频的 sha256（O5 v4 规格 §4）。 */
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';

/** 手写 WAV：fmt 块按参数写（formatTag 0xfffe 时带 EXTENSIBLE 子格式），extraChunks 插在 fmt 与 data 之间。 */
function wav(options: {
  formatTag?: number;
  subFormat?: number;
  sampleRate: number;
  channels: number;
  bits: number;
  data: Buffer;
  extraChunks?: Buffer[];
  dataSizeField?: number;
}): Buffer {
  const extensible = options.formatTag === 0xfffe;
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(options.formatTag ?? 1, 0);
  fmt.writeUInt16LE(options.channels, 2);
  fmt.writeUInt32LE(options.sampleRate, 4);
  fmt.writeUInt32LE((options.sampleRate * options.channels * options.bits) / 8, 8);
  fmt.writeUInt16LE((options.channels * options.bits) / 8, 12);
  fmt.writeUInt16LE(options.bits, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(options.bits, 18);
    fmt.writeUInt16LE(options.subFormat ?? 1, 24);
  }
  const chunk = (id: string, body: Buffer, sizeField = body.length): Buffer => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'ascii');
    head.writeUInt32LE(sizeField, 4);
    return Buffer.concat([head, body, body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const body = Buffer.concat([chunk('fmt ', fmt), ...(options.extraChunks ?? []), chunk('data', options.data, options.dataSizeField)]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function pcm16(samples: number[]): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => out.writeInt16LE(value, index * 2));
  return out;
}

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-init-audio-'));
  clearInitAudioCache();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, bytes: Buffer): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

describe('builtin: 随包音频', () => {
  it('随包目录里有训练参考音频；builtin: 原字节直通（sha256 不变、16k 单声道 6.0s）', () => {
    expect(listBuiltinAudio()).toContain('ref_minicpm_signature_fix.wav');
    expect(BUILTIN_REF_AUDIO).toBe('builtin:ref_minicpm_signature_fix.wav');
    const warn = vi.fn();
    const loaded = loadInitAudio(BUILTIN_REF_AUDIO, { warn });
    expect(loaded.path).toBe(path.join(builtinAudioDir(), 'ref_minicpm_signature_fix.wav'));
    expect(loaded.converted).toBe(false);
    expect(loaded.durationSec).toBeCloseTo(6.0, 1);
    expect(createHash('sha256').update(Buffer.from(loaded.data, 'base64')).digest('hex')).toBe(BUILTIN_SHA256);
    expect(warn).not.toHaveBeenCalled();
  });

  it('不存在的随包文件 / 想逃出随包目录：报错并列出可用的随包音频', () => {
    expect(() => resolveInitAudioPath('builtin:nope.wav', { label: 'TTS' })).toThrow(/TTS填的随包音频 builtin:nope\.wav 不存在.*builtin:ref_minicpm_signature_fix\.wav/);
    expect(() => resolveInitAudioPath('builtin:../index.ts')).toThrow(InitAudioError);
    expect(() => resolveInitAudioPath('builtin:')).toThrow(InitAudioError);
    // 注入的随包目录（测试 / 打包校验）
    write('mine.wav', wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([1, 2]) }));
    expect(resolveInitAudioPath('builtin:mine.wav', { builtinDir: dir })).toBe(path.join(dir, 'mine.wav'));
  });
});

describe('本机路径解析', () => {
  it('绝对路径原样；~/ 按家目录展开；相对路径报错（指路 builtin:）', () => {
    expect(resolveInitAudioPath('/srv/ref.wav')).toBe('/srv/ref.wav');
    expect(resolveInitAudioPath('  ~/voice/ref.wav ', { homeDir: '/Users/me' })).toBe('/Users/me/voice/ref.wav');
    expect(() => resolveInitAudioPath('ref.wav', { label: 'System 参考音频' })).toThrow(
      /System 参考音频「ref\.wav」不是绝对路径.*builtin:ref_minicpm_signature_fix\.wav/,
    );
  });

  it('文件不存在 / 是目录 / 不是 WAV / 结构不完整：可读报错', () => {
    expect(() => loadInitAudio(path.join(dir, 'missing.wav'), { label: 'TTS Prompt 音频' })).toThrow(/TTS Prompt 音频找不到本机文件 .*missing\.wav/);
    expect(() => loadInitAudio(dir)).toThrow(/不是文件/);
    expect(() => loadInitAudio(write('a.wav', Buffer.from('ID3\u0003 mp3 bytes here')))).toThrow(/不是 WAV 文件/);
    const noData = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: Buffer.alloc(0) }).subarray(0, 36);
    expect(() => loadInitAudio(write('b.wav', noData))).toThrow(/缺 data 块/);
    expect(() => loadInitAudio(write('c.wav', wav({ formatTag: 2, sampleRate: 16_000, channels: 1, bits: 4, data: Buffer.alloc(8) })))).toThrow(
      /编码不支持（格式码 0x2/,
    );
    expect(() => loadInitAudio(write('d.wav', wav({ sampleRate: 16_000, channels: 1, bits: 16, data: Buffer.alloc(0) })))).toThrow(/没有音频数据/);
  });
});

describe('格式处理', () => {
  it('16k 单声道 PCM16（中间夹 LIST 块、奇数长度块补齐）：原字节直通、不告警', () => {
    const bytes = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([0, 1000, -1000, 32767]), extraChunks: [Buffer.from('LIST\u0003\u0000\u0000\u0000abc\u0000', 'latin1')] });
    const warn = vi.fn();
    const loaded = loadInitAudio(write('ok.wav', bytes), { warn });
    expect(Buffer.from(loaded.data, 'base64').equals(bytes)).toBe(true);
    expect(loaded).toMatchObject({ converted: false, bytes: bytes.length, sourceFormat: '16000 Hz 1 声道 PCM16' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('44.1k 双声道 float32 → 混单声道、重采样 16k、重编 PCM16，记一条 warn；再读命中缓存，照样告警（每次调用一次）', () => {
    const frames = 4410; // 0.1 秒
    const data = Buffer.alloc(frames * 2 * 4);
    for (let i = 0; i < frames; i += 1) {
      data.writeFloatLE(0.5, i * 8); // 左声道 0.5
      data.writeFloatLE(0.1, i * 8 + 4); // 右声道 0.1 → 混音 0.3
    }
    const file = write('stereo.wav', wav({ formatTag: 3, sampleRate: 44_100, channels: 2, bits: 32, data }));
    const warn = vi.fn();
    const loaded = loadInitAudio(file, { warn, label: 'TTS Prompt 音频' });
    expect(loaded.converted).toBe(true);
    expect(loaded.sourceFormat).toBe('44100 Hz 2 声道 float32');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('已转成 16 kHz 单声道 PCM16');
    const out = Buffer.from(loaded.data, 'base64');
    const format = parseWav(out);
    expect(format).toMatchObject({ formatTag: 1, sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    const samples = decodeWavMono(out, format);
    expect(samples.length).toBe(1600);
    expect(samples[800]!).toBeCloseTo(0.3, 3); // 直流增益 1
    expect(loadInitAudio(file, { warn })).toBe(loaded);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('缓存不吞告警：体检先读（不传 warn）填了缓存，之后开会话带 warn 的调用照样告警', () => {
    const file = write('22k.wav', wav({ sampleRate: 22_050, channels: 1, bits: 16, data: pcm16([1, 2, 3, 4]) }));
    expect(loadInitAudio(file).converted).toBe(true);
    const warn = vi.fn();
    expect(loadInitAudio(file, { warn, label: 'System 参考音频' }).converted).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/System 参考音频 .*22k\.wav 是 22050 Hz 1 声道 PCM16，已转成 16 kHz 单声道 PCM16/);
  });

  it('PCM24 / PCM32 / 8 位 / EXTENSIBLE 头都能解（EXTENSIBLE 的 16k 单声道 PCM16 也重编成标准头）', () => {
    const pcm24 = Buffer.alloc(3 * 3);
    [4_194_304, -4_194_304, 0].forEach((value, index) => pcm24.writeIntLE(value, index * 3, 3));
    const a = decodeWavMono(wav({ sampleRate: 16_000, channels: 1, bits: 24, data: pcm24 }), parseWav(wav({ sampleRate: 16_000, channels: 1, bits: 24, data: pcm24 })));
    expect(Array.from(a)).toEqual([0.5, -0.5, 0]);
    const pcm32 = Buffer.alloc(8);
    pcm32.writeInt32LE(1_073_741_824, 0);
    pcm32.writeInt32LE(-2_147_483_648, 4);
    const b32 = wav({ sampleRate: 8_000, channels: 1, bits: 32, data: pcm32 });
    expect(Array.from(decodeWavMono(b32, parseWav(b32)))).toEqual([0.5, -1]);
    const u8 = wav({ sampleRate: 8_000, channels: 1, bits: 8, data: Buffer.from([128, 192, 64, 255]) });
    expect(Array.from(decodeWavMono(u8, parseWav(u8)))).toEqual([0, 0.5, -0.5, 127 / 128]);
    const ext = wav({ formatTag: 0xfffe, subFormat: 1, sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([100, -100]) });
    const loaded = loadInitAudio(write('ext.wav', ext));
    expect(loaded.converted).toBe(true);
    const out = Buffer.from(loaded.data, 'base64');
    expect(Array.from(decodeWavMono(out, parseWav(out)))).toEqual([100 / 32768, -100 / 32768]);
  });

  it('data 长度写 0（流式录音）按文件剩余算；上传的 WAV 超过 32MB 上限拒绝（按头估算，不先解码）', () => {
    const streaming = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([5, 6, 7]), dataSizeField: 0 });
    expect(parseWav(streaming)).toMatchObject({ dataBytes: 6, declaredDataBytes: 0 });
    // 直通的 16k 单声道 PCM16（1 秒）夹了一个 33MB 的附加块：原字节整个上传会超过 32MB
    const junk = Buffer.alloc(8 + INIT_AUDIO_MAX_BYTES + 1024);
    junk.write('junk', 0, 'ascii');
    junk.writeUInt32LE(junk.length - 8, 4);
    const big = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: Buffer.alloc(32_000), extraChunks: [junk] });
    expect(() => loadInitAudio(write('big.wav', big))).toThrow(/转成 16 kHz 单声道 PCM16 后有 32\.\d MB，超过 32 MB 上限/);
  });

  it('时长超过 60 秒直接拒绝（说明这是参考音频、一般几秒），不解码不转换', () => {
    // 8 kHz 8 位单声道 61 秒（约 488KB）
    const long = write('long.wav', wav({ sampleRate: 8_000, channels: 1, bits: 8, data: Buffer.alloc(8_000 * 61, 128) }));
    expect(() => loadInitAudio(long, { label: 'TTS Prompt 音频' })).toThrow(/TTS Prompt 音频 .*long\.wav 有 61\.0 秒，超过 60 秒上限：这里要的是音色参考音频（一般几秒/);
    // 正好 60 秒放行
    expect(loadInitAudio(write('60s.wav', wav({ sampleRate: 8_000, channels: 1, bits: 8, data: Buffer.alloc(8_000 * 60, 128) }))).durationSec).toBe(60);
  });

  it('文件超过 64MB：stat 即拒，不读进内存', () => {
    const file = path.join(dir, 'huge.wav');
    fs.writeFileSync(file, wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([1, 2]) }));
    fs.truncateSync(file, INIT_AUDIO_MAX_FILE_BYTES + 1); // 稀疏文件，不真占盘
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => loadInitAudio(file, { label: 'System 参考音频' })).toThrow(/System 参考音频 .*huge\.wav 有 64 MB，超过 64 MB 上限：这里要的是音色参考音频/);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('文件变了（mtime / size）缓存失效重读', () => {
    const file = write('swap.wav', wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([1, 2]) }));
    const first = loadInitAudio(file);
    fs.writeFileSync(file, wav({ sampleRate: 16_000, channels: 1, bits: 16, data: pcm16([1, 2, 3, 4]) }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    const second = loadInitAudio(file);
    expect(second).not.toBe(first);
    expect(second.bytes).toBe(first.bytes + 4);
  });
});

describe('原字节直通要求头自洽（否则重编码）', () => {
  /** 16k 单声道 PCM16 采样（1000 个）。 */
  const samples = pcm16(Array.from({ length: 1000 }, (_, index) => (index % 50) * 100 - 2500));

  it('头自洽（data 声明长度 = 实际字节数）：原字节直通、不告警', () => {
    const bytes = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: samples });
    const warn = vi.fn();
    const loaded = loadInitAudio(write('ok.wav', bytes), { warn });
    expect(loaded.converted).toBe(false);
    expect(Buffer.from(loaded.data, 'base64').equals(bytes)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['data size = 0（流式写出）', 0],
    ['data size = 0xFFFFFFFF（流式写出）', 0xffffffff],
    ['data size 超过文件尾（截断的文件）', samples.length + 4000],
  ])('%s：重编成标准 44 字节头，采样不变，告警说明头不自洽', (_name, sizeField) => {
    const bytes = wav({ sampleRate: 16_000, channels: 1, bits: 16, data: samples, dataSizeField: sizeField });
    const warn = vi.fn();
    const loaded = loadInitAudio(write(`bad-${sizeField}.wav`, bytes), { warn });
    expect(loaded.converted).toBe(true);
    const out = Buffer.from(loaded.data, 'base64');
    const format = parseWav(out);
    expect(format).toMatchObject({ dataOffset: 44, dataBytes: samples.length, declaredDataBytes: samples.length });
    expect(out.subarray(44).equals(samples)).toBe(true); // 同采样率不重采样：PCM16 → float → PCM16 无损
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(`data 块头声明 ${sizeField} 字节、实际 ${samples.length} 字节`);
  });

  it('data 声明长度是奇数：重编码（丢掉半个采样），不原样上传', () => {
    const odd = Buffer.concat([samples, Buffer.from([7])]);
    const loaded = loadInitAudio(write('odd.wav', wav({ sampleRate: 16_000, channels: 1, bits: 16, data: odd })));
    expect(loaded.converted).toBe(true);
    expect(parseWav(Buffer.from(loaded.data, 'base64')).dataBytes).toBe(samples.length);
  });
});

describe('InitAudioError.field', () => {
  it('传了 field：解析 / 读取 / 校验失败的 InitAudioError 都带上它；不传就没有', () => {
    const field = 'o5-adapter.ttsPromptAudioPath';
    const fieldOf = (run: () => unknown): string | undefined => {
      try {
        run();
      } catch (error) {
        expect(error).toBeInstanceOf(InitAudioError);
        return (error as InitAudioError).field;
      }
      throw new Error('应当抛错');
    };
    expect(fieldOf(() => loadInitAudio('ref.wav', { field }))).toBe(field);
    expect(fieldOf(() => loadInitAudio(path.join(dir, 'missing.wav'), { field }))).toBe(field);
    expect(fieldOf(() => loadInitAudio(write('x.wav', Buffer.from('not a wav at all')), { field }))).toBe(field);
    expect(fieldOf(() => loadInitAudio(path.join(dir, 'missing.wav')))).toBeUndefined();
  });
});

describe('重采样 / 编码 / fc=false 垫片', () => {
  it('resampleMono：长度按比例、直流保持；同采样率原样返回', () => {
    const dc = new Float32Array(4800).fill(0.25);
    const down = resampleMono(dc, 48_000, 16_000);
    expect(down.length).toBe(1600);
    expect(down[10]!).toBeCloseTo(0.25, 5);
    expect(down[1590]!).toBeCloseTo(0.25, 5);
    const up = resampleMono(new Float32Array(800).fill(-0.5), 8_000, 16_000);
    expect(up.length).toBe(1600);
    expect(up[800]!).toBeCloseTo(-0.5, 5);
    expect(resampleMono(dc, 16_000, 16_000)).toBe(dc);
  });

  it('encodePcm16Wav：标准 44 字节头、两端饱和；wavBase64ToFloat32Base64 = 采样/32768 的 float32 LE', () => {
    const out = encodePcm16Wav(new Float32Array([1.5, -2, 0.5, Number.NaN]), 16_000);
    expect(out.length).toBe(44 + 8);
    expect(parseWav(out)).toMatchObject({ formatTag: 1, rawFormatTag: 1, sampleRate: 16_000, channels: 1, bitsPerSample: 16, dataOffset: 44, dataBytes: 8 });
    expect([0, 1, 2, 3].map((index) => out.readInt16LE(44 + index * 2))).toEqual([32767, -32768, 16384, 0]);
    const floats = Buffer.from(wavBase64ToFloat32Base64(out.toString('base64')), 'base64');
    expect(Array.from(new Float32Array(floats.buffer, floats.byteOffset, 4))).toEqual([32767 / 32768, -1, 0.5, 0]);
    expect(() => wavBase64ToFloat32Base64(Buffer.from('nope').toString('base64'))).toThrow(InitAudioError);
  });
});
