/**
 * 链路拓扑数据 hook：GET /topology 快照 + /ws 'topology.update' 增量。
 *
 * 轮询节制（Header 全局在挂）：REST 只作 15s 兜底对账，实时性靠 WS 推送
 * （core 聚合器只在节点 status|mode 变化时才推，空闲时零流量）。
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TopologySnapshot } from '../types/api';
import { fetchTopology } from '../api/admin';

const QUERY_KEY_TOPOLOGY = ['topology'] as const;
const SNAPSHOT_REFRESH_MS = 15_000;
const WS_RECONNECT_MS = 3_000;
const WS_MSG_TOPOLOGY_UPDATE = 'topology.update';

interface WsFrame {
  type: string;
  data?: TopologySnapshot;
}

export function useTopology() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY_TOPOLOGY,
    queryFn: fetchTopology,
    refetchInterval: SNAPSHOT_REFRESH_MS,
    retry: false,
  });

  // WS 增量：收到 topology.update 直接覆盖 query 缓存（全量快照，无需合并）
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onmessage = (message) => {
        try {
          const frame = JSON.parse(String(message.data)) as WsFrame;
          if (frame.type === WS_MSG_TOPOLOGY_UPDATE && frame.data) {
            queryClient.setQueryData(QUERY_KEY_TOPOLOGY, frame.data);
          }
        } catch {
          // 非 JSON 帧忽略
        }
      };
      socket.onclose = () => {
        if (!disposed) reconnectTimer = window.setTimeout(connect, WS_RECONNECT_MS);
      };
      socket.onerror = () => socket?.close();
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [queryClient]);

  return query;
}
