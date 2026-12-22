/**
 * 本机转写模型下载器：多源按序回退 + 每源有限次重试 + `.part` 断点续传 + 体积 / SHA256 校验 + 原子 rename + 进度回报。
 *
 * - 全程异步 I/O（流式写盘、流式算哈希），主线程不做整块同步读写（音频时钟红线）；
 * - 续传：大文件带 Range 请求，认 206 或带 Content-Range 的 200；带了 Range 却回 200 且没有 Content-Range 的，
 *   说不清 body 从哪开始，丢掉临时文件从头下；小文件（< 4MB）一律从头下（ModelScope 小文件的 Range 响应是坏的）；
 * - 重试：网络错误 / 5xx / 429 / 30 秒没数据才在同一源重试，4xx / 体积不符 / 哈希不符直接换源；
 * - 失败时 `.part` 保留，下次「下载」从断点接着下（哈希不符的除外，那份会被删掉）；
 * - 限速（maxBytesPerSecond，每块现查）：有语音会话进行时后台下载让路——令牌桶按块节流，读得慢 TCP 自然收窄窗口，
 *   不跟 O5 的音频流抢带宽；会话结束立刻恢复全速；
 * - 报错一律中文、带下载源主机名（面向排查的原文），同时带一个失败大类机器码
 *   （ModelDownloadFailureKind：连不上 / 证书 / 被拒 / 没这文件 / 源不可用 / 磁盘 / 清单不符），
 *   界面按机器码渲染本地化的「该怎么办」，原文作为细节另行展示——别去解析原文。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ModelDownloadFailureKind } from '@cpmo/protocol';
import type { AsrModelFile } from './local-models';

export interface ModelDownloadProgress {
  phase: 'downloading' | 'verifying';
  /** 全部文件已落盘的字节（含续传前已有的）。 */
  receivedBytes: number;
  totalBytes: number;
  /** 当前下载源主机名。 */
  source: string;
  /** 正在限速（字节/秒）；没限速时不出现。 */
  limitBytesPerSecond?: number;
}

export interface ModelDownloadOptions {
  dir: string;
  files: readonly AsrModelFile[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: ModelDownloadProgress) => void;
  /** 单源尝试次数（含首次）。 */
  attemptsPerSource?: number;
  /** 多久没收到数据判停滞（ms）。 */
  stallTimeoutMs?: number;
  /** 重试前等待（ms，按第几次重试线性递增）。 */
  retryDelayMs?: number;
  /** 模型目录所在卷的可用字节（测试注入；undefined = 查不到，跳过检查）。 */
  freeBytes?: (dir: string) => Promise<number | undefined>;
  /** 当前限速（字节/秒，每块现查；undefined / ≤0 = 不限速）。 */
  maxBytesPerSecond?: () => number | undefined;
}

/**
 * 下载失败。message 是面向排查的中文原文（带源主机名、字节数、底层错误码）；
 * kind 是给界面用的机器码（见 @cpmo/protocol model-download.ts），界面按它渲染本地化的指路文案。
 */
export class ModelDownloadError extends Error {
  constructor(message: string, readonly kind: ModelDownloadFailureKind = 'other') {
    super(message);
    this.name = 'ModelDownloadError';
  }
}

/** 下载失败的异常 → 失败大类（各模型 store 落进下载状态的 errorKind；不是下载器抛的异常按 other）。 */
export function downloadFailureKind(error: unknown): ModelDownloadFailureKind {
  return error instanceof ModelDownloadError ? error.kind : 'other';
}

/** 用户取消（删除模型 / 插件卸载）。 */
export class ModelDownloadAbortedError extends Error {
  constructor() {
    super('下载已取消');
    this.name = 'ModelDownloadAbortedError';
  }
}

/** 单源单次失败：retryable=false 时不再在本源重试，直接换下一个源。kind 参与汇总（aggregateKind）。 */
class SourceAttemptError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly kind: ModelDownloadFailureKind = 'other') {
    super(message);
  }
}

const DEFAULT_ATTEMPTS_PER_SOURCE = 3;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_500;
/** 磁盘余量：除了要下的字节再留这么多。 */
const DISK_HEADROOM_BYTES = 32 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 200;
/**
 * 小于这个体积的文件不续传、每次从头下：ModelScope 对非 LFS 小文件的 Range 请求会回 200 + 整文件的 Content-Length，
 * 却只发偏移之后的字节再断开（实测），续传只会写坏文件。大文件走 LFS CDN，206 正常。
 */
const RESUME_MIN_BYTES = 4 * 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;
const MB = 1024 * 1024;

