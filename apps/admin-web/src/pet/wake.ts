/**
 * 桌宠「喊名字开始对话」（配置 pet.wakeToTalk，唯一契约 docs/desktop-pet.md §11）：待机时的唤醒监听。
 *
 * - 武装条件（shouldArmWake，纯函数）：开关开着 + 桌宠显示着（enabled 且没有暂时隐藏）+ 本页没有会话（store status=idle）
 *   + 别处也没有语音会话（会话归属 live.active=false）——同一时刻只有一路声音（单 MiniCPM-o 5.5 通道 / 单感知流红线）；
 * - 武装后（WakeListener）：先连会话外感知通道 /ws/perception，服务端回 perception.ready{armed:true} 才开麦克风——
 *   引擎没在跑 / 被占用 / 正有会话时不白占麦克风（系统指示灯不亮）；麦克风是裸采集（关回声消除 / 降噪 / 自动增益，
 *   utils/audio MicCaptureOptions.raw），每块 16kHz PCM16 原字节作二进制帧上行，只喂唤醒词引擎，不建 MiniCPM-o 5.5 连接；
 * - 收到 perception.wake：先同步放掉麦克风与通道（会话自己的上行马上要开同一个麦克风），再回调 onWake（页面播唤醒动作 + 开会话）；
 *   同一次唤醒之后 WAKE_COOLDOWN_MS 内不认第二次（KWS 对一句话可能连报几次）；还想武装（会话没开起来）就冷却后再连；
 * - 会话开始（store status 离开 idle）即解除武装：bindWakeArming 用 store 的同步订阅，在会话 connect 去拿麦克风之前的同一拍放掉；
 *   会话结束、归属回到 inactive 后重新武装；
 * - 服务端不让武装 / 连接断了：隔 WAKE_RETRY_MS 再试；麦克风权限被拒不自动重试（免得反复弹授权），等下一次重新武装。
 */
import type { PerceptionFeedIdleReason, PerceptionFeedServerMessage } from '@cpmo/protocol';
import type { Messages } from '../i18n/messages';
import { shouldFallBackToDefault } from '../store/audioDevices';
import { createMicCapture } from '../utils/audio';

/** 会话外感知通道路径与下行帧型（与 @cpmo/protocol 同值；前端只做类型依赖，常量写死——test/pet-wake.test.ts 对照防漂移）。 */
export const PERCEPTION_WS_PATH = '/ws/perception';
export const PERCEPTION_MSG_READY = 'perception.ready';
export const PERCEPTION_MSG_WAKE = 'perception.wake';

/** 同一次唤醒之后多久内不认第二次；也是「唤醒了但会话没开起来」之后重新武装前的等待。 */
export const WAKE_COOLDOWN_MS = 4_000;
/** 服务端不让武装（引擎没在跑 / 被占用 / 正有会话）或连接断了之后，隔多久再试。 */
export const WAKE_RETRY_MS = 10_000;
/** 上行积压超过这么多字节就丢块（通道卡住时不在内存里攒声音；唤醒词只看最近的几秒）。 */
export const WAKE_MAX_BUFFERED_BYTES = 256 * 1024;

// ─── 武装条件 ────────────────────────────────────────────────

export interface WakeArmingInputs {
  /** 配置 pet.wakeToTalk。 */
  enabled: boolean;
  /** 桌宠显示着（pet.enabled 且 pinMode≠hidden）。 */
  petVisible: boolean;
  /** 会话归属（docs/desktop-pet.md §8）：此刻有语音会话（不论在哪个窗口）。 */
  liveActive: boolean;
}

export type WakeConnection = 'idle' | 'connecting' | 'connected';

/** 该不该武装（纯函数）：开关开 + 桌宠可见 + 本页没有会话 + 别处也没有语音会话。 */
export function shouldArmWake(inputs: WakeArmingInputs, connection: WakeConnection): boolean {
  return inputs.enabled && inputs.petVisible && connection === 'idle' && !inputs.liveActive;
}

// ─── 监听状态 ────────────────────────────────────────────────

/** 没武装上的原因：服务端给的机器码，或本地麦克风问题 / 通道断开。 */
export type WakeIdleReason = PerceptionFeedIdleReason | 'mic_denied' | 'mic_failed' | 'disconnected';

export type WakeState =
  | { kind: 'off' }
  /** 连感知通道 / 开麦克风中。 */
  | { kind: 'connecting' }
  /** 麦克风开着在等唤醒词。 */
  | { kind: 'armed' }
  /** 想武装但没武装上（等重试，mic_denied 除外）。 */
  | { kind: 'waiting'; reason: WakeIdleReason };

