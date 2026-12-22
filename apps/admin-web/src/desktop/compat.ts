/**
 * 桌面壳 WebView（Tauri/wry：macOS WKWebView、Windows WebView2、Linux WebKitGTK）兼容兜底的共享常量与小工具。
 *
 * 已知坑：navigator.geolocation 在 wry 下可能无限挂起（成功/失败回调都不来）；
 * 应用内屏幕共享——macOS 15 以下 WKWebView 不支持（getDisplayMedia 缺失或直接被拒）；Linux WebKitGTK 基本没有（wry 不接
 * xdg-desktop-portal 的屏幕选择）；Windows WebView2 是 Chromium 内核、有系统选择器，被拒多半是系统 / 壳没放行。
 * 三种系统的指路文案不同（messages.desktop.screenShare，按 GET /app/info 的 platform 选；桌面模式下服务端就是本机）；
 * blob/a[download] 下载不生效（见 download.ts）；window.open 不可靠（见 bridge.ts）。
 */
import { getMessages, type Messages } from '../i18n/messages';
import { useLocaleStore } from '../i18n/locale';
import { getCachedAppInfo, isDesktop } from './bridge';
import { hostOsOf, type HostOs } from './platform';

/** 桌面客户端定位兜底超时（ms）：到点按超时回报，走「未拿到位置」的既有降级话术。 */
export const DESKTOP_GEOLOCATION_GUARD_MS = 8_000;

/** 定位请求的客户端兜底时限：桌面取 min(服务端给的超时, 8s)；浏览器沿用服务端超时（只防挂死）。 */
export function geolocationGuardMs(serverTimeoutMs: number): number {
  return isDesktop() ? Math.min(serverTimeoutMs, DESKTOP_GEOLOCATION_GUARD_MS) : serverTimeoutMs;
}

/** 定位兜底超时的说明（回给模型，它会据此如实告诉用户）。 */
export function geolocationTimeoutMessage(): string {
  return isDesktop()
    ? '桌面客户端没有拿到定位（系统未授权或当前系统不支持应用内定位）；可在「设置 › 关于与更新」里改用浏览器打开后重试。'
    : '浏览器定位无响应（超时）。';
}

/** 屏幕共享不可用时的指路文案：桌面客户端按所在系统（os），浏览器（os = null）一句（纯函数，单测注入）。 */
export function screenShareHintFor(os: HostOs | null, words: Messages['desktop']['screenShare']): string {
  return os === null ? words.browser : words[os];
}

/** 屏幕共享不可用时的指路文案（当前语言；桌面客户端按 GET /app/info 的 platform 选系统）。 */
export function screenShareUnsupportedHint(): string {
  const info = getCachedAppInfo();
  const os = isDesktop() && info !== null ? hostOsOf(info.platform) : null;
  return screenShareHintFor(os, getMessages(useLocaleStore.getState().locale).desktop.screenShare);
}

/**
 * 屏幕共享失败是否像「平台直接拒绝」（而非用户在选择器里点了取消）——只在桌面客户端里判，
 * 浏览器里用户取消属正常路径、保持静默。WKWebView 旧系统上是秒拒（不弹选择器），用户手动取消总要花点时间；
 * WebView2 被系统 / 壳拒绝同样是秒拒（NotAllowedError），在它的选择器里 1.5 秒内点取消会被误判成拒绝（只多一条指路提示，可接受）。
 */
export function looksLikePlatformRefusal(error: unknown, elapsedMs: number): boolean {
  if (!isDesktop()) return false;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotSupportedError' || name === 'TypeError' || name === 'InvalidAccessError') return true;
  return elapsedMs < 1_500;
}
