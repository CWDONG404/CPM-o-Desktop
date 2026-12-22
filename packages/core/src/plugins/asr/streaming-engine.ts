/**
 * 流式转写引擎（主线程侧，两遍式的第一遍）：worker_threads 跑 streaming-worker.js，主线程只转发 128ms 的 PCM 块、收临时字。
 *
 * - 懒加载：会话开始（pin，预热：第一句话就有临时字）或第一段开始时拉起 worker；没有会话、没有在出字的段且空闲 N 分钟后退役；
 * - worker 还在加载时到的音频先缓存（每段最多 maxBufferedSeconds 秒，超出丢最旧——临时字少几个字无所谓），ready 后补喂；
 * - 每段（id = 录音段 id）一个回调：partial / done 都交给它（done 的文字也当一次临时字，定稿仍等离线模型）；
 * - 旁路纪律：这里任何失败只影响临时字，绝不抛到录音 / 音频链路；崩溃自动重启，超过上限标记失败（改设置 / 重新下载后恢复）；
 * - 不扛住进程：临时字不值得拦进程退出，worker 一直 unref（退出时由 local-worker-host 的进程退出守卫兜底，不 SIGABRT）；
 * - 模型 / 配置变了：先等旧 worker 退完再起新的。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AsrEngineState, AsrStreamingModelId } from '@cpmo/protocol';
import { ASR_WORKER_STOP_TIMEOUT_MS, retireAsrWorker, spawnAsrWorker, type AsrWorkerHandle } from './local-worker-host';
import type { AsrStreamEvent, AsrStreamWorkerData } from './streaming-protocol';

export interface StreamingAsrTarget {
  modelId: AsrStreamingModelId;
  /** 变更判定键（模型 + 目录）：变了就换 worker。 */
  key: string;
  recognizerConfig: Record<string, unknown>;
  files: ReadonlyArray<{ path: string; sha256: string }>;
}

export interface StreamingAsrEngineOptions {
  /** worker 脚本（默认同目录 streaming-worker.js；测试注入）。 */
  workerScript?: string;
  stopTimeoutMs?: number;
  loadTimeoutMs?: number;
  /** 临时字最短下发间隔（ms）。 */
  throttleMs?: number;
  tailPaddingSeconds?: number;
  /** worker 加载期间每段最多缓存多少秒音频。 */
  maxBufferedSeconds?: number;
  maxRestarts?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

/** AsrCenter 依赖的流式引擎面（测试可换替身）。 */
export type StreamingAsrEngineLike = Pick<StreamingAsrEngine, 'configure' | 'setIdleRelease' | 'begin' | 'audio' | 'end' | 'pin' | 'unpin' | 'status' | 'resetFailure' | 'unload' | 'stop'>;

export interface StreamingAsrStatus {
  state: AsrEngineState;
  detail?: string;
  streams: number;
  loadMs?: number;
}

const DEFAULTS = {
  stopTimeoutMs: ASR_WORKER_STOP_TIMEOUT_MS,
  loadTimeoutMs: 60_000,
  throttleMs: 250,
  tailPaddingSeconds: 0.66,
  maxBufferedSeconds: 10,
  maxRestarts: 3,
};
const BYTES_PER_SECOND = 16_000 * 2;

type Handle = AsrWorkerHandle<StreamingAsrTarget>;

interface StreamSlot {
  onText: (text: string) => void;
  /** 上一次交出去的文字（只在变了时才交：空串、done 与最后一次 partial 相同都不重复交）。 */
  lastText: string;
  /** worker 还没 ready 时缓存的块。 */
  pending: Uint8Array[];
  pendingBytes: number;
  /** 已经把 begin 发给当前 worker。 */
  sent: boolean;
  /** 收段了，等 worker 回 done。 */
  ending: boolean;
}

export class StreamingAsrEngine {
  private target: StreamingAsrTarget | undefined;
  private unusable = '流式转写未就绪';
  private failed: string | undefined;
  private current: Handle | undefined;
  private readonly retiring = new Set<Handle>();
  private readonly pins = new Set<string>();
  private readonly streams = new Map<string, StreamSlot>();
  private restarts = 0;
  private idleReleaseMs = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private waitingForRetired = false;
  private stopped = false;
  private loadMs: number | undefined;
  private readonly verified = new Set<string>();
  private readonly options: typeof DEFAULTS & Pick<StreamingAsrEngineOptions, 'log'>;
  private readonly workerScript: string;

  constructor(options: StreamingAsrEngineOptions = {}) {
    this.workerScript = options.workerScript ?? path.join(__dirname, 'streaming-worker.js');
    const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = { ...DEFAULTS, ...defined };
  }

