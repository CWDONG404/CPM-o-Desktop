/**
 * mcp 插件单测（mock transport 注入：SDK InMemoryTransport + 真 McpServer）：
 * - 发现注册：enabled server 连接后工具以 mcp_<server>_<tool> 进大脑工具面，
 *   schema 直用 MCP inputSchema，统一 Bearer Token 鉴权头（config-or-env）；
 * - 默认预置：只有 stdio 型 browser（默认关），视图带 command/args；
 * - 鉴权头：server.authHeader > mcp.apiKey > 环境变量 MCP_API_KEY > 不带；stdio 型一律不下发；
 * - 降级隔离：单 server 连不上折叠为自身 degraded（指数退避），不拦其他 server；
 * - 截断与工件：大结果口播 ≤2048B（BrainToolExecutor 统一截断）+ 全文落 memory_l2 工件；
 * - 启停热生效：配置中心 servers.enabled 改动即连/断 + 注册/注销；
 * - 手动刷新：重连 + 重发现（重置退避）；未知 server undefined。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { TOOL_RESULT_MAX_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as memoryPlugin from '../src/plugins/memory';
import * as mcpPlugin from '../src/plugins/mcp';
import {
  ENV_MCP_API_KEY,
  mcpConfigSpec,
  mcpServerEntrySchema,
  type McpServerEntry,
  type McpTransportFactory,
} from '../src/plugins/mcp';

const contexts: Context[] = [];
let savedEnvToken: string | undefined;

beforeEach(() => {
  savedEnvToken = process.env[ENV_MCP_API_KEY];
  delete process.env[ENV_MCP_API_KEY];
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  if (savedEnvToken !== undefined) process.env[ENV_MCP_API_KEY] = savedEnvToken;
  else delete process.env[ENV_MCP_API_KEY];
});

// ─── mock MCP server 工厂（InMemoryTransport 双端对接真 SDK server） ───

interface MockToolDef {
  name: string;
  description: string;
  /** zod raw shape（SDK server 侧注册用）。 */
  shape: Record<string, z.ZodTypeAny>;
  handler: (args: Record<string, unknown>) => string;
}

function buildMockFactory(
  toolsByServer: Record<string, MockToolDef[]>,
  captured: { headers: Array<{ server: string; headers: Record<string, string> }> } = { headers: [] },
): McpTransportFactory {
  return (server: McpServerEntry, headers: Record<string, string>): Transport => {
    captured.headers.push({ server: server.name, headers });
    const tools = toolsByServer[server.name];
    if (tools === undefined) throw new Error(`mock：server ${server.name} 不可达`);
    const mcpServer = new McpServer({ name: server.name, version: '1.0.0' });
    for (const tool of tools) {
      mcpServer.registerTool(
        tool.name,
        { description: tool.description, inputSchema: tool.shape },
        async (args: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: tool.handler(args) }] }),
      );
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    void mcpServer.connect(serverTransport);
    return clientTransport;
  };
}

async function createCtx(factory: McpTransportFactory, options: { memory?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.memory === true) ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, { tavily: null });
  ctx.plugin(mcpPlugin, { createTransport: factory });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const testServer = (name: string, enabled = true): McpServerEntry => ({
  name,
  label: `${name} 测试`,
  url: `https://mcp.example.com/${name}/mcp`,
  enabled,
});

const echoTool: MockToolDef = {
  name: 'echo',
  description: '回显文本',
  shape: { text: z.string() },
  handler: (args) => `echo:${String(args.text)}`,
};

