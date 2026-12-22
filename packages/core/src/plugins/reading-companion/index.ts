/**
 * reading-companion 插件 —— 浏览器伴读：起本机 WS 服务，等自研 Chrome 扩展连入（设计说明 docs/reading-companion.md，契约 @cpmo/protocol reading-companion.ts）。
 *
 * - **默认关**（`reading-companion.enabled=false`）：关着时不监听任何端口；`request()` 直接拒（code=disabled）。
 * - 只绑 127.0.0.1；连入要带令牌（`?token=`，常量时间比较），Origin 只认浏览器扩展（网页脚本连本机端口一律 4003）；
 *   令牌首次启用时自动生成（32 位十六进制，secret 配置）。
 * - 单连接：新扩展连入顶掉旧的（4002）；扩展每 20 s 一次 ping，45 s 没收到任何消息判死（半开连接）。
 * - `request(action,args)`：断线但近期在线（MV3 service worker 被回收、正在重连）时先等 12 s 宽限再发；失败一律抛带机器码的
 *   ReadingCompanionError，给模型 / 用户看的话在调用方（工具结果 / 界面）渲染。
 * - 扩展事件（用户点气泡「下一步 / 结束 / 知道了」、页面跳转）经 `onEvent()` 分发——interaction-bridge 据此注入语音会话。
 * - 后台 page_tour_prepare 备好的讲解剧本暂存在这里（`setPreparedTour`），前台 page_tour start 不带编号时取用。
 * - 「导出扩展」：把随包的 extension/ 目录写到 <下载目录>/cpmo-reading-companion/，端口 / 令牌写进 config.js。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Context } from 'cordis';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import {
  READING_COMPANION_CLOSE,
  READING_COMPANION_DEFAULT_PORT,
  READING_COMPANION_EXPORT_DIR,
  READING_COMPANION_EXTENSION_ERROR_CODES,
  READING_COMPANION_NAMESPACE,
  type ReadingCompanionAction,
  type ReadingCompanionErrorCode,
  type ReadingCompanionEvent,
  type ReadingCompanionExportResult,
  type ReadingCompanionExtensionErrorCode,
  type ReadingCompanionGateway,
  type ReadingCompanionListenError,
  type ReadingCompanionStatus,
  type ReadingCompanionTourStep,
} from '@cpmo/protocol';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import type {} from '../../services/trace-log';

/** 请求缺省时限（扩展执行 + 往返）。 */
export const READING_COMPANION_REQUEST_TIMEOUT_MS = 15_000;
/** 「近期在线」窗口：MV3 SW 被回收 → 心跳停 → 断链 → alarm 唤醒重连，整个断档最长约 90 s，期间扩展其实好好装着。 */
export const READING_COMPANION_RECENT_ALIVE_MS = 10 * 60_000;
/** 断线宽限：请求撞上重连窗口时先等它回来。 */
export const READING_COMPANION_RECONNECT_GRACE_MS = 12_000;
/** 半开连接判死：扩展 20 s 一次 ping，这么久没收到任何消息即断。 */
export const READING_COMPANION_STALE_MS = 45_000;
/** 端口被占时的重试间隔。 */
export const READING_COMPANION_LISTEN_RETRY_MS = 30_000;
/** 后台备好的剧本多久内有效（过期就当没有，前台 start 走自动排步）。 */
export const READING_COMPANION_PREPARED_TOUR_TTL_MS = 30 * 60_000;
/** 剧本步数上限（与扩展一致）。 */
export const READING_COMPANION_MAX_TOUR_STEPS = 12;

/** 令牌：留空（未生成）或 16–128 位 URL 安全字符（会原样写进扩展的 config.js 字符串字面量）。 */
const TOKEN_PATTERN = /^$|^[A-Za-z0-9_-]{16,128}$/;
/** 只认浏览器扩展的 Origin（无 Origin 的本机客户端凭令牌）。 */
const EXTENSION_ORIGIN_PATTERN = /^(chrome-extension|moz-extension|safari-web-extension|extension):\/\//i;
/** 扩展目录（构建时拷到 dist/plugins/reading-companion/extension）。 */
const EXTENSION_SOURCE_DIR = path.join(__dirname, 'extension');
/** 导出目录里的标记文件：只有带它的目录才会被「重新导出」整个替换（防误删用户同名目录）。 */
const EXPORT_MARKER = '.cpmo-reading-companion';

