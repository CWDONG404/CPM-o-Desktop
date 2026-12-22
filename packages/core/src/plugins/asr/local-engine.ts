/**
 * 本机转写引擎（主线程侧）：worker_threads 跑 local-worker.js，主线程只投递文件路径、收结果。
 *
 * - 懒加载：首条转写或 pin（会话开始）才拉起 worker；没有活跃会话且空闲 N 分钟后退役，归还内存；
 * - 单飞 FIFO（local-job-queue.ts）：同一时刻只投 1 条，结果按投递顺序兑现（回填按说话顺序）；
 * - 崩溃：在途那条重排一次，重启超过上限标记失败（改设置 / 重新下载模型后恢复）；
 * - 模型 / 线程变更：先等旧 worker 退役完再起新的——两份模型（SenseVoice 常驻约 840MB）不同时占内存；
 * - 每个模型文件本进程里首次加载前在 worker 里校验 SHA256（损坏的 .onnx 会让 ORT 直接 abort 整个进程）；
 * - 停止任何时刻都安全：STOP/BUSY 握手 + 进程退出守卫（local-worker-host.ts）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AsrEngineStatus, AsrLocalModelId } from '@cpmo/protocol';
import { AsrJobQueue, type LocalAsrResult } from './local-job-queue';
import type { AsrWorkerEvent } from './local-protocol';
import { ASR_WORKER_STOP_TIMEOUT_MS, retireAsrWorker, spawnAsrWorker, type AsrWorkerHandle } from './local-worker-host';

export { ASR_WORKER_STOP_TIMEOUT_MS } from './local-worker-host';
export type { LocalAsrResult } from './local-job-queue';

export interface LocalAsrTarget {
  modelId: AsrLocalModelId;
  /** 变更判定键（模型 + 目录 + 线程数）：变了就换 worker。 */
  key: string;
  recognizerConfig: Record<string, unknown>;
  /** 加载前要校验的文件（模型、tokens、VAD）：本进程里每个文件（按路径 + 体积 + 修改时间认）只验一次。 */
  files: ReadonlyArray<{ path: string; sha256: string }>;
  /** silero VAD 模型（没有就不门控）。 */
  vadModel?: string;
}

export interface LocalAsrEngineOptions {
  /** worker 脚本（默认同目录 local-worker.js；测试注入假 worker）。 */
  workerScript?: string;
  stopTimeoutMs?: number;
  /** 单次 decode 的最长音频（秒）。 */
  maxChunkSeconds?: number;
  maxQueue?: number;
  loadTimeoutMs?: number;
  jobTimeoutBaseMs?: number;
  jobTimeoutPerAudioSecondMs?: number;
  queueWaitMs?: number;
  maxRestarts?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

/** AsrCenter 依赖的引擎面（测试可换替身）。 */
export type LocalAsrEngineLike = Pick<LocalAsrEngine, 'configure' | 'setIdleRelease' | 'transcribe' | 'pin' | 'unpin' | 'status' | 'resetFailure' | 'unload' | 'stop'>;

const DEFAULTS = {
  stopTimeoutMs: ASR_WORKER_STOP_TIMEOUT_MS,
  maxChunkSeconds: 20,
  maxQueue: 64,
  loadTimeoutMs: 60_000,
  jobTimeoutBaseMs: 20_000,
  jobTimeoutPerAudioSecondMs: 500,
  queueWaitMs: 180_000,
  maxRestarts: 3,
};

type Handle = AsrWorkerHandle<LocalAsrTarget>;

export class LocalAsrEngine {
  private target: LocalAsrTarget | undefined;
  private unusable = '本机转写未就绪';
  private failed: string | undefined;
  private current: Handle | undefined;
  private readonly retiring = new Set<Handle>();
  private readonly queue: AsrJobQueue;
  private readonly pins = new Set<string>();
  private restarts = 0;
  private idleReleaseMs = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private waitingForRetired = false;
  private stopped = false;
  private stats: { loadMs?: number; lastAudioMs?: number; lastDecodeMs?: number } = {};
  /** 本进程里已校验过 SHA256 的文件（路径 + 体积 + 修改时间）。 */
  private readonly verified = new Set<string>();
  private readonly options: typeof DEFAULTS & Pick<LocalAsrEngineOptions, 'log'>;
  private readonly workerScript: string;

  constructor(options: LocalAsrEngineOptions = {}) {
    this.workerScript = options.workerScript ?? path.join(__dirname, 'local-worker.js');
    const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = { ...DEFAULTS, ...defined };
    this.queue = new AsrJobQueue(this.options);
  }

