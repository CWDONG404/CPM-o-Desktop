/**
 * 公放场景的软件回声消除（带参考信号的自适应回声消除，AEC）。保留全双工：永远只做「线性相减」——
 * 从麦克风里减掉与参考信号（AI 播放）相关的那部分（回声），近端（用户说话）原样留下，所以用户随时能打断 AI。
 *
 * 三层（都在主线程、16kHz 上跑，不下潜麦克风、不改 getUserMedia 约束，是采集后再叠的一层）：
 * - EchoCanceller：纯 DSP。pushReference(远端一帧) + process(近端一帧) 两条已对齐的同长流。内部
 *   「粗延迟估计（抽样包络互相关，找回声路径时延）+ 短 NLMS 自适应滤波（在时延处建模回声）+ Geigel 双讲检测
 *   （双讲时冻结自适应、但照常相减——这是保打断的关键）」。单测注入合成信号（packages 无耦合）。
 * - ReferenceTimeline：墙钟索引的 16kHz 环形缓冲。播放是未来排程、采集是实时到达，两个独立 AudioContext 时钟
 *   各自从 0 起；用播放端排程的「出声墙钟时刻」给参考样本打时间戳，采集端用到达墙钟取同一时刻的参考，解决跨时钟对齐。
 * - EchoController：粘合层。onReference（播放 PCM→重采样 16k→按出声时刻写入时间线）、processMic（按采集帧的墙钟
 *   跨度从时间线取对齐参考窗→喂 canceller→回写清洗后的 PCM16）、onReferenceClear（打断时截掉未出声的排程参考）。
 *
 * 对齐方案（报告要点）：
 * 1) 跨时钟映射用 AudioContext.getOutputTimestamp()（contextTime↔performanceTime），把播放排程时刻换算成墙钟；
 *    不支持时退回「首次写入时记一对 (perf, ctx) 做线性映射」。两钟同速、会话内漂移很小。
 * 2) 时间线按墙钟出声时刻落位参考，使名义时延≈系统输出+声学时延（小）；
 * 3) 残余对齐误差（时钟漂移、worklet→主线程延迟、排程抖动）由 canceller 的粗延迟估计（搜索窗 DELAY_SEARCH_MS）
 *    兜底，NLMS 短抽头（FILTER_TAPS）再清掉时延附近的混响。效果只能真机公放实测，见报告。
 */
import { MIC_TARGET_SAMPLE_RATE } from './audio';

/** AEC 工作采样率（= 上行 16kHz，mic 帧与参考同率）。 */
export const AEC_SAMPLE_RATE = MIC_TARGET_SAMPLE_RATE;
/** 一个 16kHz 样本的墙钟时长（ms）。 */
const SAMPLE_MS = 1000 / AEC_SAMPLE_RATE;

// ─── Int16 ⇄ Float32 ─────────────────────────────────────────

/** PCM16 → Float32 [-1,1)（与 audio.ts 下行同口径 /0x8000）。 */
export function int16ToFloat32(pcm16: Int16Array): Float32Array {
  const out = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i += 1) out[i] = (pcm16[i] ?? 0) / 0x8000;
  return out;
}

/** Float32 [-1,1] → PCM16（与 audio.ts 上行同口径：负半轴 ×0x8000、正半轴 ×0x7fff，先 clamp）。 */
export function float32ToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

/**
 * 线性插值重采样到 16kHz Float32（参考信号用：滤波器会自适应到重采样后的波形，无需高保真）。
 * 源率 ≤ 16kHz 或等于 16kHz 时仍走同一路径（24k→16k 是主用例）。空输入回空数组。
 */
