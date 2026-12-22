/**
 * 浏览器侧音视频采集/播放工具（交互工作台专用，§11.5）。
 *
 * - 上行：getUserMedia 48kHz（可指定输入设备，exact deviceId）→ AudioWorklet 抗混叠低通（窗函数 sinc FIR，截止约 7kHz）+
 *   线性插值降采样 16kHz PCM16 → 分块回调（静音由调用方决定发全零帧——静音≠停止发送，音频时钟红线；会话中换设备的补零在 utils/micUplink.ts）；
 * - 设备面板的电平探针：只开麦克风 + 分析器（不降采样、不上行），确认选对了麦克风；
 * - 下行：24kHz PCM16 → AudioBuffer 顺序排队播放（每段口播先垫 prerollSec 吸收到达抖动：缺省 PLAYBACK_PREROLL_SEC，会话 connect 时按
 *   配置 interaction.playbackPrerollEnabled / playbackPrerollMs 传入，关掉 = 0 收到就播），打断时一键清空；浏览器支持 AudioContext.setSinkId 时可指定输出设备；
 *   播放链路串一个 AnalyserNode：outputLevel()（时域 RMS）/ isPlaying() 给桌宠口型与「说话中」状态用；
 * - 视频抓帧不在这里：合成与编码见 utils/videoCompositor，抓帧时机（锁在 unit 切点前）见 utils/frameClock。
 */

/** MiniCPM-o 5.5 上行采样率（16kHz mono）。 */
export const MIC_TARGET_SAMPLE_RATE = 16_000;
/** 上行分块大小（samples @16kHz ≈ 128ms/块，一秒约 8 块）。 */
export const MIC_CHUNK_SAMPLES = 2_048;
/** 下行缺省采样率（24kHz）。 */
export const PLAYBACK_DEFAULT_SAMPLE_RATE = 24_000;
/** base64 转换分段大小（避免 fromCharCode 参数过长）。 */
const BASE64_CHUNK = 0x8000;
/** VU 电平采样 FFT 大小。 */
const ANALYSER_FFT_SIZE = 1_024;

export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// ─── base64 ⇄ PCM16 ──────────────────────────────────────────

export function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

export function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
}

// ─── 麦克风采集（AudioWorklet 降采样） ────────────────────────

/** 抗混叠低通截止频率（Hz）：16kHz 输出的奈奎斯特是 8kHz，留出过渡带，8kHz 以上的成分进不了语音带。 */
export const MIC_ANTIALIAS_CUTOFF_HZ = 7_000;
/** 抗混叠 FIR 阶数（奇数，线性相位；48kHz 下过渡带约 5.9k→8.1kHz，阻带 Blackman 约 -74dB）。 */
export const MIC_ANTIALIAS_TAPS = 127;

/**
 * 抗混叠低通（Blackman 窗 sinc，奇数阶、线性相位、直流增益归一为 1）。输入采样率不高于 16kHz 时不需要降采样，
 * 返回单位冲激（等于不滤波）。主线程按 AudioContext 实际采样率算好，经 processorOptions 交给 worklet。
 * 以前 48k→16k 只做线性插值、不低通：8kHz 以上的成分（擦音、键盘、风扇、电流声）会折叠进语音带，ASR 与 MiniCPM-o 5.5 都吃这份音频。
 */
export function designLowpassFir(sampleRate: number, cutoffHz: number = MIC_ANTIALIAS_CUTOFF_HZ, numTaps: number = MIC_ANTIALIAS_TAPS): Float32Array {
  if (!(sampleRate > MIC_TARGET_SAMPLE_RATE) || numTaps < 3) return Float32Array.of(1);
  const taps = numTaps % 2 === 1 ? numTaps : numTaps + 1;
  const half = (taps - 1) / 2;
  const fc = cutoffHz / sampleRate; // 归一化截止（周期/样本）
  const out = new Float32Array(taps);
  let sum = 0;
  for (let n = 0; n < taps; n += 1) {
    const k = n - half;
    const sinc = k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k);
    const window = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * n) / (taps - 1));
    out[n] = sinc * window;
    sum += out[n] ?? 0;
  }
  for (let n = 0; n < taps; n += 1) out[n] = (out[n] ?? 0) / sum;
  return out;
}

