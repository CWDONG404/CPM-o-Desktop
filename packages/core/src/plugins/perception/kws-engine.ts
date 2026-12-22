/**
 * KWS 引擎宿主（主线程侧）：worker_threads 隔离运行 kws-worker.js。
 *
 * - KwsEngine 接口：真实引擎 = WorkerKwsEngine；测试注入假引擎（手动 emitHit）。
 * - worker 崩溃/fatal：自动重启（上限 KWS_WORKER_MAX_RESTARTS），超限标记失败
 *   并回调 onFatal——感知能力降级，绝不崩主进程。
 * - feed 用 transfer 语义传 ArrayBuffer（零拷贝，不占主线程）。
 * - 停止任何时刻都安全：不直接 terminate（worker 在 sherpa native 调用中被终止会让整个进程
 *   SIGABRT，见 kws-protocol.ts），而是「退役」——置 STOP + 投递 stop，worker 在安全点自行退出；
 *   退役中的 worker 不再影响引擎状态（消息作废、退出不触发重启）。进程退出时 Node 同样会终止
 *   存活 worker，由 exit 守卫同步等它们走出 native 段。
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { KWS_WORKER_MAX_RESTARTS } from '../../constants';
import { KWS_CONTROL_BUSY, KWS_CONTROL_SLOTS, KWS_CONTROL_STOP } from './kws-protocol';

export interface KwsModelPaths {
  vadModel: string;
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
}

export interface KwsEngineOptions {
  modelPaths: KwsModelPaths;
  /** keywords 文件内容（pinyin.ts 生成的全部行）。 */
  keywordsFileContent: string;
  keywordsScore: number;
  keywordsThreshold: number;
  onHit: (keyword: string) => void;
  /** 引擎彻底失败（初始化失败 / 重启超限）——调用方降级并 trace。 */
  onFatal: (error: string) => void;
}

export interface KwsEngine {
  start(options: KwsEngineOptions): void;
  /** 喂 16k mono float32 PCM；引擎未运行时静默丢弃。 */
  feed(samples: Float32Array): void;
  /** 停止；可不等待（真实引擎的 promise 在 worker 真正退出、或宽限期满放弃等待后兑现）。 */
  stop(): void | Promise<void>;
  readonly running: boolean;
}

/** 退役宽限（ms）：KWS 初始化实测约 1s，留足余量；进程退出守卫同样以此为上限。 */
export const KWS_WORKER_STOP_TIMEOUT_MS = 10_000;

export interface WorkerKwsEngineOptions {
  /** worker 脚本路径（默认同目录 kws-worker.js；测试注入假 worker，免真模型）。 */
  workerScript?: string;
  /** 退役宽限（ms，默认 KWS_WORKER_STOP_TIMEOUT_MS）：超时仍未退出时仅在确认不处于 native 段才 terminate。 */
  stopTimeoutMs?: number;
}

/** 单个 worker 的生命周期句柄（每次 spawn 一个；退役后保留到真正退出）。 */
interface WorkerHandle {
  readonly worker: Worker;
  /** 停止握手控制块（槽位见 kws-protocol.ts）。 */
  readonly control: Int32Array;
  /** worker 退出（或宽限期满放弃等待）后兑现。 */
  readonly settled: Promise<void>;
  readonly settle: () => void;
  retiring: boolean;
  graceTimer?: NodeJS.Timeout;
}

export class WorkerKwsEngine implements KwsEngine {
  /** 在役 worker；退役的不在这里（其消息/退出不再影响引擎状态）。 */
  private current: WorkerHandle | undefined;
  /** 已退役、尚未退出的 worker。 */
  private readonly retiring = new Set<WorkerHandle>();
  private options: KwsEngineOptions | undefined;
  private restarts = 0;
  private stopped = true;
  private readonly workerScript: string;
  private readonly stopTimeoutMs: number;

  constructor(engineOptions: WorkerKwsEngineOptions = {}) {
    this.workerScript = engineOptions.workerScript ?? path.join(__dirname, 'kws-worker.js');
    this.stopTimeoutMs = engineOptions.stopTimeoutMs ?? KWS_WORKER_STOP_TIMEOUT_MS;
  }

  get running(): boolean {
    return this.current !== undefined;
  }

  start(options: KwsEngineOptions): void {
    void this.stop();
    this.options = options;
    this.stopped = false;
    this.restarts = 0;
    this.spawn();
  }

  private spawn(): void {
    const options = this.options;
    if (!options || this.stopped) return;
    const control = new Int32Array(new SharedArrayBuffer(KWS_CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT));
    // 脚本加载 + 模型构造整段都是 native 段：worker 初始化完才清 BUSY
    Atomics.store(control, KWS_CONTROL_BUSY, 1);
    const worker = new Worker(this.workerScript, {
      workerData: {
        vadModel: options.modelPaths.vadModel,
        encoder: options.modelPaths.encoder,
        decoder: options.modelPaths.decoder,
        joiner: options.modelPaths.joiner,
        tokens: options.modelPaths.tokens,
        keywordsFileContent: options.keywordsFileContent,
        keywordsScore: options.keywordsScore,
        keywordsThreshold: options.keywordsThreshold,
        control,
      },
    });
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const handle: WorkerHandle = { worker, control, settled, settle, retiring: false };
    trackLiveControl(control);
    worker.on('message', (message: { type: string; keyword?: string; error?: string }) => {
      if (this.current !== handle) return;
      if (message.type === 'hit' && message.keyword !== undefined) {
        options.onHit(message.keyword);
      } else if (message.type === 'fatal') {
        // 初始化失败（模型坏/tokens 缺词）重启也无用：直接降级
        this.retireCurrent();
        options.onFatal(message.error ?? 'KWS worker fatal');
      }
    });
    worker.on('error', (error) => {
      if (this.current !== handle) return;
      this.retireCurrent();
      this.respawnOrFail(`KWS worker error：${String(error)}`);
    });
    worker.on('exit', (code) => {
      untrackLiveControl(control);
      if (handle.graceTimer !== undefined) clearTimeout(handle.graceTimer);
      this.retiring.delete(handle);
      settle();
      // 退役 worker 的退出是预期内的：不重启
      if (this.current !== handle) return;
      this.current = undefined;
      // 被 exit 守卫置了 STOP（进程正在退出）同样不重启
      if (Atomics.load(control, KWS_CONTROL_STOP) !== 0) return;
      this.respawnOrFail(`KWS worker 退出（code=${code}）`);
    });
    this.current = handle;
    // 在役 worker 不拦进程退出：必须在挂完 'message' 监听之后再 unref。
    // Node 给 worker 挂第一个 'message' 监听时会把消息端口重新 ref 上（setupPortReferencing）。
    worker.unref();
  }

