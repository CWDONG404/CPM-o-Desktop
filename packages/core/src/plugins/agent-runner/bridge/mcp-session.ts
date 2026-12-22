/**
 * MCP 桥的「每会话一个」协议服务端：tools/list 与 tools/call 的分发（运行身份由签发 token 的登记项决定）。
 * 用低层 Server 而非 McpServer：额外工具的 inputSchema 是原样 JSON Schema，且可见工具按运行而异。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { AgentBridgeHandlers, AgentRunIdentity } from '../types';
import {
  ANSWER_CANCELLED_TEXT,
  ASK_USER_TOOL,
  ASK_USER_TOOL_NAME,
  MCP_BRIDGE_INSTRUCTIONS,
  REPORT_PROGRESS_TOOL,
  REPORT_PROGRESS_TOOL_NAME,
  callAskUser,
  callExtraTool,
  callReportProgress,
  textResult,
  type McpBridgeExtraTool,
  type McpToolDescriptor,
  type McpToolResult,
} from './mcp-tools';
import { anySignal } from './signals';

/** 一次运行在桥上的登记项（token 摘要 → 它）。 */
export interface RunEntry {
  run: AgentRunIdentity;
  tokenHash: string;
  /** 运行取消 / 撤销时 abort：挂起与后续的 ask_user 立即返回「已取消」。 */
  controller: AbortController;
  /** 本运行可见的额外工具名。 */
  expose: Set<string>;
  sessions: Set<string>;
  inflight: Set<Promise<unknown>>;
  revoked: boolean;
}

export interface SessionServerDeps {
  serverName: string;
  handlers: AgentBridgeHandlers;
  /** 额外工具注册表（按名查，调用时取最新）。 */
  tools: ReadonlyMap<string, McpBridgeExtraTool>;
  askSafetyTimeoutMs: number;
}

export function listToolsFor(entry: RunEntry, deps: SessionServerDeps): McpToolDescriptor[] {
  const extra = [...entry.expose]
    .map((name) => deps.tools.get(name))
    .filter((t): t is McpBridgeExtraTool => t !== undefined)
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  return [ASK_USER_TOOL, REPORT_PROGRESS_TOOL, ...extra];
}

export async function dispatchToolCall(
  entry: RunEntry,
  deps: SessionServerDeps,
  name: string,
  args: Record<string, unknown>,
  requestSignal: AbortSignal,
): Promise<McpToolResult> {
  if (entry.revoked) return textResult(ANSWER_CANCELLED_TEXT, true);
  if (name === REPORT_PROGRESS_TOOL_NAME) return callReportProgress(entry.run, deps.handlers, args);
  const tool = entry.expose.has(name) ? deps.tools.get(name) : undefined;
  if (name !== ASK_USER_TOOL_NAME && tool === undefined) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
  }
  const combined = anySignal([requestSignal, entry.controller.signal]);
  try {
    if (tool === undefined) {
      return await callAskUser(entry.run, deps.handlers, args, {
        signal: combined.signal,
        safetyTimeoutMs: deps.askSafetyTimeoutMs,
      });
    }
    return await callExtraTool(tool, entry.run, args, combined.signal);
  } finally {
    combined.dispose();
  }
}

/** 为一个 MCP 会话构造协议服务端（连接 transport 由调用方负责）。 */
export function buildSessionServer(entry: RunEntry, deps: SessionServerDeps): Server {
  const server = new Server(
    { name: deps.serverName, version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: MCP_BRIDGE_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listToolsFor(entry, deps) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const job = dispatchToolCall(entry, deps, request.params.name, args, extra.signal);
    entry.inflight.add(job);
    try {
      return await job;
    } finally {
      entry.inflight.delete(job);
    }
  });
  return server;
}