/** 待机时状态条的附注（undefined = 照常显示「待机」）：武装中交代麦克风为什么亮着；引擎没在跑 / 没有麦克风权限如实说。 */
export function wakeChipLabel(state: WakeState, words: Messages['pet']['wake']): string | undefined {
  if (state.kind === 'armed') return words.armed;
  if (state.kind !== 'waiting') return undefined;
  if (state.reason === 'kws_not_running' || state.reason === 'unavailable') return words.kwsUnavailable;
  if (state.reason === 'mic_denied') return words.micDenied;
  return undefined;
}

// ─── 监听器 ──────────────────────────────────────────────────

/** 一路采集（生产里是裸采集的 createMicCapture；测试注入假的）。 */
export interface WakeMic {
  close(): void;
}

/** 监听器用到的 WebSocket 子集（测试注入假的）。 */
export interface WakeSocket {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: ArrayBufferView): void;
  close(): void;
}

const SOCKET_OPEN = 1;

export interface WakeListenerOptions {
  /** 听到唤醒词（已过冷却；麦克风与通道已放掉）。 */
  onWake(keyword: string): void;
  onState?(state: WakeState): void;
  /** 建感知通道（缺省按当前页面地址连 /ws/perception）。 */
  createSocket?: () => WakeSocket;
  /** 开裸采集麦克风（缺省 openRawMic + deviceId）。 */
  openMic?: (onChunk: (pcm16: Int16Array) => void) => Promise<WakeMic>;
  /** 选中的输入设备（缺省跟随系统默认；openMic 注入时不用）。 */
  deviceId?: () => string | undefined;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  cooldownMs?: number;
  retryMs?: number;
}

/** 解析一帧下行（宽松：认不出的返回 undefined）。 */
export function parseFeedFrame(raw: unknown): PerceptionFeedServerMessage | undefined {
  if (typeof raw !== 'string') return undefined;
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof frame !== 'object' || frame === null) return undefined;
  const value = frame as Record<string, unknown>;
  if (value.type === PERCEPTION_MSG_READY && typeof value.armed === 'boolean') {
    return { type: PERCEPTION_MSG_READY, armed: value.armed, ...(typeof value.reason === 'string' ? { reason: value.reason as PerceptionFeedIdleReason } : {}) };
  }
  if (value.type === PERCEPTION_MSG_WAKE && typeof value.keyword === 'string') {
    return { type: PERCEPTION_MSG_WAKE, keyword: value.keyword, ts: typeof value.ts === 'number' ? value.ts : 0 };
  }
  return undefined;
}

/** 麦克风权限被拒（系统 / 浏览器）：NotAllowedError / SecurityError。 */
function isPermissionError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}

/** 裸采集麦克风：选中的设备打不开（不在了 / 被占用，不是权限问题）就退回系统默认。 */
export async function openRawMic(onChunk: (pcm16: Int16Array) => void, deviceId: string | undefined): Promise<WakeMic> {
  if (deviceId !== undefined) {
    try {
      return await createMicCapture(onChunk, { deviceId, raw: true });
    } catch (cause) {
      if (!shouldFallBackToDefault(cause)) throw cause;
    }
  }
  return createMicCapture(onChunk, { raw: true });
}

function defaultSocket(): WakeSocket {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return new WebSocket(`${protocol}://${window.location.host}${PERCEPTION_WS_PATH}`) as unknown as WakeSocket;
}

export class WakeListener {
  private readonly options: WakeListenerOptions;
  /** 调用方想不想武装（arm / disarm 设置；重试与冷却后重连都看它）。 */
  private wanted = false;
  private socket: WakeSocket | null = null;
  private mic: WakeMic | null = null;
  /** 每次连接 / 放掉递增：异步开麦克风回来时据此判断是不是已经作废。 */
  private generation = 0;
  private timer: unknown;
  private lastWakeAt = Number.NEGATIVE_INFINITY;
  private current: WakeState = { kind: 'off' };

  constructor(options: WakeListenerOptions) {
    this.options = options;
  }

  get state(): WakeState {
    return this.current;
  }

  /** 武装（幂等）：已在连 / 已武装 / 在等重试时什么都不做。 */
  arm(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.connect();
  }

  /** 解除武装（幂等）：同步放掉麦克风与通道、取消待定的重试。 */
  disarm(): void {
    this.wanted = false;
    this.cancelTimer();
    this.release();
    this.setState({ kind: 'off' });
  }

