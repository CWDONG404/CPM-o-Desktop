/**
 * Host / Origin 守卫（桌面模式默认启用；独立运行经 CPM_ALLOWED_HOSTS 选择性启用）。
 *
 * 管理面 /api/v1 免鉴权，只靠「只有本机能连」兜底。但浏览器里任意网页都能向
 * 127.0.0.1 发请求，所以还要挡两类攻击：
 * - DNS rebinding：恶意域名解析到 127.0.0.1 后，请求的 Host 是恶意域名 → Host 不在白名单一律 403；
 * - 跨站写（CSRF）：别的网页可以不经预检直接 POST（如 /app/quit 无需请求体）→
 *   非安全方法（POST/PUT/PATCH/DELETE）带了 Origin 且不在白名单 → 403；
 *   不带 Origin 的（curl、服务端调用）放行——浏览器发起的非 GET 请求总会带 Origin。
 * WS upgrade：Origin 缺省（非浏览器客户端）或在白名单才放行，Host 同样校验。
 *
 * 白名单 = 本机回环（127.0.0.1:<实际端口>、localhost:<实际端口>）+ CPM_ALLOWED_HOSTS 额外项。
 * 端口在 listen 之后才确定（随机端口回退），所以守卫取端口用 getter。
 */
import type { IncomingMessage } from 'node:http';
import type { RequestHandler } from 'express';
import { fail } from '@cpmo/protocol';
import { HTTP_FORBIDDEN } from './constants';

/** 额外放行主机名的环境变量（逗号分隔：`host` 放行任意端口，`host:port` 精确匹配）。 */
export const ENV_ALLOWED_HOSTS = 'CPM_ALLOWED_HOSTS';

export interface HostGuardConfig {
  /** 放行本机回环（127.0.0.1 / localhost + 实际监听端口）。缺省 true。 */
  loopback?: boolean;
  /** 额外放行的 host[:port]（小写比较；不带端口=任意端口）。 */
  extraHosts?: readonly string[];
}

export type GuardVerdict = { ok: true } | { ok: false; reason: string };

export interface HostGuard {
  /** express 中间件（挂在所有路由之前）。 */
  middleware: RequestHandler;
  /** 普通 HTTP 请求校验（中间件内部用；导出供测试）。 */
  checkRequest(request: Pick<IncomingMessage, 'headers' | 'method'>): GuardVerdict;
  /** WS upgrade 校验（index.ts 的 upgrade 路由先过它）。 */
  checkUpgrade(request: Pick<IncomingMessage, 'headers'>): GuardVerdict;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOOPBACK_NAMES: readonly string[] = ['127.0.0.1', 'localhost'];

interface HostEntry {
  hostname: string;
  /** undefined = 任意端口。 */
  port: string | undefined;
}

/** 解析 `host[:port]`（IPv6 用方括号：[::1]:8080）；非法返回 undefined。 */
function parseHostEntry(raw: string): HostEntry | undefined {
  const value = raw.trim().toLowerCase();
  if (value === '') return undefined;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  if (bracket !== null) return { hostname: `[${bracket[1]}]`, port: bracket[2] };
  const parts = value.split(':');
  if (parts.length === 1) return { hostname: value, port: undefined };
  if (parts.length === 2 && /^\d+$/.test(parts[1] ?? '')) return { hostname: parts[0] ?? '', port: parts[1] };
  return undefined;
}

/** 从请求头 Host（含端口）拆出 hostname / port（缺端口按 80）。 */
function splitHostHeader(host: string): { hostname: string; port: string } | undefined {
  const entry = parseHostEntry(host);
  if (entry === undefined || entry.hostname === '') return undefined;
  return { hostname: entry.hostname, port: entry.port ?? '80' };
}

/** CPM_ALLOWED_HOSTS → 额外放行项（空/未设 = undefined，表示不启用守卫）。 */
export function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '' && parseHostEntry(item) !== undefined);
  return items.length > 0 ? items : undefined;
}

export function createHostGuard(config: HostGuardConfig, getPort: () => number): HostGuard {
  const loopback = config.loopback !== false;
  const extras = (config.extraHosts ?? []).map(parseHostEntry).filter((entry): entry is HostEntry => entry !== undefined);

  const allowed = (hostname: string, port: string): boolean => {
    const current = String(getPort());
    if (loopback && LOOPBACK_NAMES.includes(hostname) && port === current) return true;
    return extras.some((entry) => entry.hostname === hostname && (entry.port === undefined || entry.port === port));
  };

  const hostAllowed = (hostHeader: string | undefined): boolean => {
    if (hostHeader === undefined) return false;
    const parsed = splitHostHeader(hostHeader);
    return parsed !== undefined && allowed(parsed.hostname, parsed.port);
  };

  const originAllowed = (origin: string): boolean => {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false; // 'null'（沙盒 iframe / file://）等不透明源一律拒
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
    return allowed(url.hostname.toLowerCase(), port);
  };

  const checkRequest: HostGuard['checkRequest'] = (request) => {
    const host = request.headers.host;
    if (!hostAllowed(host)) return { ok: false, reason: `host not allowed: ${host ?? '(missing)'}` };
    const method = (request.method ?? 'GET').toUpperCase();
    const origin = request.headers.origin;
    if (!SAFE_METHODS.has(method) && typeof origin === 'string' && !originAllowed(origin)) {
      return { ok: false, reason: `origin not allowed: ${origin}` };
    }
    return { ok: true };
  };

  const checkUpgrade: HostGuard['checkUpgrade'] = (request) => {
    const host = request.headers.host;
    if (!hostAllowed(host)) return { ok: false, reason: `host not allowed: ${host ?? '(missing)'}` };
    const origin = request.headers.origin;
    if (typeof origin === 'string' && !originAllowed(origin)) return { ok: false, reason: `origin not allowed: ${origin}` };
    return { ok: true };
  };

  const middleware: RequestHandler = (req, res, next) => {
    const verdict = checkRequest(req);
    if (verdict.ok) {
      next();
      return;
    }
    res.status(HTTP_FORBIDDEN).json(fail(`forbidden: ${verdict.reason}`, HTTP_FORBIDDEN));
  };

  return { middleware, checkRequest, checkUpgrade };
}
