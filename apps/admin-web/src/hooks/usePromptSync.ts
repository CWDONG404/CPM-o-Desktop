/**
 * 授权 / 提问队列同步（App 级挂一次）：管理 WS /ws 的 prompt.event 推送 + 挂载/重连时 GET /prompts。
 * 交互 WS 的 prompt.request/closed 由 store/interactionSession 直接喂进同一队列。
 */
import { useEffect } from 'react';
import type { UserPromptEvent } from '@cpmo/protocol';
import { usePrompts } from '../store/prompts';

const WS_MSG_PROMPT_EVENT = 'prompt.event';
const RECONNECT_MS = 5_000;

export function usePromptSync(): void {
  const apply = usePrompts((state) => state.apply);
  const refresh = usePrompts((state) => state.refresh);
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const connect = (): void => {
      if (stopped) return;
      void refresh();
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onmessage = (message) => {
        try {
          const frame = JSON.parse(String(message.data)) as { type?: string; data?: UserPromptEvent };
          if (frame.type === WS_MSG_PROMPT_EVENT && frame.data !== undefined) apply(frame.data);
        } catch {
          // 非 JSON 帧忽略
        }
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
  }, [apply, refresh]);
}
