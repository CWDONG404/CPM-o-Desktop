/**
 * 本机转写的单飞 FIFO 队列（local-engine.ts 用）：同一时刻只有一条在途，结果按投递顺序兑现。
 *
 * - 排队等待有上限（超时判失败）；队列封顶，超了丢最旧（说话再多也不无限积压）；
 * - 在途那条有单条超时：只把这一条判失败，在途位仍占着，等 worker 把它做完（绝不 terminate）；
 * - 换 worker 时在途那条放回队首（不算一次尝试）；worker 崩溃时重排一次，同一条第二次弄崩就判毒丸丢弃。
 */
import fs from 'node:fs';

export interface LocalAsrResult {
  text: string;
  audioMs: number;
  decodeMs: number;
  /** VAD 判定整段没有人声（没送 decode）。 */
  noSpeech?: boolean;
  lang?: string;
  emotion?: string;
  event?: string;
}

export interface AsrJob {
  readonly id: number;
  readonly wavPath: string;
  attempts: number;
  /** 已兑现（超时 / 丢弃）：worker 迟到的结果作废。 */
  settled: boolean;
}

interface Job extends AsrJob {
  readonly audioSeconds: number;
  readonly resolve: (result: LocalAsrResult) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface AsrJobQueueOptions {
  maxQueue: number;
  queueWaitMs: number;
  /** 单条超时 = base + 音频秒数 × perAudioSecond。 */
  jobTimeoutBaseMs: number;
  jobTimeoutPerAudioSecondMs: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

/** 录音插件写的是 16kHz mono PCM16 + 44 字节头：按文件体积估时长（只用来算超时）。 */
const WAV_BYTES_PER_SECOND = 32_000;
const WAV_HEADER_BYTES = 44;

function estimateAudioSeconds(wavPath: string): number {
  try {
    return Math.max(0, (fs.statSync(wavPath).size - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND);
  } catch {
    return 0;
  }
}

export class AsrJobQueue {
  private readonly waiting: Job[] = [];
  private inflight: Job | undefined;
  private nextId = 1;

  constructor(private readonly options: AsrJobQueueOptions) {}

  /** 排队中 + 在途（未兑现）的条数。 */
  get length(): number {
    return this.waiting.length + (this.inflight !== undefined && !this.inflight.settled ? 1 : 0);
  }

  get hasWaiting(): boolean {
    return this.waiting.length > 0;
  }

  /** 在途位被占着（含已超时、worker 还没做完的那条）。 */
  get busy(): boolean {
    return this.inflight !== undefined;
  }

  enqueue(wavPath: string): Promise<LocalAsrResult> {
    return new Promise<LocalAsrResult>((resolve, reject) => {
      const job: Job = { id: this.nextId++, wavPath, resolve, reject, attempts: 0, audioSeconds: estimateAudioSeconds(wavPath), settled: false };
      job.timer = setTimeout(() => this.settle(job, new Error(`本机转写排队超时（${Math.round(this.options.queueWaitMs / 1000)}s）`)), this.options.queueWaitMs);
      job.timer.unref();
      this.waiting.push(job);
      while (this.waiting.length > this.options.maxQueue) {
        const dropped = this.waiting[0];
        if (dropped !== undefined) this.settle(dropped, new Error('本机转写排队过多，丢弃了最早的一段'));
        this.options.log?.('asr.local.dropped', '本机转写排队过多，丢弃最早的一段', { maxQueue: this.options.maxQueue });
      }
    });
  }

  /** 取队首作为在途（设单条超时）；在途位被占或队列空返回 undefined。 */
  takeNext(): AsrJob | undefined {
    if (this.inflight !== undefined) return undefined;
    const job = this.waiting.shift();
    if (job === undefined) return undefined;
    if (job.timer !== undefined) clearTimeout(job.timer);
    this.inflight = job;
    job.attempts += 1;
    const timeoutMs = this.options.jobTimeoutBaseMs + job.audioSeconds * this.options.jobTimeoutPerAudioSecondMs;
    job.timer = setTimeout(() => this.settle(job, new Error(`本机转写超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    job.timer.unref();
    return job;
  }

  /** worker 回报。不是在途那条（迟到 / 串台）返回 false。 */
  complete(id: number, outcome: LocalAsrResult | Error): boolean {
    const job = this.inflight;
    if (job === undefined || job.id !== id) return false;
    this.inflight = undefined;
    this.settle(job, outcome);
    return true;
  }

  /** 换 worker / 卸下：在途那条放回队首（不算一次尝试），由下一个 worker 接着做。 */
  requeueInflight(): void {
    const job = this.inflight;
    this.inflight = undefined;
    if (job === undefined || job.settled) return;
    if (job.timer !== undefined) clearTimeout(job.timer);
    job.attempts = Math.max(0, job.attempts - 1);
    this.waiting.unshift(job);
  }

  /** worker 崩溃：在途那条重排一次，第二次弄崩就判毒丸丢弃。 */
  crashInflight(reason: string): void {
    const job = this.inflight;
    this.inflight = undefined;
    if (job === undefined || job.settled) return;
    if (job.attempts >= 2) {
      this.settle(job, new Error(`这段音频两次导致本机识别线程崩溃，已跳过（${reason}）`));
      return;
    }
    if (job.timer !== undefined) clearTimeout(job.timer);
    this.waiting.unshift(job);
  }

  rejectAll(reason: string): void {
    const pending = [...this.waiting];
    if (this.inflight !== undefined) pending.push(this.inflight);
    this.inflight = undefined;
    for (const job of pending) this.settle(job, new Error(reason));
  }

  private settle(job: Job, outcome: LocalAsrResult | Error): void {
    if (job.timer !== undefined) clearTimeout(job.timer);
    const index = this.waiting.indexOf(job);
    if (index >= 0) this.waiting.splice(index, 1);
    if (job.settled) return;
    job.settled = true;
    if (outcome instanceof Error) job.reject(outcome);
    else job.resolve(outcome);
  }
}
