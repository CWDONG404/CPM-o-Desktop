/**
 * MCP server 视图的纯函数（能力页 MCP 区块展示用；不依赖 React，单测直测）。
 *
 * 2026-10-15 起写入走 POST / PUT / PATCH / DELETE /mcp/servers（服务端按条合并），前端不再整组重建 mcp.servers——
 * 原来的 toConfigEntry（状态视图 → 配置项回写）已删除：GET 不再回显鉴权头与 env 值，整组回写会把它们抹掉。
 */
import type { McpServerStatusView, McpToolView } from '../types/api';

/** stdio 型（有 command）：本机子进程传输，url 不生效、鉴权头无意义。 */
export function isStdioServer(server: Pick<McpServerStatusView, 'command'>): boolean {
  return server.command !== undefined && server.command !== '';
}

/** 卡片上的传输说明：stdio 显示启动命令，HTTP 显示端点 url（原样展示，不做任何服务商特判）。 */
export function serverTransportText(
  server: Pick<McpServerStatusView, 'url' | 'command' | 'args'>,
): { kind: 'stdio' | 'HTTP'; detail: string } {
  if (isStdioServer(server)) return { kind: 'stdio', detail: [server.command, ...(server.args ?? [])].join(' ') };
  return { kind: 'HTTP', detail: server.url };
}

/** 任务模型工具面里 MCP 工具描述的来源前缀 `[MCP·<显示名>] `（core 注册时加的；界面已按 server 分组，去掉它）。 */
const MCP_DESCRIPTION_PREFIX = /^\s*\[MCP·[^\]]*\]\s*/;

export function stripMcpDescriptionPrefix(description: string): string {
  return description.replace(MCP_DESCRIPTION_PREFIX, '');
}

/** 一个 server 已发现工具的注册名（三层开关 / 前台直调都按注册名）。 */
export function serverToolNames(server: Pick<McpServerStatusView, 'tools'>): string[] {
  return server.tools.map((tool) => tool.registeredName);
}

/** 按注册名找所属 server 与工具（深链 #tool-mcp_x_y 定位用）。 */
export function findMcpTool(
  servers: readonly McpServerStatusView[],
  registeredName: string,
): { server: McpServerStatusView; tool: McpToolView } | undefined {
  for (const server of servers) {
    const tool = server.tools.find((candidate) => candidate.registeredName === registeredName);
    if (tool !== undefined) return { server, tool };
  }
  return undefined;
}

/** 工具搜索：原始名、注册名、描述，大小写不敏感；空查询返回全部。 */
export function filterMcpTools(tools: readonly McpToolView[], query: string): McpToolView[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...tools];
  return tools.filter(
    (tool) =>
      tool.name.toLowerCase().includes(needle) ||
      tool.registeredName.toLowerCase().includes(needle) ||
      tool.description.toLowerCase().includes(needle),
  );
}
