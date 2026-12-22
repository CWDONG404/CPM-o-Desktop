/**
 * 监控数据 hooks（§12.5）：摘要/告警走轮询，原始事件流走 WS 实时推送。
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { MetricEvent } from '../types/api';
import { fetchDelegationTraces, fetchMetricsAlerts, fetchMetricsSummary } from '../api/admin';

/** 仪表盘刷新节奏（实时性 vs 请求压力的折中）。 */
const SUMMARY_REFRESH_MS = 2_000;
const ALERTS_REFRESH_MS = 5_000;
const TRACES_REFRESH_MS = 5_000;
/** 实时事件流内存上限（环形）。 */
const LIVE_EVENTS_MAX = 50;
/** WS 断线重连退避。 */
const WS_RECONNECT_MS = 3_000;

const WS_MSG_METRIC_EVENT = 'metrics.event';

export function useMetricsSummary() {
  return useQuery({
    queryKey: ['metrics', 'summary'],
    queryFn: fetchMetricsSummary,
    refetchInterval: SUMMARY_REFRESH_MS,
  });
}

export function useMetricsAlerts() {
  return useQuery({
    queryKey: ['metrics', 'alerts'],
    queryFn: fetchMetricsAlerts,
    refetchInterval: ALERTS_REFRESH_MS,
  });
}

export function useDelegationTraces(limit?: number) {
  return useQuery({
    queryKey: ['metrics', 'delegations', limit],
    queryFn: () => fetchDelegationTraces(limit),
    refetchInterval: TRACES_REFRESH_MS,
  });
}

interface WsFrame {
  type: string;
  data?: MetricEvent;
}

/** 实时流事件：附带前端接收序号（Table rowKey 用，事件本身 ts+kind 可能撞车）。 */
export type LiveMetricEvent = MetricEvent & { seq: number };

/**
 * WS 实时指标流：连接 /ws，收 metrics.event 追加进内存环（最多 LIVE_EVENTS_MAX 条，新→旧）。
 * 断线自动重连；组件卸载即断开。
 */
export function useMetricsLive(): { events: LiveMetricEvent[]; connected: boolean } {
  const [events, setEvents] = useState<LiveMetricEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const disposedRef = useRef(false);
  const seqRef = useRef(0);

  useEffect(() => {
    disposedRef.current = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (disposedRef.current) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onopen = () => setConnected(true);
      socket.onmessage = (message) => {
        try {
          const frame = JSON.parse(String(message.data)) as WsFrame;
          if (frame.type === WS_MSG_METRIC_EVENT && frame.data) {
            const event: LiveMetricEvent = { ...frame.data, seq: (seqRef.current += 1) };
            setEvents((prev) => [event, ...prev].slice(0, LIVE_EVENTS_MAX));
          }
        } catch {
          // 非 JSON 帧忽略
        }
      };
      socket.onclose = () => {
        setConnected(false);
        if (!disposedRef.current) {
          reconnectTimer = window.setTimeout(connect, WS_RECONNECT_MS);
        }
      };
      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();
    return () => {
      disposedRef.current = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, []);

  return { events, connected };
}