async function sizeOf(file: string): Promise<number | undefined> {
  try {
    return (await fs.promises.stat(file)).size;
  } catch {
    return undefined;
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: HASH_CHUNK_BYTES })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function defaultFreeBytes(dir: string): Promise<number | undefined> {
  try {
    const stats = await fs.promises.statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

/** `bytes <start>-<end>/<total>`（total 可为 *）。 */
export function parseContentRange(header: string | null): { start: number; total: number | undefined } | undefined {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header?.trim() ?? '');
  if (!match) return undefined;
  return { start: Number(match[1]), total: match[3] === '*' ? undefined : Number(match[3]) };
}

function describeNetworkError(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  const detail = code ?? (typeof cause?.message === 'string' ? cause.message : error instanceof Error ? error.message : String(error));
  return `连接失败（${detail}）`;
}

/**
 * TLS / 证书类错误码：公司网络、杀毒软件或 VPN 做中间人时就是这些。
 * 与「连不上」分开报，因为用户要做的事完全不同（装信任证书 / 关掉中间人，而不是换网络）。
 */
const TLS_ERROR = /UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT(?:_LOCALLY)?)|SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_UNTRUSTED|ERR_TLS|ERR_SSL|SSL_ERROR|EPROTO/i;

/** 连不上：DNS、拒绝连接、重置、超时（被墙通常落在这里）。 */
const UNREACHABLE_ERROR = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ETIMEDOUT|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|socket hang up|fetch failed/i;

/** fetch / 流式读取抛出的异常 → 失败大类（看 cause.code，undici 只在 message 里说 fetch failed）。 */
export function classifyNetworkError(error: unknown): ModelDownloadFailureKind {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const text = [
    typeof cause?.code === 'string' ? cause.code : '',
    typeof cause?.message === 'string' ? cause.message : '',
    error instanceof Error ? error.message : String(error),
  ].join(' ');
  if (TLS_ERROR.test(text)) return 'tls';
  if (UNREACHABLE_ERROR.test(text)) return 'unreachable';
  return 'other';
}

/** HTTP 状态码 → 失败大类。 */
export function classifyHttpStatus(status: number): ModelDownloadFailureKind {
  if (status === 404 || status === 410) return 'notFound';
  if (status === 401 || status === 403 || status === 451) return 'blocked';
  if (status >= 500 || status === 429 || status === 408) return 'server';
  return 'other';
}

/**
 * 一个文件在所有源上的失败 → 对外报哪一类。
 *
 * - 全是 manifest（体积 / SHA256 对不上）才判 manifest：**每个源都和清单对不上 = 我们的清单过期了**，
 *   用户重试多少次都没用（2026-12-18 声纹模型即此类）；只有一个源这样则多半是那个源的镜像坏了，不该赖清单。
 * - 其余按「最能指路」的优先级取：证书 > 磁盘 > 连不上 > 被拒 > 源不可用 > 没这个文件。
 */
