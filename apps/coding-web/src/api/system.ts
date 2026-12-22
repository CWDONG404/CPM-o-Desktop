/**
 * 系统音频设备（GET /system/audio-devices，admin-server 现跑 system_profiler；只在 macOS 上有数据，其它系统一直回
 * supported:false / reason:'unsupported-platform'，界面照常只用浏览器枚举到的设备）
 * 与「打开系统设置的某个面板」（POST /app/open-system-settings，仅桌面客户端；面板名是服务端白名单里的固定项）：
 * 声音（macOS 系统设置 › 声音、Windows ms-settings:sound）、摄像头权限（macOS 隐私与安全性 › 摄像头、
 * Windows ms-settings:privacy-webcam）、麦克风权限（macOS 隐私与安全性 › 麦克风、Windows ms-settings:privacy-microphone）；Linux 回 409 app.platform_unsupported——界面在 Linux 上不出这些按钮，
 * 见 desktop/platform.systemSettingsOsOf。
 * devicechange 之后的第一次读带 refresh=1 跳过服务端 5 秒缓存（插拔耳机后立刻看到新的默认设备）。
 */
import type { SystemAudioDevicesResult } from '@cpmo/protocol';
import { apiGet, apiPost } from './http';

export const SYSTEM_AUDIO_DEVICES_QUERY_KEY = ['system', 'audio-devices'] as const;

let lastDeviceChangeAt = 0;
let lastFetchAt = 0;

/** 设备变了（store 的 devicechange 监听调用）：下一次读跳过服务端缓存。 */
export function noteAudioDeviceChange(at: number = Date.now()): void {
  lastDeviceChangeAt = at;
}

export function fetchSystemAudioDevices(): Promise<SystemAudioDevicesResult> {
  const refresh = lastDeviceChangeAt >= lastFetchAt && lastDeviceChangeAt > 0;
  lastFetchAt = Date.now();
  return apiGet<SystemAudioDevicesResult>(`/system/audio-devices${refresh ? '?refresh=1' : ''}`);
}

/** 打开系统的声音设置（桌面客户端；浏览器里 / Linux 服务端回 409，失败 msg 是 AppDesktopErrorCode 机器码）。 */
export const openSoundSettings = (): Promise<{ opened: boolean; pane: string }> => apiPost('/app/open-system-settings', { pane: 'sound' });

/**
 * 打开系统的摄像头权限设置（macOS「隐私与安全性 › 摄像头」/ Windows「隐私和安全性 › 相机」）：
 * 摄像头权限被系统拒过一次后不会再弹授权窗，只能到这里打开（desktop/platform.cameraSettingsOsOf 决定给不给按钮）。
 */
export const openCameraSettings = (): Promise<{ opened: boolean; pane: string }> => apiPost('/app/open-system-settings', { pane: 'camera' });

/**
 * 打开系统的麦克风权限设置（macOS「隐私与安全性 › 麦克风」/ Windows「隐私和安全性 › 麦克风」）：
 * 麦克风权限被系统拒过一次后不会再弹授权窗，只能到这里打开（desktop/platform.microphoneSettingsOsOf 决定给不给按钮）。
 */
export const openMicrophoneSettings = (): Promise<{ opened: boolean; pane: string }> => apiPost('/app/open-system-settings', { pane: 'microphone' });
