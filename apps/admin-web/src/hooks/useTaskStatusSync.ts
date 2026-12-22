/**
 * 后台任务状态同步（App 级挂一次）：管理 WS /ws 的 delegation.event 推送（只在任务状态迁移时发，
 * 会话结束后照发）→ 回写交互会话 store 里已有的同 id 委派项（状态 / cancelReason / frontDetached；
 * 不追加 delegationEvents，活动流不重复出芯片 / 返回标记），并让 ['tasks'] / ['task', id] 查询失效
 * （任务页、任务详情、侧栏角标即时刷新）。会话结束后交互 WS 已断，靠它把右栏任务卡 / 会话舱 / 工作台气泡
 * 从「处理中」推到真实终态；每次（重）连上时再对账一次，补齐断线期间漏掉的事件。
 * 与 usePromptSync / useCanvasSync 同款骨架（各自独立 socket，互不牵连重连节奏）。
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useInteractionSessionStore } from '../store/interactionSession';
import { parseDelegationEventFrame } from '../store/taskStop';

const RECONNECT_MS = 5_000;

export function useTaskStatusSync(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const connect = (): void => {
      if (stopped) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onopen = () => void useInteractionSessionStore.getState().reconcileDelegationStatus();
      socket.onmessage = (message) => {
        const event = parseDelegationEventFrame(message.data);
        if (event === undefined) return;
        useInteractionSessionStore.getState().applyTaskStatus(event);
        void queryClient.invalidateQueries({ queryKey: ['tasks'] });
        void queryClient.invalidateQueries({ queryKey: ['task', event.delegationId] });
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
