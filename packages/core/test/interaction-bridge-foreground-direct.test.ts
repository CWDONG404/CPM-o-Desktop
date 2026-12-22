/**
 * 前台工具目录与前台直调清单（能力页 GET /tools/foreground、GET / PUT /tools/foreground-direct 的 core 侧）：
 * - 目录：固定 10 个内建在前，之后热注册投影（source=dynamic，enabled = 新会话最终会下发），再之后档位 full 的
 *   frontendTools 逐个列出（source=direct，带 brainSource / mcpServer / needsAuthorization；解析不到 description=''、
 *   enabled=false；三层开关 frontend 层关掉 → enabled=false）；
 * - 读：{profile:'full', tools, fileLocked}；
 * - 写：只改 interaction.profiles 的 full 条目（没有就补，其它档位 / 字段原样保留）；去空白去重；需授权的拒收
 *   （默认档下的 mcp_*，清单里原有的也拒）；新加的未注册 / 与前台工具同名拒收；原有的暂未注册照留；≤32；
 *   写完新会话的工具面（预览）带上；interaction.profiles 由配置文件提供时拒写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { AdminValidationError, ConfigValidationError } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as mcpPlugin from '../src/plugins/mcp';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { createInteractionBridgeGateway } from '../src/plugins/interaction-bridge';
import type { McpServerEntry } from '../src/plugins/mcp';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const echoFactory = (server: McpServerEntry): Transport => {
  const mcpServer = new McpServer({ name: server.name, version: '1.0.0' });
  mcpServer.registerTool('echo', { description: '回显', inputSchema: { text: z.string() } }, async (args) => ({
    content: [{ type: 'text' as const, text: String(args.text) }],
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void mcpServer.connect(serverTransport);
  return clientTransport;
};

/** 带一个 MCP server（srv：mcp_srv_echo）、一个已审核的热注册工具（dyn_tool）与授权门的上下文。 */
async function createCtx(options: { configFile?: string; profiles?: unknown[] } = {}) {
  const dynamicDir = tmpDir('cpm-fg-direct-');
  const toolDir = path.join(dynamicDir, 'dyn');
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, 'entry.mjs'), 'process.stdout.write("ok")');
  fs.writeFileSync(
    path.join(toolDir, 'manifest.json'),
    JSON.stringify({ name: 'dyn_tool', description: '热注册测试工具', paramsSchema: { type: 'object', properties: {} }, kind: 'node', entry: 'entry.mjs', risk: 'low' }),
  );
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  if (options.profiles !== undefined) ctx.configCenter.set('interaction', 'profiles', options.profiles);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { tavily: null, llm: { chat: async () => ({ content: '结论', toolCalls: [] }) } });
  ctx.plugin(mcpPlugin, { createTransport: echoFactory });
  ctx.plugin(toolRegistryPlugin, { dynamicDir, watch: false });
  ctx.plugin(userPromptPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  ctx.configCenter.set('mcp', 'servers', [{ name: 'srv', label: 'srv', url: '', command: 'node', enabled: true }]);
  await vi.waitFor(() => expect(ctx.brain.toolExecutor.has('mcp_srv_echo')).toBe(true));
  expect(ctx.toolRegistry.approve('dyn_tool')).toBe(true);
  return { ctx, gateway: createInteractionBridgeGateway(ctx.interactionBridge) };
}

const fullProfile = (ctx: Context) =>
  (ctx.configCenter.get<Array<{ name: string }>>('interaction', 'profiles', [])).filter((profile) => profile.name === 'full');

describe('GET /tools/foreground：dynamic 与 direct 两类目录行', () => {
  it('内建 10 个在前；热注册投影 enabled 跟最终下发；直调逐个列出（含解析不到的）并带来源 / 授权需求', async () => {
    const { ctx, gateway } = await createCtx({
      profiles: [{ name: 'full', mode: 'full', frontendTools: ['read_web', 'mcp_srv_echo', 'ghost_tool'] }],
    });
    let catalog = gateway.listForegroundTools();
    expect(catalog.slice(0, 10).every((row) => row.source === 'builtin')).toBe(true);
    expect(catalog.some((row) => row.source === 'dynamic')).toBe(false);
    ctx.toolRegistry.setSwitches('dyn_tool', { frontend: true, background: true, skill: true });
    catalog = gateway.listForegroundTools();
    expect(catalog.find((row) => row.name === 'dyn_tool')).toMatchObject({ source: 'dynamic', enabled: true, configuredEnabled: true, description: '热注册测试工具' });
    const direct = catalog.filter((row) => row.source === 'direct');
    expect(direct.map((row) => row.name)).toEqual(['read_web', 'mcp_srv_echo', 'ghost_tool']);
    expect(direct[0]).toMatchObject({ brainSource: 'builtin', enabled: true, needsAuthorization: false });
    expect(direct[0]?.description).not.toBe('');
    expect(direct[1]).toMatchObject({ brainSource: 'mcp', mcpServer: 'srv', enabled: true, needsAuthorization: true });
    expect(direct[2]).toMatchObject({ description: '', enabled: false });
    expect(direct[2]).not.toHaveProperty('brainSource');
    // 三层开关 frontend 层关掉 → 不再下发（与新会话 init 同口径）
    ctx.configCenter.set('tools', 'switchOverrides', {
      ...ctx.configCenter.get<Record<string, unknown>>('tools', 'switchOverrides', {}),
      read_web: { frontend: false, background: true, skill: true },
    });
    expect(gateway.listForegroundTools().find((row) => row.name === 'read_web' && row.source === 'direct')?.enabled).toBe(false);
  });
});

