/**
 * 本机转写 worker 的生命周期原语（local-engine.ts 用）：拉起、安全退役、进程退出守卫。
 *
 * 绝不在 worker 可能处于 sherpa native 调用时 terminate（会让整个进程 SIGABRT，原理见 local-protocol.ts）：
 * - 退役 = 置 STOP + 投递 stop，由 worker 在安全点自行退出；退役期间 ref() 扛住进程；
 *   宽限期满只有确认 BUSY=0 才 terminate，否则放手等它自己退；
 * - 进程退出守卫：'exit' 事件里对全部存活 worker 置 STOP，并用 Atomics.wait 同步等它们走出 native 段。
 *   （与 perception/kws-engine.ts 的守卫各管各的 worker，互不影响。）
 * 离线 worker（local-worker.ts）与流式 worker（streaming-worker.ts）共用这套原语：两者的控制块同一布局，
 * workerData / 事件类型由调用方给（泛型参数，缺省是离线 worker 的）。
 */
import { Worker } from 'node:worker_threads';
import { ASR_CONTROL_BUSY, ASR_CONTROL_SLOTS, ASR_CONTROL_STOP, type AsrWorkerData, type AsrWorkerEvent } from './local-protocol';

/** 退役宽限（ms）：最长一段 native（构造约 0.4s、单块 decode ≤约 0.6s）远小于它；进程退出守卫同样以此为上限。 */
export const ASR_WORKER_STOP_TIMEOUT_MS = 10_000;

export interface AsrWorkerHandle<T> {
  readonly worker: Worker;
  readonly control: Int32Array;
  /** 拉起它时的目标（模型 / 配置）。 */
  readonly target: T;
  /** worker 退出（或宽限期满放弃等待）后兑现。 */
  readonly settled: Promise<void>;
  ready: boolean;
  retiring: boolean;
  /** 宿主的加载超时计时。 */
  loadTimer?: NodeJS.Timeout;
}

export interface AsrWorkerCallbacks<E = AsrWorkerEvent> {
  onEvent(event: E): void;
  onError(error: unknown): void;
  /** stopRequested = 控制块 STOP 已置位（退役 / 进程退出守卫）——预期内的退出。 */
  onExit(code: number, stopRequested: boolean): void;
}

interface HandleInternals {
  settle: () => void;
  graceTimer?: NodeJS.Timeout;
}

const internals = new WeakMap<object, HandleInternals>();

/** 拉起 worker（BUSY 预置 1：脚本加载 + 模型构造整段都算 native 段）。Worker 构造失败直接抛。 */
export function spawnAsrWorker<T, D extends object = Omit<AsrWorkerData, 'control'>, E = AsrWorkerEvent>(
  script: string,
  target: T,
  data: D,
  callbacks: AsrWorkerCallbacks<E>,
): AsrWorkerHandle<T> {
  const control = new Int32Array(new SharedArrayBuffer(ASR_CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(control, ASR_CONTROL_BUSY, 1);
  const worker = new Worker(script, { workerData: { ...data, control } });
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const handle: AsrWorkerHandle<T> = { worker, control, target, settled, ready: false, retiring: false };
  const own: HandleInternals = { settle };
  internals.set(handle, own);
  trackLiveControl(control);
  worker.on('message', (event: E) => callbacks.onEvent(event));
  worker.on('error', (error) => callbacks.onError(error));
  worker.on('exit', (code) => {
    untrackLiveControl(control);
    if (own.graceTimer !== undefined) clearTimeout(own.graceTimer);
    if (handle.loadTimer !== undefined) clearTimeout(handle.loadTimer);
    settle();
    callbacks.onExit(code, Atomics.load(control, ASR_CONTROL_STOP) !== 0);
  });
  // 在役 worker 不拦进程退出（退出守卫会等它走出 native 段）。必须在挂完 'message' 监听之后再 unref：
  // Node 给 worker 挂第一个 'message' 监听时会把消息端口重新 ref 上（setupPortReferencing），
  // 先 unref 再挂监听的话端口仍拦着事件循环，进程永远不会自然退出（实测）。
  worker.unref();
  return handle;
}

/** 退役：置 STOP + 投递 stop，worker 在安全点自行退出（初始化中的等构造返回）。幂等。 */
export function retireAsrWorker<T>(handle: AsrWorkerHandle<T>, stopTimeoutMs: number, log?: (message: string) => void): void {
  if (handle.retiring) return;
  handle.retiring = true;
  if (handle.loadTimer !== undefined) clearTimeout(handle.loadTimer);
  Atomics.store(handle.control, ASR_CONTROL_STOP, 1);
  // 退役期间扛住进程：自然退出也得等它，否则 Node 退出时照样会在 native 调用中终止它
  handle.worker.ref();
  handle.worker.postMessage({ type: 'stop' });
  const own = internals.get(handle);
  if (own === undefined) return;
  own.graceTimer = setTimeout(() => {
    if (Atomics.load(handle.control, ASR_CONTROL_BUSY) === 0) {
      // STOP 已置位、BUSY=0：此刻不在也不会再进 native 段，terminate 安全
      void handle.worker.terminate().catch(() => undefined);
      return;
    }
    // 仍在 native 调用里：强杀必 SIGABRT。放手（不再扛住进程），等它返回后自行退出
    handle.worker.unref();
    own.settle();
    log?.(`本机识别线程退役 ${stopTimeoutMs}ms 仍在 native 调用中，不强杀，等其自行退出`);
  }, stopTimeoutMs);
  own.graceTimer.unref();
}

// ─── 进程退出守卫 ────────────────────────────────────────────

const liveControls = new Set<Int32Array>();

function holdExitUntilAsrSafe(): void {
  for (const control of liveControls) Atomics.store(control, ASR_CONTROL_STOP, 1);
  const deadline = Date.now() + ASR_WORKER_STOP_TIMEOUT_MS;
  for (const control of liveControls) {
    for (;;) {
      const remaining = deadline - Date.now();
      if (Atomics.load(control, ASR_CONTROL_BUSY) === 0 || remaining <= 0) break;
      Atomics.wait(control, ASR_CONTROL_BUSY, 1, remaining);
    }
  }
}

function trackLiveControl(control: Int32Array): void {
  if (liveControls.size === 0) process.on('exit', holdExitUntilAsrSafe);
  liveControls.add(control);
}

function untrackLiveControl(control: Int32Array): void {
  if (!liveControls.delete(control)) return;
  if (liveControls.size === 0) process.off('exit', holdExitUntilAsrSafe);
}
