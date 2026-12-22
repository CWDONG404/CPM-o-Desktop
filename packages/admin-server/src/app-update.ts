/**
 * 版本检查与更新下载（GET /app/update、POST /app/update/download、GET /app/update/status 的实现）。
 *
 * 更新源（按渠道组织的静态文件，发布源由 app-info.ts 的 updateBase 决定）：
 *   `${base}/cpm-harness/<渠道>/latest.json?t=<ts>`
 *   渠道 = Go 风格 `GOOS-GOARCH`（darwin-arm64 / darwin-amd64 / linux-amd64 / linux-arm64 / windows-amd64）：
 *   桌面包用构建写进 app-version.json 的 channel，否则按本机推导（app-info.ts depotChannel）
 *   = {"version":"0.1.1","pubDate":"…","url":"<同目录文件名>","size":123,"sha256":"…","notes":"…"}
 * - url 是相对 latest.json 的文件名 → new URL(url, latestUrl) 转绝对；
 * - 有的对象存储对不存在的对象回 403（AccessDenied）而不是 404 → 两者都按「暂无发布」处理，不算错误；
 * - 版本比较：x.y.z（可带 v 前缀 / -预发布后缀），latest > current 才算有新版；
 * - 检查结果缓存 10 分钟（force 跳过缓存），并发检查合并为一次请求。
 *
 * 下载：写到 `<downloadsDir>/<文件名>.part`，边下边算 sha256，完成后与清单比对再改名；
 * 目标文件已存在且 sha 匹配直接复用。清单缺 sha256 拒绝下载（安装包必须可校验）。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { APP_PRODUCT, depotChannel, normalizeDepotChannel } from './app-info';

export const UPDATE_CHECK_CACHE_MS = 10 * 60_000;
export const UPDATE_CHECK_TIMEOUT_MS = 10_000;
/** 下载停滞超时（这么久一个字节都没收到就放弃；大包不设总时限）。 */
export const UPDATE_DOWNLOAD_STALL_MS = 60_000;
/**
 * 没有配置更新源时的说明（检查更新 / 下载更新共用）。更新源地址见 app-info.ts 的 PRODUCT_LINK_ENV：
 * 构建方没注入就没有这个能力，前端据 appInfo.updateBase 为空隐藏入口，这里是绕过前端直调接口时的回答。
 */
export const MSG_NO_UPDATE_SOURCE = '没有配置更新源（这个构建不提供自动更新），请到项目发布页手动下载新版本';

// ─── semver ──────────────────────────────────────────────

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/i;

export function parseSemver(raw: string): Semver | undefined {
  const match = SEMVER_RE.exec(raw.trim());
  if (match === null) return undefined;
  const prerelease =
    match[4] !== undefined ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

/** a<b 负、a=b 0、a>b 正；任一无法解析返回 undefined（调用方按「不比较」处理）。 */
export function compareSemver(a: string, b: string): number | undefined {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === undefined || right === undefined) return undefined;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  // 预发布版本低于同号正式版（1.0.0-beta < 1.0.0）；逐段比：数字段按数值、数字段 < 字母段、段少者小
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return (left.prerelease.length === 0 ? 1 : 0) - (right.prerelease.length === 0 ? 1 : 0);
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index++) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** latest 严格新于 current 才算有更新（解析失败 = 无更新）。 */
export function isNewerVersion(latest: string, current: string): boolean {
  const result = compareSemver(latest, current);
  return result !== undefined && result > 0;
}

// ─── latest.json ─────────────────────────────────────────

