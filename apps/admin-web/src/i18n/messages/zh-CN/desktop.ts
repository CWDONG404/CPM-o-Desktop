/**
 * 「desktop」面文案（zh-CN 基准）：桌面客户端动作的按系统措辞与失败原因（多平台：macOS / Windows / Linux），
 * 以及桌面窗口能力不足时的指路（应用内屏幕共享）。
 * - 按系统措辞的键 = HostOs（desktop/platform.ts：mac / windows / linux）；
 * - errors 按机器码（AppDesktopErrorCode 去掉 `app.` 前缀）全覆盖，类型上由 satisfies 强制——
 *   界面任何调 /api/v1/app/* 桌面动作（在文件管理器中显示、打开声音设置、用浏览器打开…）失败的地方都用这张表（desktopActionReason）；
 * - 键名按 用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
import type { AppDesktopErrorKey, HostOs } from '../../../desktop/platform';

export const desktop = {
  /** 「在文件管理器中显示」按钮（设置 › 数据与隐私 › 数据位置各行）：macOS 访达 / Windows 资源管理器会选中该项，Linux 只能打开所在文件夹。 */
  reveal: {
    mac: '在访达中显示',
    windows: '在资源管理器中显示',
    linux: '在文件管理器中打开',
  } satisfies Record<HostOs, string>,
  /** 上面那个动作失败：`没能打开所在位置：<原因>`。 */
  revealFailed: (reason: string): string => `没能打开所在位置：${reason}`,
  /** 外链交给系统浏览器打开失败（desktop/bridge：点链接、打开账户登录页…）：`没能用浏览器打开链接：<原因>`。 */
  openLinkFailed: (reason: string): string => `没能用浏览器打开链接：${reason}`,
  /** 桌面动作失败的原因（机器码 → 一句话；全覆盖）。 */
  errors: {
    platform_unsupported: '这个系统上没有这项操作',
    opener_unavailable: '系统里找不到用来打开的程序（Linux 需要 xdg-open，通常随 xdg-utils 安装）',
    opener_failed: '系统没能完成打开操作',
  } satisfies Record<AppDesktopErrorKey, string>,
  /** 应用内屏幕共享不可用时的指路（桌面客户端按系统各一句；浏览器一句）。 */
  screenShare: {
    mac: '屏幕共享没有打开：桌面客户端在 macOS 15 以下不支持应用内屏幕共享，请到「设置 › 关于与更新」点「在浏览器中打开」后再共享。',
    windows: '屏幕共享没有打开：系统没有允许桌面客户端共享屏幕，可到「设置 › 关于与更新」点「在浏览器中打开」后再共享。',
    linux: '屏幕共享没有打开：桌面客户端在 Linux 上不支持应用内屏幕共享，请到「设置 › 关于与更新」点「在浏览器中打开」后再共享。',
    browser: '当前浏览器不支持屏幕共享，请换用新版 Chrome / Edge / Safari。',
  } satisfies Record<HostOs | 'browser', string>,
};
