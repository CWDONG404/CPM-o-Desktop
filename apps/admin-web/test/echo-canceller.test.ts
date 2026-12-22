/**
 * 软件回声消除引擎（utils/echoCanceller.ts）：注入合成信号在 Node 侧验证，不 mock DSP。
 * - 重采样 24k→16k：长度与正弦频率不失真；
 * - 墙钟参考时间线：写入 / 对齐读取 / 未写区间补 0 / 打断截断；
 * - EchoCanceller：纯回声（无近端）收敛后 ERLE 高；双讲（回声 + 近端）时「回声被消、近端完整保留」= 保打断；
 *   远端静音时原样透传；粗延迟估计能找到回声路径时延；
 * - EchoController：关闭时逐字节透传；开启时经墙钟时间线把参考与采集对齐、压低回声。
 */
import { describe, expect, it } from 'vitest';
import {
  AEC_SAMPLE_RATE,
  EchoCanceller,
  EchoController,
  ReferenceTimeline,
  float32ToInt16,
  int16ToFloat32,
  resampleTo16kFloat,
} from '../src/utils/echoCanceller';

/** 确定性 PRNG（mulberry32）。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 一段白噪远端（[-amp,amp]）。 */
function whiteFar(len: number, amp = 0.3, seed = 7): Float32Array {
  const rnd = prng(seed);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) out[i] = (rnd() * 2 - 1) * amp;
  return out;
}

/** 回声路径：echo[k] = 0.3·far[k-D] + 0.1·far[k-D-9]（峰值 < 0.5·max|far|，满足 Geigel ≥6dB 衰减假设）。 */
function echoOf(far: Float32Array, delay: number): Float32Array {
  const out = new Float32Array(far.length);
  for (let k = 0; k < far.length; k += 1) {
    const a = far[k - delay] ?? 0;
    const b = far[k - delay - 9] ?? 0;
    out[k] = 0.3 * a + 0.1 * b;
  }
  return out;
}

function energy(x: Float32Array): number {
  let e = 0;
  for (let i = 0; i < x.length; i += 1) e += (x[i] ?? 0) ** 2;
  return e;
}

/** 相关系数（-1..1）。 */
function correlation(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let ea = 0;
  let eb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    ea += (a[i] ?? 0) ** 2;
    eb += (b[i] ?? 0) ** 2;
  }
  return ea > 0 && eb > 0 ? dot / Math.sqrt(ea * eb) : 0;
}

describe('PCM16 ⇄ Float32 与重采样', () => {
  it('int16↔float 往返量化误差 < 1 LSB', () => {
    const pcm = Int16Array.of(0, 16384, -16384, 32767, -32768, 1000);
    const back = float32ToInt16(int16ToFloat32(pcm));
    for (let i = 0; i < pcm.length; i += 1) expect(Math.abs((back[i] ?? 0) - (pcm[i] ?? 0))).toBeLessThanOrEqual(1);
  });

  it('24k→16k：长度按比例、正弦频率与幅度基本保持', () => {
    const srcRate = 24_000;
    const freq = 440;
    const src = new Int16Array(2400); // 100ms @24k
    for (let i = 0; i < src.length; i += 1) src[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / srcRate) * 16000);
    const out = resampleTo16kFloat(src, srcRate);
    expect(out.length).toBe(1600); // 100ms @16k
    // 过零点数应与 440Hz×0.1s≈44 周期一致（±2）
    let zc = 0;
    for (let i = 1; i < out.length; i += 1) if ((out[i - 1] ?? 0) <= 0 && (out[i] ?? 0) > 0) zc += 1;
    expect(zc).toBeGreaterThanOrEqual(42);
    expect(zc).toBeLessThanOrEqual(46);
  });

  it('同采样率直通、空输入回空', () => {
    expect(resampleTo16kFloat(new Int16Array(0), 24_000).length).toBe(0);
    expect(resampleTo16kFloat(Int16Array.of(16384), AEC_SAMPLE_RATE)[0]).toBeCloseTo(0.5, 3);
  });
});

