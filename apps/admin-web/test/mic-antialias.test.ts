/**
 * 上行降采样抗混叠（apps/admin-web/src/utils/audio.ts）：
 * - 滤波器频响：48k / 44.1k 下 ≤6kHz 平坦（±0.1dB）、7kHz 约 -6dB、≥8kHz 衰减 ≥60dB；直流增益 1；≤16kHz 输入不滤波（单位冲激）；
 * - 经真 worklet 源码（Node 里实例化）：1kHz 正弦 48k→16k 后 RMS 不变；12kHz 正弦以前会折叠成 4kHz（几乎原幅度），
 *   加低通后衰减 ≥60dB；按 128 样本一块喂与一次喂完结果逐样本相同（跨块状态正确）；第一个输出样本对齐第一个输入样本；
 * - 旧实现的块边界漂移（2026-10-04 评测时发现）：渲染块 128 帧、48k 下步长 3，读位置越过块尾时旧代码把 readPos 归零，
 *   每块从块首重新取样——输出约 16.1k 样本/秒（快约 0.7%，每 2.67ms 一次相位跳变）。新实现（有无低通）都精确 16000/秒，
 *   不带低通时等于理想抽取 x[3n]。旧实现源码冻结在 LEGACY_WORKLET_SOURCE 里作对照。
 */
import { describe, expect, it } from 'vitest';
import { MIC_ANTIALIAS_CUTOFF_HZ, MIC_TARGET_SAMPLE_RATE, WORKLET_SOURCE, designLowpassFir, firResponseDb } from '../src/utils/audio';

/** 2026-10-04 之前的 worklet 源码（只做线性插值、块边界会漂移），冻结作对照。 */
const LEGACY_WORKLET_SOURCE = `
class Pcm16Downsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.buffer = new Float32Array(0);
    this.readPos = 0;
    this.out = new Int16Array(2048);
    this.outLen = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    const merged = new Float32Array(this.buffer.length + channel.length);
    merged.set(this.buffer, 0);
    merged.set(channel, this.buffer.length);
    let pos = this.readPos;
    while (pos + 1 < merged.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const sample = merged[i] * (1 - frac) + merged[i + 1] * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.out[this.outLen++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.outLen === this.out.length) {
        this.port.postMessage(this.out.slice(0));
        this.outLen = 0;
      }
      pos += this.ratio;
    }
    const consumed = Math.floor(pos);
    this.buffer = merged.slice(consumed);
    this.readPos = pos - consumed;
    return true;
  }
}
registerProcessor('pcm16-downsampler', Pcm16Downsampler);
`;

interface Processor {
  process(inputs: Float32Array[][]): boolean;
  port: { onmessage?: (event: { data: { paused: boolean; epoch: number } }) => void };
}

/** 在 Node 侧实例化 AudioWorklet 处理器（stub sampleRate / registerProcessor），可带 processorOptions。 */
function createDownsampler(sourceRate: number, taps?: Float32Array, source: string = WORKLET_SOURCE): { push(block: Float32Array): void; samples(): Int16Array; pause(paused: boolean): void } {
  const chunks: Int16Array[] = [];
  let ProcessorClass: (new (options?: unknown) => Processor) | undefined;
  class StubBase {
    port = { postMessage: (data: Int16Array | { resumed: number }) => { if (data instanceof Int16Array) chunks.push(data); } };
  }
  const factory = new Function('sampleRate', 'registerProcessor', 'AudioWorkletProcessor', source);
  factory(sourceRate, (_name: string, cls: new (options?: unknown) => Processor) => {
    ProcessorClass = cls;
  }, StubBase);
  const processor = new ProcessorClass!(taps !== undefined ? { processorOptions: { taps: Array.from(taps) } } : undefined);
  return {
    push: (block) => void processor.process([[block]]),
    pause: (paused) => processor.port.onmessage?.({ data: { paused, epoch: 1 } }),
    samples: () => {
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const out = new Int16Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    },
  };
}

