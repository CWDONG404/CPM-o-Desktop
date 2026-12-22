/**
 * cua-helper（desktop/cua-helper，Swift 常驻进程）的 Node 客户端：stdin/stdout JSON Lines。
 *
 * - start()：拉起进程，等首行 {"ready":true}（5s 超时）；
 * - request(op, args)：自增 id 发请求，按 id 配对响应；每个请求单独超时（超时只拒绝本请求，迟到的响应丢弃）；
 *   失败时 Error.message 就是 helper 的错误串（"<code>: <message>"），调用方可按前缀判断错误码；
 * - 进程意外退出：挂起请求统一以 "helper_exited" 拒绝，并自动重启一次（再退出就不管了，下次 request 时报错）；
 * - dryRun：通过环境变量 CUA_DRY_RUN=1 传给 helper，所有带副作用的操作只解析不执行（自动化测试必须开）。
 * stdout 按行缓冲解析，stderr 逐行转给 log。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface CuaHelperClientOptions {
  binPath: string;
  dryRun?: boolean;
  log?: (msg: string) => void;
  /** 单请求缺省超时（ms），缺省 5000。 */
  requestTimeoutMs?: number;
}

export interface CuaRequestOptions {
  timeoutMs?: number;
  /** 只对本请求开 dry-run。 */
  dry?: boolean;
}

export interface CuaResponse<T> {
  result: T;
  /** helper 内部执行耗时。 */
  ms: number;
  /** 本端测得的往返耗时（含排队）。 */
  rttMs: number;
}

interface Pending {
  resolve: (value: CuaResponse<unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  sentAt: number;
}

interface HelperLine {
  id?: number | null;
  ok?: boolean;
  result?: unknown;
  error?: string;
  ms?: number;
  ready?: boolean;
  version?: string;
}

const READY_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

export class CuaHelperClient {
  private readonly binPath: string;
  private readonly dryRun: boolean;
  private readonly log: (msg: string) => void;
  private readonly requestTimeoutMs: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stdoutBuf = '';
  private stderrBuf = '';
  /** 正在启动时复用同一个 Promise。 */
  private starting: Promise<void> | null = null;
  /** 调用过 stop()：之后的退出不算意外。 */
  private stopping = false;
  /** 已经自动重启过（只重启一次）。 */
  private restarted = false;

  constructor(opts: CuaHelperClientOptions) {
    this.binPath = opts.binPath;
    this.dryRun = opts.dryRun ?? false;
    this.log = opts.log ?? (() => {});
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get running(): boolean {
    return this.child !== null && this.ready;
  }

  /** 当前 helper 进程 pid（未运行时 undefined）。 */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    if (this.starting) return this.starting;
    this.stopping = false;
    this.starting = this.spawnChild().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async request<T = unknown>(
    op: string,
    args: Record<string, unknown> = {},
    opts: CuaRequestOptions = {},
  ): Promise<CuaResponse<T>> {
    if (!this.running) {
      if (this.starting) await this.starting;
      else throw new Error('helper_not_running: call start() first');
    }
    const child = this.child;
    if (!child || !this.ready) throw new Error('helper_not_running: helper is not running');
    const id = this.nextId++;
    // 协议信封的 id 是请求序号；动作参数里的元素 id（ui.* 的 e12）改用 element 传，否则会被请求序号覆盖
    const { id: elementId, ...rest } = args;
    const payload: Record<string, unknown> = { ...rest, ...(elementId !== undefined ? { element: elementId } : {}), id, op };
    if (opts.dry) payload.dry = true;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    return new Promise<CuaResponse<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout: ${op} exceeded ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: CuaResponse<unknown>) => void,
        reject,
        timer,
        sentAt: performance.now(),
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        reject(new Error(`helper_write_failed: ${err.message}`));
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      // 关 stdin 让 helper 处理完队列后自行退出；兜底 SIGTERM
      child.stdin.end();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      }, 200).unref();
    });
  }

  private spawnChild(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (this.dryRun) env.CUA_DRY_RUN = '1';
      else delete env.CUA_DRY_RUN;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.binPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.child = child;
      this.ready = false;
      this.stdoutBuf = '';
      this.stderrBuf = '';
      let settled = false;
      const settle = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (err) reject(err);
        else resolve();
      };
      const readyTimer = setTimeout(() => {
        settle(new Error(`helper_start_timeout: no ready line within ${READY_TIMEOUT_MS} ms`));
        child.kill('SIGKILL');
      }, READY_TIMEOUT_MS);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        let nl: number;
        while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg: HelperLine;
          try {
            msg = JSON.parse(line) as HelperLine;
          } catch {
            this.log(`[cua-helper] unparsable stdout line: ${line.slice(0, 200)}`);
            continue;
          }
          if (msg.ready === true) {
            this.ready = true;
            settle();
            continue;
          }
          this.handleResponse(msg);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        this.stderrBuf += chunk;
        let nl: number;
        while ((nl = this.stderrBuf.indexOf('\n')) >= 0) {
          const line = this.stderrBuf.slice(0, nl);
          this.stderrBuf = this.stderrBuf.slice(nl + 1);
          if (line.trim()) this.log(line);
        }
      });
      child.on('error', (err) => {
        this.log(`[cua-helper] process error: ${err.message}`);
        settle(new Error(`helper_spawn_failed: ${err.message}`));
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.ready = false;
        }
        settle(new Error(`helper_exited: exited before ready (code=${code ?? 'null'} signal=${signal ?? 'null'})`));
        this.rejectAll('helper_exited');
        if (this.stopping) return;
        this.log(`[cua-helper] exited unexpectedly (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
        if (!this.restarted && this.child === null) {
          this.restarted = true;
          this.log('[cua-helper] restarting once');
          this.start().catch((err: unknown) => {
            this.log(`[cua-helper] restart failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      });
      // 子进程不拖住 Node 退出由调用方 stop() 管；这里不 unref，保证请求期间活着
    });
  }

  private handleResponse(msg: HelperLine): void {
    if (typeof msg.id !== 'number') {
      if (msg.ok === false) this.log(`[cua-helper] error without id: ${msg.error ?? ''}`);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return; // 已超时的迟到响应
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    const rttMs = Math.round((performance.now() - p.sentAt) * 100) / 100;
    const ms = typeof msg.ms === 'number' ? msg.ms : 0;
    if (msg.ok) p.resolve({ result: msg.result, ms, rttMs });
    else p.reject(new Error(msg.error ?? 'unknown_error'));
  }

  private rejectAll(reason: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new Error(reason));
    }
  }
}

/**
 * 找 helper 可执行文件：环境变量 CPM_CUA_HELPER → <repoRoot>/desktop/cua-helper/bin/cua-helper
 * → 打包 app 里 process.execPath 旁的 ../Resources/cua-helper。返回第一个存在的，找不到返回 undefined。
 */
export function resolveHelperBinPath(repoRoot?: string): string | undefined {
  const candidates: string[] = [];
  const fromEnv = process.env.CPM_CUA_HELPER?.trim();
  if (fromEnv) candidates.push(fromEnv);
  if (repoRoot) candidates.push(path.join(repoRoot, 'desktop', 'cua-helper', 'bin', 'cua-helper'));
  const execDir = path.dirname(process.execPath);
  candidates.push(path.resolve(execDir, '..', 'Resources', 'cua-helper'));
  candidates.push(path.join(execDir, 'cua-helper'));
  return candidates.find((p) => existsSync(p));
}
