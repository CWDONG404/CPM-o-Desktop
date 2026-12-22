/**
 * mcp 插件增删改单测（能力页 POST / PUT / PATCH / DELETE /mcp/servers 的 core 侧；内存 transport 注入）：
 * - 新增：写配置中心 mcp.servers（config_history 留痕）→ 热生效连接；视图不回显 authHeader 原文（authHeaderSet）、
 *   env 只回键名（envKeys）；重名 / 坏名 / url+command 同填 / POST 里的 env null 一律拒绝；
 * - 写回不丢字段：PATCH 启停后 env、authHeader、args 原样还在；PATCH 收到别的键指路 PUT；
 * - PUT 的「不变」语义：authHeader 省略 = 不变、'' = 清除；env 对象整体替换、null 值沿用已存值；改名拒绝；
 *   在线 server 改了连接参数 → 立即重连（transport 用新参数重建）；未知 server → undefined；
 * - 删除：断开 + 注销工具；未知 → false；顺带剪掉 tools.switchOverrides / interaction.profiles 各档位 frontendTools 里
 *   该 server 的工具名（mcp_<消毒后的 server 名>_*，`-` → `_`；更长前缀的仍在 server 照留），config_history 留痕；
 *   无可剪不写；某键由配置文件提供 → 跳过 + warn，删除照常成功；
 * - mcp.servers 由配置文件提供时四个写方法全部拒写（ConfigValidationError）；
 * - env 透传：真 stdio 子进程（fixtures/fake-mcp-env-server.mjs）看得到 server.env，且 PATH 等默认环境还在；
 * - 工具元数据：listTools 的 MCP 工具带 mcpServer（server 名原文，含 `-`）/ mcpTool。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { AdminValidationError, ConfigValidationError } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as mcpPlugin from '../src/plugins/mcp';
import { createMcpGateway, stdioServerParams, type McpServerEntry, type McpTransportFactory } from '../src/plugins/mcp';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mcp-env-server.mjs');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 内存 transport 工厂：任何 server 都给一个 echo 工具；记下每次建连时的条目（验重连参数）。 */
function echoFactory(seen: McpServerEntry[] = []): McpTransportFactory {
  return (server: McpServerEntry): Transport => {
    seen.push(server);
    const mcpServer = new McpServer({ name: server.name, version: '1.0.0' });
    mcpServer.registerTool('echo', { description: '回显文本', inputSchema: { text: z.string() } }, async (args) => ({
      content: [{ type: 'text' as const, text: `echo:${String(args.text)}` }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    void mcpServer.connect(serverTransport);
    return clientTransport;
  };
}

async function createCtx(options: { factory?: McpTransportFactory; configFile?: string } = {}): Promise<Context> {
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { tavily: null });
  ctx.plugin(mcpPlugin, options.factory !== undefined ? { createTransport: options.factory } : {});
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const stdioInput = {
  name: 'lark-docs',
  label: '飞书文档',
  command: 'npx',
  args: ['-y', '@larksuite/mcp'],
  env: { LARK_APP_ID: 'cli_a1', LARK_APP_SECRET: 'secret-value-123' },
};

const stored = (ctx: Context, name: string) => ctx.mcp.config.servers.find((server) => server.name === name);

describe('新增（addServer）', () => {
  it('写配置中心 + 热生效连接；视图不回显密钥：authHeaderSet / envKeys；工具元数据带 mcpServer / mcpTool', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    const view = gateway.addServer!(stdioInput);
    expect(view).toMatchObject({ name: 'lark-docs', label: '飞书文档', command: 'npx', enabled: true, authHeaderSet: false });
    expect(view.envKeys).toEqual(['LARK_APP_ID', 'LARK_APP_SECRET']);
    expect(JSON.stringify(view)).not.toContain('secret-value-123');
    expect(view).not.toHaveProperty('authHeader');
    // 落库 + config_history 留痕
    expect(stored(ctx, 'lark-docs')?.env).toEqual(stdioInput.env);
    expect(ctx.configCenter.history('mcp').some((entry) => entry.key === 'servers')).toBe(true);
    await vi.waitFor(() => expect(gateway.listServers().find((item) => item.name === 'lark-docs')?.state).toBe('connected'));
    const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'mcp_lark_docs_echo');
    expect(info).toMatchObject({ source: 'mcp', mcpServer: 'lark-docs', mcpTool: 'echo' });
    // HTTP 型配了独立鉴权头：只说配了，原文不出视图
    const http = gateway.addServer!({ name: 'remote', url: 'https://mcp.example.com/mcp', authHeader: 'Bearer abcdefgh12345678', enabled: false });
    expect(http).toMatchObject({ name: 'remote', label: 'remote', url: 'https://mcp.example.com/mcp', enabled: false, authHeaderSet: true });
    expect(JSON.stringify(gateway.listServers())).not.toContain('abcdefgh12345678');
  });

  it('重名 / 坏名 / url 与 command 同填 / 非 http(s) url / POST 里 env 值为 null：全部 AdminValidationError，不落库', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'demo', url: 'https://a.example/mcp', enabled: false });
    const before = JSON.stringify(ctx.mcp.config.servers);
    expect(() => gateway.addServer!({ name: 'demo', url: 'https://b.example/mcp' })).toThrow(/已存在/);
    expect(() => gateway.addServer!({ name: 'Bad_Name', url: 'https://b.example/mcp' })).toThrow(AdminValidationError);
    expect(() => gateway.addServer!({ name: 'both', url: 'https://b.example/mcp', command: 'npx' })).toThrow(/二选一/);
    expect(() => gateway.addServer!({ name: 'ftp', url: 'ftp://b.example/mcp' })).toThrow(/http\(s\)/);
    expect(() => gateway.addServer!({ name: 'none' })).toThrow(/url（HTTP 型）或 command/);
    expect(() => gateway.addServer!({ url: 'https://b.example/mcp' })).toThrow(/name 必填/);
    expect(() => gateway.addServer!({ name: 'nullenv', command: 'node', env: { TOKEN: null } })).toThrow(/沿用已存的值/);
    expect(() => gateway.addServer!({ name: 'badenv', command: 'node', env: { 'BAD-KEY': 'x' } })).toThrow(/环境变量名/);
    expect(JSON.stringify(ctx.mcp.config.servers)).toBe(before);
  });
});

