/**
 * 非持有窗口跟随会话（App 级挂一次；契约 docs/desktop-pet.md §8，根因 桌宠 / 对话页同步的设计说明）：
 * 桌宠持有会话时，主窗口的对话页不再只在挂载时拉一次台账快照——这里订阅管理 WS /ws 的
 * `interaction.state`（会话归属，连上即补发一帧）与 `interaction.frame`（持有连接的下行白名单帧，带 seq），
 * 交给 store 的 syncLive / applyObservedFrame：跟随中的视图与持有者走同一个 reducer，seq 守卫丢重复 / 乱序旧帧。
 * 三个 resync 时机（服务端权威：GET /interaction/live 再按 seq 决定增量补帧 / 重放快照 / 不动）：
 * socket 连上（含重连）、页面重新可见（主窗口被藏起来期间 WebKit 可能节流 / 挂起）、归属推送到达。
 * 与 usePromptSync / useCanvasSync / useTaskStatusSync 同款骨架（独立 socket，固定 5 秒重连，互不牵连）。
 */
import { useEffect } from 'react';
import { useInteractionSessionStore } from '../store/interactionSession';
import { classifyLiveFrame } from '../store/liveFollow';

const RECONNECT_MS = 5_000;

export function useInteractionLive(): void {
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const store = () => useInteractionSessionStore.getState();
    const resync = (): void => {
      if (!stopped) void store().resyncLive();
    };
    const connect = (): void => {
      if (stopped) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      // 连上 / 重连上：服务端权威——断线期间漏掉的帧按 seq 补回来
      socket.onopen = resync;
      socket.onmessage = (message) => {
        const frame = classifyLiveFrame(message.data);
        if (frame.kind === 'live') void store().syncLive(frame.state);
        else if (frame.kind === 'frame') store().applyObservedFrame(frame.data);
      };
      socket.onclose = () => {
        if (!stopped) timer = window.setTimeout(connect, RECONNECT_MS);
      };
    };
    // 页面重新可见：隐藏期间定时器 / 推送可能被节流，回到前台先对一次
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') resync();
    };
    document.addEventListener('visibilitychange', onVisibility);
    connect();
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer !== undefined) window.clearTimeout(timer);
      socket?.close();
    };
  }, []);
}
