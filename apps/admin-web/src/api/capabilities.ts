/**
 * 「能力」页改版（2026-10-15）新增的接口：三层开关批量读写、前台直调清单、MCP server 增删改。
 * 契约见 @cpmo/protocol 的 McpServerInput / McpServerPatch / ForegroundDirectToolsView / ToolAdminGateway.listSwitches。
 * 旧接口（逐个 /tools/:name/switches、/mcp/servers 列表与刷新）仍在 api/admin.ts。
 */
import type { ForegroundDirectToolsView, McpServerInput, McpServerPatch } from '@cpmo/protocol';
import type { McpServerStatusView, ToolSwitchesEntry } from '../types/api';
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './http';

/** GET /tools/switches?names=a,b —— 一次取回多条三层开关（替代逐个工具一条 GET）。 */
export const fetchToolSwitchesBatch = (names: readonly string[]): Promise<ToolSwitchesEntry[]> =>
  names.length === 0
    ? Promise.resolve([])
    : apiGet(`/tools/switches?names=${names.map((name) => encodeURIComponent(name)).join(',')}`);

/** PUT /tools/switches —— 批量写（一次配置写入）；返回写后的条目。 */
export const updateToolSwitchesBatch = (entries: readonly ToolSwitchesEntry[]): Promise<ToolSwitchesEntry[]> =>
  apiPut('/tools/switches', { entries });

/** GET /tools/foreground-direct —— 日常会话（档位 full）的前台直调清单。 */
export const fetchForegroundDirect = (): Promise<ForegroundDirectToolsView> => apiGet('/tools/foreground-direct');

/** PUT /tools/foreground-direct —— 整体替换前台直调清单（新会话生效）。 */
export const updateForegroundDirect = (tools: readonly string[]): Promise<ForegroundDirectToolsView> =>
  apiPut('/tools/foreground-direct', { tools });

/** POST /mcp/servers —— 新增 server（缺省 enabled=true，加完即连）。 */
export const createMcpServer = (input: McpServerInput): Promise<McpServerStatusView> => apiPost('/mcp/servers', input);

/** PUT /mcp/servers/:name —— 整条更新（authHeader / env 的「不变」语义见 McpServerInput）。 */
export const updateMcpServer = (name: string, input: McpServerInput): Promise<McpServerStatusView> =>
  apiPut(`/mcp/servers/${encodeURIComponent(name)}`, input);

/** PATCH /mcp/servers/:name —— 启停 / 改显示名 / 改鉴权头。 */
export const patchMcpServer = (name: string, patch: McpServerPatch): Promise<McpServerStatusView> =>
  apiPatch(`/mcp/servers/${encodeURIComponent(name)}`, patch);

/** DELETE /mcp/servers/:name —— 删除 server（连带断开、注销其工具）。 */
export const deleteMcpServer = (name: string): Promise<{ name: string; deleted: boolean }> =>
  apiDelete(`/mcp/servers/${encodeURIComponent(name)}`);