/** FIR 在某频率的幅频响应（dB；单测 / 文档用）。 */
export function firResponseDb(taps: ArrayLike<number>, frequencyHz: number, sampleRate: number): number {
  let re = 0;
  let im = 0;
  for (let n = 0; n < taps.length; n += 1) {
    const phase = (-2 * Math.PI * frequencyHz * n) / sampleRate;
    re += (taps[n] ?? 0) * Math.cos(phase);
    im += (taps[n] ?? 0) * Math.sin(phase);
  }
  return 20 * Math.log10(Math.max(1e-12, Math.hypot(re, im)));
}

/**
 * AudioWorklet 处理器源码（Blob URL 装载，免打包配置）：
 * 先过抗混叠低通（processorOptions.taps，主线程按实际采样率算好；没给就不滤波——与旧行为逐样本一致），
 * 再按 sampleRate/16000 线性插值取样，攒满 MIC_CHUNK_SAMPLES 个 Int16 post 回主线程。
 * 滤波只在输出位置两侧各算一次（每个输出样本 2×阶数 次乘加，48k 下约 4M 次/秒），线性相位延迟半阶（127 阶约 1.3ms）。
 * 跨渲染块的读位置精确续接：输出恰好是 16000 样本/秒（旧实现在 48k 下约 16.1k/秒，见 process 末尾的说明）。
 * 导出仅供数值单测（packages/core/test/uplink-audio-chain.test.ts、apps/admin-web/test/mic-antialias.test.ts）在 Node 侧
 * eval 验证：正弦波经完整链路后 RMS/频率不失真、8kHz 以上的成分不再折叠进语音带。
 */
export const WORKLET_SOURCE = `
class Pcm16Downsampler extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const taps = options && options.processorOptions && options.processorOptions.taps;
    this.taps = taps && taps.length > 0 ? Float32Array.from(taps) : Float32Array.of(1);
    this.half = (this.taps.length - 1) >> 1;
    this.ratio = sampleRate / ${MIC_TARGET_SAMPLE_RATE};
    // 先垫半阶个 0：第一个输出样本对齐第一个输入样本（FIR 要左侧历史）
    this.buffer = new Float32Array(this.half);
    this.readPos = this.half;
    this.out = new Int16Array(${MIC_CHUNK_SAMPLES});
    this.outLen = 0;
    this.paused = false;
    this.port.onmessage = ({ data }) => {
      this.paused = data.paused;
      this.buffer = new Float32Array(this.half);
      this.readPos = this.half;
      this.outLen = 0;
      if (!this.paused) this.port.postMessage({ resumed: data.epoch });
    };
  }
  filtered(x, i) {
    const taps = this.taps;
    const start = i - this.half;
    let acc = 0;
    for (let k = 0; k < taps.length; k += 1) acc += taps[k] * x[start + k];
    return acc;
  }
  process(inputs) {
    if (this.paused) return true;
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    const merged = new Float32Array(this.buffer.length + channel.length);
    merged.set(this.buffer, 0);
    merged.set(channel, this.buffer.length);
    let pos = this.readPos;
    // 右侧也要半阶个样本才能算 i+1 处的滤波值
    while (Math.floor(pos) + 1 + this.half < merged.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const sample = this.filtered(merged, i) * (1 - frac) + this.filtered(merged, i + 1) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.out[this.outLen++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.outLen === this.out.length) {
        this.port.postMessage(this.out.slice(0));
        this.outLen = 0;
      }
      pos += this.ratio;
    }
    // 读位置可能已越过本块末尾（48k 下步长 3、渲染块 128 帧，126→129）：越过的部分记进 readPos 带到下一块。
    // 旧实现在这里直接 slice 到末尾、把 readPos 归零，每块都从块首重新开始取样——每 128 帧取 43 个样本，
    // 实际是约 16.1kHz 的音频当 16kHz 送出（快约 0.7%），且每 2.67ms 一次相位跳变。
    const keep = Math.min(merged.length, Math.max(0, Math.floor(pos) - this.half));
    this.buffer = merged.slice(keep);
    this.readPos = pos - keep;
    return true;
  }
}
registerProcessor('pcm16-downsampler', Pcm16Downsampler);
`;

