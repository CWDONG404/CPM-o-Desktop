/**
 * 本机 Embedding 引擎（主线程侧）：worker_threads 隔离，完全参照 asr/local-engine.ts 模式。
 *
 * - 懒加载：有 embed 请求才拉起 worker；
 * - 空闲退役：没有 pin 且队列空，等待 idleReleaseMs 后退役，释放内存；
 * - 崩溃重启：单批 embed-error 不重启；fatal 重启最多 maxRestarts 次；
 * - 停止握手：STOP/BUSY + 进程退出守卫（同 asr/local-worker-host.ts 原语）。
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { EmbeddingLocalModelId } from '@cpmo/protocol';
import {
  EMBED_CONTROL_BUSY,
  EMBED_CONTROL_SLOTS,
  EMBED_CONTROL_STOP,
  EMBED_WORKER_STOP_TIMEOUT_MS,
  type EmbeddingModelDtype,
  type EmbedWorkerData,
  type EmbedWorkerEvent,
  type EmbedWorkerRequest,
} from './local-protocol';

export interface EmbeddingTarget {
  modelId: EmbeddingLocalModelId;
  /** 变更判定键（模型 id + 目录）：相同则 configure 不重启 worker。 */
  key: string;
  /** 模型根目录（见 local-protocol.ts EmbedWorkerData.modelDir）。 */
  modelDir: string;
  dtype: EmbeddingModelDtype;
  dim: number;
  textPrefix: string;
}

export interface LocalEmbeddingEngineOptions {
  workerScript?: string;
  loadTimeoutMs?: number;
  embedTimeoutMs?: number;
  maxRestarts?: number;
  idleReleaseMs?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

export type LocalEmbeddingEngineStatus =
  | { state: 'idle'; modelId?: EmbeddingLocalModelId }
  | { state: 'loading'; modelId: EmbeddingLocalModelId }
  | { state: 'ready'; modelId: EmbeddingLocalModelId; loadMs?: number; lastEmbedMs?: number }
  | { state: 'failed'; modelId?: EmbeddingLocalModelId; detail: string };

const DEFAULTS = {
  loadTimeoutMs: 60_000,
  embedTimeoutMs: 30_000,
  maxRestarts: 3,
  idleReleaseMs: 5 * 60_000,
};

interface PendingJob {
  id: number;
  texts: string[];
  resolve: (embeddings: Float32Array[]) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** 派发给 worker 的时刻（undefined = 还在排队）；lastEmbedMs = 回包时刻 − 派发时刻。 */
  dispatchedAt?: number;
}

interface WorkerHandle {
  worker: Worker;
  control: Int32Array;
  settled: Promise<void>;
  ready: boolean;
  retiring: boolean;
  loadTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
}

const liveControls = new Set<Int32Array>();

function holdExitUntilEmbedSafe(): void {
  for (const control of liveControls) Atomics.store(control, EMBED_CONTROL_STOP, 1);
  const deadline = Date.now() + EMBED_WORKER_STOP_TIMEOUT_MS;
  for (const control of liveControls) {
    for (;;) {
      const remaining = deadline - Date.now();
      if (Atomics.load(control, EMBED_CONTROL_BUSY) === 0 || remaining <= 0) break;
      Atomics.wait(control, EMBED_CONTROL_BUSY, 1, remaining);
    }
  }
}

function trackControl(control: Int32Array): void {
  if (liveControls.size === 0) process.on('exit', holdExitUntilEmbedSafe);
  liveControls.add(control);
}

function untrackControl(control: Int32Array): void {
  if (!liveControls.delete(control)) return;
  if (liveControls.size === 0) process.off('exit', holdExitUntilEmbedSafe);
}

export class LocalEmbeddingEngine {
  private target: EmbeddingTarget | undefined;
  private unusable = '本机 Embedding 未就绪';
  private failed: string | undefined;
  private current: WorkerHandle | undefined;
  private readonly pending = new Map<number, PendingJob>();
  private restarts = 0;
  private stopped = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private nextId = 1;
  private stats: { loadMs?: number; lastEmbedMs?: number } = {};
  private readonly opts: typeof DEFAULTS & Pick<LocalEmbeddingEngineOptions, 'log'>;
  private readonly workerScript: string;