describe('发现与注册', () => {
  it('enabled server 连接后工具以 mcp_<server>_<tool> 注册进大脑工具面（schema 直用 inputSchema）', async () => {
    const captured = { headers: [] as Array<{ server: string; headers: Record<string, string> }> };
    const ctx = await createCtx(buildMockFactory({ demo: [echoTool] }, captured));
    ctx.configCenter.set(mcpConfigSpec.namespace, 'apiKey', 'test-key-123456');
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('demo')]);
    await vi.waitFor(() => {
      expect(ctx.mcp.listServers()[0]?.state).toBe('connected');
    });
    // MCP 工具默认按需装载（deferred）：不在每轮 chat 的工具定义里，只进 find_tools 索引；任务内激活后才带完整 schema
    expect(ctx.brain.toolExecutor.definitions().map((item) => item.function.name)).not.toContain('mcp_demo_echo');
    expect(ctx.brain.toolExecutor.listTools().find((item) => item.name === 'mcp_demo_echo')).toMatchObject({ deferred: true });
    expect(ctx.brain.toolExecutor.deferredIndex().map((item) => item.name)).toContain('mcp_demo_echo');
    expect(ctx.brain.toolExecutor.activateFor('task_mcp_demo', ['mcp_demo_echo'])).toEqual(['mcp_demo_echo']);
    const definitions = ctx.brain.toolExecutor.definitions('task_mcp_demo');
    const definition = definitions.find((item) => item.function.name === 'mcp_demo_echo');
    expect(definition).toBeDefined();
    expect(definition?.function.description).toContain('回显文本');
    // schema 直用 MCP inputSchema（zod → JSON Schema，含 text 字段）
    const parameters = definition?.function.parameters as { properties?: Record<string, unknown> };
    expect(parameters.properties).toHaveProperty('text');
    // 统一鉴权：Authorization: Bearer <mcp.apiKey>
    expect(captured.headers[0]?.headers.Authorization).toBe('Bearer test-key-123456');
    // 工具真跑一发（callTool 通路）
    const result = await ctx.brain.toolExecutor.execute('mcp_demo_echo', JSON.stringify({ text: '你好' }), {
      taskId: 't-mcp',
    });
    expect(result.spoken).toBe('echo:你好');
    // 状态视图：工具数与清单
    const view = ctx.mcp.listServers()[0];
    expect(view?.toolCount).toBe(1);
    expect(view?.tools[0]).toMatchObject({ name: 'echo', registeredName: 'mcp_demo_echo' });
  });

  it('默认只预置 stdio 型 browser（enabled:false），视图回传 command/args，不预置任何 HTTP 端点', async () => {
    const ctx = await createCtx(buildMockFactory({}));
    const views = ctx.mcp.listServers();
    expect(views).toHaveLength(1);
    const [browser] = views;
    expect(browser).toMatchObject({ name: 'browser', url: '', enabled: false, state: 'disabled', command: 'npx' });
    // 浏览器操作走 stdio：command 起 Playwright MCP（channel=chrome 免下载 Chromium）
    expect(browser?.args).toEqual(['-y', '@playwright/mcp@latest', '--browser', 'chrome']);
    // 统一 Token 默认留空（可选项）
    expect(ctx.mcp.config.apiKey).toBe('');
  });
});

describe('鉴权头（统一 Bearer Token 可选）', () => {
  const headersOf = (captured: { headers: Array<{ server: string; headers: Record<string, string> }> }, name: string) =>
    captured.headers.filter((item) => item.server === name).at(-1)?.headers;

  it('都没配：HTTP 型不带鉴权头照常连接；环境变量 MCP_API_KEY 兜底；配置中心优先于环境变量', async () => {
    const captured = { headers: [] as Array<{ server: string; headers: Record<string, string> }> };
    const ctx = await createCtx(buildMockFactory({ open: [echoTool] }, captured));
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('open')]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    expect(headersOf(captured, 'open')).toEqual({});

    process.env[ENV_MCP_API_KEY] = 'env-token-abc';
    await ctx.mcp.refresh('open');
    expect(headersOf(captured, 'open')).toEqual({ Authorization: 'Bearer env-token-abc' });

    ctx.configCenter.set(mcpConfigSpec.namespace, 'apiKey', 'config-token-xyz');
    await ctx.mcp.refresh('open');
    expect(headersOf(captured, 'open')).toEqual({ Authorization: 'Bearer config-token-xyz' });
  });

  it('server 级 authHeader 优先于统一 Token；stdio 型一律不下发鉴权头', async () => {
    const captured = { headers: [] as Array<{ server: string; headers: Record<string, string> }> };
    const ctx = await createCtx(buildMockFactory({ own: [echoTool], local: [echoTool] }, captured));
    ctx.configCenter.set(mcpConfigSpec.namespace, 'apiKey', 'shared-token');
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [
      { ...testServer('own'), authHeader: 'Token own-secret' },
      { name: 'local', label: '本机 stdio', url: '', enabled: true, command: 'node', args: ['server.mjs'] },
    ]);
    await vi.waitFor(() => {
      expect(ctx.mcp.listServers().every((view) => view.state === 'connected')).toBe(true);
    });
    expect(headersOf(captured, 'own')).toEqual({ Authorization: 'Token own-secret' });
    expect(headersOf(captured, 'local')).toEqual({});
    // stdio 型视图带 command/args（界面展示 + 启停回写不丢字段）
    const local = ctx.mcp.listServers().find((view) => view.name === 'local');
    expect(local).toMatchObject({ command: 'node', args: ['server.mjs'], url: '' });
    expect(ctx.brain.toolExecutor.deferredIndex().map((item) => item.name)).toContain('mcp_local_echo');
  });
});