  /** 目标模型（undefined = 流式不可用，reason 是原因：在出字的段一并作废）。同 key 重复调用只更新原因。 */
  configure(target: StreamingAsrTarget | undefined, reason = '流式转写未就绪'): void {
    this.unusable = reason;
    if (target !== undefined && target.key === this.target?.key) return;
    this.target = target;
    this.failed = undefined;
    this.restarts = 0;
    if (this.current !== undefined) this.retire(this.current);
    // 换模型 / 不可用：在出字的段作废（已喂给旧 worker 的音频不会跟过去）
    this.streams.clear();
    if (target !== undefined && this.wanted()) this.ensureWorker();
  }

  setIdleRelease(ms: number): void {
    this.idleReleaseMs = Math.max(0, ms);
    this.scheduleIdle();
  }

  /** 开始一段（opening = VAD 开段时已有的音频）；不可用返回 false（调用方就不再喂这一段）。 */
  begin(id: string, opening: Uint8Array, onText: (text: string) => void): boolean {
    if (this.stopped || this.target === undefined || this.failed !== undefined) return false;
    this.streams.set(id, { onText, lastText: '', pending: [], pendingBytes: 0, sent: false, ending: false });
    this.cancelIdle();
    this.ensureWorker();
    if (opening.length > 0) this.audio(id, opening);
    else this.flush(id);
    return true;
  }

  audio(id: string, pcm: Uint8Array): void {
    const slot = this.streams.get(id);
    if (slot === undefined || slot.ending || pcm.length === 0) return;
    const handle = this.current;
    if (handle?.ready === true) {
      this.flush(id);
      this.post(handle, id, pcm);
      return;
    }
    slot.pending.push(pcm.slice());
    slot.pendingBytes += pcm.length;
    const cap = this.options.maxBufferedSeconds * BYTES_PER_SECOND;
    while (slot.pendingBytes > cap && slot.pending.length > 1) slot.pendingBytes -= slot.pending.shift()?.length ?? 0;
  }

  /** 收段：worker 补静音收尾后回 done；worker 还在加载就先记下，ready 后补发 begin + 缓存 + end。 */
  end(id: string): void {
    const slot = this.streams.get(id);
    if (slot === undefined || slot.ending) return;
    slot.ending = true;
    const handle = this.current;
    if (handle?.ready !== true) return;
    this.flush(id);
    handle.worker.postMessage({ type: 'end', id });
  }

  pin(sessionId: string): void {
    this.pins.add(sessionId);
    this.cancelIdle();
    this.ensureWorker();
  }

  unpin(sessionId: string): void {
    if (!this.pins.delete(sessionId)) return;
    this.scheduleIdle();
  }

  status(): StreamingAsrStatus {
    const handle = this.current;
    return {
      state: this.failed !== undefined ? 'failed' : handle === undefined ? 'idle' : handle.ready ? 'ready' : 'loading',
      ...(this.failed !== undefined ? { detail: this.failed } : this.target === undefined ? { detail: this.unusable } : {}),
      streams: this.streams.size,
      ...(this.loadMs !== undefined ? { loadMs: this.loadMs } : {}),
    };
  }

  resetFailure(): void {
    if (this.failed === undefined) return;
    this.failed = undefined;
    this.restarts = 0;
    if (this.wanted()) this.ensureWorker();
  }

  /** 卸下模型（保留目标；在出字的段作废）。兑现于 worker 真正退出。 */
  unload(): Promise<void> {
    this.streams.clear();
    if (this.current !== undefined) this.retire(this.current);
    return this.allRetired();
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.cancelIdle();
    this.streams.clear();
    if (this.current !== undefined) this.retire(this.current);
    return this.allRetired();
  }

  // ─── 内部 ───────────────────────────────────────────────

  private wanted(): boolean {
    return this.pins.size > 0 || this.streams.size > 0;
  }

  private allRetired(): Promise<void> {
    return Promise.all([...this.retiring].map((handle) => handle.settled)).then(() => undefined);
  }

  /** 把缓存的块（与 begin）补发给已就绪的 worker。 */
  private flush(id: string): void {
    const slot = this.streams.get(id);
    const handle = this.current;
    if (slot === undefined || handle?.ready !== true) return;
    if (!slot.sent) {
      handle.worker.postMessage({ type: 'begin', id });
      slot.sent = true;
    }
    const pending = slot.pending;
    slot.pending = [];
    slot.pendingBytes = 0;
    for (const pcm of pending) this.post(handle, id, pcm);
  }

  private post(handle: Handle, id: string, pcm: Uint8Array): void {
    // 拷进独立的 ArrayBuffer 再转移所有权（Buffer 常共享池内存，不能直接转移）
    const copy = new Uint8Array(pcm.length);
    copy.set(pcm);
    handle.worker.postMessage({ type: 'audio', id, pcm: copy.buffer }, [copy.buffer]);
  }

