/**
 * 子智能体运行同步（App 级挂一次）：管理 WS /ws 的 agent_run.event 推送（queued / started / progress / waiting / finished，
 * core 侧 progress 已 ≥2s 节流 + 1s 尾沿合并）→ 回写 store/agentRuns（任务卡子行实时刷新），并让
 * ['agentRuns', taskId]（任务详情「子智能体」区块）、['agentRun', runId]（子行展开的时间线 / 抽屉）与 ['agentRunCounts']（任务列表徽标）查询失效。
 * 每次（重）连上时对当前会话里仍 live 的委派逐个 GET /agent-runner/runs?taskId= 对账（并发 ≤3）——
 * 重启后 interrupted 标记只在列表 / 详情时顺手做，不会有 finished 帧，靠这里补齐。
 * 与 useTaskStatusSync / usePromptSync 同款骨架（各自独立 socket，互不牵连重连节奏）。
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { fetchAgentRuns } from '../api/admin';
import { useAgentRunsStore, parseAgentRunEventFrame } from '../store/agentRuns';
import { useInteractionSessionStore } from '../store/interactionSession';
import { isLiveDelegation } from '../store/taskStop';

const RECONNECT_MS = 5_000;
/** 对账并发上限。 */
const RECONCILE_CONCURRENCY = 3;
/** 对账时每个任务拉的「最近结束」条数（服务端上限 50）。 */
const RECONCILE_LIMIT = 50;

/** 当前会话里仍 live 的委派逐个对账（并发 ≤3）；单个失败不影响其它。 */
export async function reconcileAgentRuns(taskIds: readonly string[]): Promise<void> {
  const ids = [...new Set(taskIds)];
  for (let index = 0; index < ids.length; index += RECONCILE_CONCURRENCY) {
    await Promise.all(
      ids.slice(index, index + RECONCILE_CONCURRENCY).map(async (taskId) => {
        try {
          useAgentRunsStore.getState().hydrateTask(taskId, await fetchAgentRuns({ taskId, limit: RECONCILE_LIMIT }));
        } catch {
          // 网关缺席 / 旧任务：下一帧或下次重连再对
        }
      }),
    );
  }
}

export function useAgentRunSync(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const connect = (): void => {
      if (stopped) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onopen = () => {
        const live = useInteractionSessionStore
          .getState()
          .delegations.filter((item) => isLiveDelegation(item.status))
          .map((item) => item.delegationId);
        void reconcileAgentRuns(live);
      };
      socket.onmessage = (message) => {
        const event = parseAgentRunEventFrame(message.data);
        if (event === undefined) return;
        useAgentRunsStore.getState().applyEvent(event);
        void queryClient.invalidateQueries({ queryKey: ['agentRuns', event.run.taskId] });
        void queryClient.invalidateQueries({ queryKey: ['agentRun', event.run.runId] });
        void queryClient.invalidateQueries({ queryKey: ['agentRunCounts'] });
        // 子任务里派出的运行：按父任务查的详情页也要刷新
        if (event.run.origin?.parentTaskId !== undefined) void queryClient.invalidateQueries({ queryKey: ['agentRuns', event.run.origin.parentTaskId] });
      };
      socket.onclose = () => {
        if (!stopped) timer = window.setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      socket?.close();
    };
  }, [queryClient]);
}