export function aggregateKind(kinds: readonly ModelDownloadFailureKind[]): ModelDownloadFailureKind {
  if (kinds.length === 0) return 'other';
  if (kinds.every((kind) => kind === 'manifest')) return 'manifest';
  for (const kind of ['tls', 'disk', 'unreachable', 'blocked', 'server', 'notFound'] as const) {
    if (kinds.includes(kind)) return kind;
  }
  return 'other';
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ModelDownloadAbortedError());
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done(): void {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      reject(new ModelDownloadAbortedError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 按清单下载全部文件到 dir（已齐的跳过）；全部就位才兑现，任一文件所有源都失败即抛 ModelDownloadError。 */
export async function downloadModelFiles(options: ModelDownloadOptions): Promise<void> {
  const { dir, files, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = Math.max(1, options.attemptsPerSource ?? DEFAULT_ATTEMPTS_PER_SOURCE);
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
  } catch (error) {
    throw new ModelDownloadError(`无法创建模型目录 ${dir}（${(error as NodeJS.ErrnoException).code ?? String(error)}）`, 'disk');
  }

  // 每个文件当前落盘字节（完成的算满，未完成的算 .part）
  const onDisk = new Map<string, number>();
  for (const file of files) {
    const finalSize = await sizeOf(path.join(dir, file.rel));
    const partSize = (await sizeOf(path.join(dir, `${file.rel}.part`))) ?? 0;
    onDisk.set(file.rel, finalSize === file.size ? file.size : Math.min(partSize, file.size));
  }
  const missingBytes = files.reduce((sum, file) => sum + file.size - (onDisk.get(file.rel) ?? 0), 0);
  if (missingBytes > 0) {
    const free = await (options.freeBytes ?? defaultFreeBytes)(dir);
    if (free !== undefined && free < missingBytes + DISK_HEADROOM_BYTES) {
      throw new ModelDownloadError(`磁盘空间不足：还需下载约 ${Math.ceil(missingBytes / MB)}MB，模型目录所在磁盘只剩约 ${Math.floor(free / MB)}MB（${dir}）`, 'disk');
    }
  }

  let lastReport = 0;
  const report = (phase: ModelDownloadProgress['phase'], source: string, force = false): void => {
    const now = Date.now();
    if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    const receivedBytes = [...onDisk.values()].reduce((sum, value) => sum + value, 0);
    const limit = currentLimit(options.maxBytesPerSecond);
    options.onProgress?.({ phase, receivedBytes, totalBytes, source, ...(limit !== undefined && phase === 'downloading' ? { limitBytesPerSecond: limit } : {}) });
  };
  const throttle = new Throttle(options.maxBytesPerSecond);
  // 先报一次落盘现状：续传时进度条从已有的部分起步，而不是从 0 跳过去
  const firstSource = files[0]?.sources[0];
  report('downloading', firstSource !== undefined ? new URL(firstSource).host : '', true);

  for (const file of files) {
    const target = path.join(dir, file.rel);
    if ((await sizeOf(target)) === file.size) continue;
    const part = `${target}.part`;
    // rel 可能带子目录（如 embedding 模型的 onnx/model_int8.onnx）：先建好父目录，否则 .part 打不开
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const failures: string[] = [];
    const kinds: ModelDownloadFailureKind[] = [];
    let installed = false;
    for (const url of file.sources) {
      const host = new URL(url).host;
      for (let attempt = 1; attempt <= attempts && !installed; attempt += 1) {
        if (signal?.aborted) throw new ModelDownloadAbortedError();
        try {
          await fetchToPart({ file, url, host, part, fetchImpl, signal, stallTimeoutMs, throttle, onBytes: (bytes) => {
            onDisk.set(file.rel, bytes);
            report('downloading', host);
          } });
          report('verifying', host, true);
          if ((await sha256File(part)) !== file.sha256) {
            await fs.promises.rm(part, { force: true });
            onDisk.set(file.rel, 0);
            throw new SourceAttemptError('文件 SHA256 校验不符（已删除，改从下一个源下载）', false, 'manifest');
          }
          await fs.promises.rename(part, target);
          onDisk.set(file.rel, file.size);
          report('downloading', host, true);
          installed = true;
        } catch (error) {
          if (error instanceof ModelDownloadAbortedError || signal?.aborted) throw new ModelDownloadAbortedError();
          const failure =
            error instanceof SourceAttemptError ? error : new SourceAttemptError(String((error as Error)?.message ?? error), true, classifyNetworkError(error));
          failures.push(`${host} 第 ${attempt} 次：${failure.message}`);
          kinds.push(failure.kind);
          if (!failure.retryable) break;
          if (attempt < attempts) await sleep(retryDelayMs * attempt, signal);
        }
      }
      if (installed) break;
    }
    if (!installed) {
      throw new ModelDownloadError(`${file.rel} 所有下载源都失败——${failures.join('；')}。已下载的部分会保留，重试时从断点续传`, aggregateKind(kinds));
    }
  }
}

function currentLimit(source: (() => number | undefined) | undefined): number | undefined {
  const limit = source?.();
  return limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

/**
 * 令牌桶限速：每秒补 limit 个令牌、桶容量 = limit（最多攒 1 秒的突发）；一块数据要的令牌不够就等差额。
 * 每块现查 limit：限速开 / 关 / 改值立即生效（关掉时桶清空，重新开限从满桶起）。
 */
export class Throttle {
  private tokens = 0;
  private last = 0;
  private active: number | undefined;

  constructor(private readonly limit: (() => number | undefined) | undefined, private readonly now: () => number = Date.now) {}

  /** 这一块（bytes）要等多久才能继续读（ms；0 = 不用等）。 */
  delayFor(bytes: number): number {
    const limit = currentLimit(this.limit);
    const now = this.now();
    if (limit === undefined) {
      this.active = undefined;
      return 0;
    }
    if (this.active !== limit) {
      this.active = limit;
      this.tokens = limit;
      this.last = now;
    }
    this.tokens = Math.min(limit, this.tokens + ((now - this.last) * limit) / 1_000);
    this.last = now;
    this.tokens -= bytes;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens * 1_000) / limit);
  }
}

interface FetchToPartOptions {
  file: AsrModelFile;
  url: string;
  host: string;
  part: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal | undefined;
  stallTimeoutMs: number;
  throttle: Throttle;
  onBytes: (bytesOnDisk: number) => void;
}

/** 从一个源把 .part 补到完整体积（不校验哈希）。失败抛 SourceAttemptError。 */
async function fetchToPart(options: FetchToPartOptions): Promise<void> {
  const { file, url, part } = options;
  let offset = (await sizeOf(part)) ?? 0;
  if (offset > file.size || (offset > 0 && file.size < RESUME_MIN_BYTES)) {
    await fs.promises.rm(part, { force: true });
    offset = 0;
  }
  if (offset === file.size) return; // 上次已下满、还没来得及校验
  const controller = new AbortController();
  let stalled = false;
  let stallTimer: NodeJS.Timeout | undefined;
  const disarm = (): void => {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    stallTimer = undefined;
  };
  const arm = (): void => {
    disarm();
    stallTimer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, options.stallTimeoutMs);
    stallTimer.unref?.();
  };
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  arm();
  try {
    let response: Response;
    try {
      response = await options.fetchImpl(url, { headers: offset > 0 ? { Range: `bytes=${offset}-` } : {}, signal: controller.signal, redirect: 'follow' });
    } catch (error) {
      throw new SourceAttemptError(
        stalled ? `${Math.round(options.stallTimeoutMs / 1000)} 秒没有响应` : describeNetworkError(error),
        true,
        stalled ? 'unreachable' : classifyNetworkError(error),
      );
    }
    arm();
    if (response.status === 416) {
      await fs.promises.rm(part, { force: true });
      throw new SourceAttemptError('续传位置无效（已清掉临时文件，重下）', true, 'other');
    }
    if (response.status !== 200 && response.status !== 206) {
      const retryable = response.status >= 500 || response.status === 429 || response.status === 408;
      throw new SourceAttemptError(`HTTP ${response.status}`, retryable, classifyHttpStatus(response.status));
    }
    const range = parseContentRange(response.headers.get('content-range'));
    if (range === undefined && response.status === 206) throw new SourceAttemptError('206 响应缺少 Content-Range', false, 'other');
    if (range?.total !== undefined && range.total !== file.size) {
      throw new SourceAttemptError(`上游文件体积与清单不符（清单 ${file.size} 字节，源上 ${range.total} 字节）`, false, 'manifest');
    }
    const start = range?.start ?? 0;
    if (range === undefined && offset > 0) {
      // 带了 Range 却回 200 且没有 Content-Range：说不清这份 body 从哪开始（见 RESUME_MIN_BYTES），丢掉临时文件从头下
      await fs.promises.rm(part, { force: true });
      throw new SourceAttemptError('该源不支持断点续传，改为从头下载', true, 'other');
    }
    const encoded = (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity';
    if (range === undefined && !encoded) {
      const length = Number(response.headers.get('content-length') ?? NaN);
      if (Number.isFinite(length) && length !== file.size) {
        throw new SourceAttemptError(`上游文件体积与清单不符（清单 ${file.size} 字节，源上 ${length} 字节）`, false, 'manifest');
      }
    }
    if (start !== 0 && start !== offset) {
      await fs.promises.rm(part, { force: true });
      throw new SourceAttemptError('续传位置与本地不一致（已清掉临时文件，重下）', true, 'other');
    }
    if (response.body === null) throw new SourceAttemptError('响应没有内容', true, 'other');
    // start=0：源不支持续传（或本来就从头下）——从头覆盖写
    let written = start;
    const handle = await fs.promises.open(part, start > 0 ? 'a' : 'w');
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        arm();
        if (written + chunk.byteLength > file.size) {
          throw new SourceAttemptError('上游返回的数据比清单里的文件大', false, 'manifest');
        }
        let done = 0;
        while (done < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, done, chunk.byteLength - done);
          done += bytesWritten;
        }
        written += chunk.byteLength;
        options.onBytes(written);
        // 限速：等令牌（等待期间不读 body，TCP 接收窗口自然收窄；停滞计时按等待重新起算）
        const wait = options.throttle.delayFor(chunk.byteLength);
        if (wait > 0) {
          disarm();
          await sleep(wait, options.signal);
          arm();
        }
      }
    } catch (error) {
      if (error instanceof SourceAttemptError) {
        if (!error.retryable) await fs.promises.rm(part, { force: true }).catch(() => undefined);
        throw error;
      }
      if (options.signal?.aborted) throw new ModelDownloadAbortedError();
      throw new SourceAttemptError(
        stalled ? `${Math.round(options.stallTimeoutMs / 1000)} 秒没有收到数据` : describeNetworkError(error),
        true,
        stalled ? 'unreachable' : classifyNetworkError(error),
      );
    } finally {
      await handle.close();
    }
    if (written !== file.size) throw new SourceAttemptError(`连接提前断开（${written}/${file.size} 字节），稍后续传`, true, 'unreachable');
  } finally {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}