export interface MicCapture {
  /** 读当前输入电平（0..1，VU 表用；调用方自定采样节奏）。 */
  readLevel(): number;
  setPaused(paused: boolean): void;
  close(): void;
  /** 实际在用的设备名（MediaStreamTrack.label；浏览器没给时为空串）。 */
  readonly label: string;
  /** 实际在用的设备 id（track.getSettings().deviceId；浏览器没给时 undefined）。 */
  readonly deviceId: string | undefined;
}

export interface MicCaptureOptions {
  /** 指定输入设备（exact：设备不在就失败，不悄悄换成别的）；缺省跟随系统默认。 */
  deviceId?: string;
  /** 采集轨道结束（设备被拔掉 / 系统收回麦克风）时回调一次；主动 close 不触发。 */
  onEnded?: () => void;
  /**
   * 裸采集：关掉浏览器的回声消除 / 降噪 / 自动增益（缺省 false = 浏览器默认处理，会话上行用）。
   * 只给感知通道（唤醒词）用——处理过的流会吃掉远场唤醒词（architecture.md §4 G2「感知通道用独立裸采集流」，桌宠教训）。
   */
  raw?: boolean;
}

/** 裸采集要关掉的三项浏览器音频处理。 */
const RAW_AUDIO_PROCESSING: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** getUserMedia 约束：指定设备用 exact，缺省跟随系统默认输入；raw = 关掉回声消除 / 降噪 / 自动增益（见 MicCaptureOptions.raw）。 */
export function micConstraints(deviceId?: string, raw = false): MediaStreamConstraints {
  const device = deviceId !== undefined && deviceId !== '' ? { deviceId: { exact: deviceId } } : undefined;
  if (!raw) return { audio: device ?? true };
  return { audio: { ...device, ...RAW_AUDIO_PROCESSING } };
}

/** 分析器时域数据 → 电平 0..1（RMS ×3 封顶；VU 表 / 设备面板电平共用）。 */
export function analyserLevel(analyser: AnalyserNode, timeDomain: Uint8Array): number {
  analyser.getByteTimeDomainData(timeDomain);
  let sum = 0;
  for (let i = 0; i < timeDomain.length; i += 1) {
    const centered = ((timeDomain[i] ?? 128) - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / timeDomain.length) * 3);
}

