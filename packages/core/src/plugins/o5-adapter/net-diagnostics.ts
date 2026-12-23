/**
 * 网络诊断与受限 HTTP GET 公共助手（TLS 证书指路 / 网络错误分类 / 端点探测）。
 * 只用 node 内置 http/https（不引入依赖，桌面打包保持轻量）。
 */
import http from 'node:http';
import https from 'node:https';

/**
 * backendWsUrl → expose HTTP 基址：ws→http / wss→https，丢 query/hash，
 * 去掉末尾的 WS 挂载路径（/v1/realtime / /ws）。其余路径原样保留（网关 expose 前缀属于基址）。URL 非法时抛错。
 */
export function deriveDefaultsBaseUrl(backendWsUrl: string): string {
  const url = new URL(backendWsUrl);
  const protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol;
  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/v1/realtime')) {
    pathname = pathname.slice(0, -'/v1/realtime'.length);
  } else if (pathname.endsWith('/ws')) {
    pathname = pathname.slice(0, -'/ws'.length);
  }
  return `${protocol}//${url.host}${pathname.replace(/\/+$/, '')}`;
}

/** 证书校验失败的错误码（自签 / 过期 / 链不全 / 域名不符）。 */
export const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** 受限 GET 的整体超时错误。 */
class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`请求超时（${timeoutMs}ms）`);
    this.name = 'RequestTimeoutError';
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : '';
}

/** 网络层错误分类（证书 / 超时 / 连不上）。 */
export function classifyNetworkError(error: unknown): 'tls' | 'timeout' | 'network' {
  if (error instanceof AggregateError && error.errors.length > 0) {
    const kinds = new Set(error.errors.map((item) => classifyNetworkError(item)));
    return kinds.size === 1 ? [...kinds][0]! : 'network';
  }
  if (TLS_ERROR_CODES.has(errorCode(error))) return 'tls';
  if (error instanceof RequestTimeoutError || errorCode(error) === 'ETIMEDOUT') return 'timeout';
  return 'network';
}

/**
 * 把网络层错误说成一句人话。Node 连多地址（IPv4/IPv6 happy-eyeballs）全部失败时抛 AggregateError，
 * 它的 message 是空串、真正原因在 errors[].code（ECONNREFUSED / ETIMEDOUT…）——直接取 message 会拼出空串。
 */
export function describeFetchError(error: unknown): string {
  if (error instanceof AggregateError) {
    const inner = [...new Set(error.errors.map((item) => describeFetchError(item)).filter((text) => text !== ''))];
    if (inner.length > 0) return inner.join('；');
  }
  if (error instanceof Error) {
    const detail = error as NodeJS.ErrnoException & { address?: string; port?: number };
    const message = detail.message.trim();
    const code = typeof detail.code === 'string' ? detail.code : '';
    const where = typeof detail.address === 'string' ? `${detail.address}${typeof detail.port === 'number' ? `:${detail.port}` : ''}` : '';
    const parts = [
      message !== '' ? message : code,
      message !== '' && code !== '' && !message.includes(code) ? code : '',
      where !== '' && !message.includes(where) ? where : '',
    ].filter((text) => text !== '');
    if (parts.length > 0) return parts.join(' ');
    return error.name !== '' ? error.name : '网络错误';
  }
  const text = String(error).trim();
  return text !== '' ? text : '网络错误';
}

/**
 * 证书问题的下一步：指到具体位置——端点编辑器里每条端点自带的勾选框（「保存并使用」才写进运行键）、
 * 分区标题行「高级设置」里的同名运行键开关，或让 Node 信任这张 CA。不嵌套括号（两处调用方外面还套一层括号）。
 */
const TLS_CERT_STEPS =
  '在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，' +
  '或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>';

/** 原因原文是不是证书校验没通过（Node 的证书类错误原文都带 certificate；自签另带 self-signed / SELF_SIGNED 错误码）。 */
export function isCertificateFailure(reason: string): boolean {
  return /certificate|self[-_ ]?signed/i.test(reason);
}

/**
 * 证书校验没通过时的统一指路（10-13 用户实测：旧提示只说「高级设置打开…」，开关藏在分区标题行的二级弹窗里，找不到）。
 * 测试连接（o5-adapter checkConnection）、会话连接失败（interaction-bridge）两处共用这一句。
 * 原文是自签时直说「这是自签证书」；内网 CA / 过期 / 域名不符等其余证书问题不下这个结论，下一步相同（跳过校验对它们同样有效）。
 */
export function certificateHint(reason = ''): string {
  return `${/self[-_ ]?signed/i.test(reason) ? '这是自签证书' : '自签或内网 CA 证书'}：${TLS_CERT_STEPS}`;
}

/** 受限 GET 超时上限（任务约定 ≤8s）。 */
export const RECIPE_FETCH_TIMEOUT_MS = 8_000;
/** 响应体上限：2 MiB 足够宽裕。 */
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

/** 测试接缝：HTTP 读取（缺省 boundedGet）。 */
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

/** 部署信息端点路径（拼在端点基址后：WS 地址去掉 /v1/realtime 与查询串）。 */
export const V4_INFO_PATH = '/v1/info';
