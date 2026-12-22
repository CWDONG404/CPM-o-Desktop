/**
 * MCP 区块测试共用的数据（不是测试文件）：三个 server（HTTP 已连接 / stdio 已连接且工具多于 8 个 / HTTP 降级）、
 * 三层开关、前台直调清单、/tools/brain 条目、mcp / tools 配置面描述，以及把它们预置进 QueryClient 的工具函数。
 * 显示名与描述用英文：非中文语言的渲染断言「不串中文」时不会被测试数据误伤。
 */
import { QueryClient } from '@tanstack/react-query';
import type { ConfigNamespaceDescriptor, ForegroundDirectToolsView } from '@cpmo/protocol';
import type { BrainToolInfo, McpServerStatusView, ToolSwitchesEntry } from '../src/types/api';

export const docs: McpServerStatusView = {
  name: 'docs',
  label: 'Docs Search',
  url: 'https://mcp.example.com/mcp',
  enabled: true,
  authHeaderSet: true,
  state: 'connected',
  toolCount: 2,
  tools: [
    { name: 'search', registeredName: 'mcp_docs_search', description: 'Full-text search over the docs' },
    { name: 'fetch-page', registeredName: 'mcp_docs_fetch_page', description: '' },
  ],
  connectedAt: 1,
};

export const github: McpServerStatusView = {
  name: 'github',
  label: 'GitHub',
  url: '',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  envKeys: ['GITHUB_TOKEN'],
  enabled: true,
  state: 'connected',
  toolCount: 9,
  tools: Array.from({ length: 9 }, (_, index) => ({
    name: `tool-${index + 1}`,
    registeredName: `mcp_github_tool_${index + 1}`,
    description: `GitHub tool ${index + 1}`,
  })),
  connectedAt: 1,
};

export const broken: McpServerStatusView = {
  name: 'broken',
  label: 'Broken Server',
  url: 'https://down.example.com/mcp',
  enabled: true,
  state: 'degraded',
  toolCount: 0,
  tools: [],
  lastError: 'connect ECONNREFUSED 10.0.0.1:443',
};

export const SERVERS = [docs, github, broken];

export const allToolNames = (servers: readonly McpServerStatusView[]): string[] =>
  [...new Set(servers.flatMap((server) => server.tools.map((tool) => tool.registeredName)))].sort();

/** docs.fetch-page 后台层关着，其余全开。 */
export function switchEntries(servers: readonly McpServerStatusView[] = SERVERS): ToolSwitchesEntry[] {
  return allToolNames(servers).map((name) => ({ name, frontend: true, background: name !== 'mcp_docs_fetch_page', skill: true }));
}

export const DIRECT: ForegroundDirectToolsView = { profile: 'full', tools: ['mcp_docs_search', 'calculate'], fileLocked: false };

const brainTool = (name: string, server: string, tool: string, needsAuthorization: boolean): BrainToolInfo => ({
  name,
  description: `[MCP·${server}] ${tool}`,
  source: 'mcp',
  availability: { status: 'ok', detail: '' },
  mcpServer: server,
  mcpTool: tool,
  needsAuthorization,
});

/** fetch-page 在当前权限档位下需授权（直调开关应禁用）；它的描述只在 /tools/brain 里有（带前缀）。 */
export const BRAIN: BrainToolInfo[] = [
  brainTool('mcp_docs_search', 'docs', 'search', false),
  { ...brainTool('mcp_docs_fetch_page', 'docs', 'fetch-page', true), description: '[MCP·Docs Search] Fetch one page by URL' },
  ...github.tools.map((tool) => brainTool(tool.registeredName, 'github', tool.name, false)),
];

export function configDescriptor(
  namespace: string,
  fields: Array<{ key: string; value: unknown; source?: 'file' | 'db' | 'default'; kind?: 'secret' | 'boolean' | 'json' }>,
): ConfigNamespaceDescriptor {
  return {
    namespace,
    label: namespace,
    version: 1,
    fields: fields.map((field) => ({
      key: field.key,
      kind: field.kind ?? 'json',
      defaultValue: null,
      value: field.value,
      ...(field.source !== undefined ? { source: field.source } : {}),
      ...(field.source === 'file' ? { sourceFile: '/etc/cpm/harness.yaml' } : {}),
      uiHint: { label: field.key, help: '', tier: 'common' },
    })),
  } as ConfigNamespaceDescriptor;
}

export const MCP_CONFIG = configDescriptor('mcp', [
  { key: 'servers', value: [] },
  { key: 'apiKey', value: { set: true, masked: 'sk-…abcd' }, kind: 'secret' },
  { key: 'prewarm', value: true, kind: 'boolean' },
]);
export const TOOLS_CONFIG = configDescriptor('tools', [{ key: 'switchOverrides', value: {} }]);

export interface SeedOptions {
  servers?: McpServerStatusView[];
  /** undefined = 不预置（查询未就绪）；'error' = 查询失败（旧服务端没有该接口）。 */
  switches?: ToolSwitchesEntry[] | 'error';
  /** undefined = 不预置（查询未就绪）；'error' = 查询失败（旧服务端没有该接口）。 */
  direct?: ForegroundDirectToolsView | 'error';
  brain?: BrainToolInfo[];
  mcpConfig?: ConfigNamespaceDescriptor;
  toolsConfig?: ConfigNamespaceDescriptor;
}

/** 把一个查询预置成失败态（配合 retryOnMount: false，渲染时不会被改回 pending）。 */
function failQuery(client: QueryClient, queryKey: readonly unknown[], message: string): void {
  client.getQueryCache().build(client, { queryKey }).setState({ status: 'error', error: new Error(message), errorUpdatedAt: 1, fetchStatus: 'idle' });
}

/** 预置好查询缓存的 QueryClient（静态渲染不发请求，组件直接读缓存）。 */
export function seededClient(options: SeedOptions = {}): QueryClient {
  const servers = options.servers ?? SERVERS;
  // retryOnMount: false —— 预置的失败态在渲染时不会被「挂载即重试」的乐观结果改回 pending
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(['mcp', 'servers'], servers);
  const switchesKey = ['tool-switches', allToolNames(servers).join(',')];
  const switches = 'switches' in options ? options.switches : switchEntries(servers);
  if (switches === 'error') failQuery(client, switchesKey, 'HTTP 503: /tools/switches');
  else if (switches !== undefined) {
    client.setQueryData(switchesKey, new Map(switches.map((entry) => [entry.name, entry])));
  }
  const direct = 'direct' in options ? options.direct : DIRECT;
  if (direct === 'error') failQuery(client, ['tools', 'foreground-direct'], 'HTTP 503: /tools/foreground-direct');
  else if (direct !== undefined) client.setQueryData(['tools', 'foreground-direct'], direct);
  client.setQueryData(['tools', 'brain'], options.brain ?? BRAIN);
  client.setQueryData(['config', 'mcp'], options.mcpConfig ?? MCP_CONFIG);
  client.setQueryData(['config', 'tools'], options.toolsConfig ?? TOOLS_CONFIG);
  return client;
}
