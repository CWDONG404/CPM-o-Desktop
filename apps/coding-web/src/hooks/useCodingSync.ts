/**
 * Coding 前台同步（App 级挂一次）：（重）连管理 WS 时 GET /coding/state + /coding/sessions 拉全量，
 * 之后按 coding.event 推送增量回写 store/coding，并让会话详情 / 改动查询失效。
 * 会话转进 needs_you 且页面在后台时发一条系统通知（首次需要时才请求权限；环境不支持就算了）。
 * 与 usePromptSync / useAgentRunSync 同款骨架（各自独立 socket）。
 */
import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { CodingEvent, CodingSession, CodingSessionDetail } from '@cpmo/protocol';
import { codingDiffKey, codingSessionKey, fetchCodingSessions, fetchCodingState } from '../api/coding';
import { ApiError } from '../api/http';
import { getMessages } from '../i18n/messages';
import { useLocaleStore } from '../i18n/locale';
import { useCoding } from '../store/coding';
import { ROUTER_BASENAME } from '../adminLink';

const RECONNECT_MS = 5_000;
/** = protocol CODING_EVENT_FRAME（只引类型：前端构建不依赖 protocol dist 是否已重建）。 */
const CODING_EVENT_FRAME = 'coding.event';
const HTTP_SERVICE_UNAVAILABLE = 503;

async function refreshAll(): Promise<void> {
  const store = useCoding.getState();
  try {
    const [front, list] = await Promise.all([fetchCodingState(), fetchCodingSessions()]);
    store.setFront(front);
    store.setSessions(list.sessions);
  } catch (error) {
    store.setLoad(error instanceof ApiError && error.status === HTTP_SERVICE_UNAVAILABLE ? 'unavailable' : 'error');
  }
}

export function parseCodingEventFrame(raw: unknown): CodingEvent | undefined {
  try {
    const frame = JSON.parse(String(raw)) as { type?: string; data?: CodingEvent };
    return frame.type === CODING_EVENT_FRAME && frame.data !== undefined ? frame.data : undefined;
  } catch {
    return undefined;
  }
}

function notifyNeedsYou(session: CodingSession): void {
  if (typeof document === 'undefined' || !document.hidden) return;
  if (typeof Notification === 'undefined') return;
  const words = getMessages(useLocaleStore.getState().locale).coding.notify;
  const title = words.title(session.profileLabel, session.workspaceName ?? session.title);
  const body = session.waiting?.text ?? session.title;
  const show = (): void => {
    try {
      const notice = new Notification(title, { body, tag: `coding-${session.id}` });
      notice.onclick = () => {
        window.focus();
        window.history.pushState(null, '', `${ROUTER_BASENAME}/coding/${encodeURIComponent(session.id)}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
        notice.close();
      };
    } catch {
      // 部分 WebView 构造即抛：不打扰
    }
  };
  if (Notification.permission === 'granted') show();
  else if (Notification.permission === 'default') void Notification.requestPermission().then((permission) => permission === 'granted' && show()).catch(() => undefined);
}

function applyToQueries(queryClient: QueryClient, event: CodingEvent): void {
  if (event.type === 'session') {
    queryClient.setQueryData<CodingSessionDetail>(codingSessionKey(event.session.id), (detail) => (detail === undefined ? detail : { ...detail, session: event.session }));
    void queryClient.invalidateQueries({ queryKey: codingDiffKey(event.session.id) });
  } else if (event.type === 'turn') {
    queryClient.setQueryData<CodingSessionDetail>(codingSessionKey(event.turn.sessionId), (detail) => {
      if (detail === undefined) return detail;
      const exists = detail.turns.some((turn) => turn.id === event.turn.id);
      return { ...detail, turns: exists ? detail.turns.map((turn) => (turn.id === event.turn.id ? event.turn : turn)) : [...detail.turns, event.turn] };
    });
  } else if (event.type === 'session_removed') {
    queryClient.removeQueries({ queryKey: codingSessionKey(event.sessionId) });
  }
}

export function useCodingSync(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const connect = (): void => {
      if (stopped) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onopen = () => void refreshAll();
      socket.onmessage = (message) => {
        const event = parseCodingEventFrame(message.data);
        if (event === undefined) return;
        const store = useCoding.getState();
        if (event.type === 'session' && event.session.status === 'needs_you') {
          const before = store.sessions.find((item) => item.id === event.session.id)?.status;
          if (before !== 'needs_you') notifyNeedsYou(event.session);
        }
        store.apply(event);
        applyToQueries(queryClient, event);
      };
      socket.onclose = () => {
        if (!stopped) timer = window.setTimeout(connect, RECONNECT_MS);
      };
    };
    void refreshAll();
    connect();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      socket?.close();
    };
  }, [queryClient]);
}