describe('降级隔离', () => {
  it('单 server 连不上 → 自身 degraded（带退避），其余 server 正常发现注册', async () => {
    // mock 工厂只认识 good：bad 抛"不可达"
    const ctx = await createCtx(buildMockFactory({ good: [echoTool] }));
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('bad'), testServer('good')]);
    await vi.waitFor(() => {
      const states = new Map(ctx.mcp.listServers().map((view) => [view.name, view]));
      expect(states.get('good')?.state).toBe('connected');
      expect(states.get('bad')?.state).toBe('degraded');
    });
    const bad = ctx.mcp.listServers().find((view) => view.name === 'bad');
    expect(bad?.lastError).toContain('不可达');
    const names = ctx.brain.toolExecutor.deferredIndex().map((item) => item.name);
    expect(names).toContain('mcp_good_echo');
    expect(names.some((name) => name.startsWith('mcp_bad_'))).toBe(false);
    // 退避未到点：调用降级 server 的路径折叠为说明（不抛错）——经内部 executeTool
    const spoken = (await ctx.mcp.executeTool('bad', 'echo', {}, 't-bad')).spoken;
    expect(spoken).toContain('[工具失败]');
  });
});

describe('截断与工件', () => {
  it('大结果：口播 ≤2048B（executor 统一截断），全文落 memory_l2 工件（kind=artifact）', async () => {
    const bigTool: MockToolDef = {
      name: 'big',
      description: '大输出',
      shape: {},
      handler: () => '长'.repeat(4000), // 12000B UTF-8，远超 2048B
    };
    const ctx = await createCtx(buildMockFactory({ srv: [bigTool] }), { memory: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('srv')]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    const result = await ctx.brain.toolExecutor.execute('mcp_srv_big', '{}', { taskId: 't-big' });
    expect(Buffer.byteLength(result.spoken, 'utf8')).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    expect(result.artifactRef).toBeDefined();
    const row = ctx.sqlite.db
      .prepare('SELECT kind, task_id, body FROM memory_l2 WHERE id = ?')
      .get(result.artifactRef) as { kind: string; task_id: string; body: string };
    expect(row.kind).toBe('artifact');
    expect(row.task_id).toBe('t-big');
    expect(Buffer.byteLength(row.body, 'utf8')).toBe(12_000);
  });
});

describe('启停热生效', () => {
  it('配置中心 servers.enabled 翻转：开→连接+注册；关→断开+注销（execute 回停用说明）', async () => {
    const ctx = await createCtx(buildMockFactory({ srv: [echoTool] }));
    // 开
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('srv')]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    expect(ctx.brain.toolExecutor.deferredIndex().map((d) => d.name)).toContain('mcp_srv_echo');
    // 关（热生效：注销工具面 + 状态 disabled）
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('srv', false)]);
    await vi.waitFor(() => {
      expect(ctx.mcp.listServers()[0]?.state).toBe('disabled');
      expect(ctx.brain.toolExecutor.listTools().map((d) => d.name)).not.toContain('mcp_srv_echo');
    });
    expect(ctx.mcp.listServers()[0]?.toolCount).toBe(0);
    // 停用后直接调 executeTool 折叠为说明
    expect((await ctx.mcp.executeTool('srv', 'echo', { text: 'x' }, 't')).spoken).toContain('[MCP 服务已停用]');
    // 插件级开关：mcp.enabled=false 时视图全 disabled
    ctx.configCenter.set(mcpConfigSpec.namespace, 'enabled', false);
    await vi.waitFor(() => expect(ctx.mcp.listServers().every((view) => view.state === 'disabled')).toBe(true));
  });

  it('refresh：重连 + 重发现（重置退避）；未知 server 返回 undefined', async () => {
    const ctx = await createCtx(buildMockFactory({ srv: [echoTool] }));
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [testServer('srv')]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    const view = await ctx.mcp.refresh('srv');
    expect(view?.state).toBe('connected');
    expect(view?.toolCount).toBe(1);
    expect(await ctx.mcp.refresh('ghost')).toBeUndefined();
  });
});

describe('server 条目 schema（HTTP/stdio 两型）', () => {
  it('stdio 型（command 无 url）合法；两者皆缺拒绝；HTTP 型照旧', () => {
    expect(mcpServerEntrySchema.safeParse({ name: 'browser', label: '浏览器', enabled: false, command: 'npx', args: ['-y', '@playwright/mcp@latest'] }).success).toBe(true);
    expect(mcpServerEntrySchema.safeParse({ name: 'x', label: 'X', enabled: false }).success).toBe(false);
    expect(mcpServerEntrySchema.safeParse({ name: 'x', label: 'X', enabled: false, url: 'https://a/mcp' }).success).toBe(true);
  });
});