export function resampleTo16kFloat(pcm16: Int16Array, srcRate: number): Float32Array {
  if (pcm16.length === 0 || !(srcRate > 0)) return new Float32Array(0);
  if (srcRate === AEC_SAMPLE_RATE) return int16ToFloat32(pcm16);
  const ratio = srcRate / AEC_SAMPLE_RATE;
  const outLen = Math.max(0, Math.round(pcm16.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const j = Math.floor(pos);
    const frac = pos - j;
    const a = (pcm16[j] ?? 0) / 0x8000;
    const b = (pcm16[Math.min(j + 1, pcm16.length - 1)] ?? 0) / 0x8000;
    out[i] = a * (1 - frac) + b * frac;
  }
  return out;
}

// ─── 墙钟索引的参考时间线（16kHz 环形缓冲） ────────────────────

/** 默认容量（秒）：要盖住 preroll + 队列深度 + 延迟搜索窗，MiniCPM-o 5.5 近实时 1s/块，4s 足够富余。 */
export const REFERENCE_TIMELINE_SEC = 4;

/**
 * 墙钟索引的 16kHz 参考环形缓冲：write 按「出声墙钟时刻」落位，read 按采集墙钟取；未写过的区间（AI 没出声 /
 * 欠载静音 / 打断后截断）一律读回 0。首次 write 记一个 epoch，之后样本按绝对 16k 索引寻址。
 */
export class ReferenceTimeline {
  private readonly capacity: number;
  private readonly buf: Float32Array;
  private epochMs: number | undefined;
  /** 已写区间 [writtenStart, writtenEnd)（绝对 16k 样本索引）。 */
  private writtenStart = 0;
  private writtenEnd = 0;

  constructor(capacitySamples: number = AEC_SAMPLE_RATE * REFERENCE_TIMELINE_SEC) {
    this.capacity = Math.max(AEC_SAMPLE_RATE, Math.floor(capacitySamples));
    this.buf = new Float32Array(this.capacity);
  }

  private idxOf(ms: number): number {
    if (this.epochMs === undefined) this.epochMs = ms;
    return Math.round((ms - this.epochMs) / SAMPLE_MS);
  }

  /** 把 [startMs, startMs+len*SAMPLE_MS) 的参考样本写入时间线；与上一段之间的空档清零（AI 停顿后又出声）。 */
  write(samples: Float32Array, startMs: number): void {
    if (samples.length === 0) return;
    const start = this.idxOf(startMs);
    const end = start + samples.length;
    // 新段在已写末尾之后：中间空档（真实静音）清零，避免读到环里的旧样本
    if (start > this.writtenEnd && this.writtenEnd > 0) {
      for (let i = this.writtenEnd; i < start; i += 1) this.buf[((i % this.capacity) + this.capacity) % this.capacity] = 0;
    }
    for (let i = 0; i < samples.length; i += 1) {
      const idx = start + i;
      this.buf[((idx % this.capacity) + this.capacity) % this.capacity] = samples[i] ?? 0;
    }
    if (this.writtenEnd === 0 && this.writtenStart === 0) this.writtenStart = start;
    this.writtenEnd = Math.max(this.writtenEnd, end);
    this.writtenStart = Math.max(this.writtenStart, this.writtenEnd - this.capacity);
  }

  /** 取 [startMs, +len) 的参考（墙钟对齐）；越界 / 未写区间补 0。 */
  read(startMs: number, len: number): Float32Array {
    const out = new Float32Array(Math.max(0, len));
    if (this.epochMs === undefined) return out;
    const start = this.idxOf(startMs);
    for (let k = 0; k < out.length; k += 1) {
      const idx = start + k;
      if (idx >= this.writtenStart && idx < this.writtenEnd) out[k] = this.buf[((idx % this.capacity) + this.capacity) % this.capacity] ?? 0;
    }
    return out;
  }

  /** 打断：截掉 ms 及之后的参考（排程了但不会真的出声的那段），之后 read 该区间回 0。 */
  truncateFrom(ms: number): void {
    if (this.epochMs === undefined) return;
    this.writtenEnd = Math.min(this.writtenEnd, Math.max(this.writtenStart, this.idxOf(ms)));
  }

  /** 已写墙钟右界（ms；没写过 = undefined）。 */
  latestMs(): number | undefined {
    return this.epochMs === undefined ? undefined : this.epochMs + this.writtenEnd * SAMPLE_MS;
  }
}

// ─── 自适应回声消除核心（延迟估计 + NLMS + Geigel 双讲） ─────────

/** NLMS 抽头数（16kHz 下 512≈32ms，盖直达回声与早期反射；长混响尾需更长滤波器，见报告。 */
export const FILTER_TAPS = 512;
/** 粗延迟搜索窗（ms）：覆盖系统输出缓冲 + 声学时延 + 对齐残差；抽样包络互相关，代价很低。 */
export const DELAY_SEARCH_MS = 250;
/** 延迟搜索的包络抽样因子（降一个数量级算力）。 */
const DELAY_DECIM = 8;

export interface EchoCancellerOptions {
  taps?: number;
  /** NLMS 步长 μ ∈ (0,2]，越大收敛越快越不稳；缺省 0.5。 */
  stepSize?: number;
  /** 正则（相对功率），防 ||x||→0 时除爆；缺省 1e-3。 */
  regularization?: number;
  /** 延迟搜索窗（样本）；缺省 DELAY_SEARCH_MS 换算。 */
  maxDelaySamples?: number;
  /** Geigel 双讲阈值 T：max|近端| > T·max|远端| 即判双讲（假定回声路径衰减 ≥ 6dB，T=0.5）。 */
  geigelThreshold?: number;
  /** 权重泄漏（每帧 ×(1-leak)，缺省 1e-4，缓慢遗忘防长期发散）。 */
  leakage?: number;
}

export interface EchoFrameDiagnostics {
  /** 本帧是否判为双讲（双讲时冻结自适应、仍相减）。 */
  doubleTalk: boolean;
  /** 本帧远端是否有能量（无能量时不学习，输出≈近端）。 */
  farActive: boolean;
  /** 当前粗延迟估计（样本）。 */
  delaySamples: number;
  /** 本帧回声抑制比 ERLE（dB，10log10(micE/errE)；无回声时为 0）。 */
  erleDb: number;
}

/**
 * 带参考信号的自适应回声消除（NLMS）。两条输入流必须「同长、墙钟对齐（名义零延迟）」：
 * pushReference(远端当前帧) 之后 process(近端当前帧)。回声的真实路径时延由内部延迟估计 + 滤波器建模。
 * 输出永远是「近端 − 回声估计」的线性相减，双讲时只冻结权重更新、不做任何近端门限，所以用户随时能打断。
 */
export class EchoCanceller {
  private readonly taps: number;
  private readonly mu: number;
  private readonly eps: number;
  private readonly maxDelay: number;
  private readonly geigelT: number;
  private readonly leak: number;
  private readonly weights: Float32Array;
  /** 远端历史环（至少盖住 maxDelay + taps + 一帧）。 */
  private readonly refHist: Float32Array;
  private readonly histLen: number;
  /** 已写入 refHist 的样本数（用于判历史是否够）。 */
  private pushed = 0;
  private delay = 0;
  private lastDiag: EchoFrameDiagnostics = { doubleTalk: false, farActive: false, delaySamples: 0, erleDb: 0 };

  constructor(options: EchoCancellerOptions = {}) {
    this.taps = Math.max(16, Math.floor(options.taps ?? FILTER_TAPS));
    this.mu = options.stepSize !== undefined && options.stepSize > 0 ? Math.min(2, options.stepSize) : 0.5;
    this.eps = options.regularization !== undefined && options.regularization > 0 ? options.regularization : 1e-3;
    this.maxDelay = Math.max(0, Math.floor(options.maxDelaySamples ?? Math.round((DELAY_SEARCH_MS / 1000) * AEC_SAMPLE_RATE)));
    this.geigelT = options.geigelThreshold !== undefined && options.geigelThreshold > 0 ? options.geigelThreshold : 0.5;
    this.leak = options.leakage !== undefined && options.leakage >= 0 ? options.leakage : 1e-4;
    this.weights = new Float32Array(this.taps);
    this.histLen = this.maxDelay + this.taps + 4096;
    this.refHist = new Float32Array(this.histLen);
  }

  /** 清空滤波器与历史（会话结束 / 关闭 AEC 时）。 */
  reset(): void {
    this.weights.fill(0);
    this.refHist.fill(0);
    this.pushed = 0;
    this.delay = 0;
  }

  /** 追加远端当前帧到历史环（process 前调用，与本帧近端同时刻对齐）。 */
  pushReference(ref: Float32Array): void {
    const n = ref.length;
    if (n === 0) return;
    if (n >= this.histLen) {
      this.refHist.set(ref.subarray(n - this.histLen));
    } else {
      this.refHist.copyWithin(0, n);
      this.refHist.set(ref, this.histLen - n);
    }
    this.pushed += n;
  }

  /** 最近一帧的诊断（断流 / 收敛排查）。 */
  diagnostics(): EchoFrameDiagnostics {
    return { ...this.lastDiag };
  }

  /**
   * 消除近端帧 mic 里的回声。返回清洗后的同长帧（线性相减，近端完整保留）。
   * 约定：本帧对应的远端已先 pushReference；mic[i] 与 refHist 末尾第 (n-1-i) 个样本同墙钟时刻。
   */
  process(mic: Float32Array): Float32Array {
    const n = mic.length;
    const out = new Float32Array(n);
    if (n === 0) return out;
    // 本帧远端对齐位置：refHist[histLen - n + i] 与 mic[i] 同时刻
    const base = this.histLen - n;

    // 远端是否有能量（max|远端|，含可能的时延历史）
    let farMax = 0;
    for (let j = Math.max(0, base - this.maxDelay); j < this.histLen; j += 1) {
      const a = Math.abs(this.refHist[j] ?? 0);
      if (a > farMax) farMax = a;
    }
    const farActive = farMax > 1e-4;

    // Geigel 双讲：max|近端| > T·max|远端|（远端有能量时才有意义）
    let nearMax = 0;
    for (let i = 0; i < n; i += 1) {
      const a = Math.abs(mic[i] ?? 0);
      if (a > nearMax) nearMax = a;
    }
    const doubleTalk = farActive && nearMax > this.geigelT * farMax;
    const adapt = farActive && !doubleTalk;

    // 延迟估计（远端有能量、非双讲、历史够时才更新；否则沿用上次——双讲时近端会污染包络相关）
    if (adapt && this.pushed >= this.maxDelay + this.taps) this.delay = this.estimateDelay(mic, base);
    const delay = this.delay;

    // 逐样本 NLMS：x = refHist[base + i - delay - (taps-1) .. base + i - delay]
    const w = this.weights;
    const taps = this.taps;
    let micE = 0;
    let errE = 0;
    for (let i = 0; i < n; i += 1) {
      const xEnd = base + i - delay; // 本样本回声源的最新位置
      let yhat = 0;
      let xNorm = 0;
      // 卷积 + 功率（x[k] = refHist[xEnd - (taps-1) + k]）
      for (let k = 0; k < taps; k += 1) {
        const xi = this.refHist[xEnd - (taps - 1) + k] ?? 0;
        yhat += (w[k] ?? 0) * xi;
        xNorm += xi * xi;
      }
      const d = mic[i] ?? 0;
      const e = d - yhat; // 线性相减：近端恒保留
      out[i] = e;
      micE += d * d;
      errE += e * e;
      if (adapt) {
        const g = (this.mu * e) / (xNorm + this.eps);
        const oneMinusLeak = 1 - this.leak;
        for (let k = 0; k < taps; k += 1) {
          const xi = this.refHist[xEnd - (taps - 1) + k] ?? 0;
          w[k] = (w[k] ?? 0) * oneMinusLeak + g * xi;
        }
      }
    }

    this.lastDiag = {
      doubleTalk,
      farActive,
      delaySamples: delay,
      erleDb: errE > 0 && micE > 0 ? 10 * Math.log10(micE / errE) : 0,
    };
    return out;
  }

  /**
   * 抽样互相关估计回声路径粗延迟（样本）：近端与远端原始信号（抽样 DELAY_DECIM 倍降算力）在 lag∈[0,maxDelay]
   * 上找归一化相关最大者。回声是远端的延迟+滤波副本，真延迟处相关系数接近回声路径增益、其它 lag 近 0，峰很尖
   * （对白噪与语音都成立——用原始信号而非包络，白噪包络无结构会失准）。带滞回：新 lag 需明显优于当前才切，防逐帧乱跳；
   * 置信不足（近端主导 / 无回声）沿用上次。
   */
  private estimateDelay(mic: Float32Array, base: number): number {
    const n = mic.length;
    const decim = DELAY_DECIM;
    const len = Math.floor(n / decim);
    if (len < 4) return this.delay;
    let micE = 0;
    for (let p = 0; p < len; p += 1) micE += (mic[p * decim] ?? 0) ** 2;
    if (micE < 1e-9) return this.delay;

    const scoreAt = (lag: number): number => {
      let dot = 0;
      let re = 0;
      for (let p = 0; p < len; p += 1) {
        const r = this.refHist[base + p * decim - lag] ?? 0;
        dot += (mic[p * decim] ?? 0) * r;
        re += r * r;
      }
      return re > 1e-9 ? Math.abs(dot) / Math.sqrt(micE * re) : 0;
    };

    let bestLag = 0;
    let bestScore = -1;
    const maxLagBlocks = Math.floor(this.maxDelay / decim);
    for (let lb = 0; lb <= maxLagBlocks; lb += 1) {
      const score = scoreAt(lb * decim);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lb * decim;
      }
    }
    if (bestScore < 0.2) return this.delay; // 置信不足：不改
    // 滞回：当前延迟仍够好（新峰不明显更优）就不动，避免逐帧抖动打断收敛
    if (bestLag !== this.delay && scoreAt(this.delay) >= bestScore * 0.9) return this.delay;
    return bestLag;
  }
}

