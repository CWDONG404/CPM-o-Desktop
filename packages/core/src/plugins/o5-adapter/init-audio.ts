/**
 * semantic-v4 init 音频：systemRefAudioPath / ttsPromptAudioPath 在 v4 下的语义 = 本机文件
 * （`builtin:<随包文件>` / 绝对路径 / `~/` 开头），读出 WAV、校验、按需转换后交给 buildInit 拼成
 * `{source:'base64', format:'wav', data}`（MiniCPM-o 5.5 v4 规格 §4）。
 *
 * - 16 kHz 单声道 PCM16（格式码 1）且头自洽（data 块声明长度 = 实际字节数：非 0 / 非 0xFFFFFFFF、偶数、不超文件尾）
 *   → 原字节直接 base64（保 sha256：随包训练参考音频与训练用的是同一份字节）；
 * - 其它（PCM 8/24/32 位、float32/64、多声道、其它采样率、EXTENSIBLE 头、头不自洽的 16k PCM16）→ 解码、混单声道、
 *   重采样到 16 kHz、重编 PCM16 WAV；调用方传了 warn 就每次（含命中缓存）记一条；转换后超过 INIT_AUDIO_MAX_BYTES 拒绝；
 * - 参考音频一般几秒：时长超过 INIT_AUDIO_MAX_DURATION_SEC、文件超过 INIT_AUDIO_MAX_FILE_BYTES（先 stat，不读）直接拒绝
 *   ——重采样是逐采样窗函数卷积（见 RESAMPLE_ZERO_CROSSINGS），长音频转换要数秒到数十秒，开会话前不能卡这么久；
 * - 按 (路径, mtimeMs, size) 缓存：每次开会话都要解析一遍，文件没变不重读不重算；
 * - 读不出来一律抛 InitAudioError（中文、可操作：哪个配置键、怎么改；传了 field 就带上配置键），调用方把 message 原样交给用户，
 *   绝不静默兜底。
 *
 * v4 fc_duplex=false 的兼容垫片要 float32 PCM（老 realtime 字段 voice.ref_audio_base64），见 wavBase64ToFloat32Base64。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INPUT_SAMPLE_RATE } from '@cpmo/protocol';

/** 随包音频前缀：`builtin:<文件名>` → 本目录 assets/<文件名>（build 时拷进 dist）。 */
export const BUILTIN_AUDIO_PREFIX = 'builtin:';
/** 首个随包文件：训练同款参考音频（16k 单声道 s16le 6.0s，sha256 b5b40ca8…）。 */
export const BUILTIN_REF_AUDIO_FILE = 'ref_minicpm_signature_fix.wav';
/** 配置里填的完整值（错误提示 / 体检 / 配方都用这一串）。 */
export const BUILTIN_REF_AUDIO = `${BUILTIN_AUDIO_PREFIX}${BUILTIN_REF_AUDIO_FILE}`;
/** 交给服务端的 WAV 上限（直通或转换后的字节数；有时长上限兜着，实际到不了，留作最后一道闸）。 */
export const INIT_AUDIO_MAX_BYTES = 32 * 1024 * 1024;
/** 参考音频时长上限（秒）：训练参考音频 6 秒，几秒到几十秒足够；再长转换要秒级、上传也大。 */
export const INIT_AUDIO_MAX_DURATION_SEC = 60;
/** 读文件前的上限（stat 即拒，不读进内存）：60 秒 48 kHz 双声道 float32 约 22 MB，64 MB 留足余量。 */
export const INIT_AUDIO_MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * 重采样核半宽（输出采样率下的过零点数）：8 个够参考音频用。代价 = 输出采样数 × 2×半宽/截止 个抽头（每个抽头一次 sin + cos）：
 * 48k→16k 每输出采样约 49 个抽头，本机（M 系列）实测 6 秒约 50ms、60 秒约 0.5s，慢机器翻几倍；不设时长上限的话一小时的
 * 文件要半分钟以上（开会话前同步算）——所以才有 INIT_AUDIO_MAX_DURATION_SEC。
 */
