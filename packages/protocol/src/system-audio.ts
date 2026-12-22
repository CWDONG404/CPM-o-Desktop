/**
 * 系统音频设备（GET /api/v1/system/audio-devices，只读）：admin-server 所在机器此刻的默认输入 / 输出设备与连接方式。
 * 只在 macOS 上有数据（`system_profiler SPAudioDataType -json`）；其它平台 supported=false。
 * 前端「音频设备」面板据此显示「当前输入 / 当前输出」，并判定外放回声风险（内置麦克风 + 内置扬声器）。
 * 描述的是**服务端那台机器**：前端只在页面来自本机（回环地址 / 桌面客户端）时采信。
 */

/** 连接方式（coreaudio_device_transport 归一；认不出的记 other，transportRaw 保留原值）。 */
export type SystemAudioTransport =
  | 'builtin'
  | 'bluetooth'
  | 'usb'
  | 'hdmi'
  | 'displayport'
  | 'airplay'
  | 'thunderbolt'
  | 'pci'
  | 'firewire'
  | 'virtual'
  | 'aggregate'
  | 'other';

export interface SystemAudioDevice {
  /** 设备名（随系统语言本地化，如「MacBook Pro麦克风」）。 */
  name: string;
  transport: SystemAudioTransport;
  /** 原始连接方式串（coreaudio_device_type_*；排障用）。 */
  transportRaw?: string;
  manufacturer?: string;
  /** 输入 / 输出通道数（0 = 不是这个方向的设备）。 */
  inputChannels: number;
  outputChannels: number;
  /** 当前数据源（coreaudio_input_source / coreaudio_output_source；spaudio_default 记为缺省），如 Intel Mac 的「内置扬声器 / 耳机」。 */
  source?: string;
  defaultInput: boolean;
  defaultOutput: boolean;
  /** 名字或数据源像耳机（AirPods / Headphones / 耳机 …）：内置耳机孔插着耳机、蓝牙耳机都不算外放。 */
  headphones: boolean;
  /**
   * 名字或数据源像音箱（Speakers / 扬声器 / 音箱 / Soundbar / HomePod …）。蓝牙 / USB 等认不出是耳机还是音箱的设备靠它判外放：
   * 两个都不像 = 认不出，不判回声风险（宁可漏报，不误报）；两个都像按耳机算。
   */
  speaker: boolean;
}

export type SystemAudioDevicesResult =
  | {
      supported: true;
      platform: string;
      defaultInput: SystemAudioDevice | null;
      defaultOutput: SystemAudioDevice | null;
      devices: SystemAudioDevice[];
      /** 采样时刻（ms）。 */
      fetchedAt: number;
    }
  | {
      supported: false;
      platform: string;
      /** unsupported-platform：不是 macOS；probe-failed：命令失败或输出解析不了（error 给摘要）。 */
      reason: 'unsupported-platform' | 'probe-failed';
      error?: string;
      fetchedAt: number;
    };
