/**
 * 能力页数据整形（components/capabilities/capabilityModel.ts）：
 * - 后台 tab 的行：内建 + 已批准 / 已启用的热注册（带上 brain 元数据），MCP 不平铺；热注册 tab 的排序（待审最上）；
 * - 深链目录：MCP 工具名 → server 来自 BrainToolInfo.mcpServer；
 * - 总览：前台已启用 / 总数与 chips（只列最终下发的）、后台内建可用数（停用态已合并开关与后台层）、热注册在场数、子智能体可用数、delegate_task 连接态；
 * - tab 计数与待审 / 降级标记。
 */
import { describe, expect, it } from 'vitest';
import { backgroundRows, buildOverview, capabilityCatalogs, sortDynamicTools, tabBadges } from '../src/components/capabilities/capabilityModel';
import type { AgentCliStatus, BrainToolInfo, DynamicToolView, ForegroundToolInfo } from '../src/types/api';

const fg = (name: string, source: ForegroundToolInfo['source'], enabled = true): ForegroundToolInfo => ({
  name,
  description: `${name} 描述`,
  source,
  parameters: { type: 'object', properties: {} },
  enabled,
  configuredEnabled: enabled,
});
const brain = (name: string, source: BrainToolInfo['source'], overrides: Partial<BrainToolInfo> = {}): BrainToolInfo => ({
  name,
  description: `${name} 描述`,
  source,
  availability: { status: 'ok', detail: '已注册' },
  ...overrides,
});
const dyn = (name: string, status: DynamicToolView['status']): DynamicToolView => ({ name, description: name, kind: 'shell', risk: 'low', entry: `${name}.sh`, status });
const agent = (name: string, enabled: boolean, found: boolean) => ({ name, enabled, found }) as AgentCliStatus;

const FOREGROUND = [fg('delegate_task', 'builtin'), fg('calculate', 'builtin', false), fg('my_dyn', 'dynamic'), fg('mcp_gh_search', 'direct')];
const BRAIN = [
  brain('shell', 'builtin', { switchKey: 'shellEnabled', enabled: true }),
  brain('web_search', 'builtin', { switchKey: 'webSearchEnabled', enabled: false, availability: { status: 'disabled', detail: '已停用' } }),
  brain('ask_user', 'builtin'),
  brain('mcp_gh_search', 'mcp', { mcpServer: 'gh', mcpTool: 'search', deferred: true }),
  brain('mcp_legacy_x', 'mcp'),
  brain('my_dyn', 'dynamic'),
];
const DYNAMIC = [dyn('my_dyn', 'active'), dyn('fresh', 'approved'), dyn('cand', 'pending'), dyn('old', 'disabled')];

describe('backgroundRows / capabilityCatalogs', () => {
  it('内建按接口顺序；热注册只收已批准 / 已启用，并带上 brain 元数据（有就带）；MCP 不进后台行', () => {
    const rows = backgroundRows(BRAIN, DYNAMIC);
    expect(rows.builtin.map((row) => row.name)).toEqual(['shell', 'web_search', 'ask_user']);
    expect(rows.dynamic.map((row) => row.name)).toEqual(['my_dyn', 'fresh']);
    expect(rows.dynamic[0]).toMatchObject({ kind: 'dynamic', brain: { name: 'my_dyn' } });
    expect(rows.dynamic[1]).not.toHaveProperty('brain');
    expect(backgroundRows(undefined, undefined)).toEqual({ builtin: [], dynamic: [] });
  });

  it('热注册 tab 顺序：待审核最上，其余 已启用 → 已批准 → 已停用，同状态保持接口顺序', () => {
    const tools = [dyn('a', 'disabled'), dyn('b', 'approved'), dyn('c', 'pending'), dyn('d', 'active'), dyn('e', 'pending')];
    expect(sortDynamicTools(tools).map((tool) => tool.name)).toEqual(['c', 'e', 'd', 'b', 'a']);
    expect(sortDynamicTools([])).toEqual([]);
  });

  it('目录：MCP 工具 → server 只认 mcpServer（不从 mcp_ 前缀反解）', () => {
    const catalogs = capabilityCatalogs(FOREGROUND, BRAIN, DYNAMIC);
    expect(catalogs.foreground).toEqual(['delegate_task', 'calculate', 'my_dyn', 'mcp_gh_search']);
    expect(catalogs.background).toEqual(['shell', 'web_search', 'ask_user', 'my_dyn', 'fresh']);
    expect(catalogs.mcp).toEqual({ mcp_gh_search: 'gh' });
    expect(catalogs.dynamic).toEqual(['my_dyn', 'fresh', 'cand', 'old']);
  });
});

describe('buildOverview / tabBadges', () => {
  it('前台：已启用 / 总数，chips 只列最终下发的（带来源）；后台：内建可用 / 总数、在场热注册、子智能体可用；delegate_task 开 → on', () => {
    const overview = buildOverview({ foreground: FOREGROUND, brain: BRAIN, dynamic: DYNAMIC, agents: [agent('claude', true, true), agent('codex', true, false), agent('dsh', false, true)] });
    expect(overview.foreground).toEqual({
      enabled: 3,
      total: 4,
      chips: [
        { name: 'delegate_task', source: 'builtin' },
        { name: 'my_dyn', source: 'dynamic' },
        { name: 'mcp_gh_search', source: 'direct' },
      ],
    });
    expect(overview.background).toEqual({ builtinEnabled: 2, builtinTotal: 3, dynamic: 2, agentsAvailable: 1, agentsTotal: 3 });
    expect(overview.delegate).toBe('on');
  });

  it('delegate_task 关 / 不在目录 → off；前台目录没到 → unknown', () => {
    expect(buildOverview({ foreground: [fg('delegate_task', 'builtin', false)] }).delegate).toBe('off');
    expect(buildOverview({ foreground: [fg('calculate', 'builtin')] }).delegate).toBe('off');
    expect(buildOverview({}).delegate).toBe('unknown');
  });

  it('tab 计数：前台全部行 / 后台内建 + 在场热注册 / MCP server 数 / 档位数 / 热注册全部；待审数与降级数', () => {
    const badges = tabBadges({ foreground: FOREGROUND, brain: BRAIN, dynamic: DYNAMIC, agents: [agent('claude', true, true)] }, { servers: 3, degraded: 1 });
    expect(badges).toEqual({ counts: { foreground: 4, background: 5, mcp: 3, agents: 1, dynamic: 4 }, dynamicPending: 1, mcpDegraded: 1 });
  });
});
