/**
 * 前台直调清单 hook（日常会话 = 档位 full 的 frontendTools）：
 * 选进来的任务模型工具（内建 / MCP / 热注册）会出现在新会话的前台工具面，由语音模型直接调用——
 * 不经后台 LLM，也**不经授权卡**，所以服务端只收当前权限档位下不需要授权的工具（BrainToolInfo.needsAuthorization）。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchForegroundDirect, updateForegroundDirect } from '../api/capabilities';

export const QUERY_KEY_FOREGROUND_DIRECT = ['tools', 'foreground-direct'] as const;

export function useForegroundDirect() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: QUERY_KEY_FOREGROUND_DIRECT, queryFn: fetchForegroundDirect, retry: false });
  const tools = new Set(query.data?.tools ?? []);

  const mutation = useMutation({
    mutationFn: (next: readonly string[]) => updateForegroundDirect(next),
    onSuccess: (view) => {
      queryClient.setQueryData(QUERY_KEY_FOREGROUND_DIRECT, view);
      void queryClient.invalidateQueries({ queryKey: ['tools', 'foreground'] });
    },
  });

  /** 加入 / 移出一个工具；返回 mutateAsync 的 Promise（调用方自己弹提示）。 */
  const toggle = (name: string, on: boolean) => {
    const next = new Set(tools);
    if (on) next.add(name);
    else next.delete(name);
    return mutation.mutateAsync([...next]);
  };

  return {
    query,
    mutation,
    tools,
    /** 接口可用（旧构建的服务端没有该路由时 query.error 非空，界面隐藏直调相关控件）。 */
    available: query.data !== undefined,
    fileLocked: query.data?.fileLocked === true,
    toggle,
  };
}
