/**
 * Wire 追踪数据 hooks：会话/统计走 TanStack Query 轮询；事件流为内存环
 * （上限 TRACE_EVENTS_MAX，追加即截尾，绝无无界增长）+「跟随实时」1s
 * sinceOrdinal 增量轮询——关跟随或组件卸载即停，epoch 号丢弃过期响应。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WireDirection, WireEventFilter } from '@cpmo/protocol';
import { fetchWireEvents, fetchWireSessions, fetchWireStats } from '../api/wire';
import {
  CATCHUP_MAX_PAGES,
  FETCH_LIMIT,
  FOLLOW_POLL_MS,
  appendToRing,
  type TraceEvent,
} from '../components/trace/traceModel';

const SESSIONS_REFRESH_MS = 5_000;
const SESSIONS_LIMIT = 100;

export function useWireSessions() {
  return useQuery({
    queryKey: ['wire', 'sessions'],
    queryFn: () => fetchWireSessions(SESSIONS_LIMIT),
    refetchInterval: SESSIONS_REFRESH_MS,
  });
}

export function useWireStats(sessionId: string | undefined) {
  return useQuery({
    queryKey: ['wire', 'stats', sessionId],
    queryFn: () => fetchWireStats(sessionId ?? ''),
    enabled: sessionId !== undefined && sessionId !== '',
    refetchInterval: SESSIONS_REFRESH_MS,
  });
}

/** 服务端可下推的筛选维度（变化即重置内存环重拉）。 */
export interface WireTraceQuery {
  sessionId: string | undefined;
  generation: number | undefined;
  direction: WireDirection | undefined;
}

export interface WireTraceResult {
  events: TraceEvent[];
  loading: boolean;
  error: string | undefined;
  /** 清空视图：只清环，保留 ordinal 游标——跟随中只会看到新事件。 */
  clear: () => void;
  /** 失败重试 / 手动重拉（重置游标从头补齐）。 */
  reload: () => void;
}

export function useWireTrace(query: WireTraceQuery, follow: boolean): WireTraceResult {
  const { sessionId, generation, direction } = query;
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const ringRef = useRef<TraceEvent[]>([]);
  const lastOrdinalRef = useRef(-1);
  /** 查询条件代号：变化即 +1，在途响应按此丢弃。 */
  const epochRef = useRef(0);
  /** 当前在拉取的 epoch（-1=空闲），防同 epoch 轮询重入。 */
  const fetchingRef = useRef(-1);

  const pull = useCallback(
    async (epoch: number, catchUp: boolean) => {
      if (sessionId === undefined || fetchingRef.current === epoch) return;
      fetchingRef.current = epoch;
      try {
        // catchUp：翻页补齐（最多 CATCHUP_MAX_PAGES 页即可填满内存环）；轮询只拉 1 页。
        let pages = catchUp ? CATCHUP_MAX_PAGES : 1;
        while (pages > 0) {
          const filter: WireEventFilter = { sessionId, limit: FETCH_LIMIT };
          if (generation !== undefined) filter.generation = generation;
          if (direction !== undefined) filter.direction = direction;
          if (lastOrdinalRef.current >= 0) filter.sinceOrdinal = lastOrdinalRef.current;
          const batch = await fetchWireEvents(filter);
          if (epochRef.current !== epoch) return;
          ringRef.current = appendToRing(ringRef.current, batch);
          const tail = batch[batch.length - 1];
          if (tail !== undefined) lastOrdinalRef.current = Math.max(lastOrdinalRef.current, tail.ordinal);
          setEvents(ringRef.current);
          setLoading(false);
          setError(undefined);
          if (batch.length < FETCH_LIMIT) break;
          pages -= 1;
        }
      } catch (cause) {
        if (epochRef.current === epoch) {
          setLoading(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (fetchingRef.current === epoch) fetchingRef.current = -1;
      }
    },
    [sessionId, generation, direction],
  );

  const reload = useCallback(() => {
    epochRef.current += 1;
    ringRef.current = [];
    lastOrdinalRef.current = -1;
    setEvents([]);
    setError(undefined);
    if (sessionId === undefined) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void pull(epochRef.current, true);
  }, [pull, sessionId]);

  // 查询条件变化（pull 身份随之变化）→ 重置重拉。
  useEffect(() => {
    reload();
  }, [reload]);

  // 跟随实时：1s 增量轮询；关开关/卸载即清定时器停轮询。
  useEffect(() => {
    if (!follow || sessionId === undefined) return undefined;
    const timer = window.setInterval(() => {
      void pull(epochRef.current, false);
    }, FOLLOW_POLL_MS);
    return () => window.clearInterval(timer);
  }, [follow, pull, sessionId]);

  const clear = useCallback(() => {
    ringRef.current = [];
    setEvents([]);
    setError(undefined);
  }, []);

  return { events, loading, error, clear, reload };
}