  private respawnOrFail(reason: string): void {
    if (this.stopped || !this.options) return;
    this.restarts += 1;
    if (this.restarts > KWS_WORKER_MAX_RESTARTS) {
      const options = this.options;
      this.stopped = true;
      options.onFatal(`${reason}；重启超限（${KWS_WORKER_MAX_RESTARTS}），KWS 降级停用`);
      return;
    }
    this.spawn();
  }

  feed(samples: Float32Array): void {
    const worker = this.current?.worker;
    if (!worker) return;
    // 拷贝一份再 transfer：调用方的 buffer 不被夺走（旁路副本语义）
    const copy = samples.slice();
    worker.postMessage({ type: 'pcm', buffer: copy.buffer }, [copy.buffer]);
  }

  /**
   * 在役 worker 退役：置 STOP + 投递 stop，由 worker 在安全点自行退出（初始化中的等构造返回）。
   * 退役期间 ref() 扛住进程——自然退出也得等它，否则 Node 退出时照样会在 native 调用中终止它。
   */
  private retireCurrent(): void {
    const handle = this.current;
    this.current = undefined;
    if (handle === undefined || handle.retiring) return;
    handle.retiring = true;
    this.retiring.add(handle);
    Atomics.store(handle.control, KWS_CONTROL_STOP, 1);
    handle.worker.ref();
    handle.worker.postMessage({ type: 'stop' });
    handle.graceTimer = setTimeout(() => this.onGraceExpired(handle), this.stopTimeoutMs);
    handle.graceTimer.unref();
  }

  /** 宽限期满仍未退出：STOP 已置位，BUSY=0 即可断定不在也不会再进 native 段，terminate 安全；否则绝不强杀。 */
  private onGraceExpired(handle: WorkerHandle): void {
    if (Atomics.load(handle.control, KWS_CONTROL_BUSY) === 0) {
      void handle.worker.terminate().catch(() => undefined);
      return;
    }
    // 仍卡在 native 调用里：强杀必 SIGABRT。放手（不再扛住进程），等它返回后自行退出
    handle.worker.unref();
    handle.settle();
    // eslint-disable-next-line no-console
    console.warn(`[kws] worker 退役 ${this.stopTimeoutMs}ms 仍在 native 调用中，不强杀，等其自行退出`);
  }

  /** 停止：在役 worker 退役（不重启）；promise 在本引擎全部 worker 退出（或宽限放弃）后兑现。 */
  stop(): Promise<void> {
    this.stopped = true;
    this.options = undefined;
    this.retireCurrent();
    return Promise.all([...this.retiring].map((handle) => handle.settled)).then(() => undefined);
  }
}

// ─── 进程退出守卫 ────────────────────────────────────────────
// Node 退出（process.exit / 事件循环跑空）会对仍存活的 worker 做与 terminate() 相同的终止，
// 正在 native 调用中的 KWS worker 一样会 SIGABRT（在役 worker 是 unref 的，不拦进程退出）。
// 'exit' 事件先于终止同步触发：这里置 STOP 并同步等各 worker 走出 native 段，Node 再终止它们即安全。

const liveControls = new Set<Int32Array>();

function holdExitUntilSafe(): void {
  for (const control of liveControls) Atomics.store(control, KWS_CONTROL_STOP, 1);
  const deadline = Date.now() + KWS_WORKER_STOP_TIMEOUT_MS;
  for (const control of liveControls) {
    for (;;) {
      const remaining = deadline - Date.now();
      if (Atomics.load(control, KWS_CONTROL_BUSY) === 0 || remaining <= 0) break;
      Atomics.wait(control, KWS_CONTROL_BUSY, 1, remaining);
    }
  }
}

function trackLiveControl(control: Int32Array): void {
  if (liveControls.size === 0) process.on('exit', holdExitUntilSafe);
  liveControls.add(control);
}

function untrackLiveControl(control: Int32Array): void {
  if (!liveControls.delete(control)) return;
  if (liveControls.size === 0) process.off('exit', holdExitUntilSafe);
}

/** PCM16 (s16le) → float32 [-1,1]（交互端上行旁路副本的解码入口）。 */
export function pcm16ToFloat32(pcm16: Int16Array | Buffer): Float32Array {
  if (Buffer.isBuffer(pcm16)) {
    const n = Math.floor(pcm16.length / 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) out[i] = pcm16.readInt16LE(i * 2) / 32_768;
    return out;
  }
  const out = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i += 1) out[i] = (pcm16[i] ?? 0) / 32_768;
  return out;
}
