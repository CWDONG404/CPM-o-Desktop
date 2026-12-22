/**
 * 任务模型工具面元数据（BrainToolExecutor.listTools）单测：
 * - 内建工具 source=builtin，可用性按次现取（密钥/依赖热生效）；
 * - source 分类：mcp 插件注册标 mcp、热注册缺省 dynamic（假 MCP client：InMemoryTransport + 真 SDK server）；
 * - binaryInPath 探测（shell/run_agent 可用性的底座）；
 * - 能力页元数据：MCP 工具带 mcpServer（server 名原文）/ mcpTool；全部工具带 needsAuthorization（随权限档位，
 *   会话级授权不影响；授权门缺席时缺省）；parameters = 模型实际看到的入参 schema（与 definitions() 同一份；
 *   deferred 的 MCP 工具也带，即 server 的 inputSchema；定义里没写 parameters 的缺省）；
 * - 三层开关后台层关掉：availability / 执行回填指向 tools.switchOverrides，switchKey / enabled 只描述原生开关
 *   （MCP / 热注册工具没有原生开关 → 不带 switchKey）；原生开关自己关着时仍指向 brain-tools。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as mcpPlugin from '../src/plugins/mcp';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import { mcpConfigSpec, type McpServerEntry, type McpTransportFactory } from '../src/plugins/mcp';
import { binaryInPath } from '../src/plugins/brain/tools';

const contexts: Context[] = [];
let savedTavilyKey: string | undefined;

beforeEach(() => {
  savedTavilyKey = process.env.TAVILY_API_KEY;
  delete process.env.TAVILY_API_KEY;
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  if (savedTavilyKey !== undefined) process.env.TAVILY_API_KEY = savedTavilyKey;
});

/** 假 MCP server：只暴露一个 echo 工具（同 mcp.test.ts 的 InMemoryTransport 双端对接）。 */
const echoFactory: McpTransportFactory = (server: McpServerEntry): Transport => {
  const mcpServer = new McpServer({ name: server.name, version: '1.0.0' });
  mcpServer.registerTool(
    'echo',
    { description: '回显', inputSchema: { text: z.string() } },
    async (args: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: String(args.text) }] }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void mcpServer.connect(serverTransport);
  return clientTransport;
};

async function createCtx(options: { mcp?: boolean; userPrompt?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { tavily: null });
  if (options.mcp === true) ctx.plugin(mcpPlugin, { createTransport: echoFactory });
  if (options.userPrompt === true) ctx.plugin(userPromptPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('listTools 工具面元数据', () => {
  it('内建工具 source=builtin，可用性按次现取（密钥/依赖热生效）', async () => {
    const ctx = await createCtx();
    const byName = new Map(ctx.brain.toolExecutor.listTools().map((info) => [info.name, info]));
    for (const name of ['shell', 'run_agent', 'calculate', 'web_search', 'read_web', 'file_read', 'file_write']) {
      expect(byName.get(name)?.source, name).toBe('builtin');
    }
    // serp_search 已移除（依赖内部 MCP 网关），联网搜索只有 web_search
    expect(byName.has('serp_search')).toBe(false);
    // web_search：零 key 也恒可用（免 key AnySearch 兜底）；detail 报降级链装配 + 配置直达
    const webSearch = byName.get('web_search')!;
    expect(webSearch.availability.status).toBe('ok');
    expect(webSearch.availability.detail).toContain('免 key');
    expect(webSearch.availability.config).toEqual({ namespace: 'brain-tools', key: 'tavilyApiKey' });
    // shell/run_agent：executor / agent-runner 缺席 → unavailable
    expect(byName.get('shell')?.availability.status).toBe('unavailable');
    expect(byName.get('shell')?.availability.detail).toContain('执行器');
    expect(byName.get('run_agent')?.availability.status).toBe('unavailable');
    // read_web：零依赖恒可用
    expect(byName.get('read_web')?.availability.status).toBe('ok');
    // 配上 Tavily key 后按次现取（不重启）：detail 跟着变、配置直达指针消失
    ctx.configCenter.set('brain-tools', 'tavilyApiKey', 'tvly-k');
    const after = ctx.brain.toolExecutor.listTools().find((info) => info.name === 'web_search')!;
    expect(after.availability.status).toBe('ok');
    expect(after.availability.detail).not.toBe(webSearch.availability.detail);
    expect(after.availability.config).toBeUndefined();
  });

  it('source 分类：mcp 注册标 mcp、热注册缺省 dynamic', async () => {
    const ctx = await createCtx({ mcp: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [
      { name: 'srv', label: 'srv 测试', url: 'https://mcp.example.com/mcp', enabled: true },
    ]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    const mcpInfo = ctx.brain.toolExecutor.listTools().find((info) => info.name === 'mcp_srv_echo');
    expect(mcpInfo?.source).toBe('mcp');
    // 热注册（无 source 参数）缺省 dynamic
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'adhoc_tool', description: '临时', parameters: { type: 'object', properties: {} } } },
      execute: async () => ({ spoken: 'ok' }),
    });
    expect(ctx.brain.toolExecutor.listTools().find((info) => info.name === 'adhoc_tool')?.source).toBe('dynamic');
  });

  it('binaryInPath：可达可执行文件为真、不存在的命令为假', () => {
    expect(binaryInPath(process.execPath)).toBe(true); // 绝对路径（node 自身）
    expect(binaryInPath('cpm-harness-definitely-missing-bin')).toBe(false);
  });
});