export const readingCompanionConfigSpec = defineConfigSpec({
  namespace: READING_COMPANION_NAMESPACE,
  label: '浏览器伴读',
  description: '连接本机 Chrome 里的伴读扩展：语音模型边讲边在你自己的网页上高亮、分步导览；后台可读长文、翻译、代操作。默认关闭。',
  blankMeansUnset: ['token'],
  schema: z.object({
    enabled: z.boolean(),
    port: z.number().int().min(1024).max(65535),
    token: z.string().regex(TOKEN_PATTERN, '令牌只能是 16–128 位字母、数字、下划线或连字符'),
    pageTurnWaitMaxMs: z.number().int().min(0).max(120_000),
  }),
  defaults: { enabled: false, port: READING_COMPANION_DEFAULT_PORT, token: '', pageTurnWaitMaxMs: 45_000 },
  uiHints: {
    enabled: {
      label: '启用',
      help: '开启后在 127.0.0.1 的伴读端口等 Chrome 扩展连入（令牌鉴权，只认浏览器扩展）。关闭 = 不监听任何端口，伴读工具回「未启用」。「设置 › 浏览器伴读」里的「启用浏览器伴读」开关会连同前台工具一起打开它；后台工具是同一处（也可在能力页）的可选开关。',
      tier: 'common',
    },
    port: {
      label: '端口',
      help: '扩展连接的本机端口（只绑 127.0.0.1）。改了要重新导出扩展，并在 chrome://extensions 里点「重新加载」。',
      tier: 'advanced',
    },
    token: {
      label: '连接令牌',
      help: '扩展连入时必须带的令牌；首次启用时自动生成。改了要重新导出扩展。',
      tier: 'advanced',
      secret: true,
    },
    pageTurnWaitMaxMs: {
      label: '翻页最长等待（ms）',
      help: '高亮 / 导览翻页前先等上一段口播播完，最多等这么久；0 = 不等。',
      tier: 'advanced',
    },
  },
});

/** 请求失败（机器码 + 细节；细节只进日志 / 排障，不直接给用户看）。 */
export class ReadingCompanionError extends Error {
  constructor(
    readonly code: ReadingCompanionErrorCode,
    readonly detail?: string,
  ) {
    super(detail !== undefined && detail !== '' ? `${code}: ${detail}` : code);
    this.name = 'ReadingCompanionError';
  }
}

export function isReadingCompanionError(error: unknown): error is ReadingCompanionError {
  return error instanceof ReadingCompanionError;
}

const EXTENSION_ERROR_SET: ReadonlySet<string> = new Set(READING_COMPANION_EXTENSION_ERROR_CODES);

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** 连入是否放行：令牌对、Origin 是扩展或没有 Origin（本机客户端）。导出供单测。 */
export function admitConnection(
  request: Pick<IncomingMessage, 'url' | 'headers'>,
  token: string,
): 'ok' | 'bad_token' | 'forbidden_origin' {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin !== '' && !EXTENSION_ORIGIN_PATTERN.test(origin)) return 'forbidden_origin';
  let given: string | null = null;
  try {
    given = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('token');
  } catch {
    given = null;
  }
  if (token === '' || given === null || !constantTimeEqual(given, token)) return 'bad_token';
  return 'ok';
}