function sine(hz: number, rate: number, seconds: number, amplitude: number): Float32Array {
  const out = new Float32Array(Math.floor(rate * seconds));
  for (let i = 0; i < out.length; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return out;
}

/** 去掉首尾 0.1s（滤波器暖机 / 收尾）后的 RMS（满幅 1.0）。 */
function steadyRms(samples: Int16Array, rate = MIC_TARGET_SAMPLE_RATE): number {
  const trim = Math.floor(rate * 0.1);
  let sum = 0;
  let count = 0;
  for (let i = trim; i < samples.length - trim; i += 1) {
    const value = (samples[i] ?? 0) / 32768;
    sum += value * value;
    count += 1;
  }
  return Math.sqrt(sum / Math.max(1, count));
}

function feed(down: ReturnType<typeof createDownsampler>, signal: Float32Array, block = 128): void {
  for (let offset = 0; offset < signal.length; offset += block) down.push(signal.subarray(offset, Math.min(signal.length, offset + block)));
}

const db = (ratio: number): number => 20 * Math.log10(Math.max(1e-12, ratio));

describe('抗混叠低通：频响', () => {
  it.each([48_000, 44_100])('%i Hz：≤6kHz 平坦、7kHz 约 -6dB、≥8kHz 衰减 ≥60dB，直流增益 1', (rate) => {
    const taps = designLowpassFir(rate);
    expect(taps.length).toBe(127);
    expect(taps.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 6);
    for (const hz of [100, 1_000, 3_000, 5_000, 6_000]) expect(Math.abs(firResponseDb(taps, hz, rate))).toBeLessThan(0.1);
    expect(firResponseDb(taps, MIC_ANTIALIAS_CUTOFF_HZ, rate)).toBeGreaterThan(-7);
    expect(firResponseDb(taps, MIC_ANTIALIAS_CUTOFF_HZ, rate)).toBeLessThan(-5);
    for (let hz = 8_000; hz < rate / 2; hz += 250) expect(firResponseDb(taps, hz, rate)).toBeLessThan(-60);
  });

  it('线性相位（对称）；输入不高于 16kHz 时不滤波（单位冲激）', () => {
    const taps = designLowpassFir(48_000);
    for (let n = 0; n < taps.length; n += 1) expect(taps[n]).toBeCloseTo(taps[taps.length - 1 - n] ?? NaN, 9);
    expect(Array.from(designLowpassFir(16_000))).toEqual([1]);
    expect(Array.from(designLowpassFir(8_000))).toEqual([1]);
  });
});

describe('抗混叠低通：经真 worklet（48k → 16k）', () => {
  const taps = designLowpassFir(48_000);

  it('暂停丢弃部分音频块与滤波历史，恢复后只输出新采集的样本', () => {
    const down = createDownsampler(48_000, taps);
    feed(down, new Float32Array(3000).fill(0.8));
    expect(down.samples()).toHaveLength(0);
    down.pause(true);
    feed(down, new Float32Array(48_000).fill(0.9));
    expect(down.samples()).toHaveLength(0);
    down.pause(false);
    feed(down, new Float32Array(48_000));
    expect(down.samples().length).toBeGreaterThan(0);
    expect(down.samples().every((sample) => sample === 0)).toBe(true);
  });

  it('1kHz 正弦：RMS 不变（语音带不受影响）', () => {
    const down = createDownsampler(48_000, taps);
    feed(down, sine(1_000, 48_000, 1, 0.5));
    expect(steadyRms(down.samples())).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('12kHz 正弦：以前折叠成 4kHz 几乎原幅度进语音带，现在衰减 ≥60dB', () => {
    const reference = 0.5 / Math.SQRT2;
    const before = createDownsampler(48_000, undefined, LEGACY_WORKLET_SOURCE);
    feed(before, sine(12_000, 48_000, 1, 0.5));
    const after = createDownsampler(48_000, taps);
    feed(after, sine(12_000, 48_000, 1, 0.5));
    expect(db(steadyRms(before.samples()) / reference)).toBeGreaterThan(-3);
    expect(db(steadyRms(after.samples()) / reference)).toBeLessThan(-60);
  });

  it('按 128 样本一块喂与一次喂完逐样本相同（跨块状态正确）', () => {
    const signal = sine(440, 48_000, 0.5, 0.3);
    const blocks = createDownsampler(48_000, taps);
    feed(blocks, signal, 128);
    const whole = createDownsampler(48_000, taps);
    feed(whole, signal, signal.length);
    const a = blocks.samples();
    const b = whole.samples();
    expect(a.length).toBe(b.length);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it.each([48_000, 44_100])('%i Hz、128 帧渲染块：旧实现输出样本偏多（块边界漂移），新实现（有无低通）恰好 16000/秒', (rate) => {
    const seconds = 30;
    const signal = new Float32Array(Math.round((rate * seconds) / 128) * 128);
    const legacy = createDownsampler(rate, undefined, LEGACY_WORKLET_SOURCE);
    feed(legacy, signal);
    const plain = createDownsampler(rate);
    feed(plain, signal);
    const filtered = createDownsampler(rate, designLowpassFir(rate));
    feed(filtered, signal);
    const expected = (signal.length / rate) * MIC_TARGET_SAMPLE_RATE;
    const chunk = 2_048; // 只交整块：允许差一块
    for (const out of [plain.samples(), filtered.samples()]) expect(Math.abs(out.length - expected)).toBeLessThan(chunk + 1);
    if (rate === 48_000) expect(legacy.samples().length - expected).toBeGreaterThan(0.006 * expected);
  });

  it('不带低通的新实现 = 理想抽取 x[3n]（旧实现每块从块首重取，第 43 个输出起就错位）', () => {
    const signal = sine(440, 48_000, 0.2, 0.3);
    const plain = createDownsampler(48_000);
    feed(plain, signal);
    const legacy = createDownsampler(48_000, undefined, LEGACY_WORKLET_SOURCE);
    feed(legacy, signal);
    const out = plain.samples();
    const quantize = (value: number): number => {
      const clamped = Math.max(-1, Math.min(1, value));
      return Math.trunc(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff) | 0;
    };
    for (let n = 0; n < out.length; n += 1) expect(out[n]).toBe(quantize(signal[n * 3] ?? 0));
    expect(legacy.samples()[43]).not.toBe(quantize(signal[43 * 3] ?? 0));
  });

  it('第一个输出样本对齐第一个输入样本：开头的冲激落在输出第 0 个样本附近', () => {
    const down = createDownsampler(48_000, taps);
    const signal = new Float32Array(48_000 / 4);
    signal[0] = 1;
    feed(down, signal);
    const out = down.samples();
    let peak = 0;
    for (let i = 1; i < out.length; i += 1) if (Math.abs(out[i] ?? 0) > Math.abs(out[peak] ?? 0)) peak = i;
    expect(peak).toBe(0);
  });
});
