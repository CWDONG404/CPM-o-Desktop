/**
 * 浏览器伴读的数据 hooks（TanStack Query；请求在 api/readingCompanion.ts）：
 * - 连接状态：总开关开着时每 3 s 轮询一次（只在面板挂着、页面在前台时——refetchInterval 只对活跃观察者生效、默认后台不轮询）；
 *   总开关关着时只取一次不轮询（关着就是「未启用」，没什么可变的）；读失败（插件没装上 / 旧服务端）不重试不轮询。
 *   查询键带上总开关的配置值：切开关后立即重取，取回之前沿用上一份（不闪「读取中」）。
 * - 导出扩展：mutation；最近一次导出结果放进查询缓存，切 tab 再回来仍能看到写到了哪。
 */
import { keepPreviousData, skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReadingCompanionExportResult } from '@cpmo/protocol';
import { exportReadingCompanionExtension, fetchReadingCompanionStatus } from '../api/readingCompanion';

/** 轮询间隔（总开关开着时）。 */
export const READING_COMPANION_POLL_MS = 3_000;

const QUERY_KEY = 'reading-companion';

export function readingCompanionStatusKey(enabled: boolean | undefined): readonly [string, string, boolean | null] {
  return [QUERY_KEY, 'status', enabled ?? null];
}

export const READING_COMPANION_EXPORT_KEY = [QUERY_KEY, 'last-export'] as const;

/** 轮询间隔：总开关开着且上一次没读失败 → 3 s；否则不轮询（纯函数，单测直接验）。 */
export function readingCompanionPollInterval(enabled: boolean | undefined, queryStatus: 'pending' | 'error' | 'success'): number | false {
  return enabled === true && queryStatus !== 'error' ? READING_COMPANION_POLL_MS : false;
}

/** 连接状态；enabled = 配置里的总开关（还没取到为 undefined：照常取一次、不轮询）。 */
export function useReadingCompanionStatus(enabled: boolean | undefined) {
  return useQuery({
    queryKey: readingCompanionStatusKey(enabled),
    queryFn: fetchReadingCompanionStatus,
    retry: false,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => readingCompanionPollInterval(enabled, query.state.status),
  });
}

/** 导出扩展（reveal：桌面模式下在文件管理器里打开导出目录）；lastExport = 最近一次成功导出的结果。 */
export function useReadingCompanionExport() {
  const queryClient = useQueryClient();
  const last = useQuery<ReadingCompanionExportResult>({ queryKey: READING_COMPANION_EXPORT_KEY, queryFn: skipToken, staleTime: Infinity });
  const mutation = useMutation({
    mutationFn: () => exportReadingCompanionExtension({ reveal: true }),
    onSuccess: (result) => queryClient.setQueryData(READING_COMPANION_EXPORT_KEY, result),
  });
  return { lastExport: last.data, exportExtension: mutation.mutateAsync, isPending: mutation.isPending };
}