  private setState(state: WakeState): void {
    const previous = this.current;
    if (previous.kind === state.kind && (previous.kind !== 'waiting' || (state.kind === 'waiting' && previous.reason === state.reason))) return;
    this.current = state;
    this.options.onState?.(state);
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    (this.options.clearTimer ?? ((id) => window.clearTimeout(id as number)))(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number): void {
    this.cancelTimer();
    this.timer = (this.options.setTimer ?? ((fn, delay) => window.setTimeout(fn, delay)))(() => {
      this.timer = undefined;
      if (this.wanted && this.socket === null) this.connect();
    }, ms);
  }

  /** 放掉麦克风与通道（不改 wanted、不排重试）。 */
  private release(): void {
    this.generation += 1;
    const { mic, socket } = this;
    this.mic = null;
    this.socket = null;
    mic?.close();
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    }
  }

  /** 没武装上：放掉手里的，记原因；除了权限被拒都隔一阵再试。 */
  private fallIdle(reason: WakeIdleReason): void {
    this.release();
    this.setState({ kind: 'waiting', reason });
    if (this.wanted && reason !== 'mic_denied') this.schedule(this.options.retryMs ?? WAKE_RETRY_MS);
  }

  private connect(): void {
    this.cancelTimer();
    this.release();
    const generation = this.generation;
    let socket: WakeSocket;
    try {
      socket = (this.options.createSocket ?? defaultSocket)();
    } catch {
      this.fallIdle('disconnected');
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.setState({ kind: 'connecting' });
    socket.onmessage = (event: MessageEvent) => {
      if (generation !== this.generation) return;
      const frame = parseFeedFrame(event.data);
      if (frame === undefined) return;
      if (frame.type === PERCEPTION_MSG_WAKE) {
        this.onWakeFrame(frame.keyword);
        return;
      }
      // armed=false：连上时不让武装，或武装中被打回（有会话开始了 / 引擎停了）——原因以这一帧为准，自己先放掉麦克风再关
      if (frame.armed) void this.openMic(generation, socket);
      else this.fallIdle(frame.reason ?? 'unavailable');
    };
    socket.onclose = () => {
      if (generation !== this.generation) return;
      this.fallIdle('disconnected');
    };
    socket.onerror = () => {
      // 随后必有 close：在 close 里统一处理
    };
  }

  private async openMic(generation: number, socket: WakeSocket): Promise<void> {
    let mic: WakeMic;
    try {
      const open = this.options.openMic ?? ((onChunk) => openRawMic(onChunk, this.options.deviceId?.()));
      mic = await open((pcm16) => {
        if (this.socket !== socket || socket.readyState !== SOCKET_OPEN) return;
        if (socket.bufferedAmount > WAKE_MAX_BUFFERED_BYTES) return;
        socket.send(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
      });
    } catch (cause) {
      if (generation === this.generation) this.fallIdle(isPermissionError(cause) ? 'mic_denied' : 'mic_failed');
      return;
    }
    // 开麦克风期间已解除武装 / 换了连接：立即放掉，不留一个没人管的麦克风
    if (generation !== this.generation || !this.wanted) {
      mic.close();
      return;
    }
    this.mic = mic;
    this.setState({ kind: 'armed' });
  }

  private onWakeFrame(keyword: string): void {
    if (this.mic === null) return;
    const now = (this.options.now ?? Date.now)();
    const cooldown = this.options.cooldownMs ?? WAKE_COOLDOWN_MS;
    if (now - this.lastWakeAt < cooldown) return;
    this.lastWakeAt = now;
    // 先放掉：会话的上行马上要开同一个麦克风，两路同开在 WebKit 上会互相改处理参数
    this.release();
    this.setState({ kind: 'off' });
    this.options.onWake(keyword);
    // 调用方还想武装（会话没开起来 / 被拒了）：冷却后再连；会话真开了会先 disarm 取消这一次
    if (this.wanted) this.schedule(cooldown);
  }
}

// ─── 与会话 store 的绑定 ─────────────────────────────────────

/** 绑定所需的 store 子集（生产 = useInteractionSessionStore；测试可直接用真 store）。 */
export interface WakeSessionStore {
  getState(): { status: WakeConnection };
  subscribe(listener: (state: { status: WakeConnection }, previous: { status: WakeConnection }) => void): () => void;
}

/**
 * 按武装条件驱动监听器：立即评估一次，之后 store status 一变就同步重评（zustand 的 subscribe 在 set 里同步回调——
 * 会话 connect 先置 connecting 再去拿麦克风，这里在同一拍就放掉了空闲麦克风）。返回退订函数（不解除武装，调用方自己决定）。
 */
export function bindWakeArming(listener: Pick<WakeListener, 'arm' | 'disarm'>, inputs: WakeArmingInputs, store: WakeSessionStore): () => void {
  const evaluate = (): void => {
    if (shouldArmWake(inputs, store.getState().status)) listener.arm();
    else listener.disarm();
  };
  evaluate();
  return store.subscribe((state, previous) => {
    if (state.status !== previous.status) evaluate();
  });
}
