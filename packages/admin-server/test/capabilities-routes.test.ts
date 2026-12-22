/**
 * 能力页改版新增路由的契约（网关替身，只验路由层：透传 / 状态码 / 路由顺序）：
 * - MCP：POST /mcp/servers（重名 409、校验 400）、PUT / PATCH / DELETE /mcp/servers/:name（未知 404）；
 *   配置文件锁定（ConfigValidationError）400；旧构建网关缺写方法 503；
 * - 三层开关批量：GET /tools/switches?names=a,b（先拆逗号再逐个 URL 解码、空 → [] 不打网关、坏编码 400）、
 *   PUT /tools/switches {entries}；路由顺序：/tools/switches 不被 /tools/:name/switches、/tools/dynamic、
 *   /tools/brain、/tools/foreground* 吃掉，反之亦然；
 * - 前台直调：GET / PUT /tools/foreground-direct（校验 400、旧构建 503、网关缺席 503）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import {
  AdminValidationError,
  ConfigValidationError,
  type BrainGateway,
  type ForegroundDirectToolsView,
  type InteractionBridgeGateway,
  type McpGateway,
  type McpServerStatusView,
  type ToolAdminGateway,
  type ToolSwitchesEntry,
} from '@cpmo/protocol';
import { createApiRouter, parseToolNamesQuery } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(options: Parameters<typeof createApiRouter>[0]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(options));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

const send = (url: string, method: string, body?: unknown) =>
  fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const view = (name: string, extra: Partial<McpServerStatusView> = {}): McpServerStatusView => ({
  name,
  label: name,
  url: '',
  command: 'npx',
  enabled: true,
  authHeaderSet: false,
  envKeys: ['TOKEN'],
  state: 'idle',
  toolCount: 0,
  tools: [],
  ...extra,
});

function fakeMcp(): McpGateway & { added: unknown[] } {
  const names = new Set(['browser', 'lark']);
  const added: unknown[] = [];
  return {
    added,
    listServers: () => [...names].map((name) => view(name)),
    refresh: async (name) => (names.has(name) ? view(name) : undefined),
    addServer: (input) => {
      const name = (input as { name?: unknown }).name;
      if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)) throw new AdminValidationError('MCP 服务校验失败：name');
      if (name === 'locked') throw new ConfigValidationError('「MCP 服务列表」由配置文件提供');
      added.push(input);
      names.add(name);
      return view(name);
    },
    updateServer: (name, input) => (names.has(name) ? view(name, { label: String((input as { label?: unknown }).label ?? name) }) : undefined),
    patchServer: (name, input) => (names.has(name) ? view(name, { enabled: (input as { enabled?: boolean }).enabled ?? true }) : undefined),
    removeServer: (name) => names.delete(name),
  };
}

describe('MCP 增删改路由', () => {
  it('POST 新增透传 body；重名 409；校验失败 400；配置文件锁定 400', async () => {
    const mcp = fakeMcp();
    const base = await listen({ mcp });
    const created = await send(`${base}/mcp/servers`, 'POST', { name: 'github', command: 'npx', env: { TOKEN: 'x' } });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ code: 0, data: { name: 'github', authHeaderSet: false, envKeys: ['TOKEN'] } });
    expect(mcp.added).toEqual([{ name: 'github', command: 'npx', env: { TOKEN: 'x' } }]);
    const dup = await send(`${base}/mcp/servers`, 'POST', { name: ' lark ', url: 'https://x.example/mcp' });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { msg: string }).msg).toContain('已存在');
    expect((await send(`${base}/mcp/servers`, 'POST', { name: 'Bad_Name' })).status).toBe(400);
    expect((await send(`${base}/mcp/servers`, 'POST', { name: 'locked', url: 'https://x.example/mcp' })).status).toBe(400);
  });

  it('PUT / PATCH / DELETE：命中透传，未知 404；DELETE 回 {name, deleted}', async () => {
    const base = await listen({ mcp: fakeMcp() });
    const put = await send(`${base}/mcp/servers/lark`, 'PUT', { label: '飞书', command: 'npx' });
    expect(await put.json()).toMatchObject({ data: { name: 'lark', label: '飞书' } });
    expect((await send(`${base}/mcp/servers/ghost`, 'PUT', { url: 'https://x.example/mcp' })).status).toBe(404);
    const patch = await send(`${base}/mcp/servers/lark`, 'PATCH', { enabled: false });
    expect(await patch.json()).toMatchObject({ data: { name: 'lark', enabled: false } });
    expect((await send(`${base}/mcp/servers/ghost`, 'PATCH', { enabled: false })).status).toBe(404);
    const removed = await send(`${base}/mcp/servers/lark`, 'DELETE');
    expect(await removed.json()).toMatchObject({ data: { name: 'lark', deleted: true } });
    expect((await send(`${base}/mcp/servers/lark`, 'DELETE')).status).toBe(404);
    // refresh 不被 PUT/PATCH/DELETE 的 :name 路由影响
    expect((await send(`${base}/mcp/servers/browser/refresh`, 'POST')).status).toBe(200);
  });

  it('旧构建网关（无写方法）四个写路由 503；网关缺席 503', async () => {
    const legacy: McpGateway = { listServers: () => [view('browser')], refresh: async () => undefined };
    const base = await listen({ mcp: legacy });
    for (const [path, method] of [['/mcp/servers', 'POST'], ['/mcp/servers/browser', 'PUT'], ['/mcp/servers/browser', 'PATCH'], ['/mcp/servers/browser', 'DELETE']] as const) {
      const response = await send(`${base}${path}`, method, method === 'DELETE' ? undefined : { name: 'x' });
      expect(response.status, `${method} ${path}`).toBe(503);
      expect(((await response.json()) as { msg: string }).msg).toContain('旧构建');
    }
    const bare = await listen({});
    expect((await send(`${bare}/mcp/servers`, 'POST', { name: 'x' })).status).toBe(503);
  });
});

function fakeToolAdmin(): ToolAdminGateway {
  const switches = (name: string): ToolSwitchesEntry => ({ name, frontend: true, background: true, skill: true });
  return {
    getSwitches: vi.fn(switches),
    setSwitches: vi.fn((name: string, input: unknown) => ({ name, ...(input as Omit<ToolSwitchesEntry, 'name'>) })),
    getDescription: (name) => ({ name, descriptionOverride: '' }),
    setDescription: (name) => ({ name, descriptionOverride: '' }),
    listDynamic: vi.fn(() => []),
    approveDynamic: () => 'not_found',
    rejectDynamic: () => 'not_found',
    listSwitches: vi.fn((names: readonly string[]) => names.map(switches)),
    setSwitchesBatch: vi.fn((entries: unknown) => {
      if (!Array.isArray(entries)) throw new AdminValidationError('工具开关校验失败：entries 须为数组');
      return entries as ToolSwitchesEntry[];
    }),
  };
}

describe('三层开关批量路由', () => {
  it('parseToolNamesQuery：先拆逗号再逐个解码（编码过的逗号留在名字里）、去空白去重、可重复给 names、坏编码 undefined', () => {
    expect(parseToolNamesQuery('/api/v1/tools/switches?names=shell,mcp_lark_docs_fetch')).toEqual(['shell', 'mcp_lark_docs_fetch']);
    expect(parseToolNamesQuery(`/x?names=${encodeURIComponent('a,b')},c&names=c,%20d%20`)).toEqual(['a,b', 'c', 'd']);
    expect(parseToolNamesQuery('/x?names=&other=1')).toEqual([]);
    expect(parseToolNamesQuery('/x')).toEqual([]);
    expect(parseToolNamesQuery('/x?names=%E4%B8')).toBeUndefined();
  });

  it('GET 透传解码后的名字；空 names → [] 且不打网关；坏编码 400；PUT 透传 entries、校验失败 400', async () => {
    const toolAdmin = fakeToolAdmin();
    const base = await listen({ toolAdmin });
    const names = ['shell', 'mcp_lark_docs_fetch', '工具 甲'];
    const response = await fetch(`${base}/tools/switches?names=${names.map(encodeURIComponent).join(',')}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: ToolSwitchesEntry[] }).data.map((entry) => entry.name)).toEqual(names);
    expect(toolAdmin.listSwitches).toHaveBeenCalledWith(names);
    expect(await (await fetch(`${base}/tools/switches?names=`)).json()).toMatchObject({ data: [] });
    expect(await (await fetch(`${base}/tools/switches`)).json()).toMatchObject({ data: [] });
    expect(toolAdmin.listSwitches).toHaveBeenCalledTimes(1);
    expect((await fetch(`${base}/tools/switches?names=%E4%B8`)).status).toBe(400);
    const entries = [{ name: 'shell', frontend: true, background: false, skill: true }];
    const put = await send(`${base}/tools/switches`, 'PUT', { entries });
    expect(await put.json()).toMatchObject({ data: entries });
    expect(toolAdmin.setSwitchesBatch).toHaveBeenCalledWith(entries);
    expect((await send(`${base}/tools/switches`, 'PUT', { entries: 'nope' })).status).toBe(400);
  });

  it('旧构建网关（无批量方法）503；网关缺席 503', async () => {
    const legacy = fakeToolAdmin();
    delete legacy.listSwitches;
    delete legacy.setSwitchesBatch;
    const base = await listen({ toolAdmin: legacy });
    expect((await fetch(`${base}/tools/switches?names=a`)).status).toBe(503);
    expect((await send(`${base}/tools/switches`, 'PUT', { entries: [] })).status).toBe(503);
    // 旧构建也不会把 /tools/switches 落进 /tools/:name/switches
    expect(legacy.getSwitches).not.toHaveBeenCalled();
    const bare = await listen({});
    expect((await fetch(`${bare}/tools/switches?names=a`)).status).toBe(503);
  });
});

function fakeInteraction(overrides: Partial<InteractionBridgeGateway> = {}): InteractionBridgeGateway {
  let tools: string[] = ['read_web'];
  const viewOf = (): ForegroundDirectToolsView => ({ profile: 'full', tools: [...tools], fileLocked: false });
  return {
    createDuplex: () => {
      throw new Error('not under test');
    },
    listSessions: () => [],
    sessionDetail: () => undefined,
    setPinned: () => false,
    setTitle: () => false,
    setArchived: () => 'not_found',
    setSessionGroup: () => 'not_found',
    deleteSession: () => 'not_found',
    listSessionGroups: () => [],
    createSessionGroup: () => ({ ok: false, reason: 'duplicate' }),
    renameSessionGroup: () => ({ ok: false, reason: 'not_found' }),
    deleteSessionGroup: () => undefined,
    listForegroundTools: vi.fn(() => []),
    previewForegroundPrompt: () => {
      throw new Error('not under test');
    },
    listPromptLanguages: () => [],
    getForegroundDirectTools: vi.fn(viewOf),
    setForegroundDirectTools: vi.fn((input: unknown) => {
      const next = input as string[];
      const bad = next.filter((name) => name.startsWith('mcp_'));
      if (bad.length > 0) throw new AdminValidationError(`前台直调校验失败：${bad.join('、')}：当前权限档位下需要授权`);
      tools = next;
      return viewOf();
    }),
    ...overrides,
  };
}

describe('前台直调路由', () => {
  it('GET 回清单；PUT 透传 tools；需授权的名字 400 并带原因', async () => {
    const interaction = fakeInteraction();
    const base = await listen({ interaction });
    expect(await (await fetch(`${base}/tools/foreground-direct`)).json()).toMatchObject({
      data: { profile: 'full', tools: ['read_web'], fileLocked: false },
    });
    const put = await send(`${base}/tools/foreground-direct`, 'PUT', { tools: ['read_web', 'calculate'] });
    expect(await put.json()).toMatchObject({ data: { tools: ['read_web', 'calculate'] } });
    expect(interaction.setForegroundDirectTools).toHaveBeenCalledWith(['read_web', 'calculate']);
    const rejected = await send(`${base}/tools/foreground-direct`, 'PUT', { tools: ['mcp_lark_docs_fetch'] });
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { msg: string }).msg).toContain('mcp_lark_docs_fetch');
    // /tools/foreground 与 /tools/foreground-direct 各走各的
    await fetch(`${base}/tools/foreground`);
    expect(interaction.listForegroundTools).toHaveBeenCalledTimes(1);
    expect(interaction.getForegroundDirectTools).toHaveBeenCalledTimes(1);
  });

  it('旧构建（无直调方法）503；网关缺席 503', async () => {
    const legacy = fakeInteraction();
    delete legacy.getForegroundDirectTools;
    delete legacy.setForegroundDirectTools;
    const base = await listen({ interaction: legacy });
    expect((await fetch(`${base}/tools/foreground-direct`)).status).toBe(503);
    expect((await send(`${base}/tools/foreground-direct`, 'PUT', { tools: [] })).status).toBe(503);
    const bare = await listen({});
    expect((await fetch(`${bare}/tools/foreground-direct`)).status).toBe(503);
  });
});

describe('路由顺序：/tools/* 字面量与参数路由互不吞', () => {
  it('全部网关在场时每条 /tools 路由只打到自己的网关方法', async () => {
    const toolAdmin = fakeToolAdmin();
    const interaction = fakeInteraction();
    const listTools = vi.fn(() => []);
    const brain = { list: () => [], listTools } as unknown as BrainGateway;
    const base = await listen({ toolAdmin, interaction, brain });
    await fetch(`${base}/tools/switches?names=a`);
    expect(toolAdmin.listSwitches).toHaveBeenCalledTimes(1);
    await send(`${base}/tools/switches`, 'PUT', { entries: [] });
    expect(toolAdmin.setSwitchesBatch).toHaveBeenCalledTimes(1);
    expect(toolAdmin.getSwitches).not.toHaveBeenCalled();
    expect(toolAdmin.setSwitches).not.toHaveBeenCalled();
    // 名叫 switches 的工具照样走逐个路由
    await fetch(`${base}/tools/switches/switches`);
    expect(toolAdmin.getSwitches).toHaveBeenCalledWith('switches');
    await fetch(`${base}/tools/foreground-direct`);
    await fetch(`${base}/tools/foreground`);
    await fetch(`${base}/tools/brain`);
    await fetch(`${base}/tools/dynamic`);
    expect(interaction.getForegroundDirectTools).toHaveBeenCalledTimes(1);
    expect(interaction.listForegroundTools).toHaveBeenCalledTimes(1);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(toolAdmin.listDynamic).toHaveBeenCalledTimes(1);
    expect(toolAdmin.listSwitches).toHaveBeenCalledTimes(1);
  });
});