/** 剧本步：编号是正整数、讲解一句话；坏步丢弃，超上限截断。导出供单测 / 后台工具复用。 */
export function normalizeTourSteps(raw: unknown): ReadingCompanionTourStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: ReadingCompanionTourStep[] = [];
  for (const item of raw) {
    if (steps.length >= READING_COMPANION_MAX_TOUR_STEPS) break;
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const block = typeof record.block === 'number' ? record.block : typeof record.block === 'string' ? Number(record.block) : NaN;
    const note = typeof record.note === 'string' ? record.note.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    const text = typeof record.text === 'string' ? record.text.trim().slice(0, 200) : '';
    const step: ReadingCompanionTourStep = {};
    if (Number.isInteger(block) && block > 0) step.block = block;
    if (text !== '') step.text = text;
    if (step.block === undefined && step.text === undefined) continue;
    if (note !== '') step.note = note;
    steps.push(step);
  }
  return steps;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export interface ReadingCompanionRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadingCompanionPluginOptions {
  /** 测试注入：扩展源目录（缺省 = 本插件目录下的 extension/）。 */
  extensionDir?: string;
  /** 测试注入：时钟。 */
  now?: () => number;
}

export class ReadingCompanionCenter extends ConfigurablePlugin<typeof readingCompanionConfigSpec.schema> implements ReadingCompanionGateway {
  private server: WebSocketServer | undefined;
  /** 正在监听的端口（重配端口时据此判断要不要重起）。 */
  private serverPort: number | undefined;
  private listening = false;
  private listenError: ReadingCompanionListenError | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private client: WebSocket | undefined;
  private browser = '';
  private extensionVersion = '';
  private lastSeenAt = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: ReadingCompanionEvent) => void>();
  /** 等扩展连上的挂起者（断线宽限）。 */
  private readonly connectWaiters = new Set<() => void>();
  private prepared: { steps: ReadingCompanionTourStep[]; at: number } | undefined;
  private disposed = false;
  private readonly extensionDir: string;
  private readonly now: () => number;

  constructor(ctx: Context, options: ReadingCompanionPluginOptions = {}) {
    super(ctx, readingCompanionConfigSpec);
    this.extensionDir = options.extensionDir ?? EXTENSION_SOURCE_DIR;
    this.now = options.now ?? Date.now;
  }

  // ── 生命周期 ──

  /** 按当前配置收敛：关 → 停服务；开 → 确保令牌、按端口起服务（端口变了重起）。 */
  reconcile(): void {
    if (this.disposed) return;
    if (!this.enabled) {
      this.stopServer('disabled');
      return;
    }
    if (this.config.token === '') {
      // 首次启用生成令牌；写配置会再触发一次 onConfigChanged → reconcile（那时令牌已在）
      this.ensureToken();
      return;
    }
    if (this.server !== undefined && this.serverPort === this.config.port) return;
    this.stopServer('reconfigured');
    this.startServer(this.config.port);
  }

  protected override onConfigChanged(): void {
    // 令牌换了：在线的扩展用的是旧令牌，踢掉让它按新令牌重连（导出的新扩展会带上）
    if (this.client !== undefined && this.config.token !== '' && this.currentToken !== this.config.token) {
      this.dropClient(READING_COMPANION_CLOSE.badToken, 'token changed');
    }
    this.currentToken = this.config.token;
    this.reconcile();
  }

  private currentToken = '';

  /** 令牌（缺了就生成并写进配置）。 */
  ensureToken(): string {
    const existing = this.config.token;
    if (existing !== '') return existing;
    const token = crypto.randomBytes(16).toString('hex');
    this.ctx.configCenter.set(READING_COMPANION_NAMESPACE, 'token', token);
    return token;
  }

  private startServer(port: number): void {
    this.listenError = undefined;
    this.currentToken = this.config.token;
    let server: WebSocketServer;
    try {
      server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 4 * 1024 * 1024 });
    } catch (error) {
      this.onListenFailure(port, error);
      return;
    }
    this.server = server;
    this.serverPort = port;
    server.on('listening', () => {
      if (this.server !== server) return;
      this.listening = true;
      this.log(`监听 127.0.0.1:${port}`);
    });
    server.on('error', (error) => {
      if (this.server !== server) return;
      this.onListenFailure(port, error);
    });
    server.on('connection', (ws, request) => this.onConnection(ws, request));
    this.watchdog ??= setInterval(() => this.checkStale(), 15_000);
    this.watchdog.unref?.();
  }

  private onListenFailure(port: number, error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    this.listenError = code === 'EADDRINUSE' ? 'port_in_use' : 'listen_failed';
    this.log(`端口 ${port} 监听失败（${code ?? String(error).slice(0, 120)}），${READING_COMPANION_LISTEN_RETRY_MS / 1000} s 后重试`);
    const server = this.server;
    this.server = undefined;
    this.serverPort = undefined;
    this.listening = false;
    try {
      server?.close();
    } catch {
      // 已不可用
    }
    if (this.retryTimer === undefined && !this.disposed) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.reconcile();
      }, READING_COMPANION_LISTEN_RETRY_MS);
      this.retryTimer.unref?.();
    }
  }

  private stopServer(reason: string): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.watchdog !== undefined) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    this.failAll(new ReadingCompanionError(reason === 'disabled' ? 'disabled' : 'disconnected', reason));
    if (this.client !== undefined) {
      try {
        this.client.close(1001, reason);
      } catch {
        // 已断
      }
      this.client = undefined;
    }
    const server = this.server;
    this.server = undefined;
    this.serverPort = undefined;
    this.listening = false;
    if (reason === 'disabled') this.listenError = undefined;
    if (server !== undefined) {
      for (const socket of server.clients) socket.terminate();
      server.close();
      this.log(`停止监听（${reason}）`);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopServer('disposed');
    this.listeners.clear();
    for (const waiter of this.connectWaiters) waiter();
    this.connectWaiters.clear();
  }

  // ── 连接 ──

  private onConnection(ws: WebSocket, request: IncomingMessage): void {
    const verdict = admitConnection(request, this.config.token);
    if (verdict !== 'ok') {
      ws.close(verdict === 'forbidden_origin' ? READING_COMPANION_CLOSE.forbiddenOrigin : READING_COMPANION_CLOSE.badToken, verdict);
      this.log(`拒绝连入（${verdict}）`);
      return;
    }
    if (this.client !== undefined) this.dropClient(READING_COMPANION_CLOSE.replaced, 'replaced');
    this.client = ws;
    this.lastSeenAt = this.now();
    ws.on('message', (data) => {
      this.lastSeenAt = this.now();
      this.onMessage(String(data));
    });
    ws.on('close', () => {
      if (this.client !== ws) return;
      this.client = undefined;
      this.browser = '';
      this.failAll(new ReadingCompanionError('disconnected'));
    });
    // ws 无监听时会把 socket 错误抛成进程级异常；错误之后必跟 close，这里只记一行
    ws.on('error', (error) => this.log(`连接错误：${String(error).slice(0, 160)}`));
  }

  private dropClient(code: number, reason: string): void {
    const client = this.client;
    if (client === undefined) return;
    this.client = undefined;
    this.browser = '';
    this.failAll(new ReadingCompanionError('disconnected', reason));
    try {
      client.close(code, reason);
    } catch {
      // 已断
    }
  }

  private checkStale(): void {
    if (this.client === undefined || this.now() - this.lastSeenAt <= READING_COMPANION_STALE_MS) return;
    const client = this.client;
    this.client = undefined;
    this.browser = '';
    this.failAll(new ReadingCompanionError('disconnected', 'heartbeat timeout'));
    try {
      client.terminate();
    } catch {
      // 已断
    }
    this.log('扩展心跳超时，断开');
  }

  private onMessage(raw: string): void {
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== 'object') return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    switch (frame.type) {
      case 'hello': {
        this.browser = typeof frame.ua === 'string' ? frame.ua.slice(0, 200) : '';
        this.extensionVersion = typeof frame.version === 'string' ? frame.version.slice(0, 40) : '';
        this.log(`扩展已连接（v${this.extensionVersion || '?'}）`);
        for (const waiter of [...this.connectWaiters]) waiter();
        this.dispatch({ name: 'connected', browser: this.browser });
        return;
      }
      case 'result': {
        if (typeof frame.id !== 'number') return;
        const waiter = this.pending.get(frame.id);
        if (waiter === undefined) return;
        this.pending.delete(frame.id);
        waiter.cleanup();
        if (frame.ok === true) {
          waiter.resolve(frame.data);
          return;
        }
        const error = (frame.error ?? {}) as { code?: unknown; message?: unknown };
        const code = typeof error.code === 'string' && EXTENSION_ERROR_SET.has(error.code) ? (error.code as ReadingCompanionExtensionErrorCode) : 'script_error';
        waiter.reject(new ReadingCompanionError(code, typeof error.message === 'string' ? error.message.slice(0, 300) : undefined));
        return;
      }
      case 'event': {
        const event = toEvent(frame.name, frame.data);
        if (event !== undefined) this.dispatch(event);
        return;
      }
      default:
        // ping 等：只刷新存活时间
        return;
    }
  }

  private dispatch(event: ReadingCompanionEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.log(`事件订阅方出错：${String(error).slice(0, 160)}`);
      }
    }
  }

  private failAll(error: ReadingCompanionError): void {
    for (const [, waiter] of this.pending) {
      waiter.cleanup();
      waiter.reject(error);
    }
    this.pending.clear();
  }

  // ── 对外 ──

  /** 扩展此刻在线（半开连接 readyState 不是 OPEN 的不算）。 */
  get connected(): boolean {
    return this.client !== undefined && this.client.readyState === this.client.OPEN;
  }

  /** 扩展近期在线（正在重连的窗口里仍算「装着」）。 */
  get recentlyAlive(): boolean {
    return this.connected || (this.lastSeenAt > 0 && this.now() - this.lastSeenAt < READING_COMPANION_RECENT_ALIVE_MS);
  }

  status(): ReadingCompanionStatus {
    return {
      enabled: this.enabled,
      listening: this.listening,
      port: this.config.port,
      connected: this.connected,
      recentlyAlive: this.enabled && this.recentlyAlive,
      ...(this.connected && this.browser !== '' ? { browser: this.browser } : {}),
      ...(this.connected && this.extensionVersion !== '' ? { extensionVersion: this.extensionVersion } : {}),
      ...(this.enabled && this.listenError !== undefined ? { listenError: this.listenError } : {}),
      tokenConfigured: this.config.token !== '',
      ...(this.lastSeenAt > 0 ? { lastSeenAt: this.lastSeenAt } : {}),
    };
  }

  /** 订阅扩展事件；返回退订函数。 */
  onEvent(listener: (event: ReadingCompanionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 等扩展连上（最多 ms 毫秒）；连上 = true。 */
  private waitConnected(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.connectWaiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve(this.connected);
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.connectWaiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * 向扩展发一条命令并等结果。失败抛 ReadingCompanionError（机器码）；外部取消按 signal.reason 抛。
   * 注意：timeout 不等于没执行——扩展可能已经生效、只是回执丢了。
   */
  async request<T = unknown>(action: ReadingCompanionAction, args: Record<string, unknown> = {}, options: ReadingCompanionRequestOptions = {}): Promise<T> {
    if (!this.enabled) throw new ReadingCompanionError('disabled');
    const { signal } = options;
    if (signal?.aborted === true) throw abortReason(signal);
    if (!this.connected && this.recentlyAlive) await this.waitConnected(READING_COMPANION_RECONNECT_GRACE_MS, signal);
    if (isAborted(signal)) throw abortReason(signal!);
    const client = this.client;
    if (client === undefined || client.readyState !== client.OPEN) {
      throw new ReadingCompanionError(this.recentlyAlive ? 'reconnecting' : 'not_connected');
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? READING_COMPANION_REQUEST_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(abortReason(signal!));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener('abort', onAbort);
        reject(new ReadingCompanionError('timeout', action));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      });
      client.send(JSON.stringify({ type: 'cmd', id, action, args }), (error) => {
        if (error === undefined || error === null) return;
        const waiter = this.pending.get(id);
        if (waiter === undefined) return;
        this.pending.delete(id);
        waiter.cleanup();
        reject(new ReadingCompanionError('send_failed', String(error).slice(0, 200)));
      });
    });
  }

  /** 后台备好的讲解剧本（undefined = 清掉）。 */
  setPreparedTour(steps: ReadingCompanionTourStep[] | undefined): void {
    const normalized = steps === undefined ? [] : normalizeTourSteps(steps);
    this.prepared = normalized.length > 0 ? { steps: normalized, at: this.now() } : undefined;
  }

  /** 取走备好的剧本（过期 / 没有 = undefined）；取走即清。 */
  takePreparedTour(): ReadingCompanionTourStep[] | undefined {
    const prepared = this.prepared;
    this.prepared = undefined;
    if (prepared === undefined || this.now() - prepared.at > READING_COMPANION_PREPARED_TOUR_TTL_MS) return undefined;
    return prepared.steps;
  }

  /** 看一眼有没有备好的剧本（不取走）。 */
  hasPreparedTour(): boolean {
    return this.prepared !== undefined && this.now() - this.prepared.at <= READING_COMPANION_PREPARED_TOUR_TTL_MS;
  }

  /**
   * 写出扩展：<destDir>/cpmo-reading-companion/（整目录替换，只替换带标记文件的旧导出），config.js 换成真实端口 / 令牌。
   * 总开关关着抛 code=disabled。
   */
  exportExtension(destDir: string): ReadingCompanionExportResult {
    if (!this.enabled) throw new ReadingCompanionError('disabled');
    const token = this.ensureToken();
    const port = this.config.port;
    const target = path.join(path.resolve(destDir), READING_COMPANION_EXPORT_DIR);
    if (fs.existsSync(target)) {
      if (!fs.existsSync(path.join(target, EXPORT_MARKER))) {
        throw new Error(`目录已存在且不是伴读扩展的导出目录：${target}`);
      }
      fs.rmSync(target, { recursive: true, force: true });
    }
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(this.extensionDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      fs.copyFileSync(path.join(this.extensionDir, entry.name), path.join(target, entry.name));
    }
    fs.writeFileSync(
      path.join(target, 'config.js'),
      ['// 由 CPM-o Desktop「导出扩展」生成，请勿手改（重新导出会覆盖）。', `export const BRIDGE_PORT = ${port};`, `export const BRIDGE_TOKEN = '${token}';`, ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(target, EXPORT_MARKER), 'CPM-o Desktop reading companion export; this folder is replaced on re-export.\n', 'utf8');
    // 兜底：关键文件齐全
    fs.accessSync(path.join(target, 'manifest.json'));
    this.log(`扩展已导出到 ${target}`);
    return { path: target, port };
  }

  private log(line: string): void {
    this.ctx.traceLog?.append('reading-companion', line);
  }
}

