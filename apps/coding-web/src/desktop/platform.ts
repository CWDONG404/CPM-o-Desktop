/** 能一键打开系统设置面板的系统（admin-server POST /app/open-system-settings：Linux 没有统一入口，回 409 app.platform_unsupported）。 */
export type SystemSettingsOs = Exclude<HostOs, 'linux'>;
/** 这个系统上给不给「打开系统设置」按钮（null = 不给，只留文字提示）。面板白名单见 admin-server routes-app.SYSTEM_SETTINGS_PANES。 */
export function systemSettingsOsOf(os: HostOs): SystemSettingsOs | null {
/** 「打开声音设置」按钮（音频设备面板）。 */
export type SoundSettingsOs = SystemSettingsOs;
export const soundSettingsOsOf = systemSettingsOsOf;

/** 「打开摄像头权限设置」按钮（摄像头打不开的指路；macOS 隐私与安全性 › 摄像头 / Windows 隐私和安全性 › 相机）。 */
export type CameraSettingsOs = SystemSettingsOs;
export const cameraSettingsOsOf = systemSettingsOsOf;

/** 「打开麦克风权限设置」按钮（麦克风打不开的指路；macOS 隐私与安全性 › 麦克风 / Windows 隐私和安全性 › 麦克风）。 */
export type MicrophoneSettingsOs = SystemSettingsOs;
export const microphoneSettingsOsOf = systemSettingsOsOf;

