/**
 * agent-runner 桥接层：loopback MCP 桥（真 SDK Client 经 Streamable HTTP 连上去）：
 * - token 鉴权：缺失 / 错误 / 已撤销 → 401；会话绑定签发它的 token（串用 → 403）；Host 校验；
 * - ask_user 往返（回答 / 未回答 / 安全超时 / 运行取消立即返回）、report_progress 截 200 字；
 * - 多运行并发隔离、额外工具按运行选择性暴露（默认不暴露）；stop 后可重新懒启动。
 */
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AgentMcpBridge, type McpBridgeRegistration } from '../src/plugins/agent-runner/bridge/mcp-bridge';
import { ANSWER_CANCELLED_TEXT, ANSWER_DEFERRED_TEXT } from '../src/plugins/agent-runner/bridge/mcp-tools';
import type {
  AgentAnswer,
  AgentBridgeHandlers,
  AgentQuestion,
  AgentRunIdentity,
} from '../src/plugins/agent-runner/types';

const bridges: AgentMcpBridge[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const b of bridges.splice(0)) await b.stop();
});

function identity(runId: string): AgentRunIdentity {
  return { runId, taskId: `task-${runId}`, profile: 'claude', policy: 'workspace-auto' };
}

interface AskCall {
  run: AgentRunIdentity;
  q: AgentQuestion;
  signal?: AbortSignal;
}

function recordingHandlers(answer: (call: AskCall) => Promise<AgentAnswer>) {
  const asks: AskCall[] = [];
  const progress: Array<{ run: AgentRunIdentity; note: string }> = [];
  const handlers: AgentBridgeHandlers = {
    ask: (run, q, signal) => {
      const call = { run, q, ...(signal !== undefined ? { signal } : {}) };
      asks.push(call);
      return answer(call);
    },
    authorize: async () => 'deny',
    progress: (run, note) => {
      progress.push({ run, note });
    },
  };
  return { handlers, asks, progress };
}

function newBridge(handlers: AgentBridgeHandlers, options?: ConstructorParameters<typeof AgentMcpBridge>[1]) {
  const bridge = new AgentMcpBridge(handlers, options);
  bridges.push(bridge);
  return bridge;
}

async function connect(reg: Pick<McpBridgeRegistration, 'url' | 'headers'>): Promise<Client> {
  const client = new Client({ name: 'bridge-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(reg.url), { requestInit: { headers: reg.headers } });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content[0]?.text ?? '';
}

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

/** 原始 HTTP POST（可自定 Host / Authorization），返回状态码与响应头。 */
function rawPost(url: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, unknown> }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(INIT_BODY);
  });
}

describe('AgentMcpBridge 鉴权与生命周期', () => {
  it('懒启动在 127.0.0.1；默认只暴露 ask_user / report_progress', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    expect(bridge.url).toBeUndefined();
    const reg = await bridge.register(identity('r1'));
    expect(reg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(reg.headers.Authorization).toBe(`Bearer ${reg.token}`);
    expect(reg.serverName).toBe('cpm_harness');
    const client = await connect(reg);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['ask_user', 'report_progress']);
    expect(tools[0]?.description).toContain('不要为琐事');
    expect(tools[0]?.description).toContain('do not bother the user');
  });

  it('缺失 / 错误 token → 401（带 WWW-Authenticate）；伪造 Host → 403', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    const reg = await bridge.register(identity('r1'));
    const none = await rawPost(reg.url, {});
    expect(none.status).toBe(401);
    expect(String(none.headers['www-authenticate'])).toContain('Bearer');
    expect((await rawPost(reg.url, { Authorization: 'Bearer cpmmcp_wrong' })).status).toBe(401);
    const u = new URL(reg.url);
    const evil = await rawPost(reg.url, { Authorization: `Bearer ${reg.token}`, Host: `evil.example:${u.port}` });
    expect(evil.status).toBe(403);
    expect((await rawPost(reg.url, { Authorization: `Bearer ${reg.token}` })).status).toBe(200);
    await expect(connect({ url: reg.url, headers: { Authorization: 'Bearer nope' } })).rejects.toThrow();
  });

  it('revoke 后 token 立即失效（新连接与已建会话都 401），且幂等', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    const reg = await bridge.register(identity('r1'));
    const client = await connect(reg);
    await client.callTool({ name: 'report_progress', arguments: { note: 'hi' } });
    await reg.revoke();
    await reg.revoke();
    expect(bridge.activeRuns).toBe(0);
    expect((await rawPost(reg.url, { Authorization: `Bearer ${reg.token}` })).status).toBe(401);
    await expect(client.callTool({ name: 'report_progress', arguments: { note: 'again' } })).rejects.toThrow();
  });

  it('stop 关闭端口；之后 register 重新启动', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    const first = await bridge.register(identity('r1'));
    await bridge.stop();
    expect(bridge.url).toBeUndefined();
    await expect(rawPost(first.url, { Authorization: `Bearer ${first.token}` })).rejects.toThrow();
    const second = await bridge.register(identity('r2'));
    const client = await connect(second);
    expect((await client.listTools()).tools).toHaveLength(2);
  });
});

