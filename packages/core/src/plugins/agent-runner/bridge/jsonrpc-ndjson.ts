/**
 * JSON-RPC 2.0 over 换行分隔 JSON（ACP 的 stdio 传输）：双向请求 / 响应 / 通知。
 * - 我方请求可设超时与 AbortSignal（ACP 协议本身没有超时；超时 / 取消后迟到的响应丢弃）；
 * - 对端请求交给 onRequest，抛 JsonRpcError 即回对应错误，其它异常回 -32603；
 * - 对端 `$/cancel_request`（或配置的取消通知）会 abort 对应处理器的 signal；
 * - 输入流结束 / 输出流出错即视为连接关闭：挂起请求全部以 JsonRpcClosedError 拒绝。
 */
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { EXEC_LINE_MAX_CHARS } from '../../../constants';

/** 超长行只留头部这么多字符：从中认出 id / method，回错误（请求）或拒掉挂起请求（响应），免得对端 / 我方一直等。 */
const OVERSIZED_HEAD_CHARS = 4_096;

export const JSONRPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  requestCancelled: -32800,
} as const;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

export class JsonRpcTimeoutError extends Error {
  constructor(readonly method: string, timeoutMs: number) {
    super(`${method} 请求 ${timeoutMs}ms 内无响应`);
    this.name = 'JsonRpcTimeoutError';
  }
}

export class JsonRpcClosedError extends Error {
  constructor(message = '连接已关闭') {
    super(message);
    this.name = 'JsonRpcClosedError';
  }
}

export class JsonRpcAbortedError extends Error {
  constructor(readonly method: string) {
    super(`${method} 请求已取消`);
    this.name = 'JsonRpcAbortedError';
  }
}

type JsonRpcId = string | number;

export interface IncomingRequestContext {
  id: JsonRpcId;
  /** 连接关闭或对端取消该请求时触发。 */
  signal: AbortSignal;
}

