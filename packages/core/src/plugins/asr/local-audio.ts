/**
 * 本机转写的音频预处理（纯函数、零依赖；在 worker 线程里跑，主线程不碰整段 PCM 循环）：
 * WAV 解析（RIFF 逐块找 fmt / data，16 位 PCM，多声道取平均）、长段按静音处切块、分块文本拼接。
 */

export interface PcmAudio {
  /** 单声道 float32，[-1, 1]。 */
  samples: Float32Array;
  sampleRate: number;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** 切点搜索：块长的后 40% 里找最安静的一帧。 */
const SPLIT_SEARCH_FROM = 0.6;
const ENERGY_FRAME_SECONDS = 0.1;

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
}

/** WAV → 单声道 float32（只认 16 位 PCM；recording 插件写的正是 16kHz mono PCM16）。格式不对抛中文错误。 */
export function decodeWav(bytes: Uint8Array): PcmAudio {
  if (bytes.length < 12 || fourcc(bytes, 0) !== 'RIFF' || fourcc(bytes, 8) !== 'WAVE') throw new Error('不是 WAV 文件');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | undefined;
  let data: { offset: number; length: number } | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = fourcc(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= bytes.length) {
      format = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      data = { offset: body, length: Math.min(size, bytes.length - body) };
      break;
    }
    offset = body + size + (size % 2);
  }
  if (format === undefined) throw new Error('WAV 缺少 fmt 块');
  if (data === undefined) throw new Error('WAV 缺少 data 块');
  if ((format.audioFormat !== WAVE_FORMAT_PCM && format.audioFormat !== WAVE_FORMAT_EXTENSIBLE) || format.bitsPerSample !== 16) {
    throw new Error(`只支持 16 位 PCM WAV（这份是 format=${format.audioFormat}、${format.bitsPerSample} 位）`);
  }
  if (format.channels < 1 || format.sampleRate <= 0) throw new Error('WAV 声道数或采样率无效');
  const channels = format.channels;
  const frames = Math.floor(data.length / (2 * channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const base = data.offset + frame * 2 * channels;
    for (let channel = 0; channel < channels; channel += 1) sum += view.getInt16(base + channel * 2, true);
    samples[frame] = sum / channels / 32_768;
  }
  return { samples, sampleRate: format.sampleRate };
}

/**
 * 长段切块：每块不超过 maxSeconds；切点选在块尾 40% 区间里最安静的 100ms 中点（尽量不把字切断）。
 * 录音插件的能量 VAD 段没有长度上限，整段送 decode 会让单次耗时与 ORT 内存峰值随长度一起涨。
 */
export function splitForDecode(samples: Float32Array, sampleRate: number, maxSeconds: number): Float32Array[] {
  const maxLength = Math.max(1, Math.floor(maxSeconds * sampleRate));
  if (samples.length <= maxLength) return [samples];
  const frame = Math.max(1, Math.round(ENERGY_FRAME_SECONDS * sampleRate));
  const hop = Math.max(1, Math.floor(frame / 2));
  const chunks: Float32Array[] = [];
  let start = 0;
  while (samples.length - start > maxLength) {
    const searchTo = start + maxLength;
    let cut = searchTo;
    let quietest = Number.POSITIVE_INFINITY;
    for (let at = start + Math.floor(maxLength * SPLIT_SEARCH_FROM); at + frame <= searchTo; at += hop) {
      let energy = 0;
      for (let index = at; index < at + frame; index += 1) {
        const value = samples[index] ?? 0;
        energy += value * value;
      }
      // 同样安静时取更靠后的（块尽量长、块数尽量少）
      if (energy <= quietest) {
        quietest = energy;
        cut = at + Math.floor(frame / 2);
      }
    }
    chunks.push(samples.slice(start, cut));
    start = cut;
  }
  chunks.push(samples.slice(start));
  return chunks;
}

/** 分块文本拼接：两边都是字母数字时补一个空格，其余（中文、标点）直接相连。 */
export function joinTranscripts(parts: readonly string[]): string {
  let out = '';
  for (const raw of parts) {
    const part = raw.trim();
    if (part === '') continue;
    if (out !== '' && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(part)) out += ' ';
    out += part;
  }
  return out;
}