/** 单独成函数：await 之后 TS 仍按 await 之前的收窄判断 signal.aborted。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  return reason instanceof Error ? reason : new Error('aborted');
}

function toEvent(name: unknown, data: unknown): ReadingCompanionEvent | undefined {
  const record = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  switch (name) {
    case 'tour_step': {
      const index = Number(record.index);
      const total = Number(record.total);
      if (!Number.isInteger(index) || !Number.isInteger(total) || index < 0 || total <= 0) return undefined;
      const block = Number(record.block);
      return {
        name: 'tour_step',
        index,
        total,
        ...(Number.isInteger(block) && block > 0 ? { block } : {}),
        note: typeof record.note === 'string' ? record.note.slice(0, 500) : '',
      };
    }
    case 'tour_end':
      return { name: 'tour_end' };
    case 'highlight_ack':
      return { name: 'highlight_ack' };
    case 'page_changed':
      return { name: 'page_changed', url: typeof record.url === 'string' ? record.url.slice(0, 500) : '' };
    default:
      return undefined;
  }
}

/** admin-server 用：插件未装载返回 undefined（路由回 503）。 */
export function createReadingCompanionGateway(center: ReadingCompanionCenter | undefined): ReadingCompanionGateway | undefined {
  return center;
}

declare module 'cordis' {
  interface Context {
    readingCompanion: ReadingCompanionCenter;
  }
}

export const name = 'reading-companion';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  traceLog: { required: false },
};

export function apply(ctx: Context, options: ReadingCompanionPluginOptions = {}): void {
  const center = new ReadingCompanionCenter(ctx, options);
  ctx.provide('readingCompanion', center);
  center.reconcile();
  ctx.on('dispose', () => center.dispose());
}