// ─── 粘合层：参考抽头 + 采集清洗 + 启用门控 ───────────────────

/** 采集帧时长（ms）：2048 / 16000 = 128（与 MicUplink 的块长一致）。 */
const DEFAULT_FRAME_MS = 128;

export interface EchoControllerOptions extends EchoCancellerOptions {
  /** 现在的墙钟（ms）；缺省 performance.now（测试可注入）。 */
  now?: () => number;
  /** 采集帧名义时长（ms），用于把到达时刻换算成帧起点；缺省 128。 */
  frameMs?: number;
}

/**
 * AEC 粘合层：持有 ReferenceTimeline + EchoCanceller，把播放端参考与采集端近端按墙钟对齐后做消除。
 * active=false 时 processMic 原样返回（耳机用户零影响、关闭即旁路）。会话级生命周期。
 */
export class EchoController {
  private readonly timeline = new ReferenceTimeline();
  private readonly canceller: EchoCanceller;
  private readonly now: () => number;
  private readonly frameMs: number;
  private active = false;
  /** 已处理的样本总数（跨帧保持 canceller 的参考推入与近端对齐）。 */
  private refCursorMs: number | undefined;

  constructor(options: EchoControllerOptions = {}) {
    this.canceller = new EchoCanceller(options);
    this.now = options.now ?? (() => performance.now());
    this.frameMs = options.frameMs ?? DEFAULT_FRAME_MS;
  }

