/**
 * 上行音频链路数值验证（防"全 listen"盲调，2026-08-31 排查产物）：
 * 合成 440Hz 正弦 → 浏览器 AudioWorklet 降采样（48k→16k 抗混叠低通 + 线性插值 + Int16 转换；不带低通的旧路径也测）
 * → int16ToBase64（audio.chunk wire 形状）→ bridge base64→PCM16
 * → unit-framer pcm16ToFloat32Base64（O5 wire 形状）→ 解码 float32
 * 断言：RMS 与频率（过零率）在整条链路后保持正确。
 *
 * 结论背书：真机直喂实验证明 core→backend 链路正确（模型开口），本测试钉死
 * 浏览器侧转换代码同样数值正确——若线上仍全零，问题在采集源（授权/设备）而非转换。
 */
import { describe, expect, it } from 'vitest';
import {
  MIC_TARGET_SAMPLE_RATE,
  WORKLET_SOURCE,
  base64ToInt16,
  designLowpassFir,
  int16ToBase64,
} from '../../../apps/admin-web/src/utils/audio';
import {
  float32Base64RmsDb,
  pcm16Base64RmsDb,
  pcm16RmsDb,
  pcm16ToFloat32,
  pcm16ToFloat32Base64,
  RMS_DB_FLOOR,
} from '../src/plugins/o5-adapter/pcm';
import { UnitFramer } from '../src/plugins/o5-adapter/unit-framer';

const SOURCE_SAMPLE_RATE = 48_000;
const SINE_HZ = 440;
const AMPLITUDE = 0.5;

/** 在 Node 侧实例化 AudioWorklet 处理器（stub 全局 sampleRate/registerProcessor）；taps = 抗混叠低通（生产路径由 createMicCapture 传）。 */
function createDownsampler(sourceRate: number, taps?: Float32Array): {
  push(block: Float32Array): void;
  chunks: Int16Array[];
} {
  const chunks: Int16Array[] = [];
  let ProcessorClass: new (options?: unknown) => {
    process(inputs: Float32Array[][]): boolean;
    port: { postMessage(data: Int16Array): void };
  };
  const factory = new Function(
    'sampleRate',
    'registerProcessor',
    'AudioWorkletProcessor',
    WORKLET_SOURCE,
  );
  class StubBase {
    port = { postMessage: (data: Int16Array) => chunks.push(data) };
  }
  factory(sourceRate, (_name: string, cls: typeof ProcessorClass) => {
    ProcessorClass = cls;
  }, StubBase);
  const processor = new ProcessorClass!(taps !== undefined ? { processorOptions: { taps: Array.from(taps) } } : undefined);
  return {
    chunks,
    push(block: Float32Array) {
      processor.process([[block]]);
    },
  };
}

function sine(hz: number, rate: number, seconds: number, amplitude: number): Float32Array {
  const out = new Float32Array(Math.floor(rate * seconds));
  for (let i = 0; i < out.length; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return out;
}

function float32BytesToSamples(bytes: Uint8Array): Float32Array {
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

function rmsOf(samples: Float32Array): number {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

describe('uplink audio chain（浏览器采集 → bridge → MiniCPM-o 5.5 wire）', () => {
  it.each([
    ['抗混叠低通（生产路径）', designLowpassFir(SOURCE_SAMPLE_RATE)],
    ['不带低通', undefined],
  ])('440Hz 正弦经 worklet 降采样后 RMS/频率正确：%s', (_label, taps) => {
    const downsampler = createDownsampler(SOURCE_SAMPLE_RATE, taps);
    const signal = sine(SINE_HZ, SOURCE_SAMPLE_RATE, 2, AMPLITUDE);
    for (let off = 0; off < signal.length; off += 128) {
      downsampler.push(signal.subarray(off, Math.min(off + 128, signal.length)));
    }
    // 2 秒 @16k = 32000 样本 ≈ 15 块（2048/块）
    expect(downsampler.chunks.length).toBeGreaterThanOrEqual(14);
    const merged = new Float32Array(downsampler.chunks.length * 2048);
    downsampler.chunks.forEach((chunk, index) => {
      chunk.forEach((sample, i) => {
        merged[index * 2048 + i] = sample / 0x8000;
      });
    });
    // 正弦 RMS = A/√2 ≈ 0.3536；允许 1% 误差（插值/量化）
    expect(Math.abs(rmsOf(merged) - AMPLITUDE / Math.SQRT2)).toBeLessThan(0.01);
    // 过零率估频 ≈ 440Hz（±5Hz）
    let crossings = 0;
    for (let i = 1; i < merged.length; i += 1) {
      const a = merged[i - 1] ?? 0;
      const b = merged[i] ?? 0;
      if ((a >= 0 && b < 0) || (a < 0 && b >= 0)) crossings += 1;
    }
    const hz = crossings / 2 / (merged.length / MIC_TARGET_SAMPLE_RATE);
    expect(Math.abs(hz - SINE_HZ)).toBeLessThan(5);
  });

  it('int16ToBase64 → bridge 解码 → pcm16ToFloat32Base64 全链数值一致', () => {
    // 合成 16k Int16 正弦（模拟 worklet 输出块）
    const samples = new Int16Array(16_000);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = Math.round(AMPLITUDE * 0x7fff * Math.sin((2 * Math.PI * SINE_HZ * i) / MIC_TARGET_SAMPLE_RATE));
    }
    // 浏览器侧：audio.chunk 的 pcm16 base64
    const wire = int16ToBase64(samples);
    // 浏览器解码回读自检（对称性）
    expect([...base64ToInt16(wire).slice(0, 16)]).toEqual([...samples.slice(0, 16)]);
    // bridge 侧：base64 → PCM16 bytes（interaction-bridge feedCerebellum 同款）
    const pcm16 = new Uint8Array(Buffer.from(wire, 'base64'));
    expect(pcm16.length).toBe(32_000);
    // framer 侧：PCM16 → float32 base64（O5 wire）
    const f32 = float32BytesToSamples(pcm16ToFloat32(pcm16));
    expect(f32.length).toBe(16_000);
    expect(Math.abs(rmsOf(f32) - AMPLITUDE / Math.SQRT2)).toBeLessThan(0.01);
    // RMS 观测口径：≈ 20log10(0.3536) ≈ -9.03dB
    const db = float32Base64RmsDb(pcm16ToFloat32Base64(pcm16));
    expect(Math.abs(db - 20 * Math.log10(AMPLITUDE / Math.SQRT2))).toBeLessThan(0.2);
    expect(Math.abs(pcm16Base64RmsDb(wire) - db)).toBeLessThan(0.01);
  });

  it('UnitFramer 分帧后 unit 音频保持信号（非全零）', () => {
    const framer = new UnitFramer('audio');
    const samples = new Int16Array(16_000);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = Math.round(AMPLITUDE * 0x7fff * Math.sin((2 * Math.PI * SINE_HZ * i) / MIC_TARGET_SAMPLE_RATE));
    }
    const units = framer.push({ pcm16: new Uint8Array(samples.buffer.slice(0)) });
    expect(units.length).toBe(1);
    const db = float32Base64RmsDb(units[0]!.input.audio);
    expect(db).toBeGreaterThan(-10);
    expect(db).toBeLessThan(-8);
  });

  it('全零上行 RMS 报 -120 下限（listen 盲调的观测锚点）', () => {
    expect(pcm16RmsDb(new Uint8Array(32_000))).toBe(RMS_DB_FLOOR);
    expect(float32Base64RmsDb(Buffer.alloc(64_000).toString('base64'))).toBe(RMS_DB_FLOOR);
  });
});
