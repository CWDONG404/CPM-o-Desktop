/**
 * 本机转写模型的盘上管理（离线模型 + 流式模型）：是否齐备、下载（单模型同一时刻只有一个下载任务）、重新下载、删除、进度与速度。
 *
 * 目录：<模型根>/<上游模型名>（模型根默认 <数据根>/models/asr）。下载细节见 local-download.ts。
 * 下载完成 / 失败 / 删除都回调 onChange（AsrCenter 据此重新装配本机引擎、刷新体检）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AsrLocalModelInfo, AsrModelDownloadState, AsrModelId, AsrModelVerifyFile, AsrModelVerifyResult } from '@cpmo/protocol';
import { ModelDownloadAbortedError, downloadFailureKind, downloadModelFiles, sha256File, type ModelDownloadOptions, type ModelDownloadProgress } from './local-download';
import { ASR_ALL_MODELS, asrModelDir, asrModelFiles, asrModelInstalled, asrModelSizeBytes, type AsrLocalModelSpec } from './local-models';

export interface AsrModelStoreOptions {
  fetchImpl?: typeof fetch;
  /** 透传下载器的调参（测试缩短重试 / 停滞等待）。 */
  download?: Pick<ModelDownloadOptions, 'attemptsPerSource' | 'stallTimeoutMs' | 'retryDelayMs' | 'freeBytes' | 'maxBytesPerSecond'>;
  /** 模型清单覆盖（缺省 ASR_ALL_MODELS = 离线 + 流式；测试只换其中几个成本机服务的下载源 / 小文件，没给的沿用缺省）。 */
  catalog?: Readonly<Partial<Record<AsrModelId, AsrLocalModelSpec>>>;
  onChange?: (id: AsrModelId) => void;
  log?: (kind: string, message: string, data?: unknown) => void;
}

interface DownloadTask {
  controller: AbortController;
  done: Promise<void>;
}

/** 速度采样窗口（ms）。 */
const SPEED_WINDOW_MS = 1_000;

export class AsrModelStore {
  private readonly tasks = new Map<AsrModelId, DownloadTask>();
  private readonly states = new Map<AsrModelId, AsrModelDownloadState>();
  private readonly speedSamples = new Map<AsrModelId, { at: number; bytes: number }>();

  private readonly catalog: Readonly<Record<AsrModelId, AsrLocalModelSpec>>;
  private readonly rootSource: string | (() => string);

  constructor(root: string | (() => string), private readonly options: AsrModelStoreOptions = {}) {
    this.rootSource = root;
    this.catalog = { ...ASR_ALL_MODELS, ...options.catalog } as Readonly<Record<AsrModelId, AsrLocalModelSpec>>;
  }

  /** 模型根目录（可随配置 asr.modelsDir 变化；每次现取）。 */
  get root(): string {
    return typeof this.rootSource === 'function' ? this.rootSource() : this.rootSource;
  }

  spec(id: string): AsrLocalModelSpec {
    if (!Object.prototype.hasOwnProperty.call(this.catalog, id)) {
      throw new Error(`未知的本机转写模型：${id}（可选 ${Object.keys(this.catalog).join(' / ')}）`);
    }
    return this.catalog[id as AsrModelId];
  }

  dir(id: AsrModelId): string {
    return asrModelDir(this.root, this.catalog[id]);
  }

  installed(id: AsrModelId): boolean {
    return asrModelInstalled(this.root, this.catalog[id]);
  }

  downloading(id: AsrModelId): boolean {
    return this.tasks.has(id);
  }

  downloadState(id: AsrModelId): AsrModelDownloadState {
    const total = asrModelSizeBytes(this.catalog[id]);
    return this.states.get(id) ?? { phase: 'idle', receivedBytes: this.installed(id) ? total : 0, totalBytes: total };
  }

  info(id: AsrModelId): AsrLocalModelInfo {
    const spec = this.catalog[id];
    return {
      id,
      label: spec.label,
      origin: spec.origin,
      sizeBytes: asrModelSizeBytes(spec),
      residentMb: spec.residentMb,
      punctuation: spec.punctuation,
      languages: spec.languages,
      installed: this.installed(id),
      dir: this.dir(id),
      download: this.downloadState(id),
    };
  }

