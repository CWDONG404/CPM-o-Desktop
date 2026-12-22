/**
 * 下行有界队列：harness → 平台的帧先进这里再写 WS。
 *
 * - 控制帧（speech / transcript / tool / span / state / error / bye）优先，不受音频预算限制（条数上限兜底）；
 * - 音频帧按「排队中的音频时长」限额（缺省 5 s，05 文档 §5 的积压阈值）：超出丢最旧并回调，让上层记日志；
 * - 写出受 socket.bufferedAmount 节制：底层缓冲超过高水位就先不写，等下一拍再冲——避免 ws 内核缓冲无限涨
 *   （协议层的「积压」在这里可见，而不是埋在 TCP 发送缓冲里）。
 * 纯数据结构，不依赖 ws：sink 由连接层注入，便于单测。
 */
import { encodeFrame, type AudioOutFrame, type OutboundFrame } from './frames';

/** 队列只负责 JSON 化：bridge-v1 的 OutboundFrame 或服务端 face 的任意协议帧都收。 */
export type QueuedFrame = OutboundFrame | Record<string, unknown>;

export interface OutQueueSink {
  /** 当前可写（WS OPEN）。 */
  readonly writable: boolean;
  /** 底层未写出的字节数（ws.bufferedAmount）。 */
  readonly bufferedAmount: number;
  send(data: string): void;
}

export interface OutQueueOptions {
  /** 排队中音频时长上限（ms）；超出丢最旧。 */
  maxAudioMs?: number;
  /** 底层缓冲高水位（字节）：超过先不写，等下一拍。 */
  highWaterBytes?: number;
  /** 底层缓冲超高水位时的重试间隔（ms）。 */
  flushIntervalMs?: number;
  /** 控制帧条数兜底上限（超出丢最旧，正常永远到不了）。 */
  maxControlFrames?: number;
  /** 音频被丢时回调（本次丢掉的 ms、丢后仍排队的 ms）。 */
  onAudioDropped?: (droppedMs: number, queuedMs: number) => void;
}

export const DEFAULT_MAX_AUDIO_QUEUE_MS = 5_000;
const DEFAULT_HIGH_WATER_BYTES = 1 << 20;
const DEFAULT_FLUSH_INTERVAL_MS = 20;
const DEFAULT_MAX_CONTROL_FRAMES = 4_096;

interface QueuedAudio {
  data: string;
  durationMs: number;
}

export class OutQueue {
  private readonly control: string[] = [];
  private readonly audio: QueuedAudio[] = [];
  private queuedMs = 0;
  private droppedMs = 0;
  private droppedControl = 0;
  private sentFrames = 0;
  private flushTimer: NodeJS.Timeout | undefined;
  private sink: OutQueueSink | undefined;
  private readonly maxAudioMs: number;
  private readonly highWaterBytes: number;
  private readonly flushIntervalMs: number;
  private readonly maxControlFrames: number;

  constructor(private readonly options: OutQueueOptions = {}) {
    this.maxAudioMs = options.maxAudioMs ?? DEFAULT_MAX_AUDIO_QUEUE_MS;
    this.highWaterBytes = options.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxControlFrames = options.maxControlFrames ?? DEFAULT_MAX_CONTROL_FRAMES;
  }

  /** 挂 / 换底层写口（重连后换新 socket；undefined = 断开中，帧继续排队）。 */
  attach(sink: OutQueueSink | undefined): void {
    this.sink = sink;
    this.flush();
  }

  get queuedAudioMs(): number {
    return this.queuedMs;
  }

  get droppedAudioMs(): number {
    return this.droppedMs;
  }

  get droppedControlFrames(): number {
    return this.droppedControl;
  }

  get sent(): number {
    return this.sentFrames;
  }

  get pending(): number {
    return this.control.length + this.audio.length;
  }

  pushControl(frame: Exclude<QueuedFrame, AudioOutFrame>): void {
    this.control.push(encodeFrame(frame as OutboundFrame));
    while (this.control.length > this.maxControlFrames) {
      this.control.shift();
      this.droppedControl += 1;
    }
    this.flush();
  }

  pushAudio(frame: QueuedFrame, durationMs: number): void {
    this.audio.push({ data: encodeFrame(frame as OutboundFrame), durationMs });
    this.queuedMs += durationMs;
    let dropped = 0;
    while (this.queuedMs > this.maxAudioMs && this.audio.length > 1) {
      const oldest = this.audio.shift()!;
      this.queuedMs -= oldest.durationMs;
      dropped += oldest.durationMs;
    }
    if (dropped > 0) {
      this.droppedMs += dropped;
      this.options.onAudioDropped?.(dropped, this.queuedMs);
    }
    this.flush();
  }

  /** 把能写的都写出去；底层缓冲超高水位时留到下一拍。 */
  flush(): void {
    const sink = this.sink;
    if (sink === undefined || !sink.writable) return;
    while (this.control.length > 0) {
      sink.send(this.control.shift()!);
      this.sentFrames += 1;
    }
    while (this.audio.length > 0 && sink.bufferedAmount < this.highWaterBytes) {
      const next = this.audio.shift()!;
      this.queuedMs -= next.durationMs;
      sink.send(next.data);
      this.sentFrames += 1;
    }
    if (this.audio.length > 0) this.scheduleFlush();
  }

  /** 清空全部排队帧（连接终态时）。 */
  clear(): void {
    this.control.length = 0;
    this.audio.length = 0;
    this.queuedMs = 0;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }
}
