/**
 * 上行麦克风管线（会话期间可以热切换输入设备）。音频时钟红线：静音≠停止发送，上行一块都不许断。
 *
 * - start(deviceId)：开第一路采集，每块原样交给 emit；
 * - switchTo(deviceId)：先开新设备、旧的照常发（先接后断）；新的开好才关旧的。旧管线最后一块之后、新管线第一块之前，
 *   按块节拍（2048 样本 / 16kHz = 128ms）补等长全零块。新设备打不开 → 旧管线原样不动，返回失败原因；
 * - 当前采集的轨道结束（设备拔掉 / 系统收回）→ 立刻关掉它、开始补零，并通知 onDeviceLost（调用方再切回系统默认等）；
 * - 看门狗：任何原因（AudioContext 被系统中断、驱动卡住）超过 stallMs 没有块，同样补零直到真块恢复；
 *   看门狗自己的定时器明显迟到（主线程刚卡过）时先等一拍——排队的真块会先到，不往说话中间插静音。
 * 补零按墙钟计欠多少块；真块到达时先补齐它之前欠的（四舍五入到整块），再发它——定时器被节流也不少发。
 * 补零与新管线第一块至多重叠一块：模型只是多听到一小段静音，不增加延迟。
 */
import { MIC_CHUNK_SAMPLES, MIC_TARGET_SAMPLE_RATE } from './audio';

export interface UplinkCapture {
  readLevel(): number;
  setPaused?(paused: boolean): void;
  close(): void;
  readonly label: string;
  readonly deviceId: string | undefined;
}

export interface UplinkCaptureHandlers {
  onChunk(pcm16: Int16Array): void;
  /** 这一路采集的轨道结束了（设备没了）。 */
  onEnded(): void;
}

/** 打开一路采集（生产里是 createMicCapture；测试注入假的）。deviceId 缺省 = 系统默认。 */
export type OpenUplinkCapture = (deviceId: string | undefined, handlers: UplinkCaptureHandlers) => Promise<UplinkCapture>;

export interface UplinkTimers {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

export interface UplinkDeviceLost {
  /** 没了的那一路实际设备。 */
  deviceId: string | undefined;
  label: string;
  /** 当时请求的设备（undefined = 系统默认）。 */
  requested: string | undefined;
}

export interface MicUplinkOptions {
  open: OpenUplinkCapture;
  emit(pcm16: Int16Array): void;
  onDeviceLost?(lost: UplinkDeviceLost): void;
  timers?: UplinkTimers;
  stallMs?: number;
}

export type UplinkSwitchResult = { ok: true; label: string; deviceId: string | undefined } | { ok: false; error: unknown };

/** 一块的时长（ms）：2048 / 16000 = 128。 */
export const UPLINK_CHUNK_MS = (MIC_CHUNK_SAMPLES / MIC_TARGET_SAMPLE_RATE) * 1000;
/** 看门狗判定「断流」的时长：主线程偶尔卡几百毫秒不算（真块排着队），持续 1 秒没有块才补零。 */
export const UPLINK_STALL_MS = 1_000;
const WATCHDOG_MS = 250;
/** 看门狗定时器迟到这么多倍算「主线程刚卡过」。 */
const LATE_TICK_FACTOR = 3;
const FILL_TICK_MS = UPLINK_CHUNK_MS / 2;
/** 没在用的代号（丢失设备后，旧管线残留的块一律丢）。 */
const NO_GENERATION = 0;

const browserTimers: UplinkTimers = {
  now: () => performance.now(),
  setInterval: (fn, ms) => window.setInterval(fn, ms),
  clearInterval: (id) => window.clearInterval(id as number),
};

export class MicUplink {
  private readonly timers: UplinkTimers;
  private readonly stallMs: number;
  private capture: UplinkCapture | null = null;
  /** 当前采集的代号：只收这一代的块 / 轨道结束事件（旧管线关掉后残留的、过期的一律丢）。 */
  private currentGen = NO_GENERATION;
  private nextGen = 1;
  private requested: string | undefined;
  /** 已发出的音频覆盖到的时刻（真块 = 到达时刻；零块按块长累加）。 */
  private lastEmitAt: number | undefined;
  private filling = false;
  private fillTimer: unknown;
  private watchdog: unknown;
  private lastTickAt: number | undefined;
  private waitedLateTick = false;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private paused = false;
  /** 补过的零块数（诊断 / 测试）。 */
  filledChunks = 0;

  constructor(private readonly options: MicUplinkOptions) {
    this.timers = options.timers ?? browserTimers;
    this.stallMs = options.stallMs ?? UPLINK_STALL_MS;
  }

  /** 正在采集的设备名 / id（没有采集时为空）。 */
  get label(): string {
    return this.capture?.label ?? '';
  }
  get deviceId(): string | undefined {
    return this.capture?.deviceId;
  }
  /** 当前这一路请求的设备（undefined = 系统默认）。 */
  get requestedDeviceId(): string | undefined {
    return this.requested;
  }
  /** 有一路采集在跑（false = 设备丢了、正在补零）。 */
  get capturing(): boolean {
    return this.capture !== null;
  }
  get isFilling(): boolean {
    return this.filling;
  }

  readLevel(): number {
    if (this.paused) return 0;
    return this.capture?.readLevel() ?? 0;
  }

