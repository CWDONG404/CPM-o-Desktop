/**
 * MCP 区块的写入动作（真 hook + 假 fetch）：
 * - 「全部停用 / 全部启用」= 一次批量 PUT /tools/switches（只带真正变了的条目），不逐个工具发请求；没得改时不发；
 * - server 启停 / 鉴权头 = PATCH /mcp/servers/:name，编辑 = PUT，删除 = DELETE，新增 = POST——都不再整组回写 PUT /config/mcp；
 *   编辑时已存的 env 值发 null（沿用），鉴权头留空不发；
 * - 前台直调 = PUT /tools/foreground-direct 整体替换清单；
 * - 深链定位 useFocusFlash：目标进 DOM 后滚到视口中间并高亮，同一目标只定位一次。
 * 本仓前端测试没有 DOM：react-dom/client 渲到一个最小假容器里（探针组件只跑 hook、渲染 null），act 冲刷。
 */
import { act } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  const elements = new Map<string, { scrollIntoView: (options: unknown) => void }>();
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  // react-dom/client 提交阶段只碰这几样（探针组件渲染 null，不建真节点）；getElementById 给深链定位用
  g.document ??= { activeElement: null, body: null, addEventListener: noop, removeEventListener: noop, getElementById: (id: string) => elements.get(id) ?? null };
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', hostname: '127.0.0.1', search: '' },
    localStorage,
    document: g.document,
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    HTMLIFrameElement: class {},
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { elements };
});

// antd 的全局提示要往 document.body 里挂节点：换成记录调用的桩
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock('antd', async (importOriginal) => ({ ...(await importOriginal<typeof import('antd')>()), message: toast }));

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import { formToInput, serverToForm } from '../src/components/capabilities/mcp/mcpForm';
import { useFocusFlash } from '../src/components/capabilities/mcp/useFocusFlash';
import { useMcpToolControls, type McpToolControls } from '../src/components/capabilities/mcp/useMcpToolControls';
import { useMcpServers } from '../src/hooks/useMcpServers';
import { BRAIN, DIRECT, MCP_CONFIG, SERVERS, TOOLS_CONFIG, docs, github, switchEntries } from './mcp-fixtures';

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}
const calls: Call[] = [];
const switches = new Map(switchEntries().map((entry) => [entry.name, entry]));

function route(method: string, path: string, query: URLSearchParams, body: Record<string, unknown> | undefined): unknown {
  const key = `${method} ${path}`;
  if (key === 'GET /api/v1/mcp/servers') return SERVERS;
  if (key === 'POST /api/v1/mcp/servers') return { ...docs, ...body, state: 'connecting', tools: [], toolCount: 0 };
  if (key === 'GET /api/v1/tools/switches') return (query.get('names') ?? '').split(',').map((name) => switches.get(name));
  if (key === 'PUT /api/v1/tools/switches') return body?.entries;
  if (key === 'GET /api/v1/tools/foreground-direct') return DIRECT;
  if (key === 'PUT /api/v1/tools/foreground-direct') return { ...DIRECT, tools: body?.tools };
  if (key === 'GET /api/v1/tools/brain') return BRAIN;
  if (key === 'GET /api/v1/config/mcp') return MCP_CONFIG;
  if (key === 'GET /api/v1/config/tools') return TOOLS_CONFIG;
  const server = /^\/api\/v1\/mcp\/servers\/([^/]+)$/.exec(path)?.[1];
  const view = SERVERS.find((candidate) => candidate.name === server);
  if (view !== undefined && (method === 'PATCH' || method === 'PUT')) return { ...view, ...body };
  if (view !== undefined && method === 'DELETE') return { name: view.name, deleted: true };
  return undefined;
}

const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://127.0.0.1:46399');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  calls.push({ method, path: `${url.pathname}${url.search}`, ...(body !== undefined ? { body } : {}) });
  const data = route(method, url.pathname, url.searchParams, body);
  const payload = data === undefined ? { code: 404, msg: `no route: ${method} ${url.pathname}`, data: null } : { code: 0, msg: 'ok', data };
  return new Response(JSON.stringify(payload), { status: data === undefined ? 404 : 200, headers: { 'Content-Type': 'application/json' } });
});

let api: { servers: ReturnType<typeof useMcpServers>; controls: McpToolControls } | null = null;
let flashId: string | undefined;
let flashTarget: string | undefined;

function Probe(): null {
  const servers = useMcpServers();
  const controls = useMcpToolControls(servers.serversQuery.data ?? []);
  api = { servers, controls };
  flashId = useFocusFlash(flashTarget, flashTarget !== undefined);
  return null;
}

const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: globalThis.document, addEventListener: () => undefined, removeEventListener: () => undefined };
const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
let root: Root;

