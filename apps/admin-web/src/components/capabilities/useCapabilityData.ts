/**
 * 能力页数据 hooks：四个目录查询（页头总览、tab 计数、深链解析与各 tab 共用同一组查询键，TanStack 去重），
 * 以及配置文件锁定提示（配置文件 > 设置页 > 默认：文件提供的键对应控件置灰，tooltip 用 fileLockHint）。
 */
import { useQuery } from '@tanstack/react-query';
import { fetchAgentProfiles, fetchBrainTools, fetchDynamicTools, fetchForegroundTools } from '../../api/admin';
import { fileLockHint } from '../ConfigForm';
import { useConfig } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';

export const QUERY_KEY_FOREGROUND_TOOLS = ['tools', 'foreground'] as const;
export const QUERY_KEY_BRAIN_TOOLS = ['tools', 'brain'] as const;
export const QUERY_KEY_DYNAMIC_TOOLS = ['tools', 'dynamic'] as const;
/** 与 settings/AgentProfilesPanel 同一个查询键 / 取数函数（子智能体档位）。 */
export const QUERY_KEY_AGENT_PROFILES = ['agents'] as const;

export function useForegroundToolsQuery() {
  return useQuery({ queryKey: QUERY_KEY_FOREGROUND_TOOLS, queryFn: fetchForegroundTools, retry: false });
}

export function useBrainToolsQuery() {
  return useQuery({ queryKey: QUERY_KEY_BRAIN_TOOLS, queryFn: fetchBrainTools, retry: false });
}

export function useDynamicToolsQuery() {
  return useQuery({ queryKey: QUERY_KEY_DYNAMIC_TOOLS, queryFn: fetchDynamicTools, retry: false });
}

export function useAgentProfilesQuery() {
  return useQuery({ queryKey: QUERY_KEY_AGENT_PROFILES, queryFn: fetchAgentProfiles });
}

export interface CapabilityLocks {
  /** tools.switchOverrides 由配置文件提供：三层开关只读。 */
  switches?: string;
  /** tools.descriptionOverrides 由配置文件提供：工具提示词只读。 */
  descriptions?: string;
  /** interaction.profiles 由配置文件提供：前台直调清单只读。 */
  direct?: string;
}

/** 配置文件锁定提示（undefined = 可写）。direct 优先用 interaction 面的字段提示，没取到时用直调接口的 fileLocked 标记。 */
export function useCapabilityLocks(directFileLocked = false): CapabilityLocks {
  const m = useMessages();
  const tools = useConfig('tools');
  const interaction = useConfig('interaction');
  const direct = fileLockHint(interaction.data, ['profiles']) ?? (directFileLocked ? m.settings.configForm.fileLockHint([m.capabilities.groups.direct], [m.settings.configForm.configFile]) : undefined);
  return {
    switches: fileLockHint(tools.data, ['switchOverrides']),
    descriptions: fileLockHint(tools.data, ['descriptionOverrides']),
    ...(direct !== undefined ? { direct } : {}),
  };
}

/** 错误对象 → 一句人话（toast 用）。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
