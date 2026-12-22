/**
 * 桌面动作（/api/v1/app/*：打开安装包、在文件管理器中显示、打开系统设置、用浏览器打开…）与自动安装判定的
 * 跨平台机器码——admin-server ↔ admin-web 的共享契约（多平台：darwin-arm64 / darwin-amd64 / linux-amd64 / windows-amd64）。
 *
 * 约定（与本仓其它机器码枚举同口径）：
 * - HTTP 失败响应 = fail(<AppDesktopErrorCode>, API_CODE.*)，即 msg 字段放机器码；排障细节（命令 stderr / 退出码）只进 sidecar 日志；
 * - 软失败放在成功响应里的字段（如 install 的 revealError）；
 * - 界面文案由前端 i18n 按机器码渲染（不在服务端拼人话）。
 */

/** 桌面动作的失败机器码。 */
export const APP_DESKTOP_ERROR_CODES = [
  /** 本平台没有这个动作（如 Linux 上打开「系统设置 › 声音」）。 */
  'app.platform_unsupported',
  /** 系统「打开」命令不存在（如 Linux 没装 xdg-open）。 */
  'app.opener_unavailable',
  /** 系统「打开」命令运行了但失败（退出码非 0 / 超时）。 */
  'app.opener_failed',
] as const;
export type AppDesktopErrorCode = (typeof APP_DESKTOP_ERROR_CODES)[number];

export function isAppDesktopErrorCode(value: unknown): value is AppDesktopErrorCode {
  return typeof value === 'string' && (APP_DESKTOP_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * 「安装并重启」不可用的原因（GET /app/info 的 autoInstallBlockedCode；与 autoInstallBlockedReason 中文原文一一对应，
 * 前端优先按机器码渲染，老后端没有机器码时才回落原文）。
 */
export const AUTO_INSTALL_BLOCKED_CODES = [
  /** 源码运行（git pull 后重新构建）。 */
  'source-run',
  /** 本平台不支持自动换包（Linux / Windows：下载完成后打开安装包所在位置手动安装）。 */
  'platform-unsupported',
  /** 壳没告知应用位置（CPM_DESKTOP_APP 未设）。 */
  'app-path-missing',
  /** 应用位置不是 .app 包。 */
  'not-app-bundle',
  /** 正从安装盘（/Volumes/）运行。 */
  'on-install-volume',
  /** macOS App Translocation 隔离运行。 */
  'translocated',
  /** 应用包不存在。 */
  'bundle-missing',
  /** 应用目录或其父目录没有写权限。 */
  'not-writable',
] as const;
export type AutoInstallBlockedCode = (typeof AUTO_INSTALL_BLOCKED_CODES)[number];

/**
 * POST /app/update/install 在 open 模式下实际做了什么：
 * - open-installer：用系统默认程序打开了安装包（macOS：`open <dmg>`，Finder 挂载安装盘）；
 * - reveal-installer：在文件管理器里显示了安装包（Linux / Windows：没有通用的「打开安装包」，交给用户手动运行）。
 */
export type AppInstallOpenAction = 'open-installer' | 'reveal-installer';
