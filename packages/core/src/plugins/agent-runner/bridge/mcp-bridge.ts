/**
 * CPM-o Desktop 自带的 loopback MCP 桥（Streamable HTTP，仅监听 127.0.0.1 临时端口，懒启动、可停止）：
 * 子智能体（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）通过它调用 ask_user / report_progress
 * 以及 agent-runner 选择性暴露的 CPM-o Desktop 工具。
 *
 * - 每次运行 register() 一枚一次性 Bearer token；无效 / 已撤销 token 一律 401；
 * - 同一服务同时服务多个运行：token → 运行身份；MCP 会话（Mcp-Session-Id）绑定签发它的 token；
 * - 运行取消（register 的 signal）或 revoke() 时，挂起的 ask_user 立即返回「已取消」。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { AgentBridgeHandlers, AgentRunIdentity } from '../types';
import {
  HttpError,
  RPC_UNAUTHORIZED,
  containsInitialize,
  hashToken,
  loopbackHostAllowed,
  parseBearer,
  readJsonBody,
  sendJsonError,
  sessionIdOf,
} from './mcp-http';
import { buildSessionServer, type RunEntry, type SessionServerDeps } from './mcp-session';
import { assertValidExtraTool, type McpBridgeExtraTool } from './mcp-tools';
import { sleep } from './signals';

/** 子智能体看到的 MCP 服务名（工具名形如 mcp__cpm_harness__ask_user）。 */
export const MCP_BRIDGE_SERVER_NAME = 'cpm_harness';
export const MCP_BRIDGE_PATH = '/mcp';
/** ask_user 的桥侧安全超时：大于提问超时（120s），小于各 CLI 的 MCP 工具超时（600s）。 */
export const MCP_BRIDGE_ASK_SAFETY_TIMEOUT_MS = 300_000;
/** 单个运行最多保留的 MCP 会话数（超出关最旧的，防客户端反复重连泄漏）。 */
const MAX_SESSIONS_PER_RUN = 8;
/** revoke 时给「已取消」结果写回客户端留的时间。 */
const REVOKE_FLUSH_MS = 50;

export interface McpBridgeOptions {
  serverName?: string;
  /** 额外工具注册表（默认不对任何运行暴露，register 时按名挑选）。 */
  extraTools?: McpBridgeExtraTool[];
  askSafetyTimeoutMs?: number;
  /** 内部错误回调（HTTP 处理异常等），缺省静默。 */
  onError?: (err: unknown) => void;
}

export interface McpBridgeRegisterOptions {
  /** 本次运行暴露的额外工具名（必须已在注册表中）；缺省不暴露。 */
  exposeTools?: string[];
  /** 运行取消信号：触发后挂起与后续的 ask_user 立即返回「已取消」。 */
  signal?: AbortSignal;
}

export interface McpBridgeRegistration {
  serverName: string;
  url: string;
  token: string;
  /** 直接可用的请求头（Authorization: Bearer …）。 */
  headers: Record<string, string>;
  /** 撤销 token：挂起的 ask_user 返回「已取消」，随后关闭该运行的所有 MCP 会话。幂等。 */
  revoke(): Promise<void>;
}

interface SessionEntry {
  entry: RunEntry;
  transport: StreamableHTTPServerTransport;
  server: Server;
}

export class AgentMcpBridge {
  readonly serverName: string;
  private readonly tools = new Map<string, McpBridgeExtraTool>();
  private readonly runs = new Map<string, RunEntry>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly deps: SessionServerDeps;
  private http?: HttpServer;
  private starting?: Promise<void>;
  private port?: number;

  constructor(
    handlers: AgentBridgeHandlers,
    private readonly options: McpBridgeOptions = {},
  ) {
    this.serverName = options.serverName ?? MCP_BRIDGE_SERVER_NAME;
    this.deps = {
      serverName: this.serverName,
      handlers,
      tools: this.tools,
      askSafetyTimeoutMs: options.askSafetyTimeoutMs ?? MCP_BRIDGE_ASK_SAFETY_TIMEOUT_MS,
    };
    for (const tool of options.extraTools ?? []) this.registerTool(tool);
  }

  /** 当前监听地址（未启动时 undefined）。 */
  get url(): string | undefined {
    return this.port === undefined ? undefined : `http://127.0.0.1:${this.port}${MCP_BRIDGE_PATH}`;
  }

  get activeRuns(): number {
    return this.runs.size;
  }

  /** 加入额外工具注册表；返回注销函数。 */
  registerTool(tool: McpBridgeExtraTool): () => void {
    assertValidExtraTool(tool);
    if (this.tools.has(tool.name)) throw new Error(`MCP 桥工具重复注册：${tool.name}`);
    this.tools.set(tool.name, tool);
    return () => {
      if (this.tools.get(tool.name) === tool) this.tools.delete(tool.name);
    };
  }