function trackIdentity(stream: MediaStream): { label: string; deviceId: string | undefined; track: MediaStreamTrack | undefined } {
  const track = stream.getAudioTracks()[0];
  const deviceId = track?.getSettings?.().deviceId;
  return { label: track?.label ?? '', deviceId: deviceId !== undefined && deviceId !== '' ? deviceId : undefined, track };
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/**
 * 打开麦克风并启动降采样管线；每 ~128ms 回调一块 16kHz PCM16。
 * 静音逻辑在调用方（收到块后换成等长全零帧再发——采集管线永不停）。
 */
export async function createMicCapture(onChunk: (pcm16: Int16Array) => void, options: MicCaptureOptions = {}): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia(micConstraints(options.deviceId, options.raw === true));
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
    try {
      await context.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
  } catch (cause) {
    // 后半段失败也要放掉麦克风（否则系统的麦克风指示灯一直亮着）
    stopStream(stream);
    void context?.close();
    throw cause;
  }

  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = ANALYSER_FFT_SIZE;
  const worklet = new AudioWorkletNode(context, 'pcm16-downsampler', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    // 抗混叠低通按 AudioContext 实际采样率现算（48k / 44.1k / 设备自定），16kHz 及以下返回单位冲激
    processorOptions: { taps: Array.from(designLowpassFir(context.sampleRate)) },
  });
  let paused = false;
  let epoch = 0;
  let resumed = true;
  worklet.port.onmessage = (event: MessageEvent<Int16Array | { resumed: number }>) => {
    if ('resumed' in event.data) {
      if (event.data.resumed === epoch) resumed = true;
    } else if (!paused && resumed) onChunk(event.data);
  };

  // worklet 输出静音，经 0 增益接 destination 只为让图被持续调度
  const silentGain = context.createGain();
  silentGain.gain.value = 0;
  source.connect(analyser);
  analyser.connect(worklet);
  worklet.connect(silentGain);
  silentGain.connect(context.destination);
  // 自动播放策略下 context 可能以 suspended 起步（worklet 不被调度→上行全静音），显式恢复
  if (context.state !== 'running') void context.resume();

  const identity = trackIdentity(stream);
  let closed = false;
  const onEnded = (): void => {
    if (!closed) options.onEnded?.();
  };
  identity.track?.addEventListener('ended', onEnded);
  const timeDomain = new Uint8Array(analyser.fftSize);
  const ctx = context;
  return {
    label: identity.label,
    deviceId: identity.deviceId,
    readLevel: () => paused ? 0 : analyserLevel(analyser, timeDomain),
    setPaused(next) {
      if (closed || paused === next) return;
      paused = next;
      resumed = false;
      for (const track of stream.getAudioTracks()) track.enabled = !next;
      // Reset partial PCM and wait for the worklet acknowledgement before accepting new blocks.
      worklet.port.postMessage({ paused: next, epoch: ++epoch });
    },
    close() {
      closed = true;
      identity.track?.removeEventListener('ended', onEnded);
      worklet.port.onmessage = null;
      stopStream(stream);
      void ctx.close();
    },
  };
}

export interface MicLevelProbe {
  readLevel(): number;
  close(): void;
  readonly label: string;
  readonly deviceId: string | undefined;
}

/**
 * 设备面板的电平探针（没有会话时用）：只开麦克风 + 分析器，不降采样、不上行；面板关掉就 close（放掉麦克风）。
 * 会话进行中面板直接读会话的电平，不再另开一路。
 */
export async function createMicLevelProbe(deviceId?: string): Promise<MicLevelProbe> {
  const stream = await navigator.mediaDevices.getUserMedia(micConstraints(deviceId));
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch (cause) {
    stopStream(stream);
    throw cause;
  }
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = ANALYSER_FFT_SIZE;
  source.connect(analyser);
  if (context.state !== 'running') void context.resume();
  const identity = trackIdentity(stream);
  const timeDomain = new Uint8Array(analyser.fftSize);
  return {
    label: identity.label,
    deviceId: identity.deviceId,
    readLevel: () => analyserLevel(analyser, timeDomain),
    close() {
      stopStream(stream);
      void context.close();
    },
  };
}

// ─── 输出设备（AudioContext.setSinkId） ─────────────────────────

/** 浏览器能不能给播放指定输出设备（Chrome / Edge 110+ 有 AudioContext.setSinkId；Safari / 桌面客户端的 WKWebView 多半没有）。 */
export function sinkSelectionSupported(): boolean {
  return typeof AudioContext !== 'undefined' && typeof (AudioContext.prototype as { setSinkId?: unknown }).setSinkId === 'function';
}

type SinkContext = AudioContext & { setSinkId(sinkId: string): Promise<void> };

// ─── 下行播放队列 ─────────────────────────────────────────────

