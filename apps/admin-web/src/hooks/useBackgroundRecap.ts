/**
 * 后台任务的下次会话提醒（「让后台做完」+ 定时任务到点发起的；开始页 / 对话页共用）：任务与会话列表用共享查询缓存（各 5s 轮询，侧栏常驻保温），
 * 口径见 store/backgroundRecap。acknowledge = 点了「去看看」或 ×：本机不再提醒这些任务，之后新做完的照常提醒。
 */
import { useMemo } from 'react';
import { computeBackgroundRecap, recapTarget, useBackgroundRecapAck, type BackgroundRecap } from '../store/backgroundRecap';
import { useSessionList, useTaskList } from './useSessions';

export function useBackgroundRecap(): { recap: BackgroundRecap | null; target: string; acknowledge(): void } {
  const tasks = useTaskList();
  const sessions = useSessionList();
  const ackedThrough = useBackgroundRecapAck((state) => state.ackedThrough);
  const acknowledgeAt = useBackgroundRecapAck((state) => state.acknowledge);
  const recap = useMemo(
    () => computeBackgroundRecap({ tasks: tasks.data ?? [], sessions: sessions.data ?? [], ackedThrough }),
    [tasks.data, sessions.data, ackedThrough],
  );
  return {
    recap,
    target: recap !== null ? recapTarget(recap) : '/tasks',
    acknowledge: () => {
      if (recap !== null) acknowledgeAt(recap.latestAt);
    },
  };
}
