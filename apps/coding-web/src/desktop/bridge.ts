/**
 * 桌面桥（CPM-o Desktop 的桌面壳 WebView 里生效——macOS WKWebView / Windows WebView2 / Linux WebKitGTK；浏览器里什么都不改）。
 *
 * - 启动时取一次 GET /app/info 并缓存（isDesktop() 同步可读；React 侧用 useAppInfo）；
 * - 桌面模式下壳 WebView 的 window.open / <a target=_blank> 不可靠（wry 默认不开新窗口），外链不带 target 时
 *   还会把整个应用窗口导航走（没有返回键）：覆盖 window.open，并在捕获阶段拦截「外站链接 / 新窗口链接」的点击
 *   → POST /app/open-external，交给系统默认浏览器打开（服务端：macOS open / Linux xdg-open / Windows explorer.exe）。
 *   打不开（如 Linux 没装 xdg-open）弹一条按机器码 AppDesktopErrorCode 渲染的提示（messages.desktop），不再静默没反应。
 * - 同源普通链接不拦：SPA 内部跳转照常；导出类附件（会话 zip、配置导出）由 WKWebView 下载、壳的下载回调落到「下载」。
 */
import { message } from 'antd';
import { fetchAppInfo, openExternal, type AppInfo } from '../api/app';
import { useLocaleStore } from '../i18n/locale';
import { getMessages } from '../i18n/messages';
import { desktopActionReason } from './platform';

const EXTERNAL_PROTOCOLS: readonly string[] = ['http:', 'https:', 'mailto:'];

let cachedInfo: AppInfo | null = null;
let infoPromise: Promise<AppInfo | null> | null = null;
let installed = false;

/** 取应用信息（首个调用发请求，其后复用；失败返回 null 且允许下次重试）。 */
export function loadAppInfo(): Promise<AppInfo | null> {
  if (infoPromise === null) {
    infoPromise = fetchAppInfo()
      .then((info) => {
        cachedInfo = info;
        return info;
      })
      .catch(() => {
        infoPromise = null;
        return null;
      });
  }
  return infoPromise;
}

/** 缓存里的应用信息（桥装好之前为 null）。 */
export function getCachedAppInfo(): AppInfo | null {
  return cachedInfo;
}

/** 更新缓存（useAppInfo 拉到新值时同步给非 React 代码）。 */
export function setCachedAppInfo(info: AppInfo): void {
  cachedInfo = info;
}

/** 是否运行在桌面客户端里（信息未取到前按「否」处理）。 */
export function isDesktop(): boolean {
  return cachedInfo?.desktop === true;
}

/** 链接点击是否该交给系统浏览器（纯函数，便于推敲规则）：外站链接、target=_blank、按着修饰键点的链接。 */
export function shouldOpenExternally(
  href: string,
  context: { origin: string; base: string; target: string; modifier: boolean; download: boolean },
): string | undefined {
  if (href === '' || href.startsWith('#')) return undefined;
  let url: URL;
  try {
    url = new URL(href, context.base);
  } catch {
    return undefined;
  }
  if (!EXTERNAL_PROTOCOLS.includes(url.protocol)) return undefined; // javascript:/blob:/data: 不管
  if (url.origin !== context.origin) return url.href;
  // 同源带 download 的是下载（交给 WebView 下载回调），不当新窗口处理
  if (context.download) return undefined;
  if (context.target === '_blank' || context.modifier) return url.href;
  return undefined;
}

/** 交给系统浏览器打开失败：提示一句（原因按机器码渲染，老后端原文兜底）。 */
function reportOpenFailure(error: unknown): void {
  const words = getMessages(useLocaleStore.getState().locale).desktop;
  void message.error(words.openLinkFailed(desktopActionReason(error, words.errors)));
}

/** 桌面模式下交给系统浏览器打开；失败只提示、不抛（调用方多是 void 掉的点击回调）。 */
function openInSystemBrowser(url: string): Promise<void> {
  return openExternal(url).then(
    () => undefined,
    (error: unknown) => reportOpenFailure(error),
  );
}

/** 用系统浏览器打开（桌面；失败弹提示、不抛）；浏览器里退化为新标签页。 */
export async function openExternalUrl(href: string): Promise<void> {
  const absolute = new URL(href, window.location.href).href;
  if (!isDesktop()) {
    window.open(absolute, '_blank', 'noopener');
    return;
  }
  await openInSystemBrowser(absolute);
}

function installOverrides(): void {
  if (installed) return;
  installed = true;
  const nativeOpen = window.open.bind(window);
  window.open = ((url?: string | URL, target?: string, features?: string): Window | null => {
    if (url === undefined || String(url) === '' || String(url) === 'about:blank') return nativeOpen(url, target, features);
    let absolute: URL;
    try {
      absolute = new URL(String(url), window.location.href);
    } catch {
      return nativeOpen(url, target, features);
    }
    if (!EXTERNAL_PROTOCOLS.includes(absolute.protocol)) return nativeOpen(url, target, features);
    void openInSystemBrowser(absolute.href);
    return null;
  }) as typeof window.open;

  document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (anchor === null) return;
      const external = shouldOpenExternally(anchor.getAttribute('href') ?? '', {
        origin: window.location.origin,
        base: window.location.href,
        target: anchor.target,
        modifier: event.metaKey || event.ctrlKey || event.shiftKey,
        download: anchor.hasAttribute('download'),
      });
      if (external === undefined) return;
      event.preventDefault();
      void openInSystemBrowser(external);
    },
    true,
  );
}

/** main.tsx 启动时调用：取应用信息，桌面模式下装上 window.open / 外链拦截。 */
export async function installDesktopBridge(): Promise<void> {
  const info = await loadAppInfo();
  if (info?.desktop === true) installOverrides();
}
