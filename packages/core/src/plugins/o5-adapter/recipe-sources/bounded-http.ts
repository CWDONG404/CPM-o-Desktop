/**
 * 配方来源用的受限 HTTP GET：超时（≤8s）+ 响应大小上限 + 有限次重定向，错误按「连不上 / 超时 / 太大 /
 * 证书 / 重定向」分好类，交给来源适配器翻成人话。只用 node 内置 http/https（不引入依赖，桌面打包保持轻量）。
 */
import http from 'node:http';
import https from 'node:https';
import { describeFetchError, TLS_ERROR_CODES } from '../native-recipe';

/** 来源读取超时上限（任务约定 ≤8s）。 */
export const RECIPE_FETCH_TIMEOUT_MS = 8_000;
/** 响应体上限：配方目录是几 KB 到几十 KB 的 JSON，2 MiB 足够宽裕。 */
export const RECIPE_FETCH_MAX_BYTES = 2 * 1024 * 1024;
/** 最多跟几次重定向（静态托管 / 对象存储常见一跳）。 */
const MAX_REDIRECTS = 3;
const HTTP_STATUS_REDIRECT_MIN = 300;
const HTTP_STATUS_REDIRECT_MAX = 399;

export type HttpFailureKind = 'timeout' | 'too-large' | 'network' | 'tls' | 'redirect';

/** 分类后的 HTTP 层失败（没拿到完整响应）。 */
export class RecipeHttpError extends Error {
  constructor(
    readonly kind: HttpFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'RecipeHttpError';
  }
}

export interface BoundedResponse {
  status: number;
  body: string;
  /** 跟过重定向后的最终地址。 */
  url: string;
}

export interface BoundedGetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  tlsInsecureSkipVerify?: boolean;
}

/** 测试接缝：来源适配器的 HTTP 读取（缺省 boundedGet）。 */
export type RecipeHttpGet = (url: string, options: BoundedGetOptions) => Promise<BoundedResponse>;

function classify(error: unknown): RecipeHttpError {
  if (error instanceof RecipeHttpError) return error;
  const code = typeof (error as { code?: unknown } | undefined)?.code === 'string' ? (error as { code: string }).code : '';
  const detail = describeFetchError(error);
  return new RecipeHttpError(TLS_ERROR_CODES.has(code) ? 'tls' : 'network', detail);
}

function getOnce(
  target: URL,
  options: Required<Pick<BoundedGetOptions, 'timeoutMs' | 'maxBytes'>> & BoundedGetOptions & { totalTimeoutMs: number },
): Promise<{ status: number; body: string; location?: string }> {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const request = lib.get(
      target,
      {
        headers: { accept: 'application/json', ...options.headers },
        ...(target.protocol === 'https:' && options.tlsInsecureSkipVerify === true ? { rejectUnauthorized: false } : {}),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = typeof response.headers.location === 'string' ? response.headers.location : undefined;
        if (status >= HTTP_STATUS_REDIRECT_MIN && status <= HTTP_STATUS_REDIRECT_MAX && location !== undefined) {
          response.resume();
          finish(() => resolve({ status, body: '', location }));
          return;
        }
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          response.destroy();
          finish(() => reject(new RecipeHttpError('too-large', `响应 ${declared} 字节，超过上限 ${options.maxBytes} 字节`)));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > options.maxBytes) {
            response.destroy();
            request.destroy();
            finish(() => reject(new RecipeHttpError('too-large', `响应超过上限 ${options.maxBytes} 字节`)));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => finish(() => resolve({ status, body: Buffer.concat(chunks).toString('utf8') })));
        response.on('error', (error) => finish(() => reject(classify(error))));
      },
    );
    request.on('error', (error) => finish(() => reject(classify(error))));
    // 整体超时（含慢速下发），不是 socket 空闲超时：一条慢连接也不会让按钮转圈超过上限
    const timer = setTimeout(() => {
      request.destroy();
      finish(() => reject(new RecipeHttpError('timeout', `${options.totalTimeoutMs}ms 内没有读完`)));
    }, options.timeoutMs);
  });
}

/** 受限 GET：跟随 ≤3 次重定向（不允许 https → http 降级），超时 / 超限 / 网络错误抛 RecipeHttpError。 */
export async function boundedGet(url: string, options: BoundedGetOptions = {}): Promise<BoundedResponse> {
  const resolved = {
    ...options,
    timeoutMs: Math.min(options.timeoutMs ?? RECIPE_FETCH_TIMEOUT_MS, RECIPE_FETCH_TIMEOUT_MS),
    maxBytes: options.maxBytes ?? RECIPE_FETCH_MAX_BYTES,
  };
  // 超时口径是整条链（含重定向）：每一跳只拿剩余时间
  const deadline = Date.now() + resolved.timeoutMs;
  let target = new URL(url);
  for (let hop = 0; ; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RecipeHttpError('timeout', `${resolved.timeoutMs}ms 内没有读完`);
    const { status, body, location } = await getOnce(target, { ...resolved, timeoutMs: remaining, totalTimeoutMs: resolved.timeoutMs });
    if (location === undefined) return { status, body, url: target.toString() };
    if (hop >= MAX_REDIRECTS) throw new RecipeHttpError('redirect', `重定向超过 ${MAX_REDIRECTS} 次`);
    const next = new URL(location, target);
    if (target.protocol === 'https:' && next.protocol !== 'https:') {
      throw new RecipeHttpError('redirect', `拒绝从 https 重定向到 ${next.protocol.replace(':', '')}：${next.toString()}`);
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new RecipeHttpError('redirect', `重定向到不支持的地址：${next.toString()}`);
    }
    target = next;
  }
}
