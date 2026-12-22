/**
 * 能力页数据整形（纯函数，无 React）：后台 tab 的行、深链用的工具目录、总览条数字与 tab 计数。
 * 数据源：/tools/foreground、/tools/brain、/tools/dynamic、/agents（子智能体档位）、MCP 区块的 useMcpSummary。
 */
import type { ForegroundToolSource } from '@cpmo/protocol';
import type { AgentCliStatus, BrainToolInfo, DynamicToolView, ForegroundToolInfo } from '../../types/api';
import type { McpSummary } from './mcp';
import type { CapabilityCatalogs, CapabilityTab } from './capabilityTabs';

/** 后台 tab 的一行：内建工具（BrainToolInfo）或已批准 / 已启用的热注册工具（brain 面里有就带上它的元数据）。 */
export type BackgroundRow =
  | { kind: 'builtin'; name: string; brain: BrainToolInfo }
  | { kind: 'dynamic'; name: string; dynamic: DynamicToolView; brain?: BrainToolInfo };

/** 热注册工具进入后台工具面的状态（待审核 / 已停用的只在「热注册」tab 里）。 */
export function isDynamicLive(tool: Pick<DynamicToolView, 'status'>): boolean {
  return tool.status === 'approved' || tool.status === 'active';
}

const DYNAMIC_STATUS_ORDER: Record<DynamicToolView['status'], number> = { pending: 0, active: 1, approved: 2, disabled: 3 };

/** 「热注册」tab 的顺序：待审核排最上面，其余按 已启用 → 已批准 → 已停用，同状态保持接口顺序。 */
export function sortDynamicTools(tools: readonly DynamicToolView[]): DynamicToolView[] {
  return tools
    .map((tool, index) => ({ tool, index }))
    .sort((left, right) => DYNAMIC_STATUS_ORDER[left.tool.status] - DYNAMIC_STATUS_ORDER[right.tool.status] || left.index - right.index)
    .map((entry) => entry.tool);
}

/** 详情抽屉展示的参数 schema：取自哪一面 + 那一面给的 JSON Schema（模型实际看到的那份）。 */
export interface ToolSchemaView {
  from: 'foreground' | 'background';
  parameters: Record<string, unknown>;
}

/**
 * 详情抽屉的参数 schema 取哪一份（与描述同口径：同名工具按打开它的 tab 取）：
 * 从前台 tab 打开、前台目录里有它 → 前台目录的 parameters（语音模型看到的）；其余取 BrainToolInfo.parameters
 * （任务模型看到的，deferred 的 MCP 工具也有）；后台面里没有它才退回前台目录。选中的那一面没给 schema → undefined（不拼凑另一面的）。
 */
export function toolSchemaOf(origin: CapabilityTab, foreground: ForegroundToolInfo | undefined, brain: BrainToolInfo | undefined): ToolSchemaView | undefined {
  const useForeground = foreground !== undefined && (origin === 'foreground' || brain === undefined);
  const parameters = useForeground ? foreground.parameters : brain?.parameters;
  if (parameters === undefined) return undefined;
  return { from: useForeground ? 'foreground' : 'background', parameters };
}

/** 后台 tab 的行：内建按接口顺序 + 已批准 / 已启用的热注册；MCP 工具不平铺（在「MCP 服务」tab 按服务管理）。 */
export function backgroundRows(brain: readonly BrainToolInfo[] | undefined, dynamic: readonly DynamicToolView[] | undefined): { builtin: BackgroundRow[]; dynamic: BackgroundRow[] } {
  const byName = new Map((brain ?? []).map((tool) => [tool.name, tool]));
  return {
    builtin: (brain ?? []).filter((tool) => tool.source === 'builtin').map((tool) => ({ kind: 'builtin' as const, name: tool.name, brain: tool })),
    dynamic: (dynamic ?? []).filter(isDynamicLive).map((tool) => {
      const info = byName.get(tool.name);
      return { kind: 'dynamic' as const, name: tool.name, dynamic: tool, ...(info !== undefined ? { brain: info } : {}) };
    }),
  };
}