describe('ReferenceTimeline（墙钟索引环形缓冲）', () => {
  const sampleMs = 1000 / AEC_SAMPLE_RATE;
  it('写入后按墙钟对齐读回；未写区间补 0', () => {
    const tl = new ReferenceTimeline();
    const samples = Float32Array.from({ length: 100 }, (_, i) => (i + 1) / 100);
    tl.write(samples, 1000);
    // 对齐读回
    const read = tl.read(1000, 100);
    for (let i = 0; i < 100; i += 1) expect(read[i]).toBeCloseTo((i + 1) / 100, 5);
    // 写入段之前 / 之后都是 0
    expect(tl.read(1000 - 10 * sampleMs, 5).every((v) => v === 0)).toBe(true);
    expect(tl.read(1000 + 100 * sampleMs, 5).every((v) => v === 0)).toBe(true);
  });

  it('两段之间的空档清零（AI 停顿后又出声，不读到环里旧数据）', () => {
    const tl = new ReferenceTimeline();
    tl.write(Float32Array.from({ length: 50 }, () => 0.5), 0);
    // 50 样本后隔 50 样本再写（空档 50 应为 0）
    const gapStartMs = 100 * sampleMs;
    tl.write(Float32Array.from({ length: 50 }, () => 0.5), gapStartMs);
    const mid = tl.read(50 * sampleMs, 50);
    expect(mid.every((v) => v === 0)).toBe(true);
  });

  it('truncateFrom 截掉排程了但不出声的参考（打断）', () => {
    const tl = new ReferenceTimeline();
    tl.write(Float32Array.from({ length: 200 }, () => 0.7), 0);
    tl.truncateFrom(100 * sampleMs); // 截掉第 100 样本起
    const read = tl.read(0, 200);
    for (let i = 0; i < 100; i += 1) expect(read[i]).toBeCloseTo(0.7, 5);
    for (let i = 100; i < 200; i += 1) expect(read[i]).toBe(0);
  });
});

describe('EchoCanceller（NLMS + 延迟估计 + Geigel 双讲）', () => {
  const N = 2048;
  const DELAY = 800; // 50ms @16k
  const FRAMES = 48;

  /** 跑纯回声若干帧使滤波器收敛；返回 canceller 与远端流。 */
  function converge(): { aec: EchoCanceller; far: Float32Array; echo: Float32Array } {
    const far = whiteFar(N * (FRAMES + 8));
    const echo = echoOf(far, DELAY);
    const aec = new EchoCanceller({ maxDelaySamples: 1600, stepSize: 0.6 });
    for (let t = 0; t < FRAMES; t += 1) {
      aec.pushReference(far.subarray(t * N, t * N + N));
      aec.process(echo.subarray(t * N, t * N + N));
    }
    return { aec, far, echo };
  }

  it('粗延迟估计能找到回声路径时延（±16 样本）', () => {
    const { aec } = converge();
    expect(Math.abs(aec.diagnostics().delaySamples - DELAY)).toBeLessThanOrEqual(16);
  });

  it('纯回声（无近端）：收敛后 ERLE > 12 dB（回声被消）', () => {
    const { aec, far, echo } = converge();
    // 再跑 4 帧，累计 ERLE
    let micE = 0;
    let errE = 0;
    for (let t = FRAMES; t < FRAMES + 4; t += 1) {
      aec.pushReference(far.subarray(t * N, t * N + N));
      const out = aec.process(echo.subarray(t * N, t * N + N));
      micE += energy(echo.subarray(t * N, t * N + N));
      errE += energy(out);
    }
    const erle = 10 * Math.log10(micE / errE);
    expect(erle).toBeGreaterThan(12);
  });

  it('双讲（回声 + 近端）：回声被消、近端完整保留 = 用户随时能打断', () => {
    const { aec, far, echo } = converge();
    // 收敛后进入双讲：近端是 0.4 幅度 300Hz 正弦（与远端相当，Geigel 判双讲、冻结自适应）
    let residualEchoE = 0;
    let echoOnlyE = 0;
    const outAll: number[] = [];
    const nearAll: number[] = [];
    for (let t = FRAMES; t < FRAMES + 8; t += 1) {
      const near = new Float32Array(N);
      for (let i = 0; i < N; i += 1) {
        const k = t * N + i;
        near[i] = 0.4 * Math.sin((2 * Math.PI * 300 * k) / AEC_SAMPLE_RATE);
      }
      const mic = new Float32Array(N);
      for (let i = 0; i < N; i += 1) mic[i] = (echo[t * N + i] ?? 0) + (near[i] ?? 0);
      aec.pushReference(far.subarray(t * N, t * N + N));
      const out = aec.process(mic);
      // 本帧确实判为双讲（近端在场）
      expect(aec.diagnostics().doubleTalk).toBe(true);
      // 残留回声 = 输出 − 近端；对比「不消除时的回声」
      for (let i = 0; i < N; i += 1) {
        residualEchoE += ((out[i] ?? 0) - (near[i] ?? 0)) ** 2;
        echoOnlyE += (echo[t * N + i] ?? 0) ** 2;
        outAll.push(out[i] ?? 0);
        nearAll.push(near[i] ?? 0);
      }
    }
    // 回声显著下降（即便冻结自适应，已收敛的滤波器仍在相减）
    expect(residualEchoE / echoOnlyE).toBeLessThan(0.35);
    // 近端完整保留：输出与近端高度相关（没有被当成回声门掉）
    expect(correlation(Float32Array.from(outAll), Float32Array.from(nearAll))).toBeGreaterThan(0.85);
  });

  it('远端静音：原样透传（不无中生有消近端）', () => {
    const aec = new EchoCanceller();
    const near = whiteFar(N, 0.5, 99);
    aec.pushReference(new Float32Array(N)); // 远端全零
    const out = aec.process(near);
    for (let i = 0; i < N; i += 1) expect(out[i]).toBeCloseTo(near[i] ?? 0, 6);
    expect(aec.diagnostics().farActive).toBe(false);
  });
});

