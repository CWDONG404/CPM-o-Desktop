/**
 * 端到端回合 trace hooks（监控页「端到端回合」区块数据源）：
 * GET /traces（最近回合 + otel 导出信息）与 GET /traces/stats（成功率）轮询。
 */
import { useQuery } from '@tanstack/react-query';
import { fetchTurnTraceStats, fetchTurnTraces } from '../api/admin';

/** 与监控页委派 trace 同一刷新节奏（实时性 vs 请求压力折中）。 */
const TURN_TRACES_REFRESH_MS = 5_000;

export function useTurnTraces(limit?: number) {
  return useQuery({
    queryKey: ['traces', 'turns', limit],
    queryFn: () => fetchTurnTraces(limit),
    refetchInterval: TURN_TRACES_REFRESH_MS,
  });
}

export function useTurnTraceStats(windowMs?: number) {
  return useQuery({
    queryKey: ['traces', 'stats', windowMs],
    queryFn: () => fetchTurnTraceStats(windowMs),
    refetchInterval: TURN_TRACES_REFRESH_MS,
  });
}
