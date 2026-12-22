/**
 * 多平台判定（macOS / Windows / Linux）：界面措辞与能力分支用的小工具，全是纯函数、平台可注入（单测不依赖真平台）。
 *
 * 两个「平台」不要混用：
 * - **服务端那台机器**（GET /app/info 的 platform = Node 的 process.platform）：桌面动作（在文件管理器中显示、打开声音设置、
 *   用系统浏览器打开）都由 admin-server 在它自己那台机器上执行——按钮措辞、能不能给按钮看它（hostOsOf）；
 *   这些按钮只在桌面客户端里出，那时服务端就是本机。
 * - **浏览器所在机器**（navigator）：快捷键在客户端按，⌘ 还是 Ctrl 看客户端（isMacClient / primaryModifierLabel）；
 *   浏览器里打开时，页面可能不在服务端那台机器上。
 *
 * 桌面动作失败的机器码（AppDesktopErrorCode，@cpmo/protocol/app-desktop）在这里认出来，按 messages.desktop.errors 渲染。
 */
import type { AppDesktopErrorCode } from '@cpmo/protocol';

/**
 * 机器码清单：@cpmo/protocol 是 tsc 出的 CommonJS，前端打包（vite / rollup）不转换工作区里的 CJS，只能从它拿类型——
 * 运行期的判定在这里按类型穷举一份：Record<AppDesktopErrorCode, true> 漏一个、多一个都过不了类型检查。
 */
const APP_DESKTOP_ERROR_CODE_SET: Readonly<Record<AppDesktopErrorCode, true>> = {
  'app.platform_unsupported': true,
  'app.opener_unavailable': true,
  'app.opener_failed': true,
};

function isAppDesktopErrorCode(value: unknown): value is AppDesktopErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(APP_DESKTOP_ERROR_CODE_SET, value);
}

/** 桌面客户端所在操作系统族（措辞 / 能力分支用；文案表 messages.desktop 的按系统键就是它）。 */
export type HostOs = 'mac' | 'windows' | 'linux';

/** 服务端 process.platform → 系统族（darwin / win32 之外一律按 Linux：都是 xdg-open 那一套）。 */
export function hostOsOf(platform: string): HostOs {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

/** 能一键打开系统设置面板的系统（admin-server POST /app/open-system-settings：Linux 没有统一入口，回 409 app.platform_unsupported）。 */
export type SystemSettingsOs = Exclude<HostOs, 'linux'>;

/** 这个系统上给不给「打开系统设置」按钮（null = 不给，只留文字提示）。面板白名单见 admin-server routes-app.SYSTEM_SETTINGS_PANES。 */
export function systemSettingsOsOf(os: HostOs): SystemSettingsOs | null {
  return os === 'linux' ? null : os;
}

/** 「打开声音设置」按钮（音频设备面板）。 */
export type SoundSettingsOs = SystemSettingsOs;
export const soundSettingsOsOf = systemSettingsOsOf;

/** 「打开摄像头权限设置」按钮（摄像头打不开的指路；macOS 隐私与安全性 › 摄像头 / Windows 隐私和安全性 › 相机）。 */
export type CameraSettingsOs = SystemSettingsOs;
export const cameraSettingsOsOf = systemSettingsOsOf;

/** 「打开麦克风权限设置」按钮（麦克风打不开的指路；macOS 隐私与安全性 › 麦克风 / Windows 隐私和安全性 › 麦克风）。 */
export type MicrophoneSettingsOs = SystemSettingsOs;
export const microphoneSettingsOsOf = systemSettingsOsOf;

/** AppDesktopErrorCode 去掉 `app.` 前缀（文案表 messages.desktop.errors 的键）。 */
export type AppDesktopErrorKey = AppDesktopErrorCode extends `app.${infer K}` ? K : never;

/** 失败里带的桌面动作机器码（ApiError.message 即服务端 msg）；不是机器码 → undefined。 */
export function appDesktopErrorCodeOf(failure: unknown): AppDesktopErrorCode | undefined {
  if (isAppDesktopErrorCode(failure)) return failure;
  if (failure instanceof Error && isAppDesktopErrorCode(failure.message)) return failure.message;
  return undefined;
}

/** 桌面动作失败 → 一句原因：机器码按表，其余（网络断开、老后端的原文）原样兜底。 */
export function desktopActionReason(failure: unknown, errors: Readonly<Record<AppDesktopErrorKey, string>>): string {
  const code = appDesktopErrorCodeOf(failure);
  if (code !== undefined) return errors[code.slice('app.'.length) as AppDesktopErrorKey];
  return failure instanceof Error ? failure.message : String(failure);
}

/** isMacClient 读到的 navigator 子集（单测里喂假对象）。 */
export interface ClientNavigator {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string } | undefined;
}

function currentNavigator(): ClientNavigator | null {
  return typeof navigator === 'undefined' ? null : (navigator as ClientNavigator);
}

/** 浏览器所在机器是不是 Apple 系（Mac / iPad 外接键盘：快捷键用 ⌘）。缺省读当前 navigator；null（读不到）按「否」（显示 Ctrl）。 */
export function isMacClient(nav: ClientNavigator | null = currentNavigator()): boolean {
  if (nav === null) return false;
  const hint = nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(hint);
}

/** 主修饰键的键名（⌘ / Ctrl）。键名是按键标识，不进文案表（与 Esc / Enter 同）。 */
export function primaryModifierLabel(mac: boolean = isMacClient()): string {
  return mac ? '⌘' : 'Ctrl';
}