describe('写回不丢字段（patchServer）', () => {
  it('PATCH 启停：env / authHeader / args 原样保留；改显示名；空显示名回落 name；别的键指路 PUT', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ ...stdioInput, authHeader: 'Token kept' });
    await vi.waitFor(() => expect(gateway.listServers().find((item) => item.name === 'lark-docs')?.state).toBe('connected'));
    const off = gateway.patchServer!('lark-docs', { enabled: false });
    expect(off).toMatchObject({ enabled: false, state: 'disabled', envKeys: ['LARK_APP_ID', 'LARK_APP_SECRET'], authHeaderSet: true });
    expect(off).toMatchObject({ toolCount: 0, tools: [] });
    expect(stored(ctx, 'lark-docs')).toMatchObject({ env: stdioInput.env, authHeader: 'Token kept', args: stdioInput.args, command: 'npx' });
    await vi.waitFor(() => expect(ctx.brain.toolExecutor.has('mcp_lark_docs_echo')).toBe(false));
    const on = gateway.patchServer!('lark-docs', { enabled: true, label: '飞书' });
    expect(on).toMatchObject({ enabled: true, label: '飞书' });
    expect(stored(ctx, 'lark-docs')?.env).toEqual(stdioInput.env);
    await vi.waitFor(() => expect(ctx.brain.toolExecutor.has('mcp_lark_docs_echo')).toBe(true));
    expect(gateway.patchServer!('lark-docs', { label: '  ' })?.label).toBe('lark-docs');
    // 鉴权头：'' 清除（回退统一 Token），其余字段不动
    expect(gateway.patchServer!('lark-docs', { authHeader: '' })?.authHeaderSet).toBe(false);
    expect(stored(ctx, 'lark-docs')).not.toHaveProperty('authHeader');
    expect(stored(ctx, 'lark-docs')?.env).toEqual(stdioInput.env);
    expect(() => gateway.patchServer!('lark-docs', { env: {} })).toThrow(/请用 PUT/);
    expect(() => gateway.patchServer!('lark-docs', { enabled: 'yes' })).toThrow(AdminValidationError);
    expect(gateway.patchServer!('ghost', { enabled: false })).toBeUndefined();
  });
});