export interface LatestRelease {
  version: string;
  pubDate: string | null;
  notes: string;
  size: number | null;
  /** 小写十六进制；清单没给时为空串（下载会拒绝）。 */
  sha256: string;
  /** 绝对地址（清单里是同目录文件名）。 */
  url: string;
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function pickSize(record: Record<string, unknown>): number | null {
  for (const key of ['size', 'bytes']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return null;
}

/** 解析 latest.json（字段名兼容 pub_date / releaseNotes / checksum 等别名）；非法抛错。 */
export function parseLatestManifest(raw: unknown, latestUrl: string): LatestRelease {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('latest.json 不是 JSON 对象');
  const record = raw as Record<string, unknown>;
  const version = pickString(record, ['version']);
  if (version === '' || parseSemver(version) === undefined) {
    throw new Error(`latest.json 版本号无法识别：${String(record.version ?? '(缺失)')}`);
  }
  const rawUrl = pickString(record, ['url', 'file', 'filename']);
  if (rawUrl === '') throw new Error('latest.json 缺少 url');
  let url: URL;
  try {
    url = new URL(rawUrl, latestUrl);
  } catch {
    throw new Error(`latest.json 的 url 无法解析：${rawUrl}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`latest.json 的 url 协议不支持：${url.protocol}`);
  const sha256 = pickString(record, ['sha256', 'checksum']).toLowerCase().replace(/^sha256:/, '');
  if (sha256 !== '' && !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('latest.json 的 sha256 不是 64 位十六进制');
  const pubDate = pickString(record, ['pubDate', 'pub_date', 'publishedAt', 'published_at']);
  return {
    version,
    pubDate: pubDate !== '' ? pubDate : null,
    notes: pickString(record, ['notes', 'releaseNotes', 'release_notes', 'changelog']),
    size: pickSize(record),
    sha256,
    url: url.href,
  };
}

/** latest.json 地址（channel = depot 渠道名，见 depotChannel；ts 做缓存穿透参数：CDN/OBS 前面可能有缓存）。 */
export function latestManifestUrl(base: string, channel: string, ts: number): string {
  return `${base.replace(/\/+$/, '')}/${APP_PRODUCT}/${channel}/latest.json?t=${ts}`;
}

/**
 * 清单 url 里取不到文件名时的兜底扩展名（按渠道的操作系统段；正常情况下文件名一律取自清单，这里只是兜底，
 * 与打包脚本实际产物不一致也不影响下载与校验——sha256 校验的是内容，不看文件名）。
 */
const FALLBACK_INSTALLER_EXTENSIONS: Readonly<Record<string, string>> = {
  darwin: '.dmg',
  windows: '.exe',
  linux: '.tar.gz',
};

/**
 * 安装包落盘文件名：取 url 最后一段（解码 + 去路径分隔符）；取不到用 cpm-harness-<版本><扩展名>
 * （扩展名按渠道的操作系统段：darwin .dmg（缺省渠道也按它，与老行为一致）、windows .exe、linux .tar.gz，未知系统不带扩展名）。
 */
export function downloadFileName(url: string, version: string, channel = 'darwin-arm64'): string {
  let base = '';
  try {
    base = decodeURIComponent(path.posix.basename(new URL(url).pathname));
  } catch {
    base = '';
  }
  const safe = sanitizeFileName(base);
  if (safe !== '' && !safe.endsWith('.part')) return safe;
  const os = channel.split('-')[0] ?? '';
  return `${APP_PRODUCT}-${version.replace(/^v/i, '')}${FALLBACK_INSTALLER_EXTENSIONS[os] ?? ''}`;
}

/**
 * 文件名消毒：去掉路径分隔符/控制字符/前导点，限长 200。
 * 另把 Windows 文件名里不允许的 `< > " | ? *` 换成 `_`、去掉结尾的点（Windows 会静默吞掉结尾的点与空格）——
 * 各平台一个口径，免得同一个名字在 Windows 上写盘失败。
 */
export function sanitizeFileName(name: string): string {
  return name
    .replace(/[/\\:<>"|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .replace(/[.\s]+$/, '')
    .slice(0, 200);
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

// ─── 服务 ────────────────────────────────────────────────

export interface UpdateCheckResult {
  current: string;
  latest: LatestRelease | null;
  hasUpdate: boolean;
  /** ISO 时间。 */
  checkedAt: string;
  /** 实际请求的 latest.json（排障用）。 */
  source: string;
  error?: string;
}

export type UpdateDownloadState = 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';

export interface UpdateDownloadStatus {
  state: UpdateDownloadState;
  version: string | null;
  received: number;
  total: number;
  file: string | null;
  error: string | null;
}

/** 业务冲突（没有新版本 / 清单不可校验 / 正在安装…）：路由映射 409。 */
export class UpdateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateConflictError';
  }
}

export interface UpdateServiceOptions {
  currentVersion: string;
  base: string;
  downloadsDir: string;
  /**
   * depot 渠道（构建写进 app-version.json 的 channel；形状不对或缺省时按 platform/arch 推导，见 depotChannel）。
   * 源码运行的 'source' 不是渠道，同样回落推导。
   */
  channel?: string;
  /** 测试注入：推导渠道用的平台 / 架构（缺省 process.platform / process.arch）。 */
  platform?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheMs?: number;
  timeoutMs?: number;
  stallMs?: number;
}

const IDLE_STATUS: UpdateDownloadStatus = { state: 'idle', version: null, received: 0, total: 0, file: null, error: null };

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return cause instanceof Error && cause.message !== '' && !error.message.includes(cause.message)
      ? `${error.message}（${cause.message}）`
      : error.message;
  }
  return String(error);
}

export class UpdateService {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  /** 本机对应的 depot 渠道（latest.json 所在目录）。 */
  readonly channel: string;
  private cache: { at: number; result: UpdateCheckResult } | undefined;
  private inflight: Promise<UpdateCheckResult> | undefined;
  private download: UpdateDownloadStatus = { ...IDLE_STATUS };
  private task: Promise<void> | undefined;
  private abort: AbortController | undefined;

  constructor(private readonly options: UpdateServiceOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.channel =
      normalizeDepotChannel(options.channel) ?? depotChannel(options.platform ?? process.platform, options.arch ?? process.arch);
  }

  get currentVersion(): string {
    return this.options.currentVersion;
  }

  /** 检查更新（缓存 10 分钟；force 跳过缓存；并发合并）。永不抛错：失败落在 result.error。 */
  async check(force = false): Promise<UpdateCheckResult> {
    const cacheMs = this.options.cacheMs ?? UPDATE_CHECK_CACHE_MS;
    if (!force && this.cache !== undefined && this.now() - this.cache.at < cacheMs) return this.cache.result;
    if (this.inflight !== undefined) return this.inflight;
    this.inflight = this.fetchLatest()
      .then((result) => {
        this.cache = { at: this.now(), result };
        return result;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }

  private async fetchLatest(): Promise<UpdateCheckResult> {
    const current = this.options.currentVersion;
    // 没有配置更新源（base 空）：不拼 URL、不发请求，直接如实回「没有更新源」。
    // 空 base 拼出来的是相对路径，fetch 会抛「Failed to parse URL」，那条报错解释不了真正的原因。
    if (this.options.base.trim() === '') {
      return {
        current,
        source: '',
        checkedAt: new Date(this.now()).toISOString(),
        latest: null,
        hasUpdate: false,
        error: MSG_NO_UPDATE_SOURCE,
      };
    }
    const source = latestManifestUrl(this.options.base, this.channel, this.now());
    const base = { current, source, checkedAt: new Date(this.now()).toISOString() };
    const timeoutMs = this.options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
    try {
      const response = await this.fetchImpl(source, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      // depot（OBS）对不存在的对象回 403 AccessDenied：按「暂无发布」处理
      if (response.status === 403 || response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { ...base, latest: null, hasUpdate: false };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ...base, latest: null, hasUpdate: false, error: `更新源返回 HTTP ${response.status}` };
      }
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        return { ...base, latest: null, hasUpdate: false, error: 'latest.json 不是合法 JSON' };
      }
      const latest = parseLatestManifest(json, source);
      return { ...base, latest, hasUpdate: isNewerVersion(latest.version, current) };
    } catch (error) {
      const name = (error as Error | null)?.name;
      const message =
        name === 'TimeoutError' || name === 'AbortError'
          ? `检查更新超时（${Math.round(timeoutMs / 1000)} 秒无响应）`
          : `检查更新失败：${errorMessage(error)}`;
      return { ...base, latest: null, hasUpdate: false, error: message };
    }
  }

  status(): UpdateDownloadStatus {
    // 下好的安装包被用户从「下载」里删了：退回 idle，界面重新给「下载更新」
    if (this.download.state === 'ready' && (this.download.file === null || !fs.existsSync(this.download.file))) {
      this.download = { ...IDLE_STATUS };
    }
    return { ...this.download };
  }

  /** 下载完成且校验通过的安装包（install 前置）。 */
  readyDownload(): { file: string; version: string } | undefined {
    const { state, file, version } = this.download;
    if ((state === 'ready' || state === 'installing') && file !== null && version !== null && fs.existsSync(file)) {
      return { file, version };
    }
    return undefined;
  }

  markInstalling(): void {
    if (this.download.state === 'ready') this.download = { ...this.download, state: 'installing', error: null };
  }

  /** 自动安装失败回落：状态回到 ready（安装包仍在，可改走「打开安装包」）。 */
  markReady(): void {
    if (this.download.state === 'installing') this.download = { ...this.download, state: 'ready' };
  }

  /**
   * 开始后台下载最新版本（立即返回当前状态，进度走 status() 轮询）。
   * 正在下载/校验/安装时幂等返回；没有新版本、清单缺 sha256 抛 UpdateConflictError。
   */
  async startDownload(): Promise<UpdateDownloadStatus> {
    const busy: UpdateDownloadState[] = ['downloading', 'verifying', 'installing'];
    if (busy.includes(this.download.state)) return this.status();
    const check = await this.check(false);
    if (check.latest === null) {
      throw new UpdateConflictError(check.error ?? '更新源暂无发布版本');
    }
    if (!check.hasUpdate) throw new UpdateConflictError(`当前已是最新版本（${check.current}）`);
    const latest = check.latest;
    if (latest.sha256 === '') throw new UpdateConflictError('发布清单缺少 sha256，无法校验安装包，已拒绝下载');
    if (this.readyDownload()?.version === latest.version) return this.status();
    const target = path.join(this.options.downloadsDir, downloadFileName(latest.url, latest.version, this.channel));
    this.download = {
      state: fs.existsSync(target) ? 'verifying' : 'downloading',
      version: latest.version,
      received: 0,
      total: latest.size ?? 0,
      file: target,
      error: null,
    };
    this.task = this.runDownload(latest, target).catch((error: unknown) => {
      this.download = { ...this.download, state: 'error', error: errorMessage(error) };
    });
    return this.status();
  }

  /** 等后台任务结束（测试用）。 */
  async settle(): Promise<void> {
    await this.task;
  }

  /** 中止进行中的下载（进程退出时调用）。 */
  cancel(): void {
    this.abort?.abort(new Error('下载已取消'));
  }

  private async runDownload(latest: LatestRelease, target: string): Promise<void> {
    // 同名文件已在「下载」里且 sha 对得上：直接复用（重复点下载 / 上次下完没装）
    if (fs.existsSync(target)) {
      const existing = await sha256OfFile(target).catch(() => '');
      if (existing === latest.sha256) {
        const size = fs.statSync(target).size;
        this.download = { ...this.download, state: 'ready', received: size, total: size };
        return;
      }
      this.download = { ...this.download, state: 'downloading' };
    }
    await fs.promises.mkdir(this.options.downloadsDir, { recursive: true });
    const part = `${target}.part`;
    const controller = new AbortController();
    this.abort = controller;
    const stallMs = this.options.stallMs ?? UPDATE_DOWNLOAD_STALL_MS;
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = (): void => {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(new Error(`下载停滞超过 ${Math.round(stallMs / 1000)} 秒`)), stallMs);
      stallTimer.unref?.();
    };
    armStall();
    try {
      const response = await this.fetchImpl(latest.url, { signal: controller.signal });
      if (!response.ok || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`下载失败：HTTP ${response.status}`);
      }
      const length = Number(response.headers.get('content-length'));
      const total = Number.isFinite(length) && length > 0 ? length : latest.size ?? 0;
      this.download = { ...this.download, total, received: 0 };
      const hash = createHash('sha256');
      let received = 0;
      const meter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          hash.update(chunk);
          received += chunk.length;
          this.download.received = received;
          armStall();
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream),
        meter,
        fs.createWriteStream(part),
        { signal: controller.signal },
      );
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      this.download = { ...this.download, state: 'verifying', received, total: total > 0 ? total : received };
      if (latest.size !== null && received !== latest.size) {
        throw new Error(`安装包大小不符：清单 ${latest.size} 字节，实际 ${received} 字节`);
      }
      if (hash.digest('hex') !== latest.sha256) {
        throw new Error('安装包 sha256 与发布清单不一致（下载损坏或被篡改），已删除');
      }
      await fs.promises.rename(part, target);
      this.download = { ...this.download, state: 'ready' };
    } catch (error) {
      await fs.promises.rm(part, { force: true }).catch(() => undefined);
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error;
    } finally {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      if (this.abort === controller) this.abort = undefined;
    }
  }
}
