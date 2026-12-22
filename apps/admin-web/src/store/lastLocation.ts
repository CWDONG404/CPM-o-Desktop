/**
 * 「设置弹窗下面是哪一页」：AppShell 每次路由变化记下当前 pathname + search（/settings 深链与 /onboarding 覆盖层不记），
 * /settings?… 深链接管（pages/SettingsDeepLink）开完弹窗后 replace 回这里，让设置永远是「当前页面上方弹出」而不是一个页面。
 * 不持久化：整页重载直接落在 /settings 时没有上一页，回首页。
 */
import { create } from 'zustand';

export const SETTINGS_ROUTE = '/settings';
/** 不算「页面」的路由：设置深链本身、全屏引导覆盖层（引导结束跳 /settings?g=setup 时不能再回到引导里）。 */
export const NON_PAGE_ROUTES: readonly string[] = [SETTINGS_ROUTE, '/onboarding'];

export interface LastLocationState {
  path: string | null;
  remember(pathname: string, search?: string): void;
}

/** 值得记住的路径：不是设置深链 / 引导覆盖层。 */
export function isRememberable(pathname: string): boolean {
  return !NON_PAGE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

export const useLastLocation = create<LastLocationState>()((set) => ({
  path: null,
  remember: (pathname, search = '') => {
    if (!isRememberable(pathname)) return;
    set({ path: `${pathname}${search}` });
  },
}));

/** 弹窗下面该显示的页面（没记录时首页）。 */
export const lastLocationOrHome = (): string => useLastLocation.getState().path ?? '/';
