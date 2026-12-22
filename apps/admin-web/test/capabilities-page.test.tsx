/**
 * 能力页薄壳 + 各 tab 的静态渲染（假 /api/v1 + 用页面同款查询键预取；MCP 区块按对外接口 mock 掉，与 MCP 线的实现解耦）：
 * - tab 计数（前台 4 / 后台 5 / MCP 3 / 子智能体 2 / 热注册 3）、MCP 降级警示点、热注册待审数；
 * - 只渲染当前 tab；后台 tab 不平铺 mcp_ 工具、顶部有 MCP 汇总；skill 层不出现；
 * - 前台：内建行主开关 = o5-adapter 原生键，前台层被单独关掉时警示；直调行需授权时红色警示；
 * - 深链：?tab= / 旧区块 hash / #tool-<name>（同名工具按 ?tab 区分，MCP 工具交给 McpPanel 的 focusTool / focusServer）；
 * - 工具详情抽屉内容：来源、两者都开才生效、按需装载 / 需授权、无 skill；参数 schema 对所有工具都显示
 *   （前台工具取前台目录的、其余取 BrainToolInfo.parameters，同名工具按打开它的 tab 取，toolSchemaOf）。
 * - 本页「设置」抽屉（X2）：?settings= 与 ?tab= / hash 并存——带 tab + settings 进页两者都生效；「去配置」相对当前地址叠加参数。
 *   抽屉本体（antd Drawer 静态渲染不出内容）按对外接口 mock 成一个标记，只断言页面交给它的 open / focus。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 设置弹窗 store 在开发模式下会往 window 上挂调试句柄：静态渲染没有 window，先垫一个
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop };
});

import type { McpPanelProps } from '../src/components/capabilities/mcp';
import type { FeatureSettingsDrawerProps } from '../src/components/settings/feature';
import ToolsPage from '../src/pages/ToolsPage';
import { ToolDetail } from '../src/components/capabilities/ToolDrawer';
import { fetchAgentProfiles, fetchBrainTools, fetchConfigNamespace, fetchDynamicTools, fetchForegroundTools } from '../src/api/admin';
import { fetchForegroundDirect, fetchToolSwitchesBatch } from '../src/api/capabilities';
import { backgroundRows, toolSchemaOf } from '../src/components/capabilities/capabilityModel';
import { useLocaleStore } from '../src/i18n/locale';
import type { AgentCliStatus, BrainToolInfo, DynamicToolView, ForegroundToolInfo, ToolSwitchesEntry } from '../src/types/api';
import { mockApi, type MockApi } from './helpers/mockApi';
import { seedStore } from './helpers/ssrStore';

vi.mock('../src/components/settings/feature/FeatureSettingsDrawer', () => ({
  FeatureSettingsDrawer: (props: FeatureSettingsDrawerProps) => (
    <div data-feature-drawer={props.feature} data-open={String(props.open)} data-focus-ns={props.focus?.namespace ?? ''} data-focus-field={props.focus?.field ?? ''} />
  ),
  releaseSettingsChrome: () => undefined,
}));

vi.mock('../src/components/capabilities/mcp', () => ({
  McpPanel: (props: McpPanelProps) => <div data-mcp-panel="" data-focus-tool={props.focusTool ?? ''} data-focus-server={props.focusServer ?? ''} />,
  AddMcpServerButton: () => <button type="button" data-add-mcp="">add</button>,
  useMcpSummary: () => ({ servers: 3, connected: 2, degraded: 1, tools: 40, enabledTools: 38, directTools: 1, isLoading: false, error: null }),
}));

const params = { type: 'object', properties: { expression: { type: 'string' } } };
const brainParams = { type: 'object', properties: { expression: { type: 'string', description: '后台版' } }, required: ['expression'] };
const mcpParams = { type: 'object', properties: { query: { type: 'string' } } };
const fg = (name: string, source: ForegroundToolInfo['source'], extra: Partial<ForegroundToolInfo> = {}): ForegroundToolInfo => ({
  name, description: `${name} 前台描述。第二句。`, source, parameters: params, enabled: true, configuredEnabled: true, ...extra,
});
const brain = (name: string, source: BrainToolInfo['source'], extra: Partial<BrainToolInfo> = {}): BrainToolInfo => ({
  name, description: `${name} 后台描述。`, source, availability: { status: 'ok', detail: '已注册' }, definitionChars: 400, ...extra,
});
const dyn = (name: string, status: DynamicToolView['status']): DynamicToolView => ({ name, description: `${name} 热注册`, kind: 'shell', risk: 'medium', entry: `${name}.sh`, status });

const FOREGROUND: ForegroundToolInfo[] = [
  fg('delegate_task', 'builtin', { configKey: 'delegateTaskEnabled' }),
  fg('calculate', 'builtin', { configKey: 'calculateEnabled', enabled: false }),
  fg('my_dyn', 'dynamic'),
  fg('mcp_gh_delete', 'direct', { brainSource: 'mcp', mcpServer: 'gh', needsAuthorization: true }),
];
const BRAIN: BrainToolInfo[] = [
  brain('shell', 'builtin', { switchKey: 'shellEnabled', enabled: true, needsAuthorization: true }),
  brain('calculate', 'builtin', { switchKey: 'calculateEnabled', enabled: true, parameters: brainParams }),
  brain('web_search', 'builtin', { switchKey: 'webSearchEnabled', enabled: true, availability: { status: 'missing_key', detail: '缺 Tavily Key', config: { namespace: 'brain-tools', key: 'tavilyApiKey' } } }),
  brain('show_canvas', 'builtin', { definitionChars: 8_200 }),
  brain('mcp_gh_search', 'mcp', { mcpServer: 'gh', mcpTool: 'search', deferred: true, parameters: mcpParams }),
  brain('mcp_gh_delete', 'mcp', { mcpServer: 'gh', mcpTool: 'delete', deferred: true, needsAuthorization: true }),
  brain('my_dyn', 'dynamic'),
];
const DYNAMIC: DynamicToolView[] = [dyn('my_dyn', 'active'), dyn('cand', 'pending'), dyn('old', 'disabled')];
const AGENTS = [{ name: 'claude', enabled: true, found: true }, { name: 'codex', enabled: false, found: true }] as AgentCliStatus[];
/** calculate 的前台层被单独关掉（o5-adapter 原生开着）。 */
const SWITCHES: Record<string, Partial<ToolSwitchesEntry>> = { calculate: { frontend: false } };

