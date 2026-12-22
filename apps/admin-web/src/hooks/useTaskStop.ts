/**
 * 后台任务停止的界面 hook（打断中止线）：
 * - useStopDelegation：四个停止入口共用（右栏任务卡 / 工作台气泡与会话舱 / 任务页 / 任务详情页）——
 *   200：任务进入 cancelling，本地立即乐观显示「正在停止…」（store 委派项 + 任务查询缓存），
 *        再让任务查询失效拉真实状态；终态随后由 WS（delegation.update / delegation.event）或轮询给出。
 *   404（`delegation not running`）：任务已结束——info 提示「任务已结束」（不是「停止失败」），
 *        刷新任务查询，并拉一次 GET /tasks/:id 把 store 里该委派项回写成服务端真实状态。
 *   其它错误：warning「停止失败：原因」。
 * - useCancellingSlow：cancelling 超过 10 秒仍未落终态 → true（附「后台进程可能仍在退出」）。
 *   计时起点=客户端首次观察到 cancelling 的时刻（模块级记录，路由切换 / 组件重挂不重置），
 *   任务台账行可传 updatedAt 兜底（取较早者）。判定规则在纯函数层 store/taskStop.ts。
 */
import { useEffect, useReducer } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { message } from 'antd';
import { stopDelegation } from '../api/admin';
import { useMessages } from '../i18n/messages';
import { useInteractionSessionStore } from '../store/interactionSession';
import { CANCELLING_SLOW_MS, cancellingSince, isCancellingSlow, isTaskNotRunningError, markTaskCancelling } from '../store/taskStop';
import type { TaskSummary } from '../types/api';

/** 任务列表与该任务详情的查询失效（侧栏角标 / 任务页 / 任务详情页 / 结论折叠区共用缓存）。 */
function refreshTaskQueries(queryClient: QueryClient, delegationId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['tasks'] });
  void queryClient.invalidateQueries({ queryKey: ['task', delegationId] });
}

/** 乐观「正在停止…」：store 委派项 + 任务查询缓存（只改仍可停止的项，真实状态已先到则不动）。 */
function showCancellingNow(queryClient: QueryClient, delegationId: string): void {
  const now = Date.now();
  useInteractionSessionStore.getState().markDelegationCancelling(delegationId);
  queryClient.setQueryData<TaskSummary>(['task', delegationId], (old) => (old !== undefined ? markTaskCancelling(old, now) : old));
  queryClient.setQueryData<TaskSummary[]>(['tasks'], (old) => old?.map((task) => (task.id === delegationId ? markTaskCancelling(task, now) : task)));
}

/**
 * 停止一个任务的 mutation（乐观「正在停止…」+ 404=「任务已结束」+ 缓存失效）。
 * 缺省停顶层/任意任务（POST /delegations/:id/stop）；子任务面板传入 `(childId) => stopSubtask(parentId, childId)`
 * 走 parentage 守卫的单停端点，复用同一套乐观与 404 处理。
 */
export function useStopDelegation(stopFn: (delegationId: string) => Promise<unknown> = stopDelegation) {
  const queryClient = useQueryClient();
  const words = useMessages().chat.taskStop;
  return useMutation({
    mutationFn: (delegationId: string) => stopFn(delegationId),
    onSuccess: (_result, delegationId) => {
      void message.success(words.requested);
      showCancellingNow(queryClient, delegationId);
      refreshTaskQueries(queryClient, delegationId);
    },
    onError: (error, delegationId) => {
      if (isTaskNotRunningError(error)) {
        void message.info(words.alreadyEnded);
        refreshTaskQueries(queryClient, delegationId);
        void useInteractionSessionStore.getState().syncDelegationStatus(delegationId);
        return;
      }
      void message.warning(words.failed(error instanceof Error ? error.message : String(error)));
    },
  });
}

/** delegationId → 客户端首次观察到 cancelling 的时刻（状态单调，cancelling 只会出现一次，不必清理）。 */
const cancellingFirstSeen = new Map<string, number>();

export function useCancellingSlow(delegationId: string, cancelling: boolean, updatedAt?: number): boolean {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  let seenAt: number | undefined;
  if (cancelling) {
    seenAt = cancellingFirstSeen.get(delegationId);
    if (seenAt === undefined) {
      seenAt = Date.now();
      cancellingFirstSeen.set(delegationId, seenAt);
    }
  }
  const since = cancelling ? cancellingSince(seenAt, updatedAt) : undefined;
  const slow = isCancellingSlow(since, Date.now());
  useEffect(() => {
    if (since === undefined || slow) return undefined;
    // 到点重渲染一次（阈值后再多等 50ms，避开边界上的「恰好等于」）
    const timer = window.setTimeout(rerender, Math.max(since + CANCELLING_SLOW_MS - Date.now() + 50, 0));
    return () => window.clearTimeout(timer);
  }, [since, slow]);
  return slow;
}