  /** 启用 / 旁路（关闭时清滤波器，下次启用从干净态收敛）。 */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (!active) this.canceller.reset();
  }

  isActive(): boolean {
    return this.active;
  }

  /** 播放端参考抽头：pcm16@srcRate，emitStartMs = 该段首样本的出声墙钟时刻。 */
  onReference(pcm16: Int16Array, srcRate: number, emitStartMs: number): void {
    if (pcm16.length === 0) return;
    this.timeline.write(resampleTo16kFloat(pcm16, srcRate), emitStartMs);
  }

  /** 打断 / 清空播放队列：截掉 ms（缺省现在）及之后未出声的排程参考。 */
  onReferenceClear(ms?: number): void {
    this.timeline.truncateFrom(ms ?? this.now());
  }

  /**
   * 清洗一帧采集 PCM16（16kHz）。active=false 原样返回。
   * 用到达墙钟推出帧起点，取该跨度的对齐参考喂 canceller。arrivalMs 可注入（测试）。
   */
  processMic(pcm16: Int16Array, arrivalMs?: number): Int16Array {
    if (!this.active || pcm16.length === 0) return pcm16;
    const n = pcm16.length;
    const end = arrivalMs ?? this.now();
    const frameSpanMs = (n / AEC_SAMPLE_RATE) * 1000;
    let startMs = end - frameSpanMs;
    // 帧与帧之间墙钟应连续；到达抖动时以上次游标续接（最多纠偏一帧），保持参考流无缝
    if (this.refCursorMs !== undefined && Math.abs(startMs - this.refCursorMs) < frameSpanMs) startMs = this.refCursorMs;
    const ref = this.timeline.read(startMs, n);
    this.refCursorMs = startMs + frameSpanMs;
    this.canceller.pushReference(ref);
    const cleaned = this.canceller.process(int16ToFloat32(pcm16));
    return float32ToInt16(cleaned);
  }

  /** 最近一帧诊断（排障）。 */
  diagnostics(): EchoFrameDiagnostics {
    return this.canceller.diagnostics();
  }
}
