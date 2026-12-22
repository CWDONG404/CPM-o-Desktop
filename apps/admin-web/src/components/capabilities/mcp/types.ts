/** 「能力 › MCP 服务」区块对页面主体的接口（页面主体只经 index.ts 引用这里的导出）。 */

export interface McpPanelProps {
  /** 深链定位：展开该工具（registeredName）所属 server 并滚动到该行。 */
  focusTool?: string;
  /** 深链定位：展开该 server。 */
  focusServer?: string;
  /** 点工具行 → 打开页面主体的工具详情抽屉（参数为 registeredName）。 */
  onOpenTool?: (toolName: string) => void;
}

/** 总览条用的数字（来自 /mcp/servers + 三层开关 + 前台直调清单）。 */
export interface McpSummary {
  servers: number;
  connected: number;
  degraded: number;
  /** 已发现的工具总数（各 server toolCount 之和）。 */
  tools: number;
  /** 后台层开着的工具数。 */
  enabledTools: number;
  /** 被选配成前台直调的 MCP 工具数。 */
  directTools: number;
  isLoading: boolean;
  error: unknown;
}
