/**
 * 侧栏「当前会话 / 桌宠持有」一行与后台任务归集（展开态列表与收起态图标栏共用）。
 * 逻辑与拆分前的 AppShell.SidebarSessions 一致：自己持有的会话（active）与跟随态（桌宠持有，following）互斥。
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { liveSessionName } from '../../api/sessions';
import { useTaskList } from '../../hooks/useSessions';
import { useMessages } from '../../i18n/messages';
import type { SidebarRowInfo } from '../../layout/sidebarSessionRow';
import { selectFollowedSessionId, selectFollowingElsewhere, useInteractionSessionStore, type InteractionSessionState } from '../../store/interactionSession';
import { describeChannels, useSessionPrefs } from '../../store/sessionPrefs';
import { topLevelTasks } from '../../store/taskGroups';
import { currentSidebarSession } from './sidebarGroups';
import { ACTIVE_TASK_STATUSES } from './sidebarShared';

export interface SidebarLive {
  /** 顶部那一行（没有进行中 / 跟随的会话时为 null）。 */
  info: SidebarRowInfo | null;
  /** 历史列表里要排除的会话（顶部那一行已展示，不重复）。 */
  exclude: string[];
}

/** 侧栏这一行读的会话字段（浅比较：字段值不变就不重渲染）。 */
interface SidebarSessionFields {
  active: boolean;
  sessionId: string | undefined;
  startedAt: number | undefined;
  title: string | undefined;
  error: string | undefined;
}

function selectSidebarSession(state: InteractionSessionState): SidebarSessionFields | null {
  const { session } = state;
  return session === null ? null : { active: session.active, sessionId: session.sessionId, startedAt: session.startedAt, title: session.title, error: session.error };
}

/** 自己持有的会话里仍在跑的委派数（空闲 / 跟随时不用，回 0）。 */
function selectRunningCount(state: InteractionSessionState): number {
  return state.status === 'idle' ? 0 : state.delegations.filter((item) => item.status === 'running' || item.status === 'queued').length;
}

export function useSidebarLive(): SidebarLive {
  const m = useMessages();
  const status = useInteractionSessionStore((state) => state.status);
  // 只取这一行用得到的字段 / 数字：session.state 每帧换新对象、委派列表随推送换新数组，侧栏整列表不该跟着重渲染
  const session = useInteractionSessionStore(useShallow(selectSidebarSession));
  const runningCount = useInteractionSessionStore(selectRunningCount);
  // 跟随态只取原始值（followed 换对象不该让侧栏 92 行会话列表跟着重渲染）
  const following = useInteractionSessionStore(selectFollowingElsewhere);
  const followedSessionId = useInteractionSessionStore(selectFollowedSessionId);
  const prefs = useSessionPrefs();
  const current = currentSidebarSession(status, session);
  const active = status !== 'idle';
  // 跟随态（别的窗口 / 桌宠持有会话）：顶部也出一行「会话进行中（桌宠）」，历史里不重复
  const exclude = [current?.sessionId, following ? followedSessionId : undefined].filter((id): id is string => id !== undefined);
  if (active) {
    return {
      exclude,
      info: {
        kind: 'current',
        // 与对话页头部同一口径：有会话标题用标题，否则「14:05 起的会话」（同一条会话两处不再两个名字）
        name:
          liveSessionName(current, m) ??
          (status === 'connected' && session?.error !== undefined ? m.shell.sidebar.voiceModelNotConnected : m.shell.sidebar.connecting),
        ...(current?.startedAt !== undefined ? { startedAt: current.startedAt } : {}),
        channels: describeChannels(prefs),
        backgroundRunning: runningCount,
      },
    };
  }
  if (following) {
    return {
      exclude,
      info: { kind: 'followed', name: m.shell.sidebar.heldByPet, title: session?.title, startedAt: session?.startedAt, channels: describeChannels(prefs) },
    };
  }
  return { exclude, info: null };
}

/** 后台仍在跑的顶层任务：按会话归集（会话已结束、后台继续 → 历史条目标注）+ 总数（任务入口角标）。 */
export function useRunningTasks(): { bySession: Map<string, number>; activeCount: number } {
  const tasks = useTaskList();
  return useMemo(() => {
    const bySession = new Map<string, number>();
    // 子任务（run_subtask 派出）不计入：角标只数用户委派出去的顶层任务
    const activeTasks = topLevelTasks(tasks.data ?? []).filter((task) => ACTIVE_TASK_STATUSES.includes(task.status));
    for (const task of activeTasks) {
      if (task.sessionId !== undefined) bySession.set(task.sessionId, (bySession.get(task.sessionId) ?? 0) + 1);
    }
    return { bySession, activeCount: activeTasks.length };
  }, [tasks.data]);
}