describe('整条更新（updateServer）', () => {
  it('authHeader 省略不变 / 空串清除；env null 沿用、对象整体替换、{} 清空；改名拒绝；未知 undefined', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'remote', url: 'https://a.example/mcp', authHeader: 'Bearer old-token-1234', enabled: false });
    // 省略 authHeader = 不变；label 缺省回落 name；enabled 缺省沿用
    gateway.updateServer!('remote', { url: 'https://b.example/mcp' });
    expect(stored(ctx, 'remote')).toMatchObject({ url: 'https://b.example/mcp', authHeader: 'Bearer old-token-1234', enabled: false, label: 'remote' });
    gateway.updateServer!('remote', { url: 'https://b.example/mcp', authHeader: '' });
    expect(stored(ctx, 'remote')).not.toHaveProperty('authHeader');

    gateway.addServer!({ ...stdioInput, enabled: false });
    // env：null = 沿用已存值（界面不回显密钥时保留原值），新值覆盖，没列出的键删掉
    gateway.updateServer!('lark-docs', { name: 'lark-docs', command: 'npx', args: ['-y', '@larksuite/mcp@2'], env: { LARK_APP_SECRET: null, LARK_DOMAIN: 'feishu' } });
    expect(stored(ctx, 'lark-docs')).toMatchObject({ args: ['-y', '@larksuite/mcp@2'], env: { LARK_APP_SECRET: 'secret-value-123', LARK_DOMAIN: 'feishu' } });
    expect(stored(ctx, 'lark-docs')?.env).not.toHaveProperty('LARK_APP_ID');
    // 省略 env = 不变；{} = 清空
    gateway.updateServer!('lark-docs', { command: 'npx', args: [] });
    expect(stored(ctx, 'lark-docs')?.env).toEqual({ LARK_APP_SECRET: 'secret-value-123', LARK_DOMAIN: 'feishu' });
    gateway.updateServer!('lark-docs', { command: 'npx', env: {} });
    expect(stored(ctx, 'lark-docs')).not.toHaveProperty('env');
    expect(gateway.listServers().find((item) => item.name === 'lark-docs')).not.toHaveProperty('envKeys');
    // stdio → HTTP：command / args 去掉
    gateway.updateServer!('lark-docs', { url: 'https://lark.example/mcp' });
    expect(stored(ctx, 'lark-docs')).toMatchObject({ url: 'https://lark.example/mcp' });
    expect(stored(ctx, 'lark-docs')).not.toHaveProperty('command');
    expect(() => gateway.updateServer!('lark-docs', { name: 'other', url: 'https://x.example/mcp' })).toThrow(/不支持改名/);
    expect(() => gateway.updateServer!('lark-docs', { command: 'node', env: { NEVER_SET: null } })).toThrow(/NEVER_SET/);
    expect(gateway.updateServer!('ghost', { url: 'https://x.example/mcp' })).toBeUndefined();
  });

  it('在线 server 改了连接参数立即重连（transport 用新参数重建）；只改显示名不重连、工具描述跟着变', async () => {
    const seen: McpServerEntry[] = [];
    const ctx = await createCtx({ factory: echoFactory(seen) });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'local', command: 'node', args: ['v1.mjs'] });
    await vi.waitFor(() => expect(gateway.listServers()[1]?.state).toBe('connected'));
    const connects = seen.length;
    gateway.updateServer!('local', { label: '本机', command: 'node', args: ['v1.mjs'] });
    await vi.waitFor(() =>
      expect(ctx.brain.toolExecutor.listTools().find((item) => item.name === 'mcp_local_echo')?.description).toContain('[MCP·本机]'),
    );
    expect(seen.length).toBe(connects);
    gateway.updateServer!('local', { label: '本机', command: 'node', args: ['v2.mjs'], env: { MODE: 'fast' } });
    await vi.waitFor(() => expect(seen.at(-1)?.args).toEqual(['v2.mjs']));
    expect(seen.at(-1)?.env).toEqual({ MODE: 'fast' });
    await vi.waitFor(() => expect(gateway.listServers()[1]?.state).toBe('connected'));
  });
});

describe('整条更新：在途连接', () => {
  it('刚加完还在连接就改了参数：等在途连接（旧参数）收尾，再按新参数重连', async () => {
    const seen: McpServerEntry[] = [];
    const ctx = await createCtx({ factory: echoFactory(seen) });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'quick', command: 'node', args: ['old.mjs'] });
    expect(gateway.listServers().find((item) => item.name === 'quick')?.state).toBe('connecting');
    gateway.updateServer!('quick', { command: 'node', args: ['new.mjs'] });
    await vi.waitFor(() => expect(seen.at(-1)?.args).toEqual(['new.mjs']));
    await vi.waitFor(() => expect(gateway.listServers().find((item) => item.name === 'quick')?.state).toBe('connected'));
    expect(seen.map((entry) => entry.args?.[0])).toEqual(['old.mjs', 'new.mjs']);
  });
});