describe('AgentMcpBridge 工具', () => {
  it('ask_user 往返：身份、问题、选项透传；回答格式化', async () => {
    const { handlers, asks } = recordingHandlers(async () => ({ values: ['PostgreSQL'], freeText: '版本 16', deferred: false }));
    const bridge = newBridge(handlers);
    const reg = await bridge.register(identity('r1'));
    const client = await connect(reg);
    const result = await client.callTool({
      name: 'ask_user',
      arguments: { question: '用哪个数据库？', options: ['PostgreSQL', 'MySQL'], multiple: false },
    });
    expect(firstText(result)).toBe('[用户回答] 选择：PostgreSQL；补充：版本 16');
    expect(result.isError).toBeFalsy();
    expect(asks).toHaveLength(1);
    expect(asks[0]?.run.runId).toBe('r1');
    expect(asks[0]?.q).toEqual({ question: '用哪个数据库？', options: ['PostgreSQL', 'MySQL'], multiple: false });
  });

  it('ask_user 未回答 → 不要编造的指引；参数无效 → isError', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    const client = await connect(await bridge.register(identity('r1')));
    const deferred = await client.callTool({ name: 'ask_user', arguments: { question: '要不要部署？' } });
    expect(firstText(deferred)).toBe(ANSWER_DEFERRED_TEXT);
    const bad = await client.callTool({ name: 'ask_user', arguments: { question: '' } });
    expect(bad.isError).toBe(true);
    expect(firstText(bad)).toContain('ask_user 参数无效');
  });

  it('运行取消（register 的 signal）→ 挂起的 ask_user 立即返回已取消，handlers 收到 abort', async () => {
    const { handlers, asks } = recordingHandlers(() => new Promise<AgentAnswer>(() => undefined));
    const bridge = newBridge(handlers);
    const run = new AbortController();
    const client = await connect(await bridge.register(identity('r1'), { signal: run.signal }));
    const pending = client.callTool({ name: 'ask_user', arguments: { question: '继续吗？' } });
    await waitFor(() => asks.length === 1);
    const started = Date.now();
    run.abort();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe(ANSWER_CANCELLED_TEXT);
    expect(asks[0]?.signal?.aborted).toBe(true);
    // 取消后再问也立即返回已取消，不再打扰 handlers
    const again = await client.callTool({ name: 'ask_user', arguments: { question: '还在吗？' } });
    expect(firstText(again)).toBe(ANSWER_CANCELLED_TEXT);
    expect(asks).toHaveLength(1);
  });

  it('revoke 时挂起的 ask_user 也立即返回已取消', async () => {
    const { handlers, asks } = recordingHandlers(() => new Promise<AgentAnswer>(() => undefined));
    const bridge = newBridge(handlers);
    const reg = await bridge.register(identity('r1'));
    const client = await connect(reg);
    const pending = client.callTool({ name: 'ask_user', arguments: { question: '继续吗？' } });
    await waitFor(() => asks.length === 1);
    const revoking = reg.revoke();
    const result = await pending;
    await revoking;
    expect(firstText(result)).toBe(ANSWER_CANCELLED_TEXT);
  });

  it('handlers 迟迟不返回 → 桥侧安全超时按未回答处理，并通知 handlers 收卡', async () => {
    const { handlers, asks } = recordingHandlers(() => new Promise<AgentAnswer>(() => undefined));
    const bridge = newBridge(handlers, { askSafetyTimeoutMs: 150 });
    const client = await connect(await bridge.register(identity('r1')));
    const result = await client.callTool({ name: 'ask_user', arguments: { question: '在吗？' } });
    expect(firstText(result)).toBe(ANSWER_DEFERRED_TEXT);
    expect(asks[0]?.signal?.aborted).toBe(true);
  });

  it('report_progress：空白折叠、截 200 字、带运行身份', async () => {
    const { handlers, progress } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const bridge = newBridge(handlers);
    const client = await connect(await bridge.register(identity('r1')));
    const long = `开始\n\n构建  ${'很'.repeat(300)}`;
    const result = await client.callTool({ name: 'report_progress', arguments: { note: long } });
    expect(result.isError).toBeFalsy();
    expect(progress).toHaveLength(1);
    expect(progress[0]?.run.runId).toBe('r1');
    expect(Array.from(progress[0]?.note ?? '')).toHaveLength(200);
    expect(progress[0]?.note.startsWith('开始 构建 很')).toBe(true);
  });

  it('多运行并发隔离：各自身份、并发提问互不串；会话不能被别的 token 使用', async () => {
    const { handlers, asks } = recordingHandlers(async (call) => {
      await new Promise((r) => setTimeout(r, call.run.runId === 'a' ? 80 : 10));
      return { values: [], freeText: `answer-${call.run.runId}`, deferred: false };
    });
    const bridge = newBridge(handlers);
    const regA = await bridge.register(identity('a'));
    const regB = await bridge.register(identity('b'));
    expect(regA.url).toBe(regB.url);
    expect(regA.token).not.toBe(regB.token);
    const [clientA, clientB] = await Promise.all([connect(regA), connect(regB)]);
    const [ra, rb] = await Promise.all([
      clientA.callTool({ name: 'ask_user', arguments: { question: 'qa' } }),
      clientB.callTool({ name: 'ask_user', arguments: { question: 'qb' } }),
    ]);
    expect(firstText(ra)).toBe('[用户回答] answer-a');
    expect(firstText(rb)).toBe('[用户回答] answer-b');
    expect(asks.map((a) => `${a.run.runId}:${a.q.question}`).sort()).toEqual(['a:qa', 'b:qb']);
    // B 的会话 id 配 A 的 token → 403
    const sessionB = (clientB.transport as StreamableHTTPClientTransport).sessionId ?? '';
    const cross = await rawPostWithSession(regA.url, regA.token, sessionB);
    expect(cross).toBe(403);
    await regA.revoke();
    expect(firstText(await clientB.callTool({ name: 'report_progress', arguments: { note: 'b ok' } }))).toContain('已记录');
  });

  it('额外工具：默认不暴露；按运行选择性暴露；抛错转 isError；未注册名 register 报错', async () => {
    const { handlers } = recordingHandlers(async () => ({ values: [], freeText: '', deferred: true }));
    const seen: Array<{ runId: string; args: Record<string, unknown> }> = [];
    const bridge = newBridge(handlers, {
      extraTools: [
        {
          name: 'todo_add',
          description: '添加待办',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
          call: async (run, args) => {
            seen.push({ runId: run.runId, args });
            return `已添加：${String(args.title)}`;
          },
        },
        {
          name: 'boom',
          description: '总是失败',
          inputSchema: { type: 'object' },
          call: async () => {
            throw new Error('炸了');
          },
        },
      ],
    });
    await expect(bridge.register(identity('x'), { exposeTools: ['nope'] })).rejects.toThrow('未注册的 MCP 桥工具');
    const clientA = await connect(await bridge.register(identity('a'), { exposeTools: ['todo_add', 'boom'] }));
    const clientB = await connect(await bridge.register(identity('b')));
    expect((await clientA.listTools()).tools.map((t) => t.name)).toEqual(['ask_user', 'report_progress', 'todo_add', 'boom']);
    expect((await clientB.listTools()).tools.map((t) => t.name)).toEqual(['ask_user', 'report_progress']);
    const ok = await clientA.callTool({ name: 'todo_add', arguments: { title: '写测试' } });
    expect(firstText(ok)).toBe('已添加：写测试');
    expect(seen).toEqual([{ runId: 'a', args: { title: '写测试' } }]);
    const failed = await clientA.callTool({ name: 'boom', arguments: {} });
    expect(failed.isError).toBe(true);
    expect(firstText(failed)).toContain('炸了');
    await expect(clientB.callTool({ name: 'todo_add', arguments: { title: 'x' } })).rejects.toThrow(/Unknown tool/);
    expect(() =>
      bridge.registerTool({ name: 'ask_user', description: '', inputSchema: { type: 'object' }, call: async () => '' }),
    ).toThrow('冲突');
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function rawPostWithSession(url: string, token: string, sessionId: string): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          'Mcp-Session-Id': sessionId,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }));
  });
}