const RESAMPLE_ZERO_CROSSINGS = 8;
/** 缓存条目上限（两个配置键 × 偶尔换文件）。 */
const CACHE_MAX_ENTRIES = 8;
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** 读 / 校验 / 转换失败（message 是给用户看的中文原因；field = 出错的配置键 `<命名空间>.<键>`，调用方给了才有）。 */
export class InitAudioError extends Error {
  constructor(message: string, readonly field?: string) {
    super(message);
    this.name = 'InitAudioError';
  }
}

/** 一份可上 wire 的 init 音频：data = WAV 整体（含 RIFF 头）的 base64；path = 实际读的本机路径（builtin 已展开）。 */
export interface InitAudio {
  data: string;
  path: string;
  /** 交出去的 WAV 字节数。 */
  bytes: number;
  durationSec: number;
  /** 是否经过转换（false = 原字节直通）；sourceFormat 是源文件格式描述（如「48000 Hz 2 声道 float32」）。 */
  converted: boolean;
  sourceFormat: string;
  /** 交出去的 WAV 字节的 sha256（十六进制小写；v4 模型在 session.created 的 resume.*_sha256 回报同一个值，核对音色用）。 */
  sha256: string;
}

export interface InitAudioOptions {
  /** 配置键的人话名（拼进错误提示），如「TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）」。 */
  label?: string;
  /** 配置键（`<命名空间>.<键>`，如 o5-adapter.ttsPromptAudioPath）：抛出的 InitAudioError 带上它（前端据此深链到字段）。 */
  field?: string;
  /** 结果是转换过的（不是原字节直通）就告警：每次调用一次，命中缓存也告警；不想告警（体检）就别传。 */
  warn?: (message: string) => void;
  /** 随包音频目录（测试注入；缺省本模块旁的 assets/）。 */
  builtinDir?: string;
  /** `~/` 展开用的家目录（测试注入；缺省 os.homedir()）。 */
  homeDir?: string;
}

/** 随包音频目录：运行期 dist/plugins/o5-adapter/assets（package.json build 拷入），测试期 src 下同名目录。 */
export function builtinAudioDir(): string {
  return path.join(__dirname, 'assets');
}

/** 随包音频清单（错误提示列给用户；目录读不出来按空）。 */
export function listBuiltinAudio(dir = builtinAudioDir()): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.wav')).sort();
  } catch {
    return [];
  }
}

export const isBuiltinAudioValue = (value: string): boolean => value.trim().startsWith(BUILTIN_AUDIO_PREFIX);

/** 配置值 → 本机绝对路径（不读文件）；形式不对抛 InitAudioError。 */
export function resolveInitAudioPath(value: string, options: InitAudioOptions = {}): string {
  const label = options.label ?? '参考音频';
  const raw = value.trim();
  if (raw.startsWith(BUILTIN_AUDIO_PREFIX)) {
    const name = raw.slice(BUILTIN_AUDIO_PREFIX.length).trim();
    const dir = options.builtinDir ?? builtinAudioDir();
    const available = listBuiltinAudio(dir);
    // 只认目录里的文件名（不许 ../ 逃出随包目录）
    if (name === '' || name !== path.basename(name) || !available.includes(name)) {
      const list = available.length > 0 ? available.map((file) => `${BUILTIN_AUDIO_PREFIX}${file}`).join('、') : '（随包目录为空，安装包可能不完整）';
      throw new InitAudioError(`${label}填的随包音频 ${raw} 不存在：可用的随包音频有 ${list}`);
    }
    return path.join(dir, name);
  }
  if (raw === '~' || raw.startsWith('~/')) return path.join(options.homeDir ?? os.homedir(), raw.slice(1));
  if (!path.isAbsolute(raw)) {
    throw new InitAudioError(
      `${label}「${raw}」不是绝对路径：semantic-v4 读本机文件，请填本机 WAV 的绝对路径（或 ~/ 开头），或填 ${BUILTIN_REF_AUDIO}（随包训练参考音频）`,
    );
  }
  return raw;
}

/** WAV 头里解码要用的字段。 */
export interface WavFormat {
  /** 1=PCM，3=float（EXTENSIBLE 已按子格式归一）。 */
  formatTag: number;
  /** 头里原写的格式码（EXTENSIBLE = 0xfffe）。 */
  rawFormatTag: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  /** 实际可读的 data 字节数（声明长度为 0 或超过文件尾时按文件剩余截断）。 */
  dataBytes: number;
  /** data 块头里声明的长度（原值：流式写出的文件常是 0 / 0xFFFFFFFF；截断的文件大于 dataBytes）。 */
  declaredDataBytes: number;
}

