/**
 * Coding 前台（apps/coding-web，独立界面）的入口：侧栏「Coding 前台」按钮。
 * - 生产构建（桌面客户端）：本机服务把它挂在 /coding-front/ 下，与本界面同源同端口 → 在同一个窗口里切过去
 *   （桌面壳把新窗口交给系统浏览器，所以不开新窗口；切走会重新加载页面，进行中的语音通话断开）。
 *   产物不在（没打进包的部署）就不出按钮：启动时探一次 /coding-front/。
 * - 开发：两边是两个 Vite，缺省 http://localhost:46180（VITE_CODING_URL 可改）→ 新标签页打开。
 */
import { useQuery } from '@tanstack/react-query';

const DEV_CODING_URL: string | undefined = (import.meta.env.VITE_CODING_URL as string | undefined) ?? (import.meta.env.DEV ? 'http://localhost:46180' : undefined);
/** 生产构建里 Coding 前台的同源路径（admin-server CODING_FRONT_PATH）。 */
const BUNDLED_CODING_PATH = '/coding-front/';

/** 开新标签页（开发 / 显式配了 VITE_CODING_URL）还是同窗口切过去（生产同源）。 */
export const CODING_FRONT_IN_NEW_TAB = DEV_CODING_URL !== undefined;

export function openCodingFront(): void {
  if (DEV_CODING_URL !== undefined) window.open(DEV_CODING_URL, '_blank', 'noopener');
  else window.location.assign(BUNDLED_CODING_PATH);
}

/** 出不出「Coding 前台」按钮：开发恒出；生产要本机服务真托管了它。 */
export function useCodingFrontAvailable(): boolean {
  const probe = useQuery({
    queryKey: ['coding-front', 'available'],
    enabled: DEV_CODING_URL === undefined,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const response = await fetch(BUNDLED_CODING_PATH, { method: 'HEAD', headers: { accept: 'text/html' } });
      return response.ok;
    },
  });
  return DEV_CODING_URL !== undefined || probe.data === true;
}
