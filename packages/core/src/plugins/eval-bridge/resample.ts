/**
 * PCM16 s16le 任意整数采样率间的线性插值重采样器（有状态，跨块连续）。
 *
 * 评测桥默认协商 in_rate=16000 / out_rate=24000，与 harness 内部口径一致时直通不转换；只有配置把速率改成别的值
 * 时才经过它（上行 in_rate → 16 k 喂 unit 分帧器，下行 24 k → out_rate 上报）。跨块只记上一块的最后一个样本，
 * 块边界不复制末样本（与 o5-adapter/pcm.ts 的 16k→24k 专用版同一思路，这里放开成任意比率）。
 */
import { PCM16_BYTES_PER_SAMPLE } from '@cpmo/protocol';

const PCM16_MAX = 32_767;
const PCM16_MIN = -32_768;

export class LinearResampler {
  /** 已消费的输入样本数（整条流的绝对下标）。 */
  private inputCount = 0;
  /** 已产出的输出样本数。 */
  private outputCount = 0;
  /** 输入流里下标 inputCount-1 的样本。 */
  private lastSample = 0;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
  ) {
    if (!Number.isInteger(fromRate) || !Number.isInteger(toRate) || fromRate <= 0 || toRate <= 0) {
      throw new Error(`invalid sample rates: ${fromRate} -> ${toRate}`);
    }
  }

  /** 速率相同：直通，不做任何转换。 */
  get passthrough(): boolean {
    return this.fromRate === this.toRate;
  }

  /** 一块输入 → 一块输出（奇数字节的尾字节丢弃；空块返回空）。 */
  push(pcm16: Uint8Array): Uint8Array {
    if (this.passthrough) return pcm16;
    const count = Math.floor(pcm16.length / PCM16_BYTES_PER_SAMPLE);
    if (count === 0) return new Uint8Array(0);
    const view = new DataView(pcm16.buffer, pcm16.byteOffset, count * PCM16_BYTES_PER_SAMPLE);
    const base = this.inputCount;
    const last = base + count - 1;
    const sampleAt = (index: number): number =>
      index < base ? this.lastSample : view.getInt16((index - base) * PCM16_BYTES_PER_SAMPLE, true);
    const out: number[] = [];
    for (;;) {
      // 第 k 个输出样本对应输入流位置 t = k * from / to（有理数，用整数分子分母避免浮点漂移）
      const numerator = this.outputCount * this.fromRate;
      const index = Math.floor(numerator / this.toRate);
      const remainder = numerator - index * this.toRate;
      if (remainder === 0 ? index > last : index + 1 > last) break;
      const value =
        remainder === 0
          ? sampleAt(index)
          : sampleAt(index) + ((sampleAt(index + 1) - sampleAt(index)) * remainder) / this.toRate;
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

/** s16le 字节数 → 时长 ms（给定采样率）。 */
export function pcm16DurationMs(bytes: number, sampleRate: number): number {
  return (bytes / PCM16_BYTES_PER_SAMPLE / sampleRate) * 1000;
}
