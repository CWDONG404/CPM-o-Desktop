/** 应用信息 hook（版本 / 桌面与否 / 数据目录…）：与桌面桥共用一次请求，拉到新值同步回桥的缓存。 */
import { useQuery } from '@tanstack/react-query';
import { APP_INFO_QUERY_KEY, fetchAppInfo, type AppInfo } from '../api/app';
import { getCachedAppInfo, loadAppInfo, setCachedAppInfo } from './bridge';

/** configFileExists 等会变：30 秒内复用，关于页挂载时刷新。 */
const APP_INFO_STALE_MS = 30_000;
let bridgeRequestConsumed = false;

export function useAppInfo() {
  const cached = getCachedAppInfo();
  return useQuery<AppInfo>({
    queryKey: APP_INFO_QUERY_KEY,
    queryFn: async () => {
      // 首次复用桌面桥启动时那一个请求（main.tsx 已发出），之后的刷新再真拉
      if (!bridgeRequestConsumed) {
        bridgeRequestConsumed = true;
        const shared = await loadAppInfo();
        if (shared !== null) return shared;
      }
      const info = await fetchAppInfo();
      setCachedAppInfo(info);
      return info;
    },
    staleTime: APP_INFO_STALE_MS,
    retry: 1,
    ...(cached !== null ? { initialData: cached, initialDataUpdatedAt: 0 } : {}),
  });
}
