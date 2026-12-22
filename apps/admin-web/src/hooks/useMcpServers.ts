/**
 * MCP 服务数据 hook（能力页 MCP 区块；旧工具页也在用，导出名保持兼容）：
 * - GET /mcp/servers 状态轮询（10s 兜底；连接态变化主要靠操作后失效刷新）；
 * - 增删改走按条接口（2026-10-15 起）：POST /mcp/servers、PUT / PATCH / DELETE /mcp/servers/:name——
 *   服务端按条合并，前端**不再整组重建 mcp.servers**（GET 不回显鉴权头与 env 值，整组回写会把它们抹掉）；
 * - 刷新：POST /mcp/servers/:name/refresh（重连 + 重发现，重置退避）；
 * - mcp.servers 由配置文件提供时（配置文件 > 设置页）写不进：serversFileHint 给界面置灰，写入前也会拦下（服务端同样 400 拒写）。
 * 启停 / 刷新 / 鉴权头 / 删除自带成败提示；新增 / 整条更新的提示由调用方给（批量导入要合并成一条）。
 */
import type { McpServerInput } from '@cpmo/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { message } from 'antd';
import { fetchMcpServers, refreshMcpServer } from '../api/admin';
import { createMcpServer, deleteMcpServer, patchMcpServer, updateMcpServer } from '../api/capabilities';
import { fileLockHint } from '../components/ConfigForm';
import { useMessages } from '../i18n/messages';
import type { McpServerStatusView } from '../types/api';
import { useConfig } from './useConfig';
import { QUERY_KEY_TOOL_SWITCHES } from './useToolSwitches';

export const QUERY_KEY_MCP_SERVERS = ['mcp', 'servers'] as const;

const SERVERS_REFRESH_MS = 10_000;

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 写入成功后就地换掉列表里的那一条（不等下一次轮询），再失效刷新。 */
function upsertServer(list: McpServerStatusView[] | undefined, view: McpServerStatusView): McpServerStatusView[] | undefined {
  if (list === undefined) return list;
  const index = list.findIndex((server) => server.name === view.name);
  if (index === -1) return [...list, view];
  return list.map((server, at) => (at === index ? view : server));
}

export function useMcpServers() {
  const m = useMessages().mcp;
  const queryClient = useQueryClient();
  const serversQuery = useQuery({
    queryKey: QUERY_KEY_MCP_SERVERS,
    queryFn: fetchMcpServers,
    refetchInterval: SERVERS_REFRESH_MS,
    retry: false,
  });

  /** server 增删 / 启停会注册或注销工具：工具面、开关、前台直调一并失效。 */
  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY_MCP_SERVERS });
    void queryClient.invalidateQueries({ queryKey: ['tools'] });
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY_TOOL_SWITCHES });
  };
  const applyView = (view: McpServerStatusView): void => {
    queryClient.setQueryData<McpServerStatusView[]>(QUERY_KEY_MCP_SERVERS, (list) => upsertServer(list, view));
    invalidate();
  };

  const { data: mcpConfig } = useConfig('mcp');
  /** mcp.servers 由配置文件提供时的提示（非文件来源为 undefined）。 */
  const serversFileHint = fileLockHint(mcpConfig, ['servers']);
  const assertServersWritable = (): void => {
    if (serversFileHint !== undefined) throw new Error(serversFileHint);
  };

  /** 启停：PATCH {enabled}（core 热生效连 / 断 + 工具注册 / 注销）。 */
  const toggleMutation = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) => {
      assertServersWritable();
      return patchMcpServer(name, { enabled });
    },
    onSuccess: (view, { name, enabled }) => {
      message.success(enabled ? m.toast.enabled(name) : m.toast.disabled(name));
      applyView(view);
    },
    onError: (error) => message.error(m.toast.saveFailed(errorText(error))),
  });

  /** 独立鉴权头：PATCH {authHeader}（空串 = 清除，回退统一 Token）。 */
  const authHeaderMutation = useMutation({
    mutationFn: ({ name, authHeader }: { name: string; authHeader: string }) => {
      assertServersWritable();
      return patchMcpServer(name, { authHeader });
    },
    onSuccess: (view, { name, authHeader }) => {
      message.success(authHeader === '' ? m.toast.authCleared(name) : m.toast.authSaved(name));
      applyView(view);
    },
    onError: (error) => message.error(m.toast.saveFailed(errorText(error))),
  });

  const refreshMutation = useMutation({
    mutationFn: (name: string) => refreshMcpServer(name),
    onSuccess: (view) => {
      if (view.state === 'connected') message.success(m.toast.refreshed(view.name, view.toolCount));
      else {
        const state = m.state[view.state];
        message.warning(`${m.toast.refreshedState(view.name, state)}${view.lastError !== undefined ? ` · ${view.lastError}` : ''}`);
      }
      applyView(view);
    },
    onError: (error) => message.error(m.toast.refreshFailed(errorText(error))),
  });

  /** 新增（POST；缺省 enabled=true，加完即连）。提示由调用方给。 */
  const createMutation = useMutation({
    mutationFn: (input: McpServerInput) => {
      assertServersWritable();
      return createMcpServer(input);
    },
    onSuccess: applyView,
  });

  /** 整条更新（PUT；鉴权头 / env 的「不变」语义见 McpServerInput）。提示由调用方给。 */
  const updateMutation = useMutation({
    mutationFn: ({ name, input }: { name: string; input: McpServerInput }) => {
      assertServersWritable();
      return updateMcpServer(name, input);
    },
    onSuccess: applyView,
  });

  /** 删除（连带断开、注销其工具）。 */
  const deleteMutation = useMutation({
    mutationFn: (name: string) => {
      assertServersWritable();
      return deleteMcpServer(name);
    },
    onSuccess: (_result, name) => {
      message.success(m.toast.deleted(name));
      queryClient.setQueryData<McpServerStatusView[]>(QUERY_KEY_MCP_SERVERS, (list) => list?.filter((server) => server.name !== name));
      invalidate();
    },
    onError: (error) => message.error(m.toast.deleteFailed(errorText(error))),
  });

  return {
    serversQuery,
    toggleMutation,
    refreshMutation,
    authHeaderMutation,
    createMutation,
    updateMutation,
    deleteMutation,
    serversFileHint,
    invalidate,
  };
}