  private ensureWorker(): void {
    if (this.stopped || this.target === undefined || this.failed !== undefined || this.current !== undefined) return;
    if (this.retiring.size > 0) {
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
      const data: Omit<AsrStreamWorkerData, 'control'> = {
        recognizerConfig: target.recognizerConfig,
        verify: pending.map(({ path: file, sha256 }) => ({ path: file, sha256 })),
        throttleMs: this.options.throttleMs,
        tailPaddingSeconds: this.options.tailPaddingSeconds,
      };
      handle = spawnAsrWorker<StreamingAsrTarget, Omit<AsrStreamWorkerData, 'control'>, AsrStreamEvent>(this.workerScript, target, data, {
        onEvent: (event) => {
          if (event.type === 'ready') for (const file of pending) if (file.identity !== undefined) this.verified.add(file.identity);
          this.onEvent(handle, event);
        },
        onError: (error) => {
          if (this.current === handle) this.onCrash(handle, `流式识别线程异常：${String(error)}`);
        },
        onExit: (code, stopRequested) => {
          this.retiring.delete(handle);
          if (this.current === handle && !stopRequested) this.onCrash(handle, `流式识别线程意外退出（code=${code}）`);
        },
      });
    } catch (error) {
      this.fail(`无法启动流式识别线程：${String(error)}`);
      return;
    }
    handle.loadTimer = setTimeout(() => {
      if (this.current !== handle || handle.ready) return;
      this.retire(handle);
      this.fail(`流式识别模型加载超时（${Math.round(this.options.loadTimeoutMs / 1000)}s）`);
    }, this.options.loadTimeoutMs);
    handle.loadTimer.unref();
    this.current = handle;
  }

  private onEvent(handle: Handle, event: AsrStreamEvent): void {
    if (this.current !== handle) return;
    if (event.type === 'ready') {
      handle.ready = true;
      if (handle.loadTimer !== undefined) clearTimeout(handle.loadTimer);
      this.loadMs = event.loadMs;
      this.options.log?.('asr.stream.ready', `流式识别模型已加载（${handle.target.modelId}，${event.loadMs}ms）`);
      for (const id of [...this.streams.keys()]) {
        const slot = this.streams.get(id);
        if (slot === undefined) continue;
        this.flush(id);
        if (slot.ending) handle.worker.postMessage({ type: 'end', id });
      }
      this.scheduleIdle();
      return;
    }
    if (event.type === 'fatal') {
      this.retire(handle);
      this.fail(event.error);
      return;
    }
    const slot = this.streams.get(event.id);
    if (event.type === 'partial') {
      if (slot !== undefined && !slot.ending) deliver(slot, event.text);
      return;
    }
    // done / stream-error：这一段结束
    this.streams.delete(event.id);
    if (event.type === 'done' && slot !== undefined) deliver(slot, event.text);
    else if (event.type === 'stream-error') this.options.log?.('asr.stream.failed', event.error, { id: event.id });
    this.scheduleIdle();
  }

  private onCrash(handle: Handle, reason: string): void {
    this.retire(handle);
    this.restarts += 1;
    // 在出字的段作废（临时字到此为止，定稿照常由离线模型出）
    this.streams.clear();
    this.options.log?.('asr.stream.crash', reason, { restarts: this.restarts });
    if (this.restarts > this.options.maxRestarts) {
      this.fail(`${reason}；重启超过 ${this.options.maxRestarts} 次，边说边出字已停用（修改设置或重新下载模型后恢复）`);
      return;
    }
    if (this.wanted()) this.ensureWorker();
  }

  private fail(reason: string): void {
    this.failed = reason;
    this.streams.clear();
    this.options.log?.('asr.stream.failed', reason);
  }

  private retire(handle: Handle): void {
    if (this.current === handle) this.current = undefined;
    if (handle.retiring) return;
    this.retiring.add(handle);
    void handle.settled.then(() => this.retiring.delete(handle));
    retireAsrWorker(handle, this.options.stopTimeoutMs, (message) => this.options.log?.('asr.stream.stop', message));
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    if (this.current === undefined || this.idleReleaseMs <= 0 || this.pins.size > 0 || this.streams.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      const handle = this.current;
      if (handle === undefined || this.pins.size > 0 || this.streams.size > 0) return;
      this.options.log?.('asr.stream.idle', `流式识别空闲 ${Math.round(this.idleReleaseMs / 60_000)} 分钟，释放模型`);
      this.retire(handle);
    }, this.idleReleaseMs);
    this.idleTimer.unref();
  }

  private cancelIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}

function deliver(slot: StreamSlot, text: string): void {
  if (text === slot.lastText) return;
  slot.lastText = text;
  try {
    slot.onText(text);
  } catch {
    // 旁路：消费方失败不影响引擎
  }
}

function fileIdentity(file: string): string | undefined {
  try {
    const stats = fs.statSync(file);
    return `${file}|${stats.size}|${stats.mtimeMs}`;
  } catch {
    return undefined;
  }
}
