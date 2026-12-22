/**
 * 三层开关（frontend / background / skill）批量数据 hook：一次 GET /tools/switches?names=… 取回整页工具的开关，
 * 写入走批量 PUT（一次配置写入；「整组启用 / 停用」与单个开关共用）。
 * 能力页各区块（前台 / 后台 / MCP / 热注册）共用同一个查询键前缀，写完统一失效。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchToolSwitchesBatch, updateToolSwitchesBatch } from '../api/capabilities';
import type { ToolSwitches, ToolSwitchesEntry } from '../types/api';

export const QUERY_KEY_TOOL_SWITCHES = ['tool-switches'] as const;

/** 服务端缺省（未写 override）：三层全开；热注册工具的前台层缺省关（tool-registry 口径）。 */
export function defaultSwitches(name: string, dynamic = false): ToolSwitchesEntry {
  return { name, frontend: !dynamic, background: true, skill: true };
}

export function useToolSwitches(names: readonly string[]) {
  const queryClient = useQueryClient();
  const sorted = [...new Set(names)].sort();
  const query = useQuery({
    queryKey: [...QUERY_KEY_TOOL_SWITCHES, sorted.join(',')],
    queryFn: async () => new Map((await fetchToolSwitchesBatch(sorted)).map((entry) => [entry.name, entry])),
    enabled: sorted.length > 0,
    retry: false,
  });

  const mutation = useMutation({
    mutationFn: (entries: readonly ToolSwitchesEntry[]) => updateToolSwitchesBatch(entries),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY_TOOL_SWITCHES });
      void queryClient.invalidateQueries({ queryKey: ['tools'] });
    },
  });

  /** 取一条（还没加载到时按缺省口径兜底，界面不闪「关」）。 */
  const get = (name: string, dynamic = false): ToolSwitchesEntry => query.data?.get(name) ?? defaultSwitches(name, dynamic);

  /** 改若干工具的同一层：只发真正变了的条目；返回 mutateAsync 的 Promise（调用方自己弹成功 / 失败提示）。 */
  const setLayer = (toolNames: readonly string[], layer: keyof ToolSwitches, value: boolean, dynamicNames?: ReadonlySet<string>) => {
    const entries = toolNames
      .map((name) => get(name, dynamicNames?.has(name) === true))
      .filter((entry) => entry[layer] !== value)
      .map((entry) => ({ ...entry, [layer]: value }));
    return entries.length === 0 ? Promise.resolve([] as ToolSwitchesEntry[]) : mutation.mutateAsync(entries);
  };

  return { query, mutation, get, setLayer };
}