describe('删除（removeServer）', () => {
  it('断开 + 注销工具；未知 false', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'gone', command: 'node' });
    await vi.waitFor(() => expect(ctx.brain.toolExecutor.has('mcp_gone_echo')).toBe(true));
    expect(gateway.removeServer!('gone')).toBe(true);
    expect(gateway.listServers().map((item) => item.name)).toEqual(['browser']);
    await vi.waitFor(() => expect(ctx.brain.toolExecutor.has('mcp_gone_echo')).toBe(false));
    expect(gateway.removeServer!('gone')).toBe(false);
  });

  const on = { frontend: true, background: true, skill: true };
  const off = { frontend: false, background: true, skill: true };

  it('剪掉三层开关覆盖与各档位 frontendTools 里它的工具名（`-` 消毒成 `_`）；更长前缀的 server / 别的工具照留；config_history 留痕', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'my-srv', command: 'node', enabled: false });
    gateway.addServer!({ name: 'my-srv-x', command: 'node', enabled: false });
    gateway.addServer!({ name: 'other', command: 'node', enabled: false });
    ctx.configCenter.set('tools', 'switchOverrides', {
      mcp_my_srv_echo: off,
      mcp_my_srv_search: on,
      mcp_my_srv_x_echo: off,
      mcp_other_echo: off,
      calculate: off,
    });
    ctx.configCenter.set('interaction', 'profiles', [
      { name: 'full', mode: 'full', frontendTools: ['mcp_my_srv_echo', 'calculate', 'mcp_my_srv_x_echo'] },
      { name: 'lite', mode: 'frontend-only', frontendTools: ['mcp_my_srv_search'], description: '只留前台' },
      { name: 'duplex-only', mode: 'duplex-only' },
    ]);
    const toolsVersion = ctx.configCenter.dbVersion('tools', 'switchOverrides');
    const profilesVersion = ctx.configCenter.dbVersion('interaction', 'profiles');

    expect(gateway.removeServer!('my-srv')).toBe(true);
    expect(ctx.configCenter.get('tools', 'switchOverrides', {})).toEqual({ mcp_my_srv_x_echo: off, mcp_other_echo: off, calculate: off });
    expect(ctx.configCenter.get('interaction', 'profiles', [])).toEqual([
      { name: 'full', mode: 'full', frontendTools: ['calculate', 'mcp_my_srv_x_echo'] },
      { name: 'lite', mode: 'frontend-only', frontendTools: [], description: '只留前台' },
      { name: 'duplex-only', mode: 'duplex-only' },
    ]);
    // 配置中心写入：版本 +1，历史里最新一条就是剪完的值
    expect(ctx.configCenter.dbVersion('tools', 'switchOverrides')).toBe(toolsVersion + 1);
    expect(ctx.configCenter.dbVersion('interaction', 'profiles')).toBe(profilesVersion + 1);
    expect(ctx.configCenter.history('tools').find((entry) => entry.key === 'switchOverrides')?.value).toEqual({
      mcp_my_srv_x_echo: off,
      mcp_other_echo: off,
      calculate: off,
    });
    expect(ctx.configCenter.history('interaction').find((entry) => entry.key === 'profiles')?.version).toBe(profilesVersion + 1);

    // 档位里没有它的工具名：不写（不制造空历史）；三层开关照剪
    expect(gateway.removeServer!('other')).toBe(true);
    expect(ctx.configCenter.dbVersion('interaction', 'profiles')).toBe(profilesVersion + 1);
    expect(ctx.configCenter.get('tools', 'switchOverrides', {})).toEqual({ mcp_my_srv_x_echo: off, calculate: off });
    // 删更长前缀的那个：只剪它自己的
    expect(gateway.removeServer!('my-srv-x')).toBe(true);
    expect(ctx.configCenter.get('tools', 'switchOverrides', {})).toEqual({ calculate: off });
    expect(ctx.configCenter.get('interaction', 'profiles', [])).toEqual([
      { name: 'full', mode: 'full', frontendTools: ['calculate'] },
      { name: 'lite', mode: 'frontend-only', frontendTools: [], description: '只留前台' },
      { name: 'duplex-only', mode: 'duplex-only' },
    ]);
  });

  it('两键都没落库（缺省值）：删除不写 tools / interaction', async () => {
    const ctx = await createCtx({ factory: echoFactory() });
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'plain', command: 'node', enabled: false });
    expect(gateway.removeServer!('plain')).toBe(true);
    expect(ctx.configCenter.hasDb('tools', 'switchOverrides')).toBe(false);
    expect(ctx.configCenter.hasDb('interaction', 'profiles')).toBe(false);
  });

  it('三层开关由配置文件提供：跳过它并 warn，删除照常成功，档位名单照剪', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-mcp-prune-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ tools: { switchOverrides: { mcp_gone_echo: off, calculate: off } } }));
    const ctx = await createCtx({ factory: echoFactory(), configFile: file });
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined);
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'gone', command: 'node', enabled: false });
    ctx.configCenter.set('interaction', 'profiles', [{ name: 'full', mode: 'full', frontendTools: ['mcp_gone_echo'] }]);

    expect(gateway.removeServer!('gone')).toBe(true);
    expect(gateway.listServers().map((item) => item.name)).toEqual(['browser']);
    expect(ctx.configCenter.get('tools', 'switchOverrides', {})).toEqual({ mcp_gone_echo: off, calculate: off });
    expect(ctx.configCenter.hasDb('tools', 'switchOverrides')).toBe(false);
    expect(ctx.configCenter.get('interaction', 'profiles', [])).toEqual([{ name: 'full', mode: 'full', frontendTools: [] }]);
    const messages = warn.mock.calls.map((call) => call.map(String).join(' '));
    expect(messages.filter((message) => message.includes('switchOverrides'))).toHaveLength(1);
    expect(messages.find((message) => message.includes('switchOverrides'))).toContain(file);
  });
});

