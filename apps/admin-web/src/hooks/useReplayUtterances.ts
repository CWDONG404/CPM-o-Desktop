/**
 * 口播回放数据源 hook（ActivityStream 用；不改 WorkspacePage 的 props 面）：
 * - useReplaySessionId：当前活动流对应的 core 会话 id——实时会话取
 *   session.state.sessionId；刷新回灌视图从 wire 台账的 session.state 事件提取
 *   （hydrated.wireSessionId 是交互 WS 台账 id，非 core 会话 id）。连接新会话时 store 已把两者清空
 *   （connect → emptyView），新会话的 session.state 到达前没有 id、不取数，不会按上一会话的 id 露出它的语音段；
 * - useReplayUtterances：GET /api/v1/sessions/:id/utterances 轮询（3s，与会话页
 *   详情同频——观测录音段落库/ASR 回填推进；查询失败按空列表降级）。
 * 回灌视图的 core 号查询：台账里还没有 session.state（会话刚起、对话页开得太早）时结果是 null——
 * 不能按 staleTime Infinity 永久缓存（否则同一台账会话之后也取不到录音段），null 时按 3s 重试直到拿到。
 */
import { useQuery } from '@tanstack/react-query';
import type { UtteranceItem } from '@cpmo/protocol';
import { apiGet } from '../api/http';
import { fetchWireEvents } from '../api/wire';
import { extractCoreSessionId } from '../store/hydrate';
import { useInteractionSessionStore } from '../store/interactionSession';

const REPLAY_POLL_MS = 3_000;
/** 回灌视图的 core 号还没落账时的重试间隔。 */
const REPLAY_CORE_RETRY_MS = 3_000;

const EMPTY_UTTERANCES: UtteranceItem[] = [];

export function useReplaySessionId(): string | undefined {
  const liveSessionId = useInteractionSessionStore((state) => state.session?.sessionId);
  const idle = useInteractionSessionStore((state) => state.status === 'idle');
  const hydratedWireId = useInteractionSessionStore((state) => state.hydrated?.wireSessionId);
  // 回灌视图：从该交互台账会话的 session.state 事件提取 core sessionId（一次性，不轮询）
  const hydratedQuery = useQuery({
    queryKey: ['replay-core-session', hydratedWireId],
    enabled: liveSessionId === undefined && idle && hydratedWireId !== undefined,
    // 拿到 core 号就不再变（永不过期）；还是 null 就定时重试（台账里的 session.state 可能晚到）
    staleTime: Infinity,
    refetchInterval: (query) => (query.state.data === null ? REPLAY_CORE_RETRY_MS : false),
    queryFn: async () => {
      const events = await fetchWireEvents({
        sessionId: hydratedWireId as string,
        eventType: 'session.state',
        limit: 50,
      }).catch(() => []);
      return extractCoreSessionId(events) ?? null;
    },
  });
  if (liveSessionId !== undefined && liveSessionId !== '') return liveSessionId;
  return hydratedQuery.data ?? undefined;
}

export function useReplayUtterances(sessionId: string | undefined): UtteranceItem[] {
  const query = useQuery({
    queryKey: ['replay-utterances', sessionId],
    enabled: sessionId !== undefined,
    refetchInterval: REPLAY_POLL_MS,
    queryFn: () =>
      apiGet<UtteranceItem[]>(`/sessions/${encodeURIComponent(sessionId as string)}/utterances`).catch(
        () => EMPTY_UTTERANCES,
      ),
  });
  return query.data ?? EMPTY_UTTERANCES;
}
