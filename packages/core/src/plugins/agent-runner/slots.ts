/**
 * 并发闸（全局 maxConcurrent，超出 FIFO 排队，排队中可取消）与工作目录解析（任务工作区内的相对子目录）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { insideDir } from './path-safety';

interface Waiter {
  taskId: string;
  /** 子智能体运行 id（查排队位置用；缺省 = 不可按运行查）。 */
  runId?: string;
  grant: () => void;
  reject: (reason: Error) => void;
}

export class RunCancelledError extends Error {
  override name = 'RunCancelledError';
}

export class RunSlots {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly limit: () => number) {}

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  /**
   * 取得一个运行名额（返回幂等的释放函数）。满额时排队；onQueued 报告前面还有几个。
   * signal 触发或 cancelTask 命中时以 RunCancelledError 拒绝。
   */
  acquire(taskId: string, signal?: AbortSignal, onQueued?: (ahead: number) => void, runId?: string): Promise<() => void> {
    if (signal?.aborted === true) return Promise.reject(new RunCancelledError('已取消'));
    if (this.active < Math.max(1, this.limit()) && this.queue.length === 0) return Promise.resolve(this.take());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        taskId,
        ...(runId !== undefined ? { runId } : {}),
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.take());
        },
        reject: (reason) => {
          signal?.removeEventListener('abort', onAbort);
          reject(reason);
        },
      };
      const onAbort = (): void => this.drop(waiter, new RunCancelledError('已取消（排队中）'));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
      onQueued?.(this.queue.length - 1 + this.active);
    });
  }

  /** 排队中的运行前面还有几个（运行中的 + 排在它前面的）；不在队里返回 undefined。 */
  queueAhead(runId: string): number | undefined {
    const index = this.queue.findIndex((waiter) => waiter.runId === runId);
    return index < 0 ? undefined : this.active + index;
  }

  /** 撤掉某任务全部排队中的运行。 */
  cancelTask(taskId: string): number {
    const hits = this.queue.filter((waiter) => waiter.taskId === taskId);
    for (const waiter of hits) this.drop(waiter, new RunCancelledError('已取消（排队中）'));
    return hits.length;
  }

  private take(): () => void {
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.pump();
    };
  }

  private drop(waiter: Waiter, reason: Error): void {
    const index = this.queue.indexOf(waiter);
    if (index < 0) return;
    this.queue.splice(index, 1);
    waiter.reject(reason);
  }

  private pump(): void {
    while (this.queue.length > 0 && this.active < Math.max(1, this.limit())) this.queue.shift()?.grant();
  }
}

export type WorkdirResolution = { ok: true; dir: string; rel: string } | { ok: false; error: string };

function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 一段路径必须是真目录（不是符号链接、不是文件）；不存在则建（mkdir 不跟随链接：同名的悬空链接会 EEXIST 落到下面的检查）。 */
function ensureRealDir(p: string, shown: string): string | undefined {
  let stat = lstatOrUndefined(p);
  if (stat === undefined) {
    try {
      fs.mkdirSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return `workdir 无法创建（${shown}）：${String((error as Error).message).slice(0, 120)}`;
    }
    stat = lstatOrUndefined(p);
  }
  if (stat?.isSymbolicLink() === true) return `workdir 不能经过符号链接（${shown}）：链接可能指向任务工作区之外`;
  if (stat?.isDirectory() !== true) return `workdir 路径上有同名的非目录（${shown}）`;
  return undefined;
}

/**
 * 工作目录：任务工作区内的相对子目录（自动创建）；绝对路径 / 越出工作区 / 控制字符一律拒绝。
 * 从工作区根逐段 lstat：任何一段是符号链接（哪怕指向工作区内）或非目录都拒绝——子智能体之前建的链接不能把下一个
 * 子智能体的工作目录（即它「工作区内读写自动放行」的范围）带到工作区外面。
 */
export function resolveWorkdir(workspace: string, requested: string | undefined): WorkdirResolution {
  const raw = (requested ?? '').trim();
  try {
    const rootError = ensureRealDir(workspace, '任务工作区');
    if (rootError !== undefined) return { ok: false, error: rootError };
    if (raw === '' || raw === '.' || raw === './') return { ok: true, dir: workspace, rel: '.' };
    if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'workdir 不能含控制字符' };
    if (path.isAbsolute(raw) || raw.startsWith('~')) return { ok: false, error: `workdir 必须是任务工作区内的相对路径（收到：${raw.slice(0, 80)}）` };
    const dir = path.resolve(workspace, raw);
    const rel = path.relative(workspace, dir);
    if (rel === '') return { ok: true, dir: workspace, rel: '.' };
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: `workdir 不能越出任务工作区：${raw.slice(0, 80)}` };
    const segments = rel.split(path.sep);
    if (segments.includes('.cpm-agent')) return { ok: false, error: 'workdir 不能指向 .cpm-agent（运行日志目录）' };
    let current = workspace;
    for (const segment of segments) {
      current = path.join(current, segment);
      const error = ensureRealDir(current, path.relative(workspace, current));
      if (error !== undefined) return { ok: false, error };
    }
    if (!insideDir(dir, workspace)) return { ok: false, error: `workdir 不能越出任务工作区：${raw.slice(0, 80)}` };
    return { ok: true, dir, rel };
  } catch (error) {
    return { ok: false, error: `workdir 检查失败：${String((error as Error).message).slice(0, 160)}` };
  }
}