/** `#tool-<name>` 查找用的目录。 */
export function capabilityCatalogs(
  foreground: readonly ForegroundToolInfo[] | undefined,
  brain: readonly BrainToolInfo[] | undefined,
  dynamic: readonly DynamicToolView[] | undefined,
): CapabilityCatalogs {
  const rows = backgroundRows(brain, dynamic);
  const mcp: Record<string, string> = {};
  for (const tool of brain ?? []) {
    if (tool.source === 'mcp' && tool.mcpServer !== undefined) mcp[tool.name] = tool.mcpServer;
  }
  return {
    foreground: (foreground ?? []).map((tool) => tool.name),
    background: [...rows.builtin, ...rows.dynamic].map((row) => row.name),
    mcp,
    dynamic: (dynamic ?? []).map((tool) => tool.name),
  };
}

/** 后台工具是否最终可用于委派（brain 面的 enabled / 停用态已合并 brain-tools 开关与后台层）。 */
export function brainToolLive(tool: Pick<BrainToolInfo, 'enabled' | 'availability'>): boolean {
  return tool.enabled !== false && tool.availability.status !== 'disabled';
}

export interface OverviewChip {
  name: string;
  source: ForegroundToolSource;
}

export interface CapabilityOverviewModel {
  foreground: { enabled: number; total: number; chips: OverviewChip[] };
  background: {
    builtinEnabled: number;
    builtinTotal: number;
    dynamic: number;
    agentsAvailable: number;
    agentsTotal: number;
  };
  /** delegate_task 是否会下发（关 = 前台不会委派）；目录没到时 unknown。 */
  delegate: 'on' | 'off' | 'unknown';
}

export interface CapabilityData {
  foreground?: readonly ForegroundToolInfo[];
  brain?: readonly BrainToolInfo[];
  dynamic?: readonly DynamicToolView[];
  agents?: readonly AgentCliStatus[];
}

/** 子智能体「可用」= 已启用且本机检测得到。 */
export function agentAvailable(agent: Pick<AgentCliStatus, 'enabled' | 'found'>): boolean {
  return agent.enabled && agent.found;
}

export function buildOverview(data: CapabilityData): CapabilityOverviewModel {
  const foreground = data.foreground ?? [];
  const live = foreground.filter((tool) => tool.enabled);
  const builtin = (data.brain ?? []).filter((tool) => tool.source === 'builtin');
  const delegate = foreground.find((tool) => tool.name === 'delegate_task');
  return {
    foreground: { enabled: live.length, total: foreground.length, chips: live.map((tool) => ({ name: tool.name, source: tool.source })) },
    background: {
      builtinEnabled: builtin.filter(brainToolLive).length,
      builtinTotal: builtin.length,
      dynamic: (data.dynamic ?? []).filter(isDynamicLive).length,
      agentsAvailable: (data.agents ?? []).filter(agentAvailable).length,
      agentsTotal: (data.agents ?? []).length,
    },
    delegate: data.foreground === undefined ? 'unknown' : delegate?.enabled === true ? 'on' : 'off',
  };
}

export interface CapabilityTabBadges {
  counts: Record<CapabilityTab, number>;
  /** 待审核的热注册候选数（「热注册」标签带待审数）。 */
  dynamicPending: number;
  /** 降级的 MCP server 数（「MCP 服务」标签带警示点）。 */
  mcpDegraded: number;
}

/** tab 标签上的计数：前台 = 前台目录全部行；后台 = 内建 + 在场热注册；MCP = server 数；子智能体 = 档位数；热注册 = 全部候选。 */
export function tabBadges(data: CapabilityData, mcp: Pick<McpSummary, 'servers' | 'degraded'>): CapabilityTabBadges {
  const rows = backgroundRows(data.brain, data.dynamic);
  return {
    counts: {
      foreground: (data.foreground ?? []).length,
      background: rows.builtin.length + rows.dynamic.length,
      mcp: mcp.servers,
      agents: (data.agents ?? []).length,
      dynamic: (data.dynamic ?? []).length,
    },
    dynamicPending: (data.dynamic ?? []).filter((tool) => tool.status === 'pending').length,
    mcpDegraded: mcp.degraded,
  };
}