  /** Session handoff stops the audio clock; resuming never fills the paused interval. */
  setPaused(paused: boolean): void {
    if (this.closed || this.paused === paused) return;
    this.paused = paused;
    this.stopFilling();
    this.lastEmitAt = paused ? undefined : this.timers.now();
    this.lastTickAt = undefined;
    this.waitedLateTick = false;
    this.capture?.setPaused?.(paused);
    if (!paused && this.capture === null) this.startFilling();
  }

  /** 开第一路采集；失败原样抛给调用方（会话还没建起来）。 */
  async start(deviceId?: string): Promise<void> {
    const gen = this.nextGen++;
    const capture = await this.options.open(deviceId, this.handlersFor(gen));
    if (this.closed) {
      capture.close();
      return;
    }
    this.commit(gen, capture, deviceId);
    if (this.watchdog === undefined) this.watchdog = this.timers.setInterval(() => this.tick(), WATCHDOG_MS);
  }

  /** 会话中换设备（排队串行：连点两个设备按顺序切）；新设备打不开时旧管线不动。 */
  switchTo(deviceId?: string): Promise<UplinkSwitchResult> {
    const run = this.queue.then(() => this.doSwitch(deviceId));
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.closed = true;
    this.stopFilling();
    if (this.watchdog !== undefined) this.timers.clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.currentGen = NO_GENERATION;
    this.capture?.close();
    this.capture = null;
  }

  private async doSwitch(deviceId: string | undefined): Promise<UplinkSwitchResult> {
    if (this.closed) return { ok: false, error: new Error('uplink closed') };
    const gen = this.nextGen++;
    let next: UplinkCapture;
    try {
      next = await this.options.open(deviceId, this.handlersFor(gen));
    } catch (error) {
      return { ok: false, error };
    }
    if (this.closed) {
      next.close();
      return { ok: false, error: new Error('uplink closed') };
    }
    const previous = this.capture;
    this.commit(gen, next, deviceId);
    if (previous !== null) {
      previous.close();
      // 旧管线攒了一半的那块随它关掉了：从它最后一块起按节拍补零，直到新管线第一块
      this.startFilling();
    }
    return { ok: true, label: next.label, deviceId: next.deviceId };
  }

  private commit(gen: number, capture: UplinkCapture, deviceId: string | undefined): void {
    this.currentGen = gen;
    this.capture = capture;
    capture.setPaused?.(this.paused);
    this.requested = deviceId;
  }

  private handlersFor(gen: number): UplinkCaptureHandlers {
    return {
      onChunk: (pcm16) => {
        if (gen === this.currentGen && !this.closed && !this.paused) this.onRealChunk(pcm16);
      },
      onEnded: () => {
        if (gen === this.currentGen && !this.closed) this.onTrackEnded();
      },
    };
  }

  private onRealChunk(pcm16: Int16Array): void {
    const now = this.timers.now();
    if (this.filling) {
      // 这一块覆盖 [now-128ms, now]：先补齐它之前还欠的零块，再停止补零
      this.fillUntil(now - UPLINK_CHUNK_MS, UPLINK_CHUNK_MS / 2);
      this.stopFilling();
    }
    this.options.emit(pcm16);
    this.lastEmitAt = now;
  }

  private onTrackEnded(): void {
    const lost = this.capture;
    if (lost === null) return;
    this.capture = null;
    this.currentGen = NO_GENERATION;
    lost.close();
    this.startFilling();
    this.options.onDeviceLost?.({ deviceId: lost.deviceId, label: lost.label, requested: this.requested });
  }

  private tick(): void {
    if (this.paused) return;
    const now = this.timers.now();
    const late = this.lastTickAt !== undefined && now - this.lastTickAt > WATCHDOG_MS * LATE_TICK_FACTOR;
    this.lastTickAt = now;
    if (this.filling || this.lastEmitAt === undefined) return;
    if (now - this.lastEmitAt < this.stallMs) {
      this.waitedLateTick = false;
      return;
    }
    // 定时器自己也迟到了：多半是主线程刚卡过，排队的真块马上就到——等一拍再判（只等一拍：后台节流时照样能补）
    if (late && !this.waitedLateTick) {
      this.waitedLateTick = true;
      return;
    }
    this.waitedLateTick = false;
    this.startFilling();
  }

  private startFilling(): void {
    if (this.filling || this.closed || this.paused) return;
    this.filling = true;
    const now = this.timers.now();
    this.lastEmitAt ??= now;
    this.fillUntil(now, UPLINK_CHUNK_MS);
    this.fillTimer = this.timers.setInterval(() => this.fillUntil(this.timers.now(), UPLINK_CHUNK_MS), FILL_TICK_MS);
  }

  private stopFilling(): void {
    if (this.fillTimer !== undefined) this.timers.clearInterval(this.fillTimer);
    this.fillTimer = undefined;
    this.filling = false;
  }

  /** 补零到 until：剩余缺口 ≥ threshold 就再补一整块（定时补零用整块阈值，真块到达时按半块四舍五入）。 */
  private fillUntil(until: number, threshold: number): void {
    if (this.lastEmitAt === undefined) return;
    while (until - this.lastEmitAt >= threshold) {
      this.options.emit(new Int16Array(MIC_CHUNK_SAMPLES));
      this.lastEmitAt += UPLINK_CHUNK_MS;
      this.filledChunks += 1;
    }
  }
}
