/**
 * 声纹锁 CAM++ 模型的盘上管理：状态、下载、删除、进度。与 search/local-model-store.ts（本机 Embedding）同口径，
 * 下载细节直接复用 asr/local-download.ts：多源按序回退 + 断点续传 + 体积 / SHA256 校验 + 原子 rename + 进度 + 会话中限速。
 *
 * 只有一个模型文件；它所在的目录随 speakerLock.modelsDir 变，所以每个方法都由调用方给出模型目录（<modelsDir>/<模型名>）。
 * - download：幂等——已有下载在跑（不论目录）直接返回，不重复起；
 * - 失败：记下 phase=error + 中文原因（只对失败的那个目录有效），`.part` 保留，下次「重试」从断点续传；
 * - remove：先取消在途下载，再删 model.onnx / .part / 空目录。是否允许删（自定义目录不删）由 SpeakerLockCenter 把关。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SpeakerLockModelDownloadState, SpeakerLockModelState } from '@cpmo/protocol';
import { ModelDownloadAbortedError, downloadFailureKind, downloadModelFiles, type ModelDownloadOptions, type ModelDownloadProgress } from '../asr/local-download';
import { SPEAKER_LOCK_MODEL } from './spec';

/** 模型文件清单项（测试注入小假文件）。 */
export interface SpeakerLockModelFile {
  rel: string;
  size: number;
  sha256: string;
  sources: readonly string[];
}

export interface SpeakerLockModelStoreOptions {
  /** 模型文件（缺省 = spec.ts SPEAKER_LOCK_MODEL）。 */
  file?: SpeakerLockModelFile;
  fetchImpl?: typeof fetch;
  download?: Pick<ModelDownloadOptions, 'attemptsPerSource' | 'stallTimeoutMs' | 'retryDelayMs' | 'freeBytes' | 'maxBytesPerSecond'>;
  /** 下载结束（成功 / 失败）或删除后回调：SpeakerLockCenter 据此重新装配引擎。 */
  onChange?: () => void;
  log?: (kind: string, message: string, data?: unknown) => void;
}

interface DownloadTask {
  dir: string;
  controller: AbortController;
  done: Promise<void>;
}

const SPEED_WINDOW_MS = 1_000;

export class SpeakerLockModelStore {
  readonly file: SpeakerLockModelFile;
  private task: DownloadTask | undefined;
  /** 最近一次下载的进度 / 失败（dir = 那次下载的目录；换了目录就不算数）。 */
  private last: { dir: string; state: SpeakerLockModelDownloadState } | undefined;
  private speedSample: { at: number; bytes: number } | undefined;

  constructor(private readonly options: SpeakerLockModelStoreOptions = {}) {
    this.file = options.file ?? SPEAKER_LOCK_MODEL;
  }

  /** 模型文件路径。 */
  filePath(dir: string): string {
    return path.join(dir, this.file.rel);
  }

  /** 盘上文件体积（不存在 = undefined）。 */
  fileBytes(dir: string): number | undefined {
    try {
      return fs.statSync(this.filePath(dir)).size;
    } catch {
      return undefined;
    }
  }

  installed(dir: string): boolean {
    return this.fileBytes(dir) === this.file.size;
  }

  /** 正在下载（任意目录）。 */
  get downloading(): boolean {
    return this.task !== undefined;
  }

  state(dir: string): SpeakerLockModelState {
    if (this.task?.dir === dir) return 'downloading';
    const bytes = this.fileBytes(dir);
    if (bytes === this.file.size) return 'installed';
    if (this.last?.dir === dir && this.last.state.phase === 'error') return 'failed';
    return bytes === undefined ? 'missing' : 'sizeMismatch';
  }

  downloadState(dir: string): SpeakerLockModelDownloadState {
    if (this.last?.dir === dir && (this.task?.dir === dir || this.last.state.phase === 'error')) return this.last.state;
    return { phase: 'idle', receivedBytes: this.installed(dir) ? this.file.size : 0, totalBytes: this.file.size };
  }

  /** 开始（或续传）下载到 dir；已有下载在跑就什么也不做。force=true 先删掉已有文件（含 .part）再下。 */
  download(dir: string, options: { force?: boolean } = {}): void {
    if (this.task !== undefined) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const file = this.file;
    this.speedSample = undefined;
    this.last = { dir, state: { phase: 'downloading', receivedBytes: 0, totalBytes: file.size, startedAt, updatedAt: startedAt } };
    const prepare = options.force === true ? this.removeFiles(dir) : Promise.resolve();
    const done = prepare
      .then(() =>
        downloadModelFiles({
          dir,
          files: [{ rel: file.rel, size: file.size, sha256: file.sha256, sources: file.sources }],
          signal: controller.signal,
          ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
          onProgress: (progress) => this.onProgress(dir, startedAt, progress),
          ...this.options.download,
        }),
      )
      .then(() => {
        this.last = undefined;
        this.options.log?.('speakerLock.model', `声纹模型下载完成：${this.filePath(dir)}`);
      })
      .catch((error: unknown) => {
        if (error instanceof ModelDownloadAbortedError || controller.signal.aborted) {
          this.last = undefined;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.last = {
          dir,
          state: {
            phase: 'error',
            receivedBytes: this.last?.state.receivedBytes ?? 0,
            totalBytes: file.size,
            error: message,
            errorKind: downloadFailureKind(error),
            startedAt,
            updatedAt: Date.now(),
          },
        };
        this.options.log?.('speakerLock.model', `声纹模型下载失败：${message}`);
      })
      .finally(() => {
        this.task = undefined;
        this.speedSample = undefined;
        this.options.onChange?.();
      });
    this.task = { dir, controller, done };
  }

  /** 取消在途下载并等它收尾（.part 保留）。 */
  async cancel(): Promise<void> {
    const task = this.task;
    if (task === undefined) return;
    task.controller.abort();
    await task.done;
  }

  /** 删除 dir 下的模型（先取消在途下载）；清掉失败记录。 */
  async remove(dir: string): Promise<void> {
    await this.cancel();
    await this.removeFiles(dir);
    if (this.last?.dir === dir) this.last = undefined;
    this.options.onChange?.();
  }

  async dispose(): Promise<void> {
    await this.cancel();
  }

  private async removeFiles(dir: string): Promise<void> {
    await fs.promises.rm(this.filePath(dir), { force: true });
    await fs.promises.rm(`${this.filePath(dir)}.part`, { force: true });
    try {
      await fs.promises.rmdir(dir);
    } catch {
      // 非空（用户另放了文件）或不存在
    }
  }

  private onProgress(dir: string, startedAt: number, progress: ModelDownloadProgress): void {
    const { phase, receivedBytes, totalBytes, source, limitBytesPerSecond } = progress;
    const now = Date.now();
    let bytesPerSecond = this.last?.state.bytesPerSecond;
    const sample = this.speedSample;
    if (sample === undefined) {
      this.speedSample = { at: now, bytes: receivedBytes };
    } else if (now - sample.at >= SPEED_WINDOW_MS) {
      bytesPerSecond = Math.max(0, Math.round(((receivedBytes - sample.bytes) * 1_000) / (now - sample.at)));
      this.speedSample = { at: now, bytes: receivedBytes };
    }
    this.last = {
      dir,
      state: {
        phase,
        receivedBytes,
        totalBytes,
        source,
        ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
        ...(limitBytesPerSecond !== undefined ? { limitBytesPerSecond } : {}),
        startedAt,
        updatedAt: now,
      },
    };
  }
}