  /** 开始（或续传）下载；已在下载时什么也不做。force=true：先删掉已有文件（含 .part）再下。 */
  download(id: string, options: { force?: boolean } = {}): void {
    const spec = this.spec(id);
    if (this.tasks.has(spec.id)) return;
    if (options.force !== true && this.installed(spec.id)) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const totalBytes = asrModelSizeBytes(spec);
    this.states.set(spec.id, { phase: 'downloading', receivedBytes: 0, totalBytes, startedAt, updatedAt: startedAt });
    this.speedSamples.delete(spec.id);
    const done = (async () => {
      if (options.force === true) await this.removeFiles(spec);
      await downloadModelFiles({
        dir: this.dir(spec.id),
        files: asrModelFiles(spec),
        signal: controller.signal,
        ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
        ...this.options.download,
        onProgress: (progress) => this.onProgress(spec.id, startedAt, progress),
      });
    })()
      .then(() => {
        this.states.delete(spec.id);
        this.options.log?.('asr.local.download', `本机转写模型 ${spec.label} 下载完成（${Math.round((Date.now() - startedAt) / 100) / 10}s）`);
      })
      .catch((error: unknown) => {
        if (error instanceof ModelDownloadAbortedError) {
          this.states.delete(spec.id);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const previous = this.states.get(spec.id);
        this.states.set(spec.id, {
          ...(previous ?? { receivedBytes: 0, totalBytes }),
          phase: 'error',
          error: message,
          errorKind: downloadFailureKind(error),
          updatedAt: Date.now(),
        });
        this.options.log?.('asr.local.download', `本机转写模型 ${spec.label} 下载失败：${message}`);
      })
      .finally(() => {
        this.tasks.delete(spec.id);
        this.speedSamples.delete(spec.id);
        this.options.onChange?.(spec.id);
      });
    this.tasks.set(spec.id, { controller, done });
  }

  /** 取消在途下载（保留 .part，下次续传）。 */
  async cancel(id: AsrModelId): Promise<void> {
    const task = this.tasks.get(id);
    if (task === undefined) return;
    task.controller.abort();
    await task.done;
  }

  /** 核验盘上模型文件（每个文件核对体积与 SHA256；不下载、不删除）。 */
  async verify(id: string): Promise<AsrModelVerifyResult> {
    const spec = this.spec(id);
    const dir = this.dir(spec.id);
    const files: AsrModelVerifyFile[] = [];
    for (const file of asrModelFiles(spec)) {
      const abs = path.join(dir, file.rel);
      const base = { rel: file.rel, path: abs, expectedSize: file.size, expectedSha256: file.sha256 };
      let size: number | undefined;
      try {
        size = (await fs.promises.stat(abs)).size;
      } catch {
        files.push({ ...base, state: 'missing' });
        continue;
      }
      if (size !== file.size) {
        files.push({ ...base, size, state: 'size' });
        continue;
      }
      let actual: string;
      try {
        actual = await sha256File(abs);
      } catch (error) {
        this.options.log?.('asr.local.verify', `本机转写模型 ${spec.label} 校验读取失败：${String(error)}`);
        files.push({ ...base, size, state: 'missing' });
        continue;
      }
      files.push({ ...base, size, sha256: actual, state: actual === file.sha256 ? 'ok' : 'sha256' });
    }
    const ok = files.length > 0 && files.every((file) => file.state === 'ok');
    this.options.log?.('asr.local.verify', `本机转写模型 ${spec.label} 校验${ok ? '通过' : '未通过'}（${dir}）`);
    return { id: spec.id, ok, dir, files };
  }

  /** 删除模型（先取消在途下载）。 */
  async remove(id: string): Promise<void> {
    const spec = this.spec(id);
    await this.cancel(spec.id);
    await this.removeFiles(spec);
    this.states.delete(spec.id);
    this.options.onChange?.(spec.id);
  }

  /** 插件卸载：取消全部在途下载。 */
  async dispose(): Promise<void> {
    await Promise.all([...this.tasks.keys()].map((id) => this.cancel(id)));
  }

  private async removeFiles(spec: AsrLocalModelSpec): Promise<void> {
    const dir = this.dir(spec.id);
    // 只删清单里的文件和它们的 .part（目录里别的东西不动），删空了再收掉目录
    for (const file of asrModelFiles(spec)) {
      await fs.promises.rm(path.join(dir, file.rel), { force: true });
      await fs.promises.rm(path.join(dir, `${file.rel}.part`), { force: true });
    }
    try {
      await fs.promises.rmdir(dir);
    } catch {
      // 目录不存在或还有别的文件：留着
    }
  }

  private onProgress(id: AsrModelId, startedAt: number, progress: ModelDownloadProgress): void {
    const { phase, receivedBytes, totalBytes, source, limitBytesPerSecond } = progress;
    const now = Date.now();
    const previous = this.states.get(id);
    const sample = this.speedSamples.get(id);
    let bytesPerSecond = previous?.bytesPerSecond;
    if (sample === undefined) {
      this.speedSamples.set(id, { at: now, bytes: receivedBytes });
    } else if (now - sample.at >= SPEED_WINDOW_MS) {
      bytesPerSecond = Math.max(0, Math.round(((receivedBytes - sample.bytes) * 1_000) / (now - sample.at)));
      this.speedSamples.set(id, { at: now, bytes: receivedBytes });
    }
    this.states.set(id, {
      phase,
      receivedBytes,
      totalBytes,
      source,
      ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
      ...(limitBytesPerSecond !== undefined ? { limitBytesPerSecond } : {}),
      startedAt,
      updatedAt: now,
    });
  }
}
