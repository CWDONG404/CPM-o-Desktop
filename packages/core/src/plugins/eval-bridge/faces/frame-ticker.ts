/**
 * GPT-Live 服务端 face 的节拍器与下行音频缓冲：
 * - OutputAudioBuffer：模型 24k 音频重采样后按字节排队；pull 按会话采样率取恰好 100 ms，不够补零（平台靠 VAD 切边界，
 *   全零帧 = 「没在说」）；打断 / 让位时 clear（用户已经听不到的残留不再发）；
 * - FrameTicker：按墙钟每 intervalMs 一拍，以起点 + n×间隔的绝对时刻调度防漂移（setTimeout 迟到不累积）；
 *   一拍迟到超过一个周期只补发一拍（不会突然喷一串帧）。
 * 纯逻辑、可注入时钟与定时器，便于单测。
 */

export class OutputAudioBuffer {
  private chunks: Uint8Array[] = [];
  private bytes = 0;

  constructor(
    readonly sampleRate: number,
    readonly bytesPerSample = 2,
  ) {}

  get bufferedBytes(): number {
    return this.bytes;
  }

  /** 排队中的音频时长（ms）。 */
  get bufferedMs(): number {
    return (this.bytes / this.bytesPerSample / this.sampleRate) * 1000;
  }

  push(pcm16: Uint8Array): void {
    if (pcm16.length === 0) return;
    this.chunks.push(pcm16);
    this.bytes += pcm16.length;
  }

  /** 取恰好 frameBytes 字节（不够补零）；返回 [帧, 其中有效音频字节数]。 */
  pull(frameBytes: number): { frame: Uint8Array; voicedBytes: number } {
    const frame = new Uint8Array(frameBytes);
    let offset = 0;
    while (offset < frameBytes && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const take = Math.min(head.length, frameBytes - offset);
      frame.set(head.subarray(0, take), offset);
      offset += take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
      this.bytes -= take;
    }
    return { frame, voicedBytes: offset };
  }

  clear(): number {
    const dropped = this.bytes;
    this.chunks = [];
    this.bytes = 0;
    return dropped;
  }
}

export interface FrameTickerOptions {
  intervalMs: number;
  onTick: (tickIndex: number) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
}

export class FrameTicker {
  private timer: NodeJS.Timeout | undefined;
  private origin = 0;
  private ticks = 0;
  private running = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimer: (timer: NodeJS.Timeout) => void;

  constructor(private readonly options: FrameTickerOptions) {
    // 缺省用 Date.now：与 setTimeout 同一时间源（测试假时钟推进时两者一致），毫秒精度足够 100 ms 节拍
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** 已发出的拍数（= 会话音频时钟 / intervalMs）。 */
  get tickCount(): number {
    return this.ticks;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.origin = this.now();
    this.ticks = 0;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    const due = this.origin + (this.ticks + 1) * this.options.intervalMs;
    const delay = Math.max(0, due - this.now());
    this.timer = this.setTimer(() => this.fire(), delay);
    this.timer.unref?.();
  }

  private fire(): void {
    this.timer = undefined;
    if (!this.running) return;
    this.ticks += 1;
    this.options.onTick(this.ticks - 1);
    if (!this.running) return;
    // 迟到超过一个周期：把起点重定到「此刻 - 已发拍数」，下一拍在一个周期之后，只补发了这一拍、不连喷
    const behind = this.now() - (this.origin + (this.ticks + 1) * this.options.intervalMs);
    if (behind > this.options.intervalMs) this.origin = this.now() - this.ticks * this.options.intervalMs;
    this.schedule();
  }
}