  /** 目标模型（undefined = 本机转写当前不可用，reason 是原因：排队的一并拒绝）。同 key 重复调用只更新原因。 */
  configure(target: LocalAsrTarget | undefined, reason = '本机转写未就绪'): void {
    this.unusable = reason;
    if (target !== undefined && target.key === this.target?.key) return;
    this.target = target;
    this.failed = undefined;
    this.restarts = 0;
    this.queue.requeueInflight();
    if (this.current !== undefined) this.retire(this.current);
    if (target === undefined) this.queue.rejectAll(reason);
    else if (this.wanted()) this.ensureWorker();
  }

  /** 空闲多久释放模型（ms；0 = 不自动释放）。 */
  setIdleRelease(ms: number): void {
    this.idleReleaseMs = Math.max(0, ms);
    this.scheduleIdle();
  }

  transcribe(wavPath: string): Promise<LocalAsrResult> {
    if (this.stopped) return Promise.reject(new Error('本机转写已停止'));
    if (this.target === undefined) return Promise.reject(new Error(this.unusable));
    if (this.failed !== undefined) return Promise.reject(new Error(this.failed));
    const result = this.queue.enqueue(wavPath);
    this.cancelIdle();
    this.ensureWorker();
    this.dispatch();
    this.syncRef();
    return result;
  }

  /** 会话开始：预热（第一句话不吃冷启动），会话期间常驻。 */
  pin(sessionId: string): void {
    this.pins.add(sessionId);
    this.cancelIdle();
    this.ensureWorker();
  }

  unpin(sessionId: string): void {
    if (!this.pins.delete(sessionId)) return;
    this.scheduleIdle();
  }

  status(): Omit<AsrEngineStatus, 'idleReleaseMinutes'> {
    const handle = this.current;
    const modelId = handle?.target.modelId ?? this.target?.modelId;
    return {
      state: this.failed !== undefined ? 'failed' : handle === undefined ? 'idle' : handle.ready ? 'ready' : 'loading',
      ...(modelId !== undefined ? { modelId } : {}),
      ...(this.failed !== undefined ? { detail: this.failed } : this.target === undefined ? { detail: this.unusable } : {}),
      queueLength: this.queue.length,
      ...this.stats,
    };
  }

  /** 清掉失败标记（模型重新下载完 / 用户改了设置后再试一次）。 */
  resetFailure(): void {
    if (this.failed === undefined) return;
    this.failed = undefined;
    this.restarts = 0;
    if (this.wanted()) this.ensureWorker();
  }

  /** 卸下模型（保留目标；下次转写 / pin 再加载）。兑现于 worker 真正退出。 */
  unload(): Promise<void> {
    this.queue.requeueInflight();
    if (this.current !== undefined) this.retire(this.current);
    return this.allRetired();
  }

  /** 停止：拒绝全部排队、退役 worker、不再拉起。兑现于 worker 真正退出（或宽限放弃）。 */
  stop(): Promise<void> {
    this.stopped = true;
    this.cancelIdle();
    this.queue.rejectAll('本机转写已停止');
    if (this.current !== undefined) this.retire(this.current);
    return this.allRetired();
  }

  // ─── 内部 ───────────────────────────────────────────────

  /** 现在需要一个 worker：有排队的，或有活跃会话。 */
  private wanted(): boolean {
    return this.queue.hasWaiting || this.pins.size > 0;
  }

  private allRetired(): Promise<void> {
    return Promise.all([...this.retiring].map((handle) => handle.settled)).then(() => undefined);
  }

  private ensureWorker(): void {
    if (this.stopped || this.target === undefined || this.failed !== undefined || this.current !== undefined) return;
    if (this.retiring.size > 0) {
      // 旧 worker 还没退完：等它走了再起，免得两份模型同时在内存
      if (this.waitingForRetired) return;
      this.waitingForRetired = true;
      void this.allRetired().then(() => {
        this.waitingForRetired = false;
        if (this.wanted()) this.ensureWorker();
      });
      return;
    }
    const target = this.target;
    const pending = target.files.map((file) => ({ ...file, identity: fileIdentity(file.path) })).filter((file) => file.identity === undefined || !this.verified.has(file.identity));
    let handle: Handle;
    try {
      const data = {
        recognizerConfig: target.recognizerConfig,
        verify: pending.map(({ path: file, sha256 }) => ({ path: file, sha256 })),
        ...(target.vadModel !== undefined ? { vadModel: target.vadModel } : {}),
        maxChunkSeconds: this.options.maxChunkSeconds,
      };
      handle = spawnAsrWorker(this.workerScript, target, data, {
        onEvent: (event) => {
          // worker 只在校验全部通过之后才会报 ready
          if (event.type === 'ready') for (const file of pending) if (file.identity !== undefined) this.verified.add(file.identity);
          this.onEvent(handle, event);
        },
        onError: (error) => {
          if (this.current === handle) this.onCrash(handle, `本机识别线程异常：${String(error)}`);
        },
        onExit: (code, stopRequested) => {
          this.retiring.delete(handle);
          // 退役 / 进程退出守卫置了 STOP 的退出是预期内的：不重启
          if (this.current === handle && !stopRequested) this.onCrash(handle, `本机识别线程意外退出（code=${code}）`);
        },
      });
    } catch (error) {
      this.fail(`无法启动本机识别线程：${String(error)}`);
      return;
    }
    handle.loadTimer = setTimeout(() => {
      if (this.current !== handle || handle.ready) return;
      this.retire(handle);
      this.fail(`本机识别模型加载超时（${Math.round(this.options.loadTimeoutMs / 1000)}s）`);
    }, this.options.loadTimeoutMs);
    handle.loadTimer.unref();
    this.current = handle;
    this.syncRef();
  }