const render = (): void => act(() => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
/** 等异步请求与重渲染落定。 */
async function settle(until: () => boolean = () => true): Promise<void> {
  for (let round = 0; round < 50; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    if (until() && client.isFetching() === 0 && client.isMutating() === 0) return;
  }
}
const writes = (): Call[] => calls.filter((call) => call.method !== 'GET');

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchStub);
  root = createRoot(container as unknown as Element);
  render();
  await settle(() => api?.controls.background('mcp_github_tool_1') !== undefined && api.controls.directAvailable);
});

afterAll(() => {
  act(() => root.unmount());
  client.clear();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  calls.length = 0;
  toast.success.mockClear();
});

describe('后台层：整组启用 / 停用', () => {
  it('数据就绪：一次批量 GET 取回全部 MCP 工具的开关', () => {
    expect(api?.controls.background('mcp_docs_search')).toBe(true);
    expect(api?.controls.background('mcp_docs_fetch_page')).toBe(false);
    expect(api?.controls.needsAuthorization('mcp_docs_fetch_page')).toBe(true);
  });

  it('「全部停用」9 个工具只发一次 PUT /tools/switches，不逐个发、不回写配置', async () => {
    await act(async () => api?.controls.setBackground(github.tools.map((tool) => tool.registeredName), false));
    await settle();
    const puts = writes();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ method: 'PUT', path: '/api/v1/tools/switches' });
    const entries = (puts[0]?.body?.entries ?? []) as Array<{ name: string; background: boolean; frontend: boolean }>;
    expect(entries.map((entry) => entry.name).sort()).toEqual(github.tools.map((tool) => tool.registeredName).sort());
    expect(entries.every((entry) => !entry.background && entry.frontend)).toBe(true);
    expect(calls.some((call) => /\/tools\/[^/]+\/switches/.test(call.path))).toBe(false);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('只带真正变了的条目；全都不用改时不发请求', async () => {
    await act(async () => api?.controls.setBackground(['mcp_docs_search', 'mcp_docs_fetch_page'], true));
    await settle();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.body?.entries).toEqual([{ name: 'mcp_docs_fetch_page', frontend: true, background: true, skill: true }]);
    calls.length = 0;
    await act(async () => api?.controls.setBackground(['mcp_docs_search'], true));
    await settle();
    expect(writes()).toHaveLength(0);
  });
});

describe('server 写入走按条接口', () => {
  it('启停 = PATCH {enabled}；鉴权头清除 = PATCH {authHeader: ""}；都不 PUT /config/mcp', async () => {
    await act(async () => api?.servers.toggleMutation.mutateAsync({ name: 'docs', enabled: false }));
    await act(async () => api?.servers.authHeaderMutation.mutateAsync({ name: 'docs', authHeader: '' }));
    await settle();
    expect(writes()).toEqual([
      { method: 'PATCH', path: '/api/v1/mcp/servers/docs', body: { enabled: false } },
      { method: 'PATCH', path: '/api/v1/mcp/servers/docs', body: { authHeader: '' } },
    ]);
  });

  it('编辑 = PUT（已存 env 值发 null 沿用，鉴权头没动就不发）；新增 = POST；删除 = DELETE', async () => {
    const edit = formToInput({ ...serverToForm(github), label: 'GitHub MCP' }, github);
    if (!edit.ok) throw new Error('form invalid');
    await act(async () => api?.servers.updateMutation.mutateAsync({ name: 'github', input: edit.input }));
    await act(async () => api?.servers.createMutation.mutateAsync({ name: 'fetch', label: 'fetch', command: 'uvx', args: ['mcp-server-fetch'] }));
    await act(async () => api?.servers.deleteMutation.mutateAsync('docs'));
    await settle();
    expect(writes()).toEqual([
      {
        method: 'PUT',
        path: '/api/v1/mcp/servers/github',
        body: { name: 'github', label: 'GitHub MCP', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: null } },
      },
      { method: 'POST', path: '/api/v1/mcp/servers', body: { name: 'fetch', label: 'fetch', command: 'uvx', args: ['mcp-server-fetch'] } },
      { method: 'DELETE', path: '/api/v1/mcp/servers/docs' },
    ]);
    expect(calls.some((call) => call.path.startsWith('/api/v1/config/mcp') && call.method !== 'GET')).toBe(false);
  });
});

describe('前台直调', () => {
  it('打开 = PUT /tools/foreground-direct 整体替换（保留清单里原有的工具）', async () => {
    await act(async () => api?.controls.setDirect('mcp_github_tool_1', true));
    await settle();
    expect(writes()).toEqual([
      { method: 'PUT', path: '/api/v1/tools/foreground-direct', body: { tools: ['mcp_docs_search', 'calculate', 'mcp_github_tool_1'] } },
    ]);
  });
});

describe('深链定位 useFocusFlash', () => {
  it('目标进 DOM 后滚到视口中间并高亮；同一目标不再重复定位', async () => {
    const scrollIntoView = vi.fn();
    fake.elements.set('tool-mcp_docs_search', { scrollIntoView });
    flashTarget = 'tool-mcp_docs_search';
    render();
    await settle();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(flashId).toBe('tool-mcp_docs_search');
    render();
    await settle();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
