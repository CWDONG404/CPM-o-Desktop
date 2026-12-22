/**
 * PCM16(s16le) <-> float32 LE 互转（照 Go 版 adapter.go 翻译）。
 *
 * 线上契约：WS 音频帧为 base64 float32 LE；内部持久化 PCM16 s16le。
 */
import {
  FLOAT32_BYTES_PER_SAMPLE,
  PCM16_BYTES_PER_SAMPLE,
} from '@cpmo/protocol';

const PCM16_MAX = 32_767;
const PCM16_MIN = -32_768;
const PCM16_SCALE = 32_768;

/** PCM16 s16le → float32 LE 字节流（sample/32768，范围 [-1, 1)）。 */
export function pcm16ToFloat32(pcm16: Uint8Array): Uint8Array {
  if (pcm16.length % PCM16_BYTES_PER_SAMPLE !== 0) {
    throw new Error('invalid PCM16 byte length');
  }
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const out = new Uint8Array(pcm16.length * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i + 1 < pcm16.length; i += PCM16_BYTES_PER_SAMPLE) {
    const sample = view.getInt16(i, true);
    outView.setFloat32(i * 2, sample / PCM16_SCALE, true);
  }
  return out;
}

/** PCM16 s16le → base64(float32 LE)（发给 O5 的 input.append.audio 格式）。 */
export function pcm16ToFloat32Base64(pcm16: Uint8Array): string {
  return Buffer.from(pcm16ToFloat32(pcm16)).toString('base64');
}

/**
 * float32 LE 字节流 → PCM16 s16le。
 * NaN/Inf 归零；clamp 到 [-1, 1]；>=1 → 32767，<=-1 → -32768（与 Go 版一致）。
 */
export function float32LEToPcm16(raw: Uint8Array): Uint8Array {
  if (raw.length % FLOAT32_BYTES_PER_SAMPLE !== 0) {
    throw new Error('invalid float32 PCM byte length');
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Uint8Array(raw.length / 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < raw.length; i += FLOAT32_BYTES_PER_SAMPLE) {
    let value = view.getFloat32(i, true);
    if (Number.isNaN(value) || !Number.isFinite(value)) value = 0;
    let sample: number;
    if (value >= 1) {
      sample = PCM16_MAX;
    } else if (value <= -1) {
      sample = PCM16_MIN;
    } else {
      sample = Math.round(value * PCM16_SCALE);
    }
    outView.setInt16(i / 2, sample, true);
  }
  return out;
}

// ─── RMS 观测（上行链路防盲调；纯函数，调用方自负 try/catch 旁路纪律） ───

/** 静音下限（避免 log10(0)=-Inf；-120dB 已远低于 16bit 量化噪声底）。 */
export const RMS_DB_FLOOR = -120;

function rmsToDb(sumSquares: number, sampleCount: number): number {
  if (sampleCount <= 0) return RMS_DB_FLOOR;
  const rms = Math.sqrt(sumSquares / sampleCount);
  if (rms <= 0) return RMS_DB_FLOOR;
  return Math.max(RMS_DB_FLOOR, 20 * Math.log10(rms));
}

/** PCM16 s16le 字节流 → RMS dBFS（满幅 0dB；全零/空返回 RMS_DB_FLOOR）。 */
export function pcm16RmsDb(pcm16: Uint8Array): number {
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 1 < pcm16.length; i += PCM16_BYTES_PER_SAMPLE) {
    const sample = view.getInt16(i, true) / PCM16_SCALE;
    sum += sample * sample;
    count += 1;
  }
  return rmsToDb(sum, count);
}

/** base64(float32 LE) → RMS dBFS（上行 unit 的 wire 形状；NaN/Inf 样本按 0 计）。 */
export function float32Base64RmsDb(encoded: string): number {
  const raw = Buffer.from(encoded, 'base64');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let sum = 0;
  let count = 0;
  for (let i = 0; i + FLOAT32_BYTES_PER_SAMPLE <= raw.length; i += FLOAT32_BYTES_PER_SAMPLE) {
    let value = view.getFloat32(i, true);
    if (Number.isNaN(value) || !Number.isFinite(value)) value = 0;
    sum += value * value;
    count += 1;
  }
  return rmsToDb(sum, count);
}

/** base64(PCM16 s16le) → RMS dBFS（浏览器 audio.chunk / 下行 audio.out 的 wire 形状）。 */
export function pcm16Base64RmsDb(encoded: string): number {
  const raw = Buffer.from(encoded, 'base64');
  return pcm16RmsDb(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
}

/** base64(float32 LE) → PCM16 s16le（收 O5 TTS 输出用，24kHz）。 */
export function float32Base64ToPcm16(encoded: string): Uint8Array {
  const raw = Buffer.from(encoded, 'base64');
  return float32LEToPcm16(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
}

// ─── 16k → 24k 线性插值（gpt-live 上行：浏览器 16k 块 → 会话格式 24k） ───

/**
 * PCM16 s16le 16kHz → 24kHz 线性插值重采样器（有状态，跨块连续）。
 *
 * 输出第 k 个样本取输入流位置 t = k·2/3：t 落在整数点直接取样，否则在相邻两点间线性插值。
 * 跨块只需记住上一块的最后一个样本——块尾那个需要「下一块第一个样本」的输出点留到下一块再出，
 * 所以长期输出/输入恰好 3:2，块边界没有咔哒声（无状态逐块插值会在每 128ms 边界复制末样本）。
 * 每条连接一个实例（随 codec 重建），计数器到会话级时长也远在 Number 精度内。
 */
export class Pcm16Upsampler16kTo24k {
  /** 已消费的输入样本数（整条流的绝对下标）。 */
  private inputCount = 0;
  /** 已产出的输出样本数。 */
  private outputCount = 0;
  /** 输入流里下标 inputCount-1 的样本（上一块的最后一个）。 */
  private lastSample = 0;

  /** 一块 16k PCM16 → 24k PCM16（奇数字节的尾字节丢弃；空块返回空）。 */
  push(pcm16: Uint8Array): Uint8Array {
    const count = Math.floor(pcm16.length / PCM16_BYTES_PER_SAMPLE);
    if (count === 0) return new Uint8Array(0);
    const view = new DataView(pcm16.buffer, pcm16.byteOffset, count * PCM16_BYTES_PER_SAMPLE);
    const base = this.inputCount; // 本块第一个样本的绝对下标
    const last = base + count - 1; // 本块之后可用的最大下标
    const sampleAt = (index: number): number =>
      index < base ? this.lastSample : view.getInt16((index - base) * PCM16_BYTES_PER_SAMPLE, true);
    const out: number[] = [];
    for (;;) {
      const scaled = this.outputCount * 2; // t = scaled / 3
      const index = Math.floor(scaled / 3);
      const remainder = scaled - index * 3;
      if (remainder === 0 ? index > last : index + 1 > last) break;
      const value =
        remainder === 0 ? sampleAt(index) : sampleAt(index) + ((sampleAt(index + 1) - sampleAt(index)) * remainder) / 3;
      out.push(Math.max(PCM16_MIN, Math.min(PCM16_MAX, Math.round(value))));
      this.outputCount += 1;
    }
    this.lastSample = view.getInt16((count - 1) * PCM16_BYTES_PER_SAMPLE, true);
    this.inputCount += count;
    const bytes = new Uint8Array(out.length * PCM16_BYTES_PER_SAMPLE);
    const outView = new DataView(bytes.buffer);
    for (let i = 0; i < out.length; i += 1) outView.setInt16(i * PCM16_BYTES_PER_SAMPLE, out[i]!, true);
    return bytes;
  }
}
