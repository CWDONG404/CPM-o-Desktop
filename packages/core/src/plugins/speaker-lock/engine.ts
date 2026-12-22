/**
 * 声纹嵌入引擎（主线程侧）：worker_threads 隔离，同 asr/local-engine.ts 模式。
 *
 * - 懒加载：首次 embed 才拉起 worker；unload() 卸下 worker 归还内存（模式关掉 / 插件停用时）；
 * - 停止握手与 KWS/ASR worker 相同（退役 = 置 STOP + 投递 stop，worker 在安全点自退；进程退出守卫同步等它走出 native 段）；
 * - embed 失败（worker 崩溃 / fatal / 超时）一律返回 null，由调用方按放行处理。
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  SPEAKER_CONTROL_BUSY,
  SPEAKER_CONTROL_SLOTS,
  SPEAKER_CONTROL_STOP,
  SPEAKER_WORKER_STOP_TIMEOUT_MS,
  type SpeakerWorkerData,
  type SpeakerWorkerEvent,
} from './worker-protocol';

interface PendingJob {
  id: number;
  resolve: (embedding: Float32Array | null) => void;
}

interface WorkerHandle {
  readonly worker: Worker;
  readonly control: Int32Array;
  readonly settled: Promise<void>;
  ready: boolean;
  retiring: boolean;
  graceTimer?: NodeJS.Timeout;
  readyCallbacks: Array<() => void>;
}

export interface SpeakerEngineStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  detail?: string;
  loadMs?: number;
  dim?: number;
  lastComputeMs?: number;
}

// ─── 进程退出守卫 ────────────────────────────────────────────

const liveControls = new Set<Int32Array>();

function holdExitUntilSpeakerSafe(): void {
  for (const control of liveControls) Atomics.store(control, SPEAKER_CONTROL_STOP, 1);
  const deadline = Date.now() + SPEAKER_WORKER_STOP_TIMEOUT_MS;
  for (const control of liveControls) {
    for (;;) {
      const remaining = deadline - Date.now();
      if (Atomics.load(control, SPEAKER_CONTROL_BUSY) === 0 || remaining <= 0) break;
      Atomics.wait(control, SPEAKER_CONTROL_BUSY, 1, remaining);
    }
  }
}

function trackControl(control: Int32Array): void {
  if (liveControls.size === 0) process.on('exit', holdExitUntilSpeakerSafe);
  liveControls.add(control);
}

function untrackControl(control: Int32Array): void {
  if (!liveControls.delete(control)) return;
  if (liveControls.size === 0) process.off('exit', holdExitUntilSpeakerSafe);
}

// ─── 引擎 ────────────────────────────────────────────────────

export interface SpeakerEngineOptions {
  workerScript?: string;
  /** 等 worker ready 的上限（ms，默认 10s）。 */
  loadTimeoutMs?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

export class SpeakerEmbeddingEngine {
  private current: WorkerHandle | undefined;
  private readonly pending = new Map<number, PendingJob>();
  private nextId = 1;
  private stopped = false;
  private failed: string | undefined;
  private readonly workerScript: string;
  private readonly loadTimeoutMs: number;
  private readonly log: SpeakerEngineOptions['log'];
  private modelPath: string | undefined;
  private numThreads = 1;
  private modelSha256 = '';
  private stats: { loadMs?: number; dim?: number; lastComputeMs?: number } = {};

  constructor(options: SpeakerEngineOptions = {}) {
    this.workerScript = options.workerScript ?? path.join(__dirname, 'worker.js');
    this.loadTimeoutMs = options.loadTimeoutMs ?? 10_000;
    this.log = options.log;
  }

  /** 更新模型路径 / 线程数 / 校验哈希：任一变化就退役旧 worker（下次 embed 再拉起）。 */
  configure(modelPath: string, numThreads: number, modelSha256 = ''): void {
    if (this.modelPath === modelPath && this.numThreads === numThreads && this.modelSha256 === modelSha256) return;
    this.modelPath = modelPath;
    this.numThreads = numThreads;
    this.modelSha256 = modelSha256;
    this.failed = undefined;
    this.retireCurrent();
  }

  /** 模型文件换过（重新下载完成）：清掉失败标记、退役旧 worker，下次 embed 按新文件重新加载（configure 同参数时不会重载）。 */
  reload(): void {
    this.failed = undefined;
    this.retireCurrent();
    this.rejectPending();
  }

  /** 卸下 worker（保留模型目标；下次 embed 再拉起）。关闭声纹锁 / 停用插件时归还内存。 */
  unload(): void {
    this.retireCurrent();
    this.rejectPending();
  }

  status(): SpeakerEngineStatus {
    const handle = this.current;
    return {
      state: this.failed !== undefined ? 'failed' : handle === undefined ? 'idle' : handle.ready ? 'ready' : 'loading',
      ...(this.failed !== undefined ? { detail: this.failed } : {}),
      ...this.stats,
    };
  }

  /**
   * 提取声纹嵌入（PCM16 s16le 16kHz mono）。
   * 失败 / 模型未配置 / 加载失败 / 已停止 → null（调用方按放行处理）。
   */
  async embed(pcm16: Buffer): Promise<Float32Array | null> {
    if (this.stopped || this.modelPath === undefined || this.failed !== undefined) return null;
    const handle = await this.ensureWorker();
    if (handle === undefined || !handle.ready) return null;
    const id = this.nextId++;
    return new Promise<Float32Array | null>((resolve) => {
      this.pending.set(id, { id, resolve });
      handle.worker.postMessage({
        type: 'embed',
        id,
        pcm16b64: pcm16.toString('base64'),
      });
    });
  }