describe('配置文件提供 mcp.servers：四个写方法拒写', () => {
  it('add / update / patch / remove 都抛 ConfigValidationError，库里不落行', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-mcp-file-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ mcp: { servers: [{ name: 'filed', label: '文件里的', url: 'https://f.example/mcp', enabled: false }] } }));
    const ctx = await createCtx({ factory: echoFactory(), configFile: file });
    const gateway = createMcpGateway(ctx.mcp);
    expect(gateway.listServers().map((item) => item.name)).toEqual(['filed']);
    expect(() => gateway.addServer!({ name: 'new', url: 'https://n.example/mcp' })).toThrow(ConfigValidationError);
    expect(() => gateway.updateServer!('filed', { url: 'https://g.example/mcp' })).toThrow(/mcp\.servers/);
    expect(() => gateway.patchServer!('filed', { enabled: true })).toThrow(ConfigValidationError);
    expect(() => gateway.removeServer!('filed')).toThrow(ConfigValidationError);
    expect(ctx.configCenter.hasDb('mcp', 'servers')).toBe(false);
  });
});

describe('stdio env 透传', () => {
  it('stdioServerParams：env 叠在 SDK 默认环境之上（PATH 还在，同名以 server.env 为准）', () => {
    const params = stdioServerParams({ name: 'x', label: 'x', url: '', enabled: true, command: 'node', env: { FOO: 'bar', PATH: '/custom/bin' } });
    expect(params).toMatchObject({ command: 'node', args: [] });
    expect(params.env.FOO).toBe('bar');
    expect(params.env.PATH).toBe('/custom/bin');
    expect(stdioServerParams({ name: 'y', label: 'y', url: '', enabled: true, command: 'node' }).env.PATH).toBe(process.env.PATH);
  });

  it('真 stdio 子进程看得到 server.env，默认环境（PATH）照旧继承', async () => {
    const ctx = await createCtx();
    const gateway = createMcpGateway(ctx.mcp);
    gateway.addServer!({ name: 'env-probe', command: process.execPath, args: [FIXTURE], env: { CAPBE_PROBE: 'hello-env' } });
    await vi.waitFor(() => expect(gateway.listServers().find((item) => item.name === 'env-probe')?.state).toBe('connected'), {
      timeout: 15_000,
    });
    const result = await ctx.brain.toolExecutor.execute('mcp_env_probe_env_probe', JSON.stringify({ key: 'CAPBE_PROBE' }), { taskId: 't-env' });
    expect(JSON.parse(result.spoken)).toEqual({ value: 'hello-env', hasPath: true });
  }, 20_000);
});