describe('能力页元数据：mcpServer / mcpTool / needsAuthorization', () => {
  it('MCP 工具带 server 名原文（含 -）与原始工具名；内建 / 热注册工具不带', async () => {
    const ctx = await createCtx({ mcp: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [
      { name: 'lark-docs', label: '飞书', url: '', command: 'node', enabled: true },
    ]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    const byName = new Map(ctx.brain.toolExecutor.listTools().map((info) => [info.name, info]));
    expect(byName.get('mcp_lark_docs_echo')).toMatchObject({ source: 'mcp', mcpServer: 'lark-docs', mcpTool: 'echo' });
    expect(byName.get('read_web')).not.toHaveProperty('mcpServer');
    // 授权门（user-prompt）没装：needsAuthorization 缺省（不知道）
    expect(byName.get('mcp_lark_docs_echo')).not.toHaveProperty('needsAuthorization');
  });

  it('parameters：模型实际看到的入参 schema；deferred 的 MCP 工具也带；定义里没写 parameters 的缺省', async () => {
    const ctx = await createCtx({ mcp: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [{ name: 'srv', label: 'srv', url: '', command: 'node', enabled: true }]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'bare_tool', description: '没写 parameters' } },
      execute: async () => ({ spoken: 'ok' }),
    });
    const byName = new Map(ctx.brain.toolExecutor.listTools().map((info) => [info.name, info]));
    // 内建：与随 chat 下发的有效定义同一份
    const sent = ctx.brain.toolExecutor.definitions().find((definition) => definition.function.name === 'read_web');
    expect(sent?.function.parameters).toBeDefined();
    expect(byName.get('read_web')?.parameters).toEqual(sent?.function.parameters);
    // MCP（默认按需装载，不随 chat 下发）：照样带，取 server 的 inputSchema
    const mcpInfo = byName.get('mcp_srv_echo');
    expect(mcpInfo?.deferred).toBe(true);
    expect(mcpInfo?.parameters).toMatchObject({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'] });
    expect(byName.get('bare_tool')).not.toHaveProperty('parameters');
  });

  it('needsAuthorization 随权限档位：standard 只标高风险前缀；hands-off 全假；cautious 除 ask_user 全真；会话级授权不影响', async () => {
    const ctx = await createCtx({ mcp: true, userPrompt: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [{ name: 'srv', label: 'srv', url: '', command: 'node', enabled: true }]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    const needs = () => new Map(ctx.brain.toolExecutor.listTools().map((info) => [info.name, info.needsAuthorization]));
    let map = needs();
    expect(map.get('mcp_srv_echo')).toBe(true);
    expect(map.get('shell')).toBe(true);
    expect(map.get('read_web')).toBe(false);
    expect(map.get('ask_user')).toBe(false);
    // 会话级授权（「本会话都允许」）只记在会话 scope 上：预览口径不受影响
    const pending = ctx.userPrompt.requestAuthorization({ taskId: 't1', sessionId: 's1', toolName: 'mcp_srv_echo', argsRaw: '{}' });
    const prompt = ctx.userPrompt.list()[0]!;
    expect(ctx.userPrompt.respond(prompt.id, { decision: 'session' })).toBe(true);
    await pending;
    expect(ctx.userPrompt.shouldConfirm('mcp_srv_echo', 's1')).toBe(false);
    expect(needs().get('mcp_srv_echo')).toBe(true);
    expect(ctx.brain.toolExecutor.needsAuthorization('mcp_srv_echo')).toBe(true);
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    map = needs();
    expect([...map.values()].every((value) => value === false)).toBe(true);
    ctx.configCenter.set('permission', 'tier', 'cautious');
    map = needs();
    expect(map.get('read_web')).toBe(true);
    expect(map.get('ask_user')).toBe(false);
  });
});

describe('三层开关后台层关掉：错链修正', () => {
  it('MCP / 热注册工具：可用性指向 tools.switchOverrides、不带 switchKey；执行回填指向三层开关', async () => {
    const ctx = await createCtx({ mcp: true });
    ctx.configCenter.set(mcpConfigSpec.namespace, 'servers', [{ name: 'srv', label: 'srv', url: '', command: 'node', enabled: true }]);
    await vi.waitFor(() => expect(ctx.mcp.listServers()[0]?.state).toBe('connected'));
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'adhoc_tool', description: '临时', parameters: { type: 'object', properties: {} } } },
      execute: async () => ({ spoken: 'ok' }),
    });
    const off = { frontend: true, background: false, skill: true };
    ctx.configCenter.set('tools', 'switchOverrides', { mcp_srv_echo: off, adhoc_tool: off });
    for (const name of ['mcp_srv_echo', 'adhoc_tool']) {
      const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === name)!;
      expect(info.availability, name).toMatchObject({ status: 'disabled', config: { namespace: 'tools', key: 'switchOverrides' } });
      expect(info.availability.detail).toContain('三层开关');
      expect(info.availability.detail).not.toContain('brain-tools');
      expect(info).not.toHaveProperty('switchKey');
      expect(info).not.toHaveProperty('enabled');
    }
    const spoken = (await ctx.brain.toolExecutor.execute('adhoc_tool', '{}', { taskId: 't' })).spoken;
    expect(spoken).toContain('[已停用]');
    expect(spoken).toContain('tools.switchOverrides');
    expect(spoken).not.toContain('brain-tools');
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).not.toContain('adhoc_tool');
  });

  it('内建工具：switchKey / enabled 仍是原生开关现状，可用性指向三层开关；原生开关关着时仍指向 brain-tools', async () => {
    const ctx = await createCtx();
    ctx.configCenter.set('tools', 'switchOverrides', { read_web: { frontend: true, background: false, skill: true } });
    let info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'read_web')!;
    expect(info).toMatchObject({ switchKey: 'readWebEnabled', enabled: true });
    expect(info.availability).toMatchObject({ status: 'disabled', config: { namespace: 'tools', key: 'switchOverrides' } });
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).not.toContain('read_web');
    ctx.configCenter.set('brain-tools', 'readWebEnabled', false);
    info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'read_web')!;
    expect(info).toMatchObject({ switchKey: 'readWebEnabled', enabled: false });
    expect(info.availability).toMatchObject({ status: 'disabled', config: { namespace: 'brain-tools', key: 'readWebEnabled' } });
  });
});