  /** 停止：不再拉起；在途全部按 null 兑现。 */
  stop(): void {
    this.stopped = true;
    this.rejectPending();
    this.retireCurrent();
  }

  private rejectPending(): void {
    for (const job of this.pending.values()) job.resolve(null);
    this.pending.clear();
  }

  private async ensureWorker(): Promise<WorkerHandle | undefined> {
    if (this.current !== undefined) {
      const handle = this.current;
      if (handle.ready) return handle;
      // 等 ready（最多 loadTimeoutMs；worker 先退出也会唤醒）
      return new Promise<WorkerHandle | undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), this.loadTimeoutMs);
        timer.unref();
        handle.readyCallbacks.push(() => {
          clearTimeout(timer);
          resolve(handle.ready ? handle : undefined);
        });
      });
    }
    if (this.modelPath === undefined || this.stopped) return undefined;
    const workerData: SpeakerWorkerData = {
      modelPath: this.modelPath,
      numThreads: this.numThreads,
      modelSha256: this.modelSha256,
      control: new Int32Array(new SharedArrayBuffer(SPEAKER_CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT)),
    };
    // 脚本加载 + 校验 + 模型构造整段都是 native 段：worker 自己报 ready 时才清 BUSY
    Atomics.store(workerData.control, SPEAKER_CONTROL_BUSY, 1);
    let worker: Worker;
    try {
      worker = new Worker(this.workerScript, { workerData });
    } catch (error) {
      this.failed = `无法启动声纹线程：${String(error)}`;
      this.log?.('speakerLock.engine.failed', this.failed);
      return undefined;
    }
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const handle: WorkerHandle = { worker, control: workerData.control, settled, ready: false, retiring: false, readyCallbacks: [] };
    const wake = (): void => {
      const callbacks = handle.readyCallbacks;
      handle.readyCallbacks = [];
      for (const callback of callbacks) callback();
    };
    trackControl(handle.control);
    worker.on('message', (event: SpeakerWorkerEvent) => {
      if (this.current !== handle) return; // 退役 worker 的迟到消息作废
      if (event.type === 'ready') {
        handle.ready = true;
        this.stats.loadMs = event.loadMs;
        this.stats.dim = event.dim;
        this.log?.('speakerLock.engine.ready', `声纹模型已加载（${event.loadMs}ms，${event.dim} 维）`);
        wake();
      } else if (event.type === 'result') {
        this.stats.lastComputeMs = event.computeMs;
        const job = this.pending.get(event.id);
        if (job !== undefined) {
          this.pending.delete(event.id);
          job.resolve(new Float32Array(event.embedding));
        }
      } else if (event.type === 'embed-error') {
        const job = this.pending.get(event.id);
        if (job !== undefined) {
          this.pending.delete(event.id);
          job.resolve(null);
        }
      } else if (event.type === 'fatal') {
        // 校验不符 / 加载失败：重启也无用，标记失败直到 configure 换目标
        this.failed = event.error;
        this.log?.('speakerLock.engine.failed', event.error);
        this.retireCurrent();
        this.rejectPending();
      }
    });
    worker.on('error', (error) => {
      if (this.current !== handle) return;
      this.log?.('speakerLock.engine.crash', `声纹线程异常：${String(error)}`);
      this.retireCurrent();
      this.rejectPending();
    });
    worker.on('exit', () => {
      untrackControl(handle.control);
      if (handle.graceTimer !== undefined) clearTimeout(handle.graceTimer);
      if (this.current === handle) {
        this.current = undefined;
        this.rejectPending();
      }
      wake();
      settle();
    });
    // 在役 worker 不拦进程退出；必须在挂完 'message' 监听之后再 unref（Node 挂第一个监听时会把端口重新 ref 上）
    worker.unref();
    this.current = handle;
    return this.ensureWorker();
  }

  private retireCurrent(): void {
    const handle = this.current;
    this.current = undefined;
    if (handle === undefined || handle.retiring) return;
    handle.retiring = true;
    Atomics.store(handle.control, SPEAKER_CONTROL_STOP, 1);
    // 退役期间扛住进程：自然退出也得等它，否则 Node 退出时照样会在 native 调用中终止它
    handle.worker.ref();
    handle.worker.postMessage({ type: 'stop' });
    handle.graceTimer = setTimeout(() => {
      if (Atomics.load(handle.control, SPEAKER_CONTROL_BUSY) === 0) {
        // STOP 已置位、BUSY=0：此刻不在也不会再进 native 段，terminate 安全
        void handle.worker.terminate().catch(() => undefined);
        return;
      }
      // 仍在 native 调用里：强杀必 SIGABRT。放手，等它返回后自行退出
      handle.worker.unref();
      this.log?.('speakerLock.engine.stop', `声纹线程退役 ${SPEAKER_WORKER_STOP_TIMEOUT_MS}ms 仍在 native 调用中，不强杀，等其自行退出`);
    }, SPEAKER_WORKER_STOP_TIMEOUT_MS);
    handle.graceTimer.unref();
  }
}
