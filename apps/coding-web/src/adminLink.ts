/**
 * 和 CPM-o Desktop 主界面（apps/admin-web）之间的跳转。本应用没有设置页，「去设置」「回到 Desktop」都去主界面。
 * - 生产构建（打进桌面客户端）：本应用由本机服务挂在 /coding-front/ 下，与主界面同源同端口 → 在同一个窗口里切过去
 *   （桌面壳把新窗口一律交给系统浏览器，所以不开新窗口）。切走会重新加载页面：进行中的语音通话断开，后台 agent 不受影响。
 * - 开发：两边是两个 Vite（主界面缺省 http://localhost:46173，可用 VITE_ADMIN_URL 改）→ 新标签页打开。
 */
const ADMIN_BASE: string = (import.meta.env.VITE_ADMIN_URL as string | undefined) ?? (import.meta.env.DEV ? 'http://localhost:46173' : '');

/** 路由前缀（生产 = '/coding-front'，开发 = ''）：BrowserRouter basename、手写 history 路径都用它。 */
export const ROUTER_BASENAME: string = import.meta.env.BASE_URL.replace(/\/+$/, '');

/** 主界面里某个路径（如 /settings?ns=o5-adapter）的完整地址。 */
export function adminUrl(path = '/'): string {
  const base = ADMIN_BASE.replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** 跳到主界面（缺省首页）：生产在同一个窗口里切过去，开发开新标签页。 */
export function openAdmin(path?: string): void {
  const url = adminUrl(path);
  if (import.meta.env.DEV) window.open(url, '_blank', 'noopener');
  else window.location.assign(url);
}
