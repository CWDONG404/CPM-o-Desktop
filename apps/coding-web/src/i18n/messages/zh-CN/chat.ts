import type { HostOs, SystemSettingsOs } from '../../../desktop/platform';
import type { CameraTroubleKey } from '../../../utils/cameraMedia';
import type { MicTroubleKey } from '../../../utils/micMedia';

  },
  /**
   * 摄像头打不开时的常驻指路（components/camera/CameraTroubleNotice）：store 把 getUserMedia 的失败归类成
   * 机器码（utils/cameraMedia.CameraOpenErrorCode）存进 state，这里按码取文案——
   * title / body / reason 三张表的键 = 机器码去掉 `camera-` 前缀，全覆盖由 satisfies 强制。
   */
  cameraTrouble: {
    /** 通知标题（一句话说清是哪种打不开）。 */
    title: {
      denied: '摄像头权限被拒绝',
      missing: '没找到摄像头',
      busy: '摄像头被别的程序占着',
      constraint: '选中的摄像头不在了',
      failed: '摄像头打不开',
    } satisfies Record<CameraTroubleKey, string>,
    /** 正文：这就是「下一步怎么办」，每种各不相同（别都指向系统设置）。 */
    body: {
      denied: '系统或浏览器没有放行摄像头。拒绝过一次之后系统不会再弹窗，要自己去设置里打开；打开后回来再点一次摄像头按钮。',
      missing: '这台机器上没有可用的摄像头。插一个 USB 摄像头、或把带摄像头的外接显示器接好，再点一次摄像头按钮。',
      busy: '摄像头已被另一个程序独占（会议、相机、直播录屏软件都会）。关掉那个程序后再点一次摄像头按钮。',
      constraint: '之前选的那个摄像头已经断开或被系统收回。在「画面」按钮的下拉里改选一个还在的摄像头。',
      failed: '系统没能启动摄像头。拔插一次设备、或退出可能占用摄像头的程序后重试；还不行就换一个摄像头。',
    } satisfies Record<CameraTroubleKey, string>,
    /** 权限被拒时「去哪儿开」：桌面客户端按它所在系统，浏览器里是页面权限。 */
    where: {
      mac: '系统设置 › 隐私与安全性 › 摄像头 → 允许本应用',
      windows: '设置 › 隐私和安全性 › 相机 → 允许应用访问你的相机',
      linux: '到系统的隐私 / 权限设置里允许本应用使用摄像头（各桌面环境位置不同）',
      browser: '点地址栏右侧的权限图标 → 摄像头 → 允许，然后刷新页面',
    } satisfies Record<HostOs | 'browser', string>,
    /** 「打开设置」按钮（只有能一键打开的系统才出；按系统各自的叫法）。 */
    openSettings: {
      mac: '打开摄像头权限设置',
      windows: '打开相机权限设置',
    } satisfies Record<SystemSettingsOs, string>,
    /** 上面那个按钮没打开成（机器码经 desktopActionReason 翻成一句原因）。 */
    openFailed: (reason: string): string => `没能打开摄像头权限设置：${reason}`,
    /** 嵌进别的句子里的短原因（屏幕+摄像头退化提示 videoToast.cameraFailedScreenOnly 的参数）。 */
    reason: {
      denied: '没有摄像头权限',
      missing: '没找到摄像头',
      busy: '被别的程序占着',
      constraint: '选中的设备不在了',
      failed: '系统没能启动它',
    } satisfies Record<CameraTroubleKey, string>,
  /**
   * 麦克风打不开时的常驻指路（components/microphone/MicTroubleNotice）：store 把 getUserMedia 的失败归类成
   * 机器码（utils/micMedia.MicOpenErrorCode）存进 state，这里按码取文案——
   * title / body / reason 三张表的键 = 机器码去掉 `mic-` 前缀，全覆盖由 satisfies 强制。
   */
  micTrouble: {
    /** 通知标题（一句话说清是哪种打不开）。 */
    title: {
      denied: '麦克风权限被拒绝',
      missing: '没找到麦克风',
      busy: '麦克风被别的程序占着',
      failed: '麦克风打不开',
    } satisfies Record<MicTroubleKey, string>,
    /** 正文：这就是「下一步怎么办」，每种各不相同（别都指向系统设置）。 */
    body: {
      denied: '系统或浏览器没有放行麦克风。拒绝过一次之后系统不会再弹窗，要自己去设置里打开；打开后回来重新开始会话。',
      missing: '这台机器上没有可用的麦克风。接一个麦克风或带麦克风的耳机，再重新开始会话。',
      busy: '麦克风已被另一个程序独占（会议、录音、直播软件都会）。关掉那个程序后再重新开始会话。',
      failed: '系统没能启动麦克风。拔插一次设备、或退出可能占用麦克风的程序后重试；还不行就换一个麦克风。',
    } satisfies Record<MicTroubleKey, string>,
    /** 权限被拒时「去哪儿开」：桌面客户端按它所在系统，浏览器里是页面权限。 */
    where: {
      mac: '系统设置 › 隐私与安全性 › 麦克风 → 允许本应用',
      windows: '设置 › 隐私和安全性 › 麦克风 → 允许应用访问你的麦克风',
      linux: '到系统的隐私 / 权限设置里允许本应用使用麦克风（各桌面环境位置不同）',
      browser: '点地址栏右侧的权限图标 → 麦克风 → 允许，然后刷新页面',
    } satisfies Record<HostOs | 'browser', string>,
    /** 「打开设置」按钮（只有能一键打开的系统才出；按系统各自的叫法）。 */
    openSettings: {
      mac: '打开麦克风权限设置',
      windows: '打开麦克风权限设置',
    } satisfies Record<SystemSettingsOs, string>,
    /** 上面那个按钮没打开成（机器码经 desktopActionReason 翻成一句原因）。 */
    openFailed: (reason: string): string => `没能打开麦克风权限设置：${reason}`,
    /** 会话启动时打不开麦克风的一行报错（词表里取，不甩英文 DOMException；完整指路在 MicTroubleNotice）。 */
    connectFailed: (reason: string): string => `打不开麦克风：${reason}。到设置里允许后重新开始会话`,
    /** 嵌进别的句子里的短原因。 */
    reason: {
      denied: '没有麦克风权限',
      missing: '没找到麦克风',
      busy: '被别的程序占着',
      failed: '系统没能启动它',
    } satisfies Record<MicTroubleKey, string>,
  },