describe('GET / PUT /tools/foreground-direct', () => {
  it('缺省空清单；写入补 full 条目、其它档位与字段原样保留；去空白去重；新会话工具面带上', async () => {
    const { ctx, gateway } = await createCtx({
      profiles: [{ name: 'eval-x', mode: 'frontend-only', frontendTools: ['calculate'], description: '评测档' }],
    });
    expect(gateway.getForegroundDirectTools!()).toEqual({ profile: 'full', tools: [], fileLocked: false });
    expect(gateway.setForegroundDirectTools!([' read_web ', 'read_web'])).toEqual({ profile: 'full', tools: ['read_web'], fileLocked: false });
    expect(ctx.configCenter.get('interaction', 'profiles', [])).toEqual([
      { name: 'eval-x', mode: 'frontend-only', frontendTools: ['calculate'], description: '评测档' },
      { name: 'full', mode: 'full', frontendTools: ['read_web'] },
    ]);
    expect(ctx.configCenter.history('interaction').some((entry) => entry.key === 'profiles')).toBe(true);
    expect(gateway.previewForegroundPrompt({}).enabledTools).toContain('read_web');
    // 已有 full 条目：只换 frontendTools，description / taskPrompt 等原样
    ctx.configCenter.set('interaction', 'profiles', [{ name: 'full', mode: 'full', frontendTools: [], description: '日常', taskPrompt: '自定义' }]);
    gateway.setForegroundDirectTools!(['read_web', 'file_read']);
    expect(fullProfile(ctx)).toEqual([{ name: 'full', mode: 'full', frontendTools: ['read_web', 'file_read'], description: '日常', taskPrompt: '自定义' }]);
    expect(gateway.setForegroundDirectTools!([]).tools).toEqual([]);
  });

  it('拒收：需授权（默认档 mcp_*）/ 新加的未注册 / 与前台工具同名 / 超 32 / 非字符串数组；消息列出名字与原因', async () => {
    const { gateway } = await createCtx();
    expect(() => gateway.setForegroundDirectTools!(['mcp_srv_echo'])).toThrow(AdminValidationError);
    expect(() => gateway.setForegroundDirectTools!(['mcp_srv_echo', 'read_web'])).toThrow(/mcp_srv_echo：当前权限档位下调用前要先授权/);
    expect(() => gateway.setForegroundDirectTools!(['ghost'])).toThrow(/ghost：不在任务模型工具面里/);
    expect(() => gateway.setForegroundDirectTools!(['web_search'])).toThrow(/web_search：前台已有同名工具/);
    const many = Array.from({ length: 33 }, (_, index) => `tool_${index}`);
    expect(() => gateway.setForegroundDirectTools!(many)).toThrow(/最多 32 个/);
    expect(() => gateway.setForegroundDirectTools!('read_web')).toThrow(/字符串数组/);
    expect(() => gateway.setForegroundDirectTools!([1])).toThrow(/字符串数组/);
    expect(gateway.getForegroundDirectTools!().tools).toEqual([]);
  });

  it('放手档下 mcp_* 可直调；切回标准档后整组确认会拒；原有的暂未注册名字照留', async () => {
    const { ctx, gateway } = await createCtx({ profiles: [{ name: 'full', mode: 'full', frontendTools: ['ghost_old'] }] });
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    expect(gateway.setForegroundDirectTools!(['ghost_old', 'mcp_srv_echo']).tools).toEqual(['ghost_old', 'mcp_srv_echo']);
    const row = gateway.listForegroundTools().find((item) => item.name === 'mcp_srv_echo' && item.source === 'direct');
    expect(row).toMatchObject({ enabled: true, needsAuthorization: false, mcpServer: 'srv' });
    ctx.configCenter.set('permission', 'tier', 'standard');
    expect(() => gateway.setForegroundDirectTools!(['ghost_old', 'mcp_srv_echo', 'read_web'])).toThrow(/mcp_srv_echo/);
    expect(gateway.setForegroundDirectTools!(['ghost_old', 'read_web']).tools).toEqual(['ghost_old', 'read_web']);
  });

  it('interaction.profiles 由配置文件提供：读出 fileLocked，写入拒绝', async () => {
    const file = path.join(tmpDir('cpm-fg-file-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ interaction: { profiles: [{ name: 'full', mode: 'full', frontendTools: ['read_web'] }] } }));
    const { ctx, gateway } = await createCtx({ configFile: file });
    expect(gateway.getForegroundDirectTools!()).toEqual({ profile: 'full', tools: ['read_web'], fileLocked: true });
    expect(() => gateway.setForegroundDirectTools!(['calculate'])).toThrow(ConfigValidationError);
    expect(ctx.configCenter.hasDb('interaction', 'profiles')).toBe(false);
  });
});