/** 解析 RIFF/WAVE 头（fmt / data 块；块按偶数对齐；data 长度写 0 或超长按文件剩余截断）。 */
export function parseWav(buffer: Buffer, label = '音频'): WavFormat {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new InitAudioError(`${label}不是 WAV 文件（缺 RIFF/WAVE 头）：semantic-v4 只接受 WAV，先转成 16 kHz 单声道 PCM16 WAV`);
  }
  let fmt: Omit<WavFormat, 'dataOffset' | 'dataBytes' | 'declaredDataBytes'> | undefined;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      const rawFormatTag = buffer.readUInt16LE(body);
      // EXTENSIBLE：真实格式码在子格式 GUID 的头两个字节（fmt 体偏移 24）
      const formatTag = rawFormatTag === WAVE_FORMAT_EXTENSIBLE && size >= 26 && body + 26 <= buffer.length ? buffer.readUInt16LE(body + 24) : rawFormatTag;
      fmt = { formatTag, rawFormatTag, channels: buffer.readUInt16LE(body + 2), sampleRate: buffer.readUInt32LE(body + 4), bitsPerSample: buffer.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (fmt === undefined) break;
      const dataBytes = Math.min(size === 0 ? buffer.length - body : size, buffer.length - body);
      return { ...fmt, dataOffset: body, dataBytes, declaredDataBytes: size };
    }
    offset = body + size + (size & 1);
  }
  throw new InitAudioError(`${label}的 WAV 结构不完整（${fmt === undefined ? '缺 fmt 块' : '缺 data 块'}）：请用音频工具重新导出为 16 kHz 单声道 PCM16 WAV`);
}

function describeFormat(format: WavFormat): string {
  const kind = format.formatTag === WAVE_FORMAT_IEEE_FLOAT ? `float${format.bitsPerSample}` : `PCM${format.bitsPerSample}`;
  return `${format.sampleRate} Hz ${format.channels} 声道 ${kind}${format.rawFormatTag === WAVE_FORMAT_EXTENSIBLE ? '（EXTENSIBLE 头）' : ''}`;
}

/** 解码得了的编码：PCM 8/16/24/32 位、float32/64（音色库校验上传也用）。 */
export function supportedWavFormat(format: WavFormat): boolean {
  return supported(format);
}

function supported(format: WavFormat): boolean {
  if (format.channels < 1 || format.sampleRate < 1) return false;
  if (format.formatTag === WAVE_FORMAT_PCM) return [8, 16, 24, 32].includes(format.bitsPerSample);
  return format.formatTag === WAVE_FORMAT_IEEE_FLOAT && (format.bitsPerSample === 32 || format.bitsPerSample === 64);
}

/** 解码成单声道 float（多声道取平均；PCM 按 2^(位深-1) 归一，8 位无符号）。 */
export function decodeWavMono(buffer: Buffer, format: WavFormat): Float32Array {
  const bytesPerSample = format.bitsPerSample / 8;
  const frameBytes = bytesPerSample * format.channels;
  const out = new Float32Array(Math.floor(format.dataBytes / frameBytes));
  const float = format.formatTag === WAVE_FORMAT_IEEE_FLOAT;
  const read = (at: number): number => {
    if (float) {
      const value = format.bitsPerSample === 32 ? buffer.readFloatLE(at) : buffer.readDoubleLE(at);
      return Number.isFinite(value) ? value : 0;
    }
    if (format.bitsPerSample === 8) return (buffer.readUInt8(at) - 128) / 128;
    return buffer.readIntLE(at, bytesPerSample) / 2 ** (format.bitsPerSample - 1);
  };
  for (let frame = 0; frame < out.length; frame += 1) {
    const base = format.dataOffset + frame * frameBytes;
    let sum = 0;
    for (let channel = 0; channel < format.channels; channel += 1) sum += read(base + channel * bytesPerSample);
    out[frame] = sum / format.channels;
  }
  return out;
}