  /** 为一次运行签发 token（首次调用时启动 HTTP 服务）。 */
  async register(run: AgentRunIdentity, opts: McpBridgeRegisterOptions = {}): Promise<McpBridgeRegistration> {
    const expose = new Set(opts.exposeTools ?? []);
    for (const name of expose) {
      if (!this.tools.has(name)) throw new Error(`未注册的 MCP 桥工具：${name}`);
    }
    await this.ensureStarted();
    const url = this.url;
    if (url === undefined) throw new Error('MCP 桥未能启动');
    const token = `cpmmcp_${randomBytes(32).toString('base64url')}`;
    const entry: RunEntry = {
      run,
      tokenHash: hashToken(token),
      controller: new AbortController(),
      expose,
      sessions: new Set(),
      inflight: new Set(),
      revoked: false,
    };
    this.runs.set(entry.tokenHash, entry);
    const signal = opts.signal;
    if (signal !== undefined) {
      if (signal.aborted) entry.controller.abort(signal.reason);
      else signal.addEventListener('abort', () => entry.controller.abort(signal.reason), { once: true });
    }
    return {
      serverName: this.serverName,
      url,
      token,
      headers: { Authorization: `Bearer ${token}` },
      revoke: () => this.revokeEntry(entry),
    };
  }

  /** 停止服务：撤销全部运行、关闭全部会话与监听端口。之后再 register 会重新启动（端口可能变化）。 */
  async stop(): Promise<void> {
    await Promise.allSettled([...this.runs.values()].map((e) => this.revokeEntry(e)));
    await Promise.allSettled([...this.sessions.keys()].map((sid) => this.closeSession(sid)));
    const http = this.http;
    this.http = undefined;
    this.starting = undefined;
    this.port = undefined;
    if (http !== undefined) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    }
  }

  private ensureStarted(): Promise<void> {
    if (this.starting !== undefined) return this.starting;
    const http = createServer((req, res) => {
      void this.handle(req, res);
    });
    const starting = new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', () => {
        http.off('error', reject);
        http.on('error', (err) => this.options.onError?.(err));
        http.unref(); // 桥不应单独拖住进程退出
        this.port = (http.address() as AddressInfo).port;
        this.http = http;
        resolve();
      });
    });
    this.starting = starting;
    starting.catch(() => {
      if (this.starting === starting) this.starting = undefined;
    });
    return starting;
  }

  private async revokeEntry(entry: RunEntry): Promise<void> {
    if (entry.revoked) return;
    entry.revoked = true;
    this.runs.delete(entry.tokenHash);
    entry.controller.abort(new Error('MCP bridge registration revoked'));
    await Promise.allSettled([...entry.inflight]);
    await sleep(REVOKE_FLUSH_MS);
    await Promise.allSettled([...entry.sessions].map((sid) => this.closeSession(sid)));
  }

  private async closeSession(sid: string): Promise<void> {
    const session = this.sessions.get(sid);
    if (session === undefined) return;
    this.sessions.delete(sid);
    session.entry.sessions.delete(sid);
    await session.transport.close().catch(() => undefined);
    await session.server.close().catch(() => undefined);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path !== MCP_BRIDGE_PATH) throw new HttpError(404, ErrorCode.InvalidRequest, 'Not found');
      if (!loopbackHostAllowed(req, this.port)) {
        throw new HttpError(403, ErrorCode.InvalidRequest, 'Forbidden host or origin');
      }
      const token = parseBearer(req);
      const entry = token === undefined ? undefined : this.runs.get(hashToken(token));
      if (entry === undefined || entry.revoked) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="cpm-harness"');
        throw new HttpError(401, RPC_UNAUTHORIZED, 'Unauthorized: invalid or revoked token');
      }
      const sid = sessionIdOf(req);
      if (sid !== undefined) {
        const session = this.sessions.get(sid);
        if (session === undefined) throw new HttpError(404, RPC_UNAUTHORIZED, 'Session not found');
        if (session.entry !== entry) throw new HttpError(403, RPC_UNAUTHORIZED, 'Session belongs to another token');
        const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== 'POST') throw new HttpError(400, ErrorCode.InvalidRequest, 'Bad Request: missing session id');
      const body = await readJsonBody(req);
      if (!containsInitialize(body)) {
        throw new HttpError(400, ErrorCode.InvalidRequest, 'Bad Request: no valid session id provided');
      }
      const session = await this.openSession(entry);
      await session.transport.handleRequest(req, res, body);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJsonError(res, err.status, err.rpcCode, err.message);
        return;
      }
      this.options.onError?.(err);
      sendJsonError(res, 500, ErrorCode.InternalError, 'Internal error');
    }
  }

  private async openSession(entry: RunEntry): Promise<SessionEntry> {
    const server = buildSessionServer(entry, this.deps);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        if (entry.revoked) {
          void transport.close();
          return;
        }
        this.sessions.set(sid, session);
        entry.sessions.add(sid);
        if (entry.sessions.size > MAX_SESSIONS_PER_RUN) {
          const oldest = entry.sessions.values().next().value;
          if (oldest !== undefined) void this.closeSession(oldest);
        }
      },
      onsessionclosed: (sid) => {
        void this.closeSession(sid);
      },
    });
    const session: SessionEntry = { entry, transport, server };
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid !== undefined && this.sessions.get(sid) === session) {
        this.sessions.delete(sid);
        entry.sessions.delete(sid);
      }
    };
    await server.connect(transport);
    return session;
  }
}
