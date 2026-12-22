/**
 * 总览条用的 MCP 数字：服务数 / 已连接 / 降级、已发现工具总数、后台层开着的工具数、被选配成前台直调的 MCP 工具数。
 * 与 McpPanel 共用同一组查询（/mcp/servers、三层开关批量、前台直调清单、/tools/brain），不额外发请求。
 * 开关还没取到时 isLoading 为真、取失败时 error 非空——这两种情况下 enabledTools 不可信（只计已知的），调用方应显示加载 / 失败态。
 */
import { useMcpServers } from '../../../hooks/useMcpServers';
import type { McpSummary } from './types';
import { useMcpToolControls } from './useMcpToolControls';

export function useMcpSummary(): McpSummary {
  const { serversQuery } = useMcpServers();
  const servers = serversQuery.data ?? [];
  const controls = useMcpToolControls(servers);
  let tools = 0;
  let enabledTools = 0;
  let directTools = 0;
  for (const server of servers) {
    tools += server.toolCount;
    const counts = controls.counts(server);
    enabledTools += counts.backgroundOn ?? 0;
    directTools += counts.direct;
  }
  return {
    servers: servers.length,
    connected: servers.filter((server) => server.state === 'connected').length,
    degraded: servers.filter((server) => server.state === 'degraded').length,
    tools,
    enabledTools,
    directTools,
    isLoading: serversQuery.isLoading || controls.switchesLoading,
    error: serversQuery.error ?? controls.switchesError ?? null,
  };
}