/**
 * 每段口播开播前先垫的量（秒）。MiniCPM-o 5.5 双工按上行音频时钟逐 unit 出口播（一 unit 一块、每块 1s），到达节奏≈实时、没有富余：
 * 来一块播一块的话，任何一块比上一块播完晚到（上行切 unit 的 128ms 量化 / 服务端推理 / 网络 / 主线程抖动）都会断流，听感一卡一卡；
 * 会话回放播的是同一批音频按顺序拼好的整段 wav，所以不卡。取值按桌面库 10-04～10-14 的 wire 台账模拟：
 * 不垫时 65% 的口播回合至少断一次，垫 500ms 后 96% 的回合零断流（v4 会话全部零断流）；代价是每回合开口晚这么多。
 * 这是缺省值：用户可在设置 › 对话 › 会话接入里关掉或改时长（interaction.playbackPrerollEnabled / playbackPrerollMs，
 * 会话 connect 时读、经 PcmPlayerOptions.prerollSec 传入，见 store/playbackPreroll.ts）。
 */
export const PLAYBACK_PREROLL_SEC = 0.5;
/**
 * 排程尾巴已落后当前时刻超过它 = 上一段早播完了，这块算新一段口播（按开播垫量）；没超过算同一段里的断流，
 * 立即续播不再补垫——MiniCPM-o 5.5 的断流基本是孤立的一次迟到，补垫不减少次数、只多出静音（同一批台账模拟）。
 */
export const PLAYBACK_NEW_RUN_GAP_SEC = 0.5;

/** 播放统计（断流排障用：实时卡、回放不卡时先看这里）。 */
export interface PlaybackStats {
  /** 开播的口播段数（首块 / 新回合首块 / 间隔超过 PLAYBACK_NEW_RUN_GAP_SEC 后的首块各算一段）。 */
  runs: number;
  /** 同一段口播里的断流次数（块到达时上一块已经播完）。 */
  underruns: number;
  /** 断流空掉的总时长（ms）。 */
  underrunMs: number;
}

export interface PcmPlayerOptions {
  /** 每段口播开播前先垫的量（秒）；0 = 收到就播（断流照样计数）。缺省 / 非法值（负数、NaN）按 PLAYBACK_PREROLL_SEC。 */
  prerollSec?: number;
  /**
   * 回声消除参考抽头：每段入队时回调（pcm16 原样、源采样率、该段首样本的「出声墙钟时刻」ms）。
   * 墙钟时刻用 AudioContext.getOutputTimestamp（contextTime↔performanceTime）换算排程 startAt；不支持时退回首次锚点线性映射。
   * 软件 AEC（utils/echoCanceller）据此把播放参考与麦克风采集按墙钟对齐。
   */
  onReference?: (pcm16: Int16Array, sampleRate: number, emitStartMs: number) => void;
  /** 打断 / 清空队列时回调（AEC 据此截掉排程了但不会真出声的那段参考）。 */
  onReferenceClear?: (atMs: number) => void;
}

export class PcmPlayer {
  private context: AudioContext | null = null;
  /** 输出电平分析器（所有 source → analyser → destination；桌宠口型 / 播放电平读它）。context 懒建时一并建。 */
  private analyser: AnalyserNode | null = null;
  private analyserBuffer: Uint8Array | null = null;
  private nextStartAt = 0;
  /** 当前这段口播真正出声的时刻：垫量期间还没出声，isPlaying 不算。 */
  private soundingFrom = 0;
  /** 上一块的口播回合号（audio.out.turn；判「新回合首块」用，没带回合号时只按空档判段）。 */
  private lastTurn: number | undefined;
  private readonly stats: PlaybackStats = { runs: 0, underruns: 0, underrunMs: 0 };
  private readonly playing = new Set<AudioBufferSourceNode>();
  /** 指定的输出设备（'' / undefined = 系统默认）；context 懒建，建好时再套上。 */
  private sinkId: string | undefined;
  /** 每段口播的开播垫量（秒；构造时定死，本播放器的生命周期 = 一次会话）。 */
  private readonly prerollSec: number;
  /** 回声消除参考抽头（可选）。 */
  private readonly onReference?: (pcm16: Int16Array, sampleRate: number, emitStartMs: number) => void;
  private readonly onReferenceClear?: (atMs: number) => void;
  /** context 时钟 → 墙钟的线性锚点（getOutputTimestamp 不可用时的回退）。 */
  private clockAnchor: { perf: number; ctx: number } | null = null;