/** 窗函数 sinc 重采样（降采样时截止频率跟着降，防混叠；权重归一保直流增益 1）。 */
export function resampleMono(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || samples.length === 0) return samples;
  const ratio = to / from;
  const out = new Float32Array(Math.max(1, Math.round(samples.length * ratio)));
  const cutoff = Math.min(1, ratio);
  const halfWidth = RESAMPLE_ZERO_CROSSINGS / cutoff;
  for (let index = 0; index < out.length; index += 1) {
    const center = index / ratio;
    const start = Math.max(0, Math.ceil(center - halfWidth));
    const end = Math.min(samples.length - 1, Math.floor(center + halfWidth));
    let acc = 0;
    let weights = 0;
    for (let source = start; source <= end; source += 1) {
      const x = source - center;
      const t = x * cutoff;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const weight = sinc * 0.5 * (1 + Math.cos((Math.PI * x) / halfWidth));
      acc += samples[source]! * weight;
      weights += weight;
    }
    out[index] = weights !== 0 ? acc / weights : 0;
  }
  return out;
}

/** float（[-1,1]）→ 标准 44 字节头的 PCM16 WAV（与 pcm.ts 同口径：×32768 取整、两端饱和）。 */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2;
  const out = Buffer.alloc(44 + dataBytes);
  // RIFF 头 + 16 字节 fmt 块（PCM、单声道、块对齐 2、16 位）+ data 块
  out.write('RIFFxxxxWAVEfmt ', 0, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  [16, WAVE_FORMAT_PCM | (1 << 16), sampleRate, sampleRate * 2, 2 | (16 << 16)].forEach((word, index) => out.writeUInt32LE(word, 16 + index * 4));
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index]!;
    const sample = Number.isNaN(value) ? 0 : value >= 1 ? 32_767 : value <= -1 ? -32_768 : Math.min(32_767, Math.round(value * 32_768));
    out.writeInt16LE(sample, 44 + index * 2);
  }
  return out;
}

/** 缓存键 (路径, mtimeMs, size)；clearInitAudioCache 给测试用。 */
const cache = new Map<string, InitAudio>();
export const clearInitAudioCache = (): void => cache.clear();

/** 配置值 → 可上 wire 的 base64 WAV（规则见文件头；失败抛 InitAudioError，给了 options.field 就带上）。 */
export function loadInitAudio(value: string, options: InitAudioOptions = {}): InitAudio {
  try {
    const { loaded, named } = loadCached(value, options);
    if (loaded.converted) {
      options.warn?.(`o5-adapter: ${named}是 ${loaded.sourceFormat}，已转成 16 kHz 单声道 PCM16 再上传（原字节 sha 不保留；想保真请直接提供 16 kHz 单声道 PCM16 WAV）`);
    }
    return loaded;
  } catch (error) {
    if (error instanceof InitAudioError && error.field === undefined && options.field !== undefined) {
      throw new InitAudioError(error.message, options.field);
    }
    throw error;
  }
}

/** 16 kHz 单声道 PCM16、且 data 块声明长度 = 实际字节数（非 0 / 非 0xFFFFFFFF、偶数、不超文件尾）：原字节可直接上传。 */
export function passthroughable(format: WavFormat): boolean {
  return (
    format.rawFormatTag === WAVE_FORMAT_PCM && format.bitsPerSample === 16 && format.channels === 1 && format.sampleRate === INPUT_SAMPLE_RATE &&
    format.declaredDataBytes === format.dataBytes && format.dataBytes % 2 === 0
  );
}