  constructor(options: LocalEmbeddingEngineOptions = {}) {
    this.workerScript = options.workerScript ?? path.join(__dirname, 'local-worker.js');
    this.opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) } as typeof this.opts;
  }

  configure(target: EmbeddingTarget | undefined, reason = '本机 Embedding 未就绪'): void {
    this.unusable = reason;
    if (target !== undefined && target.key === this.target?.key) return;
    this.target = target;
    this.failed = undefined;
    this.restarts = 0;
    this.rejectAll(new Error(reason));
    if (this.current !== undefined) this.retire(this.current);
    if (target === undefined) return;
  }

  status(): LocalEmbeddingEngineStatus {
    const handle = this.current;
    const modelId = this.target?.modelId;
    if (this.failed !== undefined) return { state: 'failed', modelId, detail: this.failed };
    if (handle === undefined) return { state: 'idle', modelId };
    if (!handle.ready) return { state: 'loading', modelId: this.target!.modelId };
    return { state: 'ready', modelId: this.target!.modelId, ...this.stats };
  }

  /** 批量向量化（自动拉起 worker）。 */
  embed(texts: string[]): Promise<Float32Array[]> {
    if (this.stopped) return Promise.reject(new Error('本机 Embedding 已停止'));
    if (this.target === undefined) return Promise.reject(new Error(this.unusable));
    if (this.failed !== undefined) return Promise.reject(new Error(this.failed));
    const id = this.nextId++;
    this.cancelIdle();
    this.ensureWorker();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const job = this.pending.get(id);
        if (job !== undefined) {
          this.pending.delete(id);
          reject(new Error(`Embedding 超时（${this.opts.embedTimeoutMs}ms）`));
        }
      }, this.opts.embedTimeoutMs);
      this.pending.set(id, { id, texts, resolve, reject, timer });
      this.dispatch();
    });
  }

  unload(): Promise<void> {
    this.rejectAll(new Error('Embedding 引擎正在卸载'));
    if (this.current !== undefined) this.retire(this.current);
    return this.allSettled();
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.cancelIdle();
    this.rejectAll(new Error('本机 Embedding 已停止'));
    if (this.current !== undefined) this.retire(this.current);
    return this.allSettled();
  }

  resetFailure(): void {
    if (this.failed === undefined) return;
    this.failed = undefined;
    this.restarts = 0;
  }

  // ─── 内部 ─────────────────────────────────────────────────

  private ensureWorker(): void {
    if (this.stopped || this.target === undefined || this.failed !== undefined || this.current !== undefined) return;

    const target = this.target;
    const control = new Int32Array(new SharedArrayBuffer(EMBED_CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT));
    Atomics.store(control, EMBED_CONTROL_BUSY, 1);
    const workerData: EmbedWorkerData = {
      modelDir: target.modelDir,
      dtype: target.dtype,
      dim: target.dim,
      textPrefix: target.textPrefix,
      control,
    };
    const worker = new Worker(this.workerScript, { workerData });
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const handle: WorkerHandle = { worker, control, settled, ready: false, retiring: false };
    this.current = handle;
    trackControl(control);

    handle.loadTimer = setTimeout(() => {
      if (!handle.ready) {
        this.opts.log?.('warn', `本机 Embedding 模型加载超时（${this.opts.loadTimeoutMs}ms），退役`);
        this.handleFatal('加载超时', handle);
      }
    }, this.opts.loadTimeoutMs);

    worker.on('message', (event: EmbedWorkerEvent) => this.onEvent(event, handle));
    worker.on('error', (error) => {
      this.opts.log?.('error', `Embedding worker 错误：${String(error.message)}`);
    });
    worker.on('exit', (code) => {
      untrackControl(control);
      if (handle.loadTimer !== undefined) clearTimeout(handle.loadTimer);
      if (handle.graceTimer !== undefined) clearTimeout(handle.graceTimer);
      settle();
      if (this.current === handle) this.current = undefined;
      if (!handle.retiring && code !== 0 && !this.stopped) {
        this.opts.log?.('warn', `Embedding worker 意外退出（code ${code}），${this.restarts < this.opts.maxRestarts ? '重启' : '标记失败'}`);
        if (this.restarts < this.opts.maxRestarts) {
          this.restarts++;
          if (this.pending.size > 0) this.ensureWorker();
        } else {
          this.failed = `Worker 意外退出 ${this.opts.maxRestarts} 次，停止重试`;
          this.rejectAll(new Error(this.failed));
        }
      }
    });
    worker.unref();
  }

  private onEvent(event: EmbedWorkerEvent, handle: WorkerHandle): void {
    if (event.type === 'ready') {
      handle.ready = true;
      if (handle.loadTimer !== undefined) { clearTimeout(handle.loadTimer); handle.loadTimer = undefined; }
      this.stats.loadMs = event.loadMs;
      this.opts.log?.('info', `Embedding 模型就绪（${event.loadMs}ms）`);
      this.dispatch();
    } else if (event.type === 'result') {
      const job = this.pending.get(event.id);
      if (job !== undefined) {
        clearTimeout(job.timer);
        this.pending.delete(event.id);
        if (job.dispatchedAt !== undefined) this.stats.lastEmbedMs = Date.now() - job.dispatchedAt;
        job.resolve(event.embeddings);
      }
      this.dispatch();
      this.scheduleIdle();
    } else if (event.type === 'embed-error') {
      const job = this.pending.get(event.id);
      if (job !== undefined) {
        clearTimeout(job.timer);
        this.pending.delete(event.id);
        job.reject(new Error(event.error));
      }
      this.dispatch();
      this.scheduleIdle();
    } else if (event.type === 'fatal') {
      this.handleFatal(event.error, handle);
    }
  }

  private handleFatal(detail: string, handle: WorkerHandle): void {
    this.failed = detail;
    this.opts.log?.('error', `Embedding fatal：${detail}`);
    this.rejectAll(new Error(detail));
    this.retire(handle);
  }

  /** 把还没派发的任务发给 worker（worker 内串行，这里一次全派，省掉每批一次往返等待）。 */
  private dispatch(): void {
    if (!this.current?.ready) return;
    for (const [id, job] of this.pending) {
      if (job.dispatchedAt !== undefined) continue;
      job.dispatchedAt = Date.now();
      const req: EmbedWorkerRequest = { type: 'embed', id, texts: job.texts };
      this.current.worker.postMessage(req);
    }
  }

  private retire(handle: WorkerHandle): void {
    if (handle.retiring) return;
    handle.retiring = true;
    if (handle.loadTimer !== undefined) { clearTimeout(handle.loadTimer); handle.loadTimer = undefined; }
    Atomics.store(handle.control, EMBED_CONTROL_STOP, 1);
    handle.worker.ref();
    handle.worker.postMessage({ type: 'stop' });
    handle.graceTimer = setTimeout(() => {
      if (Atomics.load(handle.control, EMBED_CONTROL_BUSY) === 0) {
        void handle.worker.terminate().catch(() => undefined);
      } else {
        handle.worker.unref();
      }
    }, EMBED_WORKER_STOP_TIMEOUT_MS);
    handle.graceTimer.unref?.();
    if (this.current === handle) this.current = undefined;
  }

  private rejectAll(error: Error): void {
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.pending.clear();
  }

  private scheduleIdle(): void {
    if (this.opts.idleReleaseMs <= 0 || this.pending.size > 0) return;
    this.cancelIdle();
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0 && this.current !== undefined) {
        this.opts.log?.('info', '本机 Embedding 空闲退役，释放内存');
        this.retire(this.current);
      }
    }, this.opts.idleReleaseMs);
    this.idleTimer.unref?.();
  }

  private cancelIdle(): void {
    if (this.idleTimer !== undefined) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
  }

  private allSettled(): Promise<void> {
    const handles = this.current !== undefined ? [this.current] : [];
    return Promise.all(handles.map((h) => h.settled)).then(() => undefined);
  }
}
