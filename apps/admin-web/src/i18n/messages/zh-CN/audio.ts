/**
 * 「audio」面文案（zh-CN 基准）：「音频设备」按钮与面板（开始页麦克风旁 / 对话页语音栏）、开始页的外放回声提示、
 * 会话中换麦克风 / 设备拔掉时的提示。带参数的写函数。
 * 「打开声音设置」按系统措辞（键 = SoundSettingsOs：mac / windows；Linux 没有统一入口，不出按钮，只留 browserHint 那句文字）。
 */
import type { SoundSettingsOs } from '../../../desktop/platform';

export const audio = {
  button: '音频设备',
  title: '音频设备',
  input: {
    label: '输入（麦克风）',
    followSystem: '跟随系统默认',
    /** 下拉里「跟随系统默认」后面带上系统此刻的默认设备名。 */
    followSystemWith: (name: string): string => `跟随系统默认（${name}）`,
    /** 还没授权、拿不到设备名时的兜底名：`麦克风 2`。 */
    deviceN: (n: number): string => `麦克风 ${n}`,
    levelHint: '对着麦克风说句话，电平条应该跟着动',
    levelMuted: '已静音：电平不显示，仍在发送静音帧',
    levelUnavailable: '会话里暂时没有麦克风输入，正在发送静音帧',
    /** 电平表（components/VuMeter）的无障碍名与静音说明。 */
    meterLabel: '麦克风输入电平',
    meterMuted: '静音中——仍在按秒发送静音帧，时钟不停',
    probeFailed: (reason: string): string => `打不开麦克风：${reason}`,
    missing: (name: string): string => `所选麦克风「${name}」未连接，正在用系统默认`,
  },
  output: {
    label: '输出（扬声器 / 耳机）',
    followSystem: '跟随系统默认',
    followSystemWith: (name: string): string => `跟随系统默认（${name}）`,
    deviceN: (n: number): string => `扬声器 ${n}`,
    /** 浏览器不能指定输出设备（桌面客户端 / Safari）：只能跟随系统。 */
    unsupported: '输出跟随系统',
    unsupportedWith: (name: string): string => `输出跟随系统：${name}`,
    /** 桌面客户端「打开声音设置」按钮（macOS 系统设置 › 声音 / Windows 设置 › 系统 › 声音）。 */
    openSoundSettings: {
      mac: '打开「系统设置 › 声音」',
      windows: '打开「声音设置」',
    } satisfies Record<SoundSettingsOs, string>,
    /** 浏览器里 / Linux 桌面客户端（不能一键打开声音设置）只给这句文字。 */
    browserHint: '要换输出设备，请到系统的声音设置里切换',
    openFailed: (reason: string): string => `没能打开声音设置：${reason}`,
    missing: (name: string): string => `所选输出设备「${name}」未连接，正在用系统默认`,
  },
  current: {
    input: '当前输入',
    output: '当前输出',
    unknown: '未知',
    /** `MacBook Pro麦克风（内置）`。 */
    withTransport: (name: string, transport: string): string => `${name}（${transport}）`,
    /** 下拉里选中了但没连上的设备：`AirPods（未连接）`。 */
    notConnected: (name: string): string => `${name}（未连接）`,
  },
  /** 连接方式（键 = 服务端 SystemAudioTransport）。 */
  transport: {
    builtin: '内置',
    bluetooth: '蓝牙',
    usb: 'USB',
    hdmi: 'HDMI',
    displayport: 'DisplayPort',
    airplay: 'AirPlay',
    thunderbolt: '雷雳',
    pci: 'PCI',
    firewire: '火线',
    virtual: '虚拟',
    aggregate: '聚合',
    other: '其他',
  },
  echo: {
    title: '可能产生回声',
    body: '外放 + 笔记本麦克风容易产生回声，会让语音模型不回复；建议戴耳机，并在这里选耳机的麦克风',
    /** 按钮角标的悬停提示（语音栏地方小）。 */
    badge: '外放 + 笔记本麦克风容易回声，建议戴耳机',
    choose: '选择设备',
    /** 开始页 / 音频面板的「公放回声消除」控件标签。 */
    cancelLabel: '公放回声消除',
    cancelHint: '检测到外放时，用软件消除麦克风听到的 AI 回声，同时保留随时打断；耳机场景无影响',
    cancelAuto: '自动',
    cancelOn: '始终开',
    cancelOff: '关闭',
    /** 外放 + 已开启软件 AEC 时的状态提示（替代戴耳机告警）。 */
    cancelActive: '软件回声消除已开启，公放也能随时打断',
  },
  toast: {
    chosenMissing: (name: string): string => `所选麦克风「${name}」未连接，已改用系统默认`,
    lostFallback: (lost: string, now: string): string =>
      now !== '' ? `麦克风「${lost}」已断开，已切回系统默认（${now}），会话继续` : `麦克风「${lost}」已断开，已切回系统默认，会话继续`,
    restored: (name: string): string => `已切回麦克风「${name}」`,
    switched: (name: string): string => `麦克风已切换到「${name}」`,
    switchFailed: (name: string, reason: string): string => `切换到「${name}」失败：${reason}；仍在用原来的麦克风`,
    noMicrophone: '没有可用的麦克风：正在发送静音帧保持会话，接上麦克风后自动恢复',
    speakerFailed: '所选输出设备不可用，已改用系统默认输出',
  },
};