describe('EchoController（墙钟对齐 + 启用门控）', () => {
  const N = 2048;
  const frameMs = (N / AEC_SAMPLE_RATE) * 1000;

  it('关闭（旁路）时逐字节透传', () => {
    const ctrl = new EchoController();
    const pcm = whiteFarInt16(N, 0.5);
    const out = ctrl.processMic(pcm, frameMs);
    expect(out).toBe(pcm); // 同一引用，零开销透传
  });

  it('开启后经时间线对齐参考，压低回声', () => {
    const DELAY = 800;
    const total = N * 40;
    const far = whiteFar(total + N * 4);
    const echo = echoOf(far, DELAY);
    let clock = 0;
    const ctrl = new EchoController({ maxDelaySamples: 1600, stepSize: 0.6, now: () => clock });
    ctrl.setActive(true);

    const runFrame = (t: number): { micE: number; errE: number } => {
      const frameStartMs = t * frameMs;
      // 参考按「出声墙钟」写入（本帧远端 = 同帧，名义零延迟；声学时延由 canceller 内部建模）
      ctrl.onReference(float32ToInt16(far.subarray(t * N, t * N + N)), AEC_SAMPLE_RATE, frameStartMs);
      const arrivalMs = frameStartMs + frameMs;
      clock = arrivalMs;
      const micF = echo.subarray(t * N, t * N + N);
      const out = int16ToFloat32(ctrl.processMic(float32ToInt16(micF), arrivalMs));
      return { micE: energy(micF), errE: energy(out) };
    };

    for (let t = 0; t < 40; t += 1) runFrame(t);
    let micE = 0;
    let errE = 0;
    for (let t = 40; t < 44; t += 1) {
      const r = runFrame(t);
      micE += r.micE;
      errE += r.errE;
    }
    // 经 int16 量化后仍有明显抑制（> 8 dB）
    expect(10 * Math.log10(micE / errE)).toBeGreaterThan(8);
  });
});

/** 一帧白噪 PCM16。 */
function whiteFarInt16(len: number, amp: number, seed = 3): Int16Array {
  return float32ToInt16(whiteFar(len, amp, seed));
}