export interface NdjsonRpcOptions {
  onRequest(method: string, params: unknown, ctx: IncomingRequestContext): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  onClose?(reason: Error): void;
  /** 畸形行、无主响应等协议层问题（只用于诊断）。 */
  onProtocolError?(detail: string): void;
  /** 对端用来取消请求的通知名（ACP：`$/cancel_request`，params.requestId）。 */
  cancelNotification?: string;
  /**
   * 单行上限（字符）；超出的行整行丢弃——若认得出是请求则回 -32600 错误（对端不会干等），是我方请求的响应则拒掉该请求。
   * 缺省与执行器按行回调同一上限（EXEC_LINE_MAX_CHARS）：解析一行的耗时有界，不卡事件循环。
   */
  maxLineChars?: number;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
  cleanup(): void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class NdjsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, Pending>();
  private readonly incoming = new Map<JsonRpcId, AbortController>();
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private discarding = false;
  private discardHead = '';
  private closedReason?: Error;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly opts: NdjsonRpcOptions,
  ) {
    input.on('data', (chunk: Buffer | string) => this.onData(chunk));
    input.on('end', () => {
      const tail = this.buffer + this.decoder.end();
      this.buffer = '';
      if (!this.discarding) this.onLine(tail); // 末行没有换行符也照收
      this.close(new JsonRpcClosedError('对端输出流已结束'));
    });
    input.on('close', () => this.close(new JsonRpcClosedError('对端输出流已关闭')));
    input.on('error', (err) => this.close(new JsonRpcClosedError(`读取失败：${err.message}`)));
    output.on('error', (err) => this.close(new JsonRpcClosedError(`写入失败：${err.message}`)));
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  request<T = unknown>(method: string, params: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.closedReason !== undefined) return Promise.reject(this.closedReason);
    if (options.signal?.aborted === true) return Promise.reject(new JsonRpcAbortedError(method));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => this.abandon(id, new JsonRpcAbortedError(method));
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, cleanup });
      if (options.timeoutMs !== undefined) {
        const ms = options.timeoutMs;
        timer = setTimeout(() => this.abandon(id, new JsonRpcTimeoutError(method, ms)), ms);
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.write({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closedReason !== undefined) return;
    this.write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  /** 关闭连接：拒绝全部挂起请求、abort 全部对端请求处理器。幂等；不关底层流（由进程所有者负责）。 */
  close(reason: Error = new JsonRpcClosedError()): void {
    if (this.closedReason !== undefined) return;
    this.closedReason = reason;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.cleanup();
      p.reject(reason);
    }
    for (const controller of this.incoming.values()) controller.abort(reason);
    this.incoming.clear();
    this.opts.onClose?.(reason);
  }

  /** 我方放弃一个挂起请求（超时 / 取消）：拒绝它，并告知对端可以停了。 */
  private abandon(id: JsonRpcId, err: Error): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.pending.delete(id);
    p.cleanup();
    p.reject(err);
    if (this.opts.cancelNotification !== undefined) this.notify(this.opts.cancelNotification, { requestId: id });
  }

  private write(message: Record<string, unknown>): void {
    if (this.output.destroyed || this.output.writableEnded) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const max = this.opts.maxLineChars ?? EXEC_LINE_MAX_CHARS;
    let start = 0;
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      const piece = text.slice(start, nl);
      start = nl + 1;
      if (this.discarding) {
        this.discarding = false;
        this.buffer = '';
        const head = this.discardHead;
        this.discardHead = '';
        this.onOversized(head, max);
        continue;
      }
      if (this.buffer.length + piece.length > max) {
        // 本片里就收尾的超长行：同样只看头部
        this.onOversized((this.buffer + piece.slice(0, OVERSIZED_HEAD_CHARS)).slice(0, OVERSIZED_HEAD_CHARS), max);
        this.buffer = '';
        continue;
      }
      const line = this.buffer + piece;
      this.buffer = '';
      this.onLine(line);
    }
    if (this.discarding) return;
    this.buffer += text.slice(start);
    if (this.buffer.length > max) {
      this.discardHead = this.buffer.slice(0, OVERSIZED_HEAD_CHARS);
      this.buffer = '';
      this.discarding = true;
    }
  }

  /** 超长行（已丢弃）：认得出是请求就回错误，是我方请求的响应就拒掉它；只看 params / result 之前的头部，免得认错嵌套的 id。 */
  private onOversized(head: string, max: number): void {
    this.opts.onProtocolError?.(`单行超过 ${max} 字符，已丢弃：${head.slice(0, 120)}`);
    const cut = [head.indexOf('"params"'), head.indexOf('"result"'), head.indexOf('"error"')].filter((index) => index >= 0);
    const scope = cut.length > 0 ? head.slice(0, Math.min(...cut)) : head;
    const idMatch = /"id"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+)/.exec(scope);
    if (idMatch?.[1] === undefined) return;
    let id: JsonRpcId;
    try {
      id = JSON.parse(idMatch[1]) as JsonRpcId;
    } catch {
      return;
    }
    const method = /"method"\s*:\s*"([^"]{1,200})"/.exec(scope)?.[1];
    if (method !== undefined) {
      this.write({ jsonrpc: '2.0', id, error: { code: JSONRPC_ERROR.invalidRequest, message: `消息超过 ${max} 字符上限，已丢弃（${method}）` } });
      return;
    }
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    pending.cleanup();
    pending.reject(new JsonRpcError(JSONRPC_ERROR.invalidRequest, `${pending.method} 的响应超过 ${max} 字符上限，已丢弃`));
  }

  private onLine(raw: string): void {
    const line = raw.trim();
    if (line === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.opts.onProtocolError?.(`非 JSON 行：${line.slice(0, 200)}`);
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) this.onMessage(message);
  }

  private onMessage(message: unknown): void {
    if (!isRecord(message)) {
      this.opts.onProtocolError?.('消息不是 JSON 对象');
      return;
    }
    const id = message.id;
    const hasId = typeof id === 'string' || typeof id === 'number';
    if (typeof message.method === 'string') {
      if (hasId) this.handleIncomingRequest(id, message.method, message.params);
      else this.handleNotification(message.method, message.params);
      return;
    }
    if (hasId && ('result' in message || 'error' in message)) {
      const p = this.pending.get(id);
      if (p === undefined) return; // 超时 / 取消后迟到的响应
      this.pending.delete(id);
      p.cleanup();
      if ('error' in message && isRecord(message.error)) {
        const e = message.error;
        p.reject(new JsonRpcError(typeof e.code === 'number' ? e.code : JSONRPC_ERROR.internalError, String(e.message ?? '未知错误'), e.data));
      } else {
        p.resolve(message.result);
      }
      return;
    }
    this.opts.onProtocolError?.(`无法识别的消息：${JSON.stringify(message).slice(0, 200)}`);
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === this.opts.cancelNotification && isRecord(params)) {
      const rid = params.requestId;
      if (typeof rid === 'string' || typeof rid === 'number') this.incoming.get(rid)?.abort(new JsonRpcAbortedError(method));
      return;
    }
    try {
      this.opts.onNotification(method, params);
    } catch (err) {
      this.opts.onProtocolError?.(`通知处理异常（${method}）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleIncomingRequest(id: JsonRpcId, method: string, params: unknown): void {
    const controller = new AbortController();
    this.incoming.set(id, controller);
    const respond = (body: Record<string, unknown>): void => {
      if (this.incoming.get(id) !== controller) return; // 连接已关闭
      this.incoming.delete(id);
      this.write({ jsonrpc: '2.0', id, ...body });
    };
    Promise.resolve()
      .then(() => this.opts.onRequest(method, params, { id, signal: controller.signal }))
      .then(
        (result) => respond({ result: result ?? null }),
        (err: unknown) => {
          if (err instanceof JsonRpcError) {
            respond({ error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } });
          } else {
            const message = err instanceof Error ? err.message : String(err);
            respond({ error: { code: JSONRPC_ERROR.internalError, message } });
          }
        },
      );
  }
}
