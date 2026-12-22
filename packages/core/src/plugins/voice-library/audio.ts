/**
 * 音色库的音频校验与规整（唯一的一道：前端只传原文件字节，非 WAV / 我们解不了的 WAV 先经 convert.ts 交 afconvert / ffmpeg 转好）。
 *
 * - WAV 编码不支持 / 结构不完整 → invalid_audio；
 * - 时长 1–60 秒（VOICE_MIN_DURATION_SEC / VOICE_MAX_DURATION_SEC，与 init-audio 的上限同口径），先按头算，越界不解码；
 * - 首尾静音：某一侧超过 1 秒才剪，剪完留 0.5 秒（trimRange；正常的零点几秒不动，原字节保留）；
 * - 剪完的时长 < 1 秒 → too_short；有声部分（20ms 一帧、能量 ≥ -45 dBFS）不足 1 秒 → silent（几乎是静音）；
 * - 统一存成 16 kHz 单声道 PCM16 WAV：已经是、且头自洽的（init-audio 的 passthroughable）原字节保留（与随包音频同一份字节、
 *   sha 不变）；是 16k 单声道 PCM16 但头不自洽（data 块长度写 0 / 超长）的拷 PCM 数据、重写标准 44 字节头（不过浮点，无损）；
 *   其它格式解码、混单声道、重采样后重编（init-audio 同一套函数）。
 * 存下来的字节就是开会话时原样上传的字节（init-audio 对这样的文件直通），sha256 与模型回报的一致。
 */
import {
  VOICE_FRAME_MS,
  VOICE_MAX_DURATION_SEC,
  VOICE_MIN_DURATION_SEC,
  VOICE_MIN_VOICED_SEC,
  VOICE_TRIM_MIN_SEC,
  VOICE_TRIM_PAD_SEC,
  VOICE_VOICED_THRESHOLD_DB,
  type VoiceErrorReason,
  type VoiceLibraryErrorShape,
  INPUT_SAMPLE_RATE,
} from '@cpmo/protocol';
import {
  decodeWavMono,
  encodePcm16Wav,
  InitAudioError,
  parseWav,
  passthroughable,
  resampleMono,
  supportedWavFormat,
  type WavFormat,
} from '../o5-adapter/init-audio';

/** 音色库拒绝（message = 中文原因；reason / detail 供 admin-server 按语言出文案、定 HTTP 状态）。 */
export class VoiceLibraryError extends Error implements VoiceLibraryErrorShape {
  constructor(
    readonly reason: VoiceErrorReason,
    message: string,
    readonly detail?: VoiceLibraryErrorShape['detail'],
  ) {
    super(message);
    this.name = 'VoiceLibraryError';
  }
}

export interface NormalizedVoiceAudio {
  /** 标准头的 16 kHz 单声道 PCM16 WAV（存盘 / 上 wire 的字节）。 */
  wav: Buffer;
  durationSec: number;
  /** 有声部分时长（秒）。 */
  voicedSec: number;
  /** 剪掉的首尾静音合计（秒；0 = 没剪）。 */
  trimmedSec: number;
  /** 源格式描述（如「48000 Hz 2 声道 PCM16」）。 */
  sourceFormat: string;
}

function describe(format: WavFormat): string {
  const kind = format.formatTag === 3 ? `float${format.bitsPerSample}` : `PCM${format.bitsPerSample}`;
  return `${format.sampleRate} Hz ${format.channels} 声道 ${kind}`;
}

/** 已经是 16 kHz 单声道 PCM16（不看头是否自洽：数据照拷、头重写）。 */
function isPcm16Mono16k(format: WavFormat): boolean {
  return format.formatTag === 1 && format.bitsPerSample === 16 && format.channels === 1 && format.sampleRate === INPUT_SAMPLE_RATE;
}

/** PCM16 数据 → 标准 44 字节头 WAV（逐字节拷贝，不过浮点）。 */
function canonicalPcm16Wav(data: Buffer): Buffer {
  const dataBytes = data.length - (data.length % 2);
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(INPUT_SAMPLE_RATE, 24);
  out.writeUInt32LE(INPUT_SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataBytes, 40);
  data.copy(out, 44, 0, dataBytes);
  return out;
}