  private onEvent(handle: Handle, event: AsrWorkerEvent): void {
    if (this.current !== handle) return; // 退役 worker 的迟到消息一律作废
    if (event.type === 'ready') {
      handle.ready = true;
      if (handle.loadTimer !== undefined) clearTimeout(handle.loadTimer);
      this.stats.loadMs = event.loadMs;
      this.options.log?.('asr.local.ready', `本机识别模型已加载（${handle.target.modelId}，${event.loadMs}ms）`);
    } else if (event.type === 'fatal') {
      this.retire(handle);
      this.fail(event.error);
      return;
    } else if (event.type === 'result') {
      this.stats.lastAudioMs = event.audioMs;
      this.stats.lastDecodeMs = event.decodeMs;
      const { type: _type, id, ...result } = event;
      this.queue.complete(id, result);
    } else {
      this.queue.complete(event.id, new Error(event.error));
    }
    this.dispatch();
    this.scheduleIdle();
    this.syncRef();
  }

  /**
   * 有活要干（排队 / 在途）时 ref 住在役 worker，进程等转写做完再走；闲着时 unref，不拦进程退出
   * （突然退出由进程退出守卫兜底）。退役中的 worker 由 retire 自己 ref 着，这里不碰。
   */
  private syncRef(): void {
    const handle = this.current;
    if (handle === undefined) return;
    if (this.queue.hasWaiting || this.queue.busy) handle.worker.ref();
    else handle.worker.unref();
  }

  private dispatch(): void {
    const handle = this.current;
    if (handle === undefined || !handle.ready) return;
    const job = this.queue.takeNext();
    if (job !== undefined) handle.worker.postMessage({ type: 'job', id: job.id, wavPath: job.wavPath });
  }

  private onCrash(handle: Handle, reason: string): void {
    this.retire(handle);
    this.queue.crashInflight(reason);
    this.restarts += 1;
    this.options.log?.('asr.local.crash', reason, { restarts: this.restarts });
    if (this.restarts > this.options.maxRestarts) {
      this.fail(`${reason}；重启超过 ${this.options.maxRestarts} 次，本机转写已停用（修改设置或重新下载模型后恢复）`);
      return;
    }
    if (this.wanted()) this.ensureWorker();
  }

  private fail(reason: string): void {
    this.failed = reason;
    this.queue.rejectAll(reason);
    this.options.log?.('asr.local.failed', reason);
  }

  private retire(handle: Handle): void {
    if (this.current === handle) this.current = undefined;
    if (handle.retiring) return;
    this.retiring.add(handle);
    // 退出或宽限期满放弃等待都算退完（放弃等待的那个不再挡新 worker）
    void handle.settled.then(() => this.retiring.delete(handle));
    retireAsrWorker(handle, this.options.stopTimeoutMs, (message) => this.options.log?.('asr.local.stop', message));
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    if (this.current === undefined || this.idleReleaseMs <= 0 || this.pins.size > 0 || this.queue.hasWaiting || this.queue.busy) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      const handle = this.current;
      if (handle === undefined || this.pins.size > 0 || this.queue.hasWaiting || this.queue.busy) return;
      this.options.log?.('asr.local.idle', `本机识别空闲 ${Math.round(this.idleReleaseMs / 60_000)} 分钟，释放模型`);
      this.retire(handle);
    }, this.idleReleaseMs);
    this.idleTimer.unref();
  }

  private cancelIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}

/** 文件身份：路径 + 体积 + 修改时间（重新下载 / 被替换就要重新校验）。 */
function fileIdentity(file: string): string | undefined {
  try {
    const stats = fs.statSync(file);
    return `${file}|${stats.size}|${stats.mtimeMs}`;
  } catch {
    return undefined;
  }
}
