/** MCP 桥的 HTTP 细节：错误响应、请求体读取、Bearer 解析、loopback Host / Origin 校验。 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ErrorCode, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

export const MCP_BRIDGE_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** 鉴权失败的 JSON-RPC 错误码（实现自定义区间）。 */
export const RPC_UNAUTHORIZED = -32001;

/** 以 HTTP 状态码 + JSON-RPC 错误体回给客户端的已知错误。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** token 只按摘要存放与比对（内存里不留明文）。 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function sendJsonError(res: ServerResponse, status: number, code: number, message: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

export async function readJsonBody(req: IncomingMessage, maxBytes = MCP_BRIDGE_MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, ErrorCode.InvalidRequest, 'Request body too large');
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, ErrorCode.ParseError, 'Parse error: invalid JSON');
  }
}

export function containsInitialize(body: unknown): boolean {
  return Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body);
}

export function parseBearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
  return match?.[1];
}

/** 防 DNS rebinding：Host 必须是本机回环地址 + 本端口；带 Origin 时也必须是它。 */
export function loopbackHostAllowed(req: IncomingMessage, port: number | undefined): boolean {
  if (port === undefined) return false;
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!allowed.includes(req.headers.host ?? '')) return false;
  const origin = req.headers.origin;
  return origin === undefined || allowed.some((h) => origin === `http://${h}`);
}

export function sessionIdOf(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-session-id'];
  const sid = Array.isArray(raw) ? raw[0] : raw;
  return sid !== undefined && sid !== '' ? sid : undefined;
}
