/**
 * MCP 工具行的两个固定开关位的数据与动作（整个 MCP 区块共用一份，按全部 MCP 工具注册名一次批量取开关）：
 * - 「后台」= 三层开关的 background 层（useToolSwitches；整组启用 / 停用只发一次批量 PUT）；
 *   接口不可用（旧服务端）或 tools.switchOverrides 由配置文件提供时置灰并说明原因，不拿缺省值冒充真实状态；
 * - 「前台直调」= 前台直调清单（useForegroundDirect）；接口不可用时整列隐藏，配置文件锁定时置灰；
 * - 「需授权」= /tools/brain 里同名工具的 needsAuthorization（为真时直调开关禁用：直调不经授权卡）。
 */
import { useQuery } from '@tanstack/react-query';
import { message } from 'antd';
import { useState } from 'react';
import { fetchBrainTools } from '../../../api/admin';
import { useConfig } from '../../../hooks/useConfig';
import { useForegroundDirect } from '../../../hooks/useForegroundDirect';
import { errorText } from '../../../hooks/useMcpServers';
import { useToolSwitches } from '../../../hooks/useToolSwitches';
import { useMessages } from '../../../i18n/messages';
import type { BrainToolInfo, McpServerStatusView } from '../../../types/api';
import { serverToolNames } from '../../../utils/mcpServer';
import { fileLockHint } from '../../ConfigForm';

/** 与工具页同一个查询键（共享缓存）。 */
export const QUERY_KEY_BRAIN_TOOLS = ['tools', 'brain'] as const;

export interface McpServerCounts {
  /** 后台层开着的工具数；开关还不知道时为 undefined。 */
  backgroundOn: number | undefined;
  total: number;
  /** 被选配成前台直调的工具数。 */
  direct: number;
}

export interface McpToolControls {
  /** 后台层状态；undefined = 还不知道（加载中 / 接口不可用）。 */
  background: (name: string) => boolean | undefined;
  /** 后台开关不能用的原因（配置文件锁定 / 接口不可用）；可用时为 undefined。 */
  backgroundBlocked: string | undefined;
  /** 三层开关批量查询还在取（有工具时）。 */
  switchesLoading: boolean;
  /** 三层开关批量查询失败（旧服务端没有该接口等）。 */
  switchesError: unknown;
  backgroundPending: (name: string) => boolean;
  bulkPending: boolean;
  /** 改若干工具的后台层（只发真正变了的条目，一次批量写）；成败提示已弹，Promise 只用于调用方的 loading 态。 */
  setBackground: (names: readonly string[], on: boolean) => Promise<void>;
  directAvailable: boolean;
  /** 前台直调接口取失败（旧服务端没有该路由）：直调列隐藏，面板顶部说明一句。 */
  directFailed: boolean;
  /** 前台直调清单由配置文件提供（只读）。 */
  directLocked: boolean;
  direct: (name: string) => boolean;
  directPending: (name: string) => boolean;
  /** 有一次直调清单写入在途（整体替换清单：在途时其它直调开关先禁用，免得后写覆盖先写）。 */
  directWriting: boolean;
  setDirect: (name: string, on: boolean) => Promise<void>;
  needsAuthorization: (name: string) => boolean;
  brainTool: (name: string) => BrainToolInfo | undefined;
  counts: (server: McpServerStatusView) => McpServerCounts;
}

export function useMcpToolControls(servers: readonly McpServerStatusView[]): McpToolControls {
  const m = useMessages().mcp;
  const names = servers.flatMap(serverToolNames);
  const switches = useToolSwitches(names);
  const foregroundDirect = useForegroundDirect();
  const brainQuery = useQuery({ queryKey: QUERY_KEY_BRAIN_TOOLS, queryFn: fetchBrainTools, retry: false });
  const { data: toolsConfig } = useConfig('tools');
  const [directBusy, setDirectBusy] = useState<string | undefined>(undefined);

  const brainByName = new Map((brainQuery.data ?? []).map((tool) => [tool.name, tool]));
  const switchesKnown = switches.query.data !== undefined;
  const backgroundBlocked =
    fileLockHint(toolsConfig, ['switchOverrides']) ?? (switches.query.error != null ? m.tools.switchesUnavailable : undefined);
  const pendingNames = new Set(switches.mutation.isPending ? (switches.mutation.variables ?? []).map((entry) => entry.name) : []);

  const background = (name: string): boolean | undefined => (switchesKnown ? switches.get(name).background : undefined);

  const setBackground = (toolNames: readonly string[], on: boolean): Promise<void> =>
    switches
      .setLayer(toolNames, 'background', on)
      .then((written) => {
        if (written.length === 0) message.info(m.toast.unchanged);
        else if (toolNames.length === 1 && written.length === 1) {
          message.success(on ? m.toast.backgroundToolOn(toolNames[0] as string) : m.toast.backgroundToolOff(toolNames[0] as string));
        } else message.success(on ? m.toast.backgroundOn(written.length) : m.toast.backgroundOff(written.length));
      })
      .catch((error: unknown) => {
        message.error(m.toast.saveFailed(errorText(error)));
      });

  const setDirect = (name: string, on: boolean): Promise<void> => {
    setDirectBusy(name);
    return foregroundDirect
      .toggle(name, on)
      .then(() => {
        message.success(on ? m.toast.directOn(name) : m.toast.directOff(name));
      })
      .catch((error: unknown) => {
        message.error(m.toast.saveFailed(errorText(error)));
      })
      .finally(() => setDirectBusy(undefined));
  };

  const direct = (name: string): boolean => foregroundDirect.tools.has(name);

  const counts = (server: McpServerStatusView): McpServerCounts => {
    const toolNames = serverToolNames(server);
    return {
      backgroundOn: switchesKnown ? toolNames.filter((name) => switches.get(name).background).length : undefined,
      total: toolNames.length,
      direct: toolNames.filter(direct).length,
    };
  };

  return {
    background,
    backgroundBlocked,
    switchesLoading: names.length > 0 && switches.query.isLoading,
    switchesError: switches.query.error ?? null,
    backgroundPending: (name) => pendingNames.has(name),
    bulkPending: switches.mutation.isPending,
    setBackground,
    directAvailable: foregroundDirect.available,
    directFailed: foregroundDirect.query.error != null,
    directLocked: foregroundDirect.fileLocked,
    direct,
    directPending: (name) => directBusy === name,
    directWriting: directBusy !== undefined,
    setDirect,
    needsAuthorization: (name) => brainByName.get(name)?.needsAuthorization === true,
    brainTool: (name) => brainByName.get(name),
    counts,
  };
}