/** 有声时长：按 VOICE_FRAME_MS 一帧算 RMS（dBFS），≥ 门限的帧计入。 */
export function voicedSeconds(samples: Float32Array, sampleRate: number, thresholdDb = VOICE_VOICED_THRESHOLD_DB): number {
  const frame = Math.max(1, Math.round((sampleRate * VOICE_FRAME_MS) / 1000));
  let voicedFrames = 0;
  for (let start = 0; start + frame <= samples.length; start += frame) {
    let sum = 0;
    for (let index = start; index < start + frame; index += 1) sum += samples[index]! * samples[index]!;
    const rms = Math.sqrt(sum / frame);
    if (rms > 0 && 20 * Math.log10(rms) >= thresholdDb) voicedFrames += 1;
  }
  return (voicedFrames * frame) / sampleRate;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * 首尾静音的修剪范围（采样下标，[start, end)）：按 VOICE_FRAME_MS 一帧、能量 ≥ 门限算有声，
 * 某一侧静音超过 VOICE_TRIM_MIN_SEC 才剪，剪完那一侧留 VOICE_TRIM_PAD_SEC；没有有声帧回全段（交给 silent 判定）。
 */
export function trimRange(samples: Float32Array, sampleRate: number): { start: number; end: number } {
  const frame = Math.max(1, Math.round((sampleRate * VOICE_FRAME_MS) / 1000));
  let first = -1;
  let last = -1;
  for (let begin = 0, index = 0; begin + frame <= samples.length; begin += frame, index += 1) {
    let sum = 0;
    for (let at = begin; at < begin + frame; at += 1) sum += samples[at]! * samples[at]!;
    const rms = Math.sqrt(sum / frame);
    if (rms > 0 && 20 * Math.log10(rms) >= VOICE_VOICED_THRESHOLD_DB) {
      if (first < 0) first = index;
      last = index;
    }
  }
  if (first < 0) return { start: 0, end: samples.length };
  const pad = Math.round(VOICE_TRIM_PAD_SEC * sampleRate);
  const min = VOICE_TRIM_MIN_SEC * sampleRate;
  const lead = first * frame;
  const tail = samples.length - (last + 1) * frame;
  return {
    start: lead > min ? Math.max(0, lead - pad) : 0,
    end: tail > min ? Math.min(samples.length, (last + 1) * frame + pad) : samples.length,
  };
}

/** 校验 + 修剪首尾静音 + 规整（失败抛 VoiceLibraryError）。 */
export function normalizeVoiceAudio(buffer: Buffer): NormalizedVoiceAudio {
  let format: WavFormat;
  try {
    format = parseWav(buffer, '这段音频');
  } catch (error) {
    throw new VoiceLibraryError('invalid_audio', error instanceof InitAudioError ? error.message : '这段音频读不出来：请换一个音频文件');
  }
  if (!supportedWavFormat(format)) {
    throw new VoiceLibraryError('invalid_audio', `这段音频的编码不支持（${describe(format)}）：请换一个音频文件`, { format: describe(format) });
  }
  const frameBytes = (format.bitsPerSample / 8) * format.channels;
  const frames = Math.floor(format.dataBytes / frameBytes);
  const rawSec = frames / format.sampleRate;
  // 先按头算（越界不解码：重采样是逐采样卷积，太长的文件开销大）
  if (rawSec > VOICE_MAX_DURATION_SEC) {
    throw new VoiceLibraryError('too_long', `这段音频有 ${round1(rawSec)} 秒，超过 ${VOICE_MAX_DURATION_SEC} 秒：截一段 6–10 秒干净的人声就够了`, {
      durationSec: round1(rawSec),
    });
  }
  const mono = resampleMono(decodeWavMono(buffer, format), format.sampleRate, INPUT_SAMPLE_RATE);
  const { start, end } = trimRange(mono, INPUT_SAMPLE_RATE);
  const kept = mono.subarray(start, end);
  const durationSec = kept.length / INPUT_SAMPLE_RATE;
  const voicedSec = voicedSeconds(kept, INPUT_SAMPLE_RATE);
  if (voicedSec < VOICE_MIN_VOICED_SEC && durationSec >= VOICE_MIN_DURATION_SEC) {
    throw new VoiceLibraryError(
      'silent',
      `这段音频几乎没有声音（有声部分只有 ${round1(voicedSec)} 秒）：检查麦克风，或换一段有清楚人声的音频`,
      { voicedSec: round1(voicedSec) },
    );
  }
  const trimmed = start > 0 || end < mono.length;
  if (durationSec < VOICE_MIN_DURATION_SEC) {
    throw new VoiceLibraryError(
      voicedSec === 0 ? 'silent' : 'too_short',
      voicedSec === 0
        ? '这段音频几乎没有声音：检查麦克风，或换一段有清楚人声的音频'
        : `这段音频${trimmed ? '去掉首尾静音后' : ''}只有 ${round1(durationSec)} 秒，太短了：至少要 ${VOICE_MIN_DURATION_SEC} 秒，建议 6–10 秒`,
      voicedSec === 0 ? { voicedSec: 0 } : { durationSec: round1(durationSec) },
    );
  }
  // 没剪且头自洽：原字节保留（随包音频 / 标准 WAV 的 sha 不变）；16k 单声道 PCM16：拷 PCM 字节（无损）；其它：重编
  const wav =
    !trimmed && passthroughable(format)
      ? buffer
      : isPcm16Mono16k(format)
        ? canonicalPcm16Wav(buffer.subarray(format.dataOffset + start * 2, format.dataOffset + end * 2))
        : encodePcm16Wav(kept, INPUT_SAMPLE_RATE);
  return {
    wav,
    durationSec: round1(durationSec),
    voicedSec: round1(voicedSec),
    trimmedSec: round1((mono.length - kept.length) / INPUT_SAMPLE_RATE),
    sourceFormat: describe(format),
  };
}