const field = (key: string, value: unknown) => ({ key, kind: 'boolean', defaultValue: true, value, source: 'db', uiHint: { label: key, help: `${key} 说明`, tier: 'common' } });
const CONFIG: Record<string, unknown> = {
  'o5-adapter': { namespace: 'o5-adapter', label: 'o5', version: 1, fields: [field('delegateTaskEnabled', true), field('calculateEnabled', true), field('queryTaskProgressEnabled', true)] },
  'brain-tools': { namespace: 'brain-tools', label: 'bt', version: 1, fields: [field('shellEnabled', true), field('calculateEnabled', true), field('webSearchEnabled', true)] },
  tools: { namespace: 'tools', label: 'tools', version: 1, fields: [field('switchOverrides', {}), field('descriptionOverrides', {})] },
  interaction: { namespace: 'interaction', label: 'interaction', version: 1, fields: [field('profiles', [])] },
};

let api: MockApi | undefined;

function switchesOf(url: URL): ToolSwitchesEntry[] {
  const names = (url.searchParams.get('names') ?? '').split(',').filter((name) => name !== '');
  return names.map((name) => ({ name, frontend: name !== 'my_dyn', background: true, skill: true, ...SWITCHES[name] }));
}

async function seed(): Promise<QueryClient> {
  api = mockApi({
    '/api/v1/tools/foreground': () => FOREGROUND,
    '/api/v1/tools/brain': () => BRAIN,
    '/api/v1/tools/dynamic': () => DYNAMIC,
    '/api/v1/agents': () => ({ profiles: AGENTS }),
    '/api/v1/tools/switches': switchesOf,
    '/api/v1/tools/foreground-direct': () => ({ profile: 'full', tools: ['mcp_gh_delete'], fileLocked: false }),
    '/api/v1/tools/calculate/description': () => ({ name: 'calculate', descriptionOverride: '' }),
    ...Object.fromEntries(Object.entries(CONFIG).map(([ns, body]) => [`/api/v1/config/${ns}`, () => body])),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rows = backgroundRows(BRAIN, DYNAMIC);
  const nameSets = [FOREGROUND.map((tool) => tool.name), [...rows.builtin, ...rows.dynamic].map((row) => row.name), ['my_dyn'], ['calculate'], ['mcp_gh_search']];
  await Promise.all([
    client.prefetchQuery({ queryKey: ['tools', 'foreground'], queryFn: fetchForegroundTools }),
    client.prefetchQuery({ queryKey: ['tools', 'brain'], queryFn: fetchBrainTools }),
    client.prefetchQuery({ queryKey: ['tools', 'dynamic'], queryFn: fetchDynamicTools }),
    client.prefetchQuery({ queryKey: ['agents'], queryFn: fetchAgentProfiles }),
    client.prefetchQuery({ queryKey: ['tools', 'foreground-direct'], queryFn: fetchForegroundDirect }),
    ...Object.keys(CONFIG).map((ns) => client.prefetchQuery({ queryKey: ['config', ns], queryFn: () => fetchConfigNamespace(ns) })),
    ...nameSets.map((names) => {
      const sorted = [...new Set(names)].sort();
      return client.prefetchQuery({ queryKey: ['tool-switches', sorted.join(',')], queryFn: async () => new Map((await fetchToolSwitchesBatch(sorted)).map((entry) => [entry.name, entry])) });
    }),
  ]);
  return client;
}

async function renderAt(entry: string): Promise<string> {
  const client = await seed();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <ToolsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某个工具行（从 data-tool 开始到下一行开始）的 HTML。 */
function rowOf(html: string, name: string): string {
  const start = html.indexOf(`data-tool="${name}"`);
  if (start < 0) return '';
  const next = html.indexOf('class="cap-row"', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

/** 当前激活 tab 的 key（antd Tabs 的 active 标签）。 */
function activeTab(html: string): string | undefined {
  return /data-tab-pane="([a-z]+)"/.exec(html)?.[1];
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('能力页 · 页头 / 总览 / tab', () => {
  it('tab 计数、降级警示点、待审数；总览数字与 chips；页头主操作来自 MCP 区块', async () => {
    const html = await renderAt('/capabilities');
    const counts = [...html.matchAll(/class="cap-tab-count">(\d+)</g)].map((match) => Number(match[1]));
    expect(counts).toEqual([4, 5, 3, 2, 3]);
    expect(html).toContain('data-badge="mcp-degraded"');
    expect(html).toContain('data-badge="dynamic-pending"');
    expect(html).toContain('data-add-mcp');
    expect(html).toContain('已启用 3 / 4');
    expect(html).toContain('data-chip="mcp_gh_delete" data-source="direct"');
    expect(html).not.toContain('data-chip="calculate"');
    expect(html).toContain('40 个工具');
    expect(html).toContain('3 个服务 · 2 已连接');
    expect(html).toContain('1 个可用');
    expect(html).toContain('data-delegate="on"');
  });

  it('默认只渲染前台 tab：内建行主开关 = o5-adapter 原生键；前台层被单独关掉时警示 + 恢复；直调需授权红色警示；后台行不在 DOM 里', async () => {
    const html = await renderAt('/capabilities');
    expect(activeTab(html)).toBe('foreground');
    expect(rowOf(html, 'delegate_task')).toContain('data-native-switch="o5-adapter.delegateTaskEnabled"');
    expect(rowOf(html, 'calculate')).toContain('data-warn="frontend-layer-off"');
    expect(rowOf(html, 'delegate_task')).not.toContain('data-warn="frontend-layer-off"');
    expect(rowOf(html, 'my_dyn')).toContain('data-layer="frontend"');
    const direct = rowOf(html, 'mcp_gh_delete');
    expect(direct).toContain('data-warn="direct-needs-auth"');
    expect(direct).toContain('data-direct-switch="mcp_gh_delete"');
    expect(html).toContain('data-extra-switch="queryTaskProgressEnabled"');
    expect(html).not.toContain('id="tool-shell"');
    expect(html).not.toMatch(/skill/i);
  });

  it('后台 tab：内建按用途分组 + 热注册；不平铺 mcp_ 工具，顶部一条 MCP 汇总；徽标只表达数据；skill 层不出现', async () => {
    const html = await renderAt('/capabilities?tab=background');
    expect(activeTab(html)).toBe('background');
    expect(html).not.toMatch(/id="tool-mcp_/);
    expect(html).toContain('data-role="mcp-summary"');
    expect(html).toContain('另有 MCP 工具 40 个（3 个服务）');
    expect(html).toContain('href="/capabilities?tab=mcp"');
    for (const group of ['group-exec', 'group-search', 'group-content', 'group-interaction', 'group-dynamic']) expect(html).toContain(`id="${group}"`);
    expect(rowOf(html, 'shell')).toContain('data-native-switch="brain-tools.shellEnabled"');
    expect(rowOf(html, 'shell')).toContain('data-badge="needs-auth"');
    expect(rowOf(html, 'web_search')).toContain('data-availability="missing_key"');
    // 「去配置」指向本页的配置面：在当前地址上叠加 ?settings=（不换 tab），打开本页设置抽屉并定位字段
    expect(rowOf(html, 'web_search')).toContain('href="/capabilities?tab=background&amp;settings=brain-tools&amp;settingsField=tavilyApiKey"');
    expect(html).toMatch(/data-settings-ns="brain-tools"[^>]*href="\/capabilities\?tab=background&amp;settings=brain-tools"/);
    expect(rowOf(html, 'show_canvas')).toContain('data-layer="background"');
    expect(rowOf(html, 'show_canvas')).toContain('定义 8.2k 字符');
    expect(rowOf(html, 'my_dyn')).toContain('data-layer="background"');
    expect(html).not.toMatch(/skill/i);
  });

  it('热注册 tab：待审核排最上并带批准 / 拒绝；在场的行只有前台 / 后台两个开关', async () => {
    const html = await renderAt('/capabilities?tab=dynamic');
    expect(activeTab(html)).toBe('dynamic');
    expect(html.indexOf('data-tool="cand"')).toBeLessThan(html.indexOf('data-tool="my_dyn"'));
    expect(rowOf(html, 'cand')).toContain('批准装载');
    const live = rowOf(html, 'my_dyn');
    expect(live).toContain('data-layer="frontend"');
    expect(live).toContain('data-layer="background"');
    expect(rowOf(html, 'old')).not.toContain('data-layer');
    expect(html).not.toMatch(/skill/i);
  });
});

describe('能力页 · 英文界面', () => {
  it('en：总览条与 tab 标签全走文案面，不串中文', async () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = await renderAt('/capabilities');
    const start = html.indexOf('data-role="overview"');
    const end = html.indexOf('data-tab-pane=');
    expect(start).toBeGreaterThan(0);
    const chrome = html.slice(start, end);
    expect(chrome).toContain('3 / 4 enabled');
    expect(chrome).toContain('Background tools');
    expect(chrome).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe('能力页 · 深链', () => {
  it('旧区块 hash 决定 tab；#tool-<name> 按 前台 → 后台 → MCP 查；?tab 优先（同名工具）', async () => {
    expect(activeTab(await renderAt('/capabilities#agents'))).toBe('agents');
    expect(activeTab(await renderAt('/capabilities#tool-shell'))).toBe('background');
    expect(activeTab(await renderAt('/capabilities#tool-calculate'))).toBe('foreground');
    const background = await renderAt('/capabilities?tab=background#tool-calculate');
    expect(activeTab(background)).toBe('background');
    expect(rowOf(background, 'calculate')).toContain('data-native-switch="brain-tools.calculateEnabled"');
  });

  it('MCP 工具行：切 MCP tab，focusTool / focusServer 交给 McpPanel', async () => {
    const html = await renderAt('/capabilities#tool-mcp_gh_search');
    expect(activeTab(html)).toBe('mcp');
    expect(html).toContain('data-focus-tool="mcp_gh_search" data-focus-server="gh"');
  });
});

/** 页面交给设置抽屉（mock 标记）的 open / focus。 */
function drawerOf(html: string): { open: string; ns: string; field: string } | undefined {
  const match = /data-feature-drawer="capabilities" data-open="(\w+)" data-focus-ns="([^"]*)" data-focus-field="([^"]*)"/.exec(html);
  return match === null ? undefined : { open: match[1] ?? '', ns: match[2] ?? '', field: match[3] ?? '' };
}

/** 页头「设置」按钮的开始标签。 */
function settingsButtonOf(html: string): string {
  return /<button[^>]*data-feature-settings-button="capabilities"[^>]*>/.exec(html)?.[0] ?? '';
}

describe('能力页 · 设置抽屉', () => {
  it('没带 ?settings=：抽屉关着；页头「设置」（齿轮）在「添加 MCP 服务」旁边', async () => {
    const html = await renderAt('/capabilities');
    expect(drawerOf(html)).toEqual({ open: 'false', ns: '', field: '' });
    expect(settingsButtonOf(html)).toContain('aria-expanded="false"');
    expect(settingsButtonOf(html)).toContain('aria-haspopup="dialog"');
    const button = html.indexOf('data-feature-settings-button="capabilities"');
    expect(button).toBeGreaterThan(-1);
    expect(html.indexOf('data-add-mcp')).toBeGreaterThan(button);
    expect(html.slice(button, html.indexOf('</button>', button))).toContain('设置');
  });

  it('带 tab + settings 进页：tab 照样生效，抽屉打开并落到该面 / 字段；「去配置」在当前地址上叠加参数（不换 tab、不丢 hash）', async () => {
    const agents = await renderAt('/capabilities?tab=agents&settings=agent-runner');
    expect(activeTab(agents)).toBe('agents');
    expect(drawerOf(agents)).toEqual({ open: 'true', ns: 'agent-runner', field: '' });
    expect(settingsButtonOf(agents)).toContain('aria-expanded="true"');
    expect(agents).toMatch(/data-settings-ns="agent-runner"[^>]*href="\/capabilities\?tab=agents&amp;settings=agent-runner"/);

    const background = await renderAt('/capabilities?tab=background&settings=brain-tools&settingsField=tavilyApiKey#tool-web_search');
    expect(activeTab(background)).toBe('background');
    expect(drawerOf(background)).toEqual({ open: 'true', ns: 'brain-tools', field: 'tavilyApiKey' });
    expect(rowOf(background, 'web_search')).toContain('href="/capabilities?tab=background&amp;settings=brain-tools&amp;settingsField=tavilyApiKey#tool-web_search"');
  });

  it('旧 hash 深链 + settings：tab 仍按 hash 解析；不是本页的配置面落本页第一个面（字段丢掉）', async () => {
    const html = await renderAt('/capabilities?settings=memory&settingsField=l1TokenBudget#tool-shell');
    expect(activeTab(html)).toBe('background');
    expect(drawerOf(html)).toEqual({ open: 'true', ns: 'brain-tools', field: '' });
  });
});

describe('工具详情抽屉', () => {
  async function renderDetail(name: string, origin: 'foreground' | 'background' | 'mcp'): Promise<string> {
    const client = await seed();
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ToolDetail name={name} origin={origin} onGoMcp={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('同名工具按打开它的 tab 取描述；前台 / 后台各列开关并写明两者都开才生效；有参数 schema；无 skill', async () => {
    const html = await renderDetail('calculate', 'background');
    expect(html).toContain('calculate 后台描述。');
    expect(html).toContain('前后台同名工具共用这条覆盖');
    expect(html).toContain('两者都开才生效');
    expect(html).toContain('data-native-switch="o5-adapter.calculateEnabled"');
    expect(html).toContain('data-native-switch="brain-tools.calculateEnabled"');
    expect(html).toContain('data-section="runtime"');
    expect(html).not.toMatch(/skill/i);
    // 参数 schema 也按 tab 取：后台打开 → 后台那份（BrainToolInfo.parameters），前台打开 → 前台目录那份
    expect(html).toContain('data-schema-from="background"');
    expect(html).toContain('参数 schema');
    const foregroundHtml = await renderDetail('calculate', 'foreground');
    expect(foregroundHtml).toContain('calculate 前台描述。');
    expect(foregroundHtml).toContain('data-schema-from="foreground"');
  });

  it('MCP 工具：来源与所属 server、按需装载、需授权、参数 schema（deferred 也有）；前台直调开关在需授权时置灰', async () => {
    const html = await renderDetail('mcp_gh_search', 'mcp');
    expect(html).toContain('是：只进 find_tools 索引');
    expect(html).toContain('在「MCP 服务」里查看');
    expect(html).toContain('data-schema-from="background"');
    expect(html).not.toContain('接口没有提供这个工具的参数 schema');
    const auth = await renderDetail('mcp_gh_delete', 'mcp');
    expect(auth).toContain('data-final="live"');
    // 后台面那份没给 parameters：如实说没有，不拿前台直调目录里的那份顶上
    expect(auth).toContain('接口没有提供这个工具的参数 schema');
  });

  it('toolSchemaOf：前台 tab 打开的前台工具取前台目录；其余取 BrainToolInfo；后台面没有才退回前台；选中的那面没给就是 undefined', () => {
    const foregroundCalc = FOREGROUND.find((tool) => tool.name === 'calculate');
    const brainCalc = BRAIN.find((tool) => tool.name === 'calculate');
    expect(toolSchemaOf('foreground', foregroundCalc, brainCalc)).toEqual({ from: 'foreground', parameters: params });
    expect(toolSchemaOf('background', foregroundCalc, brainCalc)).toEqual({ from: 'background', parameters: brainParams });
    expect(toolSchemaOf('foreground', undefined, brainCalc)).toEqual({ from: 'background', parameters: brainParams });
    expect(toolSchemaOf('mcp', foregroundCalc, undefined)).toEqual({ from: 'foreground', parameters: params });
    expect(toolSchemaOf('mcp', undefined, BRAIN.find((tool) => tool.name === 'mcp_gh_search'))).toEqual({ from: 'background', parameters: mcpParams });
    expect(toolSchemaOf('background', foregroundCalc, BRAIN.find((tool) => tool.name === 'shell'))).toBeUndefined();
    expect(toolSchemaOf('dynamic', undefined, undefined)).toBeUndefined();
  });
});