  /** onSinkError：指定的输出设备套不上（设备没了 / 不允许）——已退回系统默认，调用方据此提示。 */
  constructor(sinkId?: string, private readonly onSinkError?: (error: unknown) => void, options: PcmPlayerOptions = {}) {
    this.sinkId = sinkId;
    const preroll = options.prerollSec;
    this.prerollSec = preroll !== undefined && Number.isFinite(preroll) && preroll >= 0 ? preroll : PLAYBACK_PREROLL_SEC;
    this.onReference = options.onReference;
    this.onReferenceClear = options.onReferenceClear;
  }

  /** 播放 context 时刻（秒）→ 墙钟 performance.now（ms）：优先 getOutputTimestamp 的两钟对照，回退首次锚点线性映射。 */
  private wallClockForContextTime(context: AudioContext, contextTime: number): number {
    const getTs = (context as { getOutputTimestamp?: () => { contextTime?: number; performanceTime?: number } }).getOutputTimestamp;
    if (typeof getTs === 'function') {
      const ts = getTs.call(context);
      if (ts !== undefined && typeof ts.contextTime === 'number' && typeof ts.performanceTime === 'number' && ts.contextTime > 0) {
        return ts.performanceTime + (contextTime - ts.contextTime) * 1000;
      }
    }
    const perfNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.clockAnchor === null) this.clockAnchor = { perf: perfNow, ctx: context.currentTime };
    return this.clockAnchor.perf + (contextTime - this.clockAnchor.ctx) * 1000;
  }

  private ensureContext(sampleRate: number): AudioContext {
    if (this.context === null) {
      // 按下行采样率建 context：每块 AudioBuffer 与 context 同采样率，块和块之间不再各自重采样
      // （各块独立重采样在接缝处会有细小跳变），整条输出流由浏览器统一转到设备采样率；不支持指定采样率时退回缺省
      try {
        this.context = new AudioContext({ sampleRate });
      } catch {
        this.context = new AudioContext();
      }
      const analyser = this.context.createAnalyser();
      analyser.fftSize = ANALYSER_FFT_SIZE;
      analyser.connect(this.context.destination);
      this.analyser = analyser;
      this.analyserBuffer = new Uint8Array(analyser.fftSize);
      if (this.sinkId !== undefined && this.sinkId !== '') void this.applySink(this.context, this.sinkId);
    }
    return this.context;
  }

  private async applySink(context: AudioContext, sinkId: string): Promise<void> {
    if (!sinkSelectionSupported()) return;
    try {
      await (context as SinkContext).setSinkId(sinkId);
    } catch (error) {
      if (sinkId !== '') {
        this.sinkId = undefined;
        await (context as SinkContext).setSinkId('').catch(() => undefined);
        this.onSinkError?.(error);
      }
    }
  }

  /** 换输出设备（'' / undefined = 系统默认）：已在播放的 context 立即切换，否则下次建 context 时生效。 */
  async setSinkId(sinkId: string | undefined): Promise<void> {
    this.sinkId = sinkId;
    if (this.context !== null) await this.applySink(this.context, sinkId ?? '');
  }

  /** 追加一段 PCM16 到播放队列（顺序无缝衔接；每段口播先垫 prerollSec）。turn = audio.out 的口播回合号。 */
  enqueue(pcm16: Int16Array, sampleRate: number = PLAYBACK_DEFAULT_SAMPLE_RATE, turn?: number): void {
    if (pcm16.length === 0) return;
    const context = this.ensureContext(sampleRate);
    const buffer = context.createBuffer(1, pcm16.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm16.length; i += 1) channel[i] = (pcm16[i] ?? 0) / 0x8000;
    const source = context.createBufferSource();
    source.buffer = buffer;
    // 经输出分析器再到 destination（分析器是直通节点，不改声音）
    source.connect(this.analyser ?? context.destination);
    const startAt = this.scheduleStart(context.currentTime, turn);
    source.start(startAt);
    this.nextStartAt = startAt + buffer.duration;
    this.playing.add(source);
    source.onended = () => this.playing.delete(source);
    // 回声消除参考：按「出声墙钟时刻」把这段播放 PCM 交给 AEC（与麦克风采集跨时钟对齐）
    this.onReference?.(pcm16, sampleRate, this.wallClockForContextTime(context, startAt));
  }

  /**
   * 这一块的开播时刻：排程尾巴还没播到就接在尾巴上（新回合首块也一样——上一回合没播完的部分本身就是垫量）；
   * 队列空了：新一段口播（清空后首块 / 新回合首块 / 空档超过 PLAYBACK_NEW_RUN_GAP_SEC）先垫 prerollSec（0 = 立即开播），
   * 同一段里的断流立即续播并计数（垫量关掉也照样计数）。
   */
  private scheduleStart(now: number, turn: number | undefined): number {
    const newTurn = turn !== undefined && this.lastTurn !== undefined && turn !== this.lastTurn;
    if (turn !== undefined) this.lastTurn = turn;
    // nextStartAt === 0：刚建 / 刚清空（新建的 context 时钟从 0 起，不能靠 drained 判）
    const fresh = this.nextStartAt === 0;
    const drained = now - this.nextStartAt;
    if (!fresh && drained <= 0) return this.nextStartAt;
    if (fresh || newTurn || drained > PLAYBACK_NEW_RUN_GAP_SEC) {
      this.stats.runs += 1;
      this.soundingFrom = now + this.prerollSec;
      return this.soundingFrom;
    }
    this.stats.underruns += 1;
    this.stats.underrunMs += Math.round(drained * 1000);
    console.warn(`[playback] 口播断流 #${this.stats.underruns}：队列空了 ${Math.round(drained * 1000)}ms`);
    this.soundingFrom = now;
    return now;
  }

  /** 本播放器开播以来的断流统计（副本）。 */
  playbackStats(): PlaybackStats {
    return { ...this.stats };
  }

  /** 当前输出电平 0..1（时域 RMS，与麦克风 VU 同一口径 analyserLevel；还没播过 / 已关闭 = 0）。 */
  outputLevel(): number {
    if (this.analyser === null || this.analyserBuffer === null) return 0;
    return analyserLevel(this.analyser, this.analyserBuffer);
  }

  /** 是否正在出声：有未结束的 source，已过垫量、排程尾巴还没播到（打断 / 清空后立即为 false）。 */
  isPlaying(): boolean {
    if (this.context === null || this.playing.size === 0) return false;
    const now = this.context.currentTime;
    return now >= this.soundingFrom && now < this.nextStartAt;
  }

  /** 打断：立即停止并清空队列；返回清掉前是否还有音频在播 / 待播（打断时据此判断该回合是否真被截断）。 */
  clear(): boolean {
    const hadPending = this.playing.size > 0;
    // 排程了但还没真出声的参考不会被听到：先告诉 AEC 从现在起截断（否则会去抵消并不存在的回声，扰动近端）
    if (hadPending && this.onReferenceClear !== undefined && this.context !== null) {
      this.onReferenceClear(this.wallClockForContextTime(this.context, this.context.currentTime));
    }
    for (const source of this.playing) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // 已停止的 source 重复 stop 会抛错，忽略
      }
    }
    this.playing.clear();
    this.nextStartAt = 0;
    return hadPending;
  }

  close(): void {
    this.clear();
    if (this.context !== null) void this.context.close();
    this.context = null;
    this.analyser = null;
    this.analyserBuffer = null;
  }
}
