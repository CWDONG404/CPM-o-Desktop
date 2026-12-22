/**
 * 本机 Embedding 模型的盘上管理：是否齐备、下载（断点续传 + SHA256）、删除、进度。
 * 完全参照 asr/local-model-store.ts 模式；下载细节见 asr/local-download.ts（直接复用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EmbeddingLocalModelId, EmbeddingModelDownloadState } from '@cpmo/protocol';
import { ModelDownloadAbortedError, downloadFailureKind, downloadModelFiles, type ModelDownloadOptions } from '../asr/local-download';
import {
  EMBEDDING_LOCAL_MODELS,
  embeddingModelDir,
  embeddingModelFiles,
  embeddingModelInstalled,
  embeddingModelSizeBytes,
  type EmbeddingLocalModelSpec,
} from './local-models';

export interface EmbeddingModelStoreOptions {
  fetchImpl?: typeof fetch;
  download?: Pick<ModelDownloadOptions, 'attemptsPerSource' | 'stallTimeoutMs' | 'retryDelayMs' | 'freeBytes'>;
  catalog?: Readonly<Record<EmbeddingLocalModelId, EmbeddingLocalModelSpec>>;
  onChange?: (id: EmbeddingLocalModelId) => void;
  log?: (kind: string, message: string, data?: unknown) => void;
}

interface DownloadTask {
  controller: AbortController;
  done: Promise<void>;
}

const SPEED_WINDOW_MS = 1_000;

export class EmbeddingModelStore {
  private readonly tasks = new Map<EmbeddingLocalModelId, DownloadTask>();
  private readonly states = new Map<EmbeddingLocalModelId, EmbeddingModelDownloadState>();
  private readonly speedSamples = new Map<EmbeddingLocalModelId, { at: number; bytes: number }>();
  private readonly catalog: Readonly<Record<EmbeddingLocalModelId, EmbeddingLocalModelSpec>>;

  constructor(readonly root: string, private readonly options: EmbeddingModelStoreOptions = {}) {
    this.catalog = options.catalog ?? EMBEDDING_LOCAL_MODELS;
  }

  spec(id: string): EmbeddingLocalModelSpec {
    if (!Object.prototype.hasOwnProperty.call(this.catalog, id)) {
      throw new Error(`未知的本机 Embedding 模型：${id}（可选 ${Object.keys(this.catalog).join(' / ')}）`);
    }
    return this.catalog[id as EmbeddingLocalModelId];
  }

  dir(id: EmbeddingLocalModelId): string {
    return embeddingModelDir(this.root, this.catalog[id]);
  }

  installed(id: EmbeddingLocalModelId): boolean {
    return embeddingModelInstalled(this.root, this.catalog[id]);
  }

  downloading(id: EmbeddingLocalModelId): boolean {
    return this.tasks.has(id);
  }

  downloadState(id: EmbeddingLocalModelId): EmbeddingModelDownloadState {
    const total = embeddingModelSizeBytes(this.catalog[id]);
    return (
      this.states.get(id) ?? {
        phase: 'idle',
        receivedBytes: this.installed(id) ? total : 0,
        totalBytes: total,
      }
    );
  }

  download(id: string, options: { force?: boolean } = {}): void {
    const spec = this.spec(id);
    const specId = spec.id;
    if (this.tasks.has(specId)) return; // 已在下载
    if (options.force === true) {
      void this.removeFiles(spec).catch(() => undefined);
    }
    const controller = new AbortController();
    const dir = this.dir(specId);
    fs.mkdirSync(dir, { recursive: true });
    const startedAt = Date.now();
    const done = downloadModelFiles({
      dir,
      files: embeddingModelFiles(spec).map((f) => ({
        rel: f.rel,
        size: f.size,
        sha256: f.sha256,
        sources: f.sources,
      })),
      signal: controller.signal,
      fetchImpl: this.options.fetchImpl,
      onProgress: (p) => this.onProgress(specId, startedAt, p),
      ...this.options.download,
    })
      .then(() => {
        this.states.set(specId, {
          phase: 'idle',
          receivedBytes: embeddingModelSizeBytes(spec),
          totalBytes: embeddingModelSizeBytes(spec),
        });
        this.tasks.delete(specId);
        this.speedSamples.delete(specId);
        this.options.onChange?.(specId);
      })
      .catch((error: unknown) => {
        if (!(error instanceof ModelDownloadAbortedError)) {
          this.states.set(specId, {
            phase: 'error',
            receivedBytes: this.states.get(specId)?.receivedBytes ?? 0,
            totalBytes: embeddingModelSizeBytes(spec),
            error: error instanceof Error ? error.message : String(error),
            errorKind: downloadFailureKind(error),
          });
        }
        this.tasks.delete(specId);
        this.speedSamples.delete(specId);
        this.options.onChange?.(specId);
      });
    this.tasks.set(specId, { controller, done });
  }

  async cancel(id: EmbeddingLocalModelId): Promise<void> {
    const task = this.tasks.get(id);
    if (task === undefined) return;
    task.controller.abort();
    await task.done;
  }

  async remove(id: string): Promise<void> {
    const spec = this.spec(id);
    await this.cancel(spec.id);
    await this.removeFiles(spec);
    this.states.delete(spec.id);
    this.options.onChange?.(spec.id);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.tasks.keys()].map((id) => this.cancel(id)));
  }

  private async removeFiles(spec: EmbeddingLocalModelSpec): Promise<void> {
    const dir = this.dir(spec.id);
    for (const file of embeddingModelFiles(spec)) {
      await fs.promises.rm(path.join(dir, file.rel), { force: true });
      await fs.promises.rm(path.join(dir, `${file.rel}.part`), { force: true });
    }
    // 删空子目录
    for (const sub of ['onnx']) {
      try {
        await fs.promises.rmdir(path.join(dir, sub));
      } catch {
        // 非空或不存在
      }
    }
    try {
      await fs.promises.rmdir(dir);
    } catch {
      // 非空或不存在
    }
  }

  private onProgress(
    id: EmbeddingLocalModelId,
    startedAt: number,
    progress: { phase: string; receivedBytes: number; totalBytes: number; source: string },
  ): void {
    const { phase, receivedBytes, totalBytes, source } = progress;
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
      phase: phase as EmbeddingModelDownloadState['phase'],
      receivedBytes,
      totalBytes,
      source,
      ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
      startedAt,
      updatedAt: now,
    });
  }
}