/** loadInitAudio 的读 / 校验 / 转换 + 缓存（不告警、不补 field）。named = 拼进提示的「<label> <路径> 」。 */
function loadCached(value: string, options: InitAudioOptions): { loaded: InitAudio; named: string } {
  const label = options.label ?? '参考音频';
  const file = resolveInitAudioPath(value, options);
  const named = `${label} ${file} `;
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new InitAudioError(
      code === 'ENOENT'
        ? `${label}找不到本机文件 ${file}：semantic-v4 读的是本机文件（不是部署服务器路径），请确认路径，或改填 ${BUILTIN_REF_AUDIO}`
        : `${label}读不了 ${file}（${code ?? String(error)}）：检查文件权限`,
    );
  }
  if (!stat.isFile()) throw new InitAudioError(`${label} ${file} 不是文件：请填 WAV 文件的路径`);
  if (stat.size > INIT_AUDIO_MAX_FILE_BYTES) {
    throw new InitAudioError(
      `${named}有 ${(stat.size / 1024 / 1024).toFixed(0)} MB，超过 ${INIT_AUDIO_MAX_FILE_BYTES / 1024 / 1024} MB 上限：` +
        '这里要的是音色参考音频（一般几秒），截短到几秒到几十秒即可',
    );
  }
  const key = `${file}\u0000${stat.mtimeMs}\u0000${stat.size}`;
  const hit = cache.get(key);
  if (hit !== undefined) return { loaded: hit, named };
  let buffer: Buffer;
  try { buffer = fs.readFileSync(file); } catch (error) {
    throw new InitAudioError(`${label}读不了 ${file}（${(error as NodeJS.ErrnoException).code ?? String(error)}）：检查文件权限`);
  }
  const format = parseWav(buffer, named);
  if (!supported(format)) {
    throw new InitAudioError(
      `${named}的编码不支持（格式码 0x${format.formatTag.toString(16)}、${format.bitsPerSample} 位、${format.channels} 声道）：只支持 PCM 8/16/24/32 位与 float32/64，请转成 16 kHz 单声道 PCM16 WAV`,
    );
  }
  const frames = Math.floor(format.dataBytes / ((format.bitsPerSample / 8) * format.channels));
  const durationSec = frames / format.sampleRate;
  if (durationSec > INIT_AUDIO_MAX_DURATION_SEC) {
    throw new InitAudioError(
      `${named}有 ${durationSec.toFixed(1)} 秒，超过 ${INIT_AUDIO_MAX_DURATION_SEC} 秒上限：这里要的是音色参考音频（一般几秒，随包训练参考音频 6 秒），` +
        '截取几秒到几十秒干净的人声即可',
    );
  }
  const passthrough = passthroughable(format);
  // 转换后的大小先按头算（不用真算完才发现超限）
  const outBytes = passthrough ? buffer.length : 44 + Math.max(1, Math.round((frames * INPUT_SAMPLE_RATE) / format.sampleRate)) * 2;
  if (outBytes > INIT_AUDIO_MAX_BYTES) {
    throw new InitAudioError(
      `${named}转成 16 kHz 单声道 PCM16 后有 ${(outBytes / 1024 / 1024).toFixed(1)} MB，超过 ${INIT_AUDIO_MAX_BYTES / 1024 / 1024} MB 上限：参考音频截短到几秒到几十秒即可`,
    );
  }
  if (frames === 0) throw new InitAudioError(`${named}没有音频数据（data 块为空）：请换一个有声音的 WAV`);
  const wav = passthrough
    ? buffer
    : encodePcm16Wav(resampleMono(decodeWavMono(buffer, format), format.sampleRate, INPUT_SAMPLE_RATE), INPUT_SAMPLE_RATE);
  const sourceFormat = `${describeFormat(format)}${!passthrough && format.declaredDataBytes !== format.dataBytes ? `（data 块头声明 ${format.declaredDataBytes} 字节、实际 ${format.dataBytes} 字节）` : ''}`;
  const loaded: InitAudio = {
    data: wav.toString('base64'),
    path: file,
    bytes: wav.length,
    durationSec,
    converted: !passthrough,
    sourceFormat,
    sha256: crypto.createHash('sha256').update(wav).digest('hex'),
  };
  cache.set(key, loaded);
  while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  return { loaded, named };
}

/**
 * base64 WAV → base64 float32 LE（16 kHz 单声道）：v4 fc_duplex=false 兼容垫片的 voice.ref_audio_base64 /
 * tts_ref_audio_base64（老 realtime 字段，实测 K3 才有音频帧）。init 里的 WAV 已经是 16k 单声道 PCM16，这里仍走通用解码以防万一。
 */
export function wavBase64ToFloat32Base64(data: string): string {
  const buffer = Buffer.from(data, 'base64');
  const format = parseWav(buffer);
  if (!supported(format)) throw new InitAudioError(`WAV 编码不支持（格式码 0x${format.formatTag.toString(16)}、${format.bitsPerSample} 位）`);
  const samples = resampleMono(decodeWavMono(buffer, format), format.sampleRate, INPUT_SAMPLE_RATE);
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
}
