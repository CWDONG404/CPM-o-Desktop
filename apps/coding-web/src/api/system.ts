 * 与「打开系统设置的某个面板」（POST /app/open-system-settings，仅桌面客户端；面板名是服务端白名单里的固定项）：
 * 声音（macOS 系统设置 › 声音、Windows ms-settings:sound）、摄像头权限（macOS 隐私与安全性 › 摄像头、
 * Windows ms-settings:privacy-webcam）、麦克风权限（macOS 隐私与安全性 › 麦克风、Windows ms-settings:privacy-microphone）；Linux 回 409 app.platform_unsupported——界面在 Linux 上不出这些按钮，
 * 见 desktop/platform.systemSettingsOsOf。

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
