/**
 * 「当前输入 / 当前输出」与外放回声风险（「音频设备」面板、开始页提示、语音栏按钮角标共用；单测见 test/audio-devices.test.ts）。
 *
 * 背景（10-04）：模型说话时上行里有约 -65dB 的语音残留（外放回声），新 checkpoint 听到后整场不再回应；
 * 用户以为戴着耳机，实际系统默认输入 / 输出是笔记本自带的麦克风和扬声器。
 *
 * - 当前设备：CPM-o Desktop 用了指定设备时以它为准（会话中 = 采集轨道的实际设备名，没会话 = 选中的设备）；跟随系统时用
 *   GET /system/audio-devices 报的系统默认设备。设备名按系统设备列表认回连接方式（内置 / 蓝牙 / USB …）。
 * - 风险：当前输入是内置麦克风，且当前输出是外放 → 提示戴耳机。外放 = 内置扬声器（不是耳机孔）、外接显示器（HDMI / DisplayPort）、
 *   AirPlay；蓝牙 / USB 等其它连接方式只有名字明显是音箱才算（认不出是耳机还是音箱就不判）；名字像耳机的（AirPods / 耳机 …）一律不算。
 *   拿不到连接方式（非 macOS / 远程页面）也不判——宁可漏报，不误报。
 */
import type { SystemAudioDevice, SystemAudioDevicesResult, SystemAudioTransport } from '@cpmo/protocol';
import { cleanDeviceLabel, devicesAreLabelled, resolvePreferredDevice, type AudioDeviceOption } from './audioDevices';
import type { EchoCancelPref } from './sessionPrefs';

export interface CurrentAudioDevice {
  name: string;
  /** 连接方式（认不出时缺省）。 */
  transport?: SystemAudioTransport;
  /** 像耳机（输出端：内置耳机孔插着耳机、AirPods 等都不算外放）。 */
  headphones?: boolean;
  /** 名字像音箱（蓝牙 / USB 等认不出连接方式算不算外放时靠它）。 */
  speaker?: boolean;
  /** 信息来自哪：harness 指定的设备 / 系统默认设备。 */
  from: 'harness' | 'system';
}

function normalizeName(name: string): string {
  return cleanDeviceLabel(name).toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 浏览器给的设备名 → 系统设备列表里的同一台设备（只在同方向的设备里找）：先全名相等，再前缀（Chrome 会在名字后加后缀），
 * 取最长的那个；找不到回 undefined。
 */
export function matchSystemDevice(label: string, devices: readonly SystemAudioDevice[], direction: 'input' | 'output'): SystemAudioDevice | undefined {
  const target = normalizeName(label);
  if (target === '') return undefined;
  const candidates = devices.filter((device) => (direction === 'input' ? device.inputChannels > 0 || device.defaultInput : device.outputChannels > 0 || device.defaultOutput));
  const exact = candidates.find((device) => normalizeName(device.name) === target);
  if (exact !== undefined) return exact;
  return candidates
    .filter((device) => {
      const name = normalizeName(device.name);
      return name !== '' && (target.startsWith(name) || name.startsWith(target));
    })
    .sort((a, b) => b.name.length - a.name.length)[0];
}

function fromSystem(device: SystemAudioDevice | null | undefined): CurrentAudioDevice | undefined {
  if (device === null || device === undefined) return undefined;
  return { name: device.name, transport: device.transport, headphones: device.headphones, speaker: device.speaker, from: 'system' };
}

function fromHarness(label: string, system: SystemAudioDevicesResult | undefined, direction: 'input' | 'output'): CurrentAudioDevice | undefined {
  const name = cleanDeviceLabel(label);
  if (name === '') return undefined;
  const matched = system?.supported === true ? matchSystemDevice(label, system.devices, direction) : undefined;
  return {
    name: matched?.name ?? name,
    ...(matched !== undefined ? { transport: matched.transport, headphones: matched.headphones, speaker: matched.speaker } : {}),
    from: 'harness',
  };
}

/**
 * 当前输入：会话中用了指定设备 → 采集轨道的实际设备；没会话但选了设备 → 选中的设备；
 * 其余（跟随系统）→ 系统默认输入；系统信息拿不到时退而用采集轨道的设备名（没有连接方式）。
 */
export function currentInputDevice(input: {
  /** 用户选的设备名（没选 = undefined；选了但没连 = undefined）。 */
  chosenLabel?: string;
  /** 会话中实际采集的设备名（没有会话 = undefined）。 */
  activeLabel?: string;
  /** 会话中采集用的是不是指定设备（false = 跟随系统默认）。 */
  activeIsChosen?: boolean;
  system?: SystemAudioDevicesResult;
}): CurrentAudioDevice | undefined {
  const { system } = input;
  if (input.activeLabel !== undefined && input.activeIsChosen === true) return fromHarness(input.activeLabel, system, 'input');
  if (input.activeLabel === undefined && input.chosenLabel !== undefined) return fromHarness(input.chosenLabel, system, 'input');
  const systemDefault = system?.supported === true ? fromSystem(system.defaultInput) : undefined;
  return systemDefault ?? (input.activeLabel !== undefined ? fromHarness(input.activeLabel, system, 'input') : undefined);
}

/** 当前输出：指定了输出设备（浏览器支持 setSinkId 且设备在）→ 它；否则系统默认输出。 */
export function currentOutputDevice(input: { chosenLabel?: string; system?: SystemAudioDevicesResult }): CurrentAudioDevice | undefined {
  if (input.chosenLabel !== undefined) return fromHarness(input.chosenLabel, input.system, 'output');
  return input.system?.supported === true ? fromSystem(input.system.defaultOutput) : undefined;
}

/** 按连接方式就能认定是外放的输出（内置扬声器 / 外接显示器 / AirPlay）；其余连接方式要看名字。 */
const LOUDSPEAKER_TRANSPORTS: readonly SystemAudioTransport[] = ['builtin', 'hdmi', 'displayport', 'airplay'];

/** 输出是不是外放：像耳机的一律不是；内置（非耳机孔）/ HDMI / DisplayPort / AirPlay 是；其余（蓝牙 / USB …）名字像音箱才是。 */
export function isLoudspeakerOutput(output: CurrentAudioDevice | undefined): boolean {
  if (output === undefined || output.transport === undefined || output.headphones === true) return false;
  return LOUDSPEAKER_TRANSPORTS.includes(output.transport) || output.speaker === true;
}

/** 外放回声风险：当前输入是内置麦克风（不是耳麦），且当前输出是外放（isLoudspeakerOutput）。 */
export function hasEchoRisk(input: CurrentAudioDevice | undefined, output: CurrentAudioDevice | undefined): boolean {
  return input?.transport === 'builtin' && input.headphones !== true && isLoudspeakerOutput(output);
}

/**
 * 软件 AEC 此刻是否该启用（纯决策）：off=永不、on=始终、auto=仅检测到外放回声风险时。
 * 耳机用户在 auto 下 echoRisk 恒为 false → 零影响；拿不到系统信息时 echoRisk=false → auto 不启用。
 */
export function resolveEchoCancelActive(pref: EchoCancelPref, echoRisk: boolean): boolean {
  if (pref === 'off') return false;
  if (pref === 'on') return true;
  return echoRisk;
}

/** 系统设备信息是否适用于这个页面：服务端描述的是它自己那台机器，页面来自本机（回环地址 / 桌面客户端）才采信。 */
export function systemDevicesApplyTo(hostname: string, desktop: boolean): boolean {
  if (desktop) return true;
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * 系统设备信息值不值得再取：服务端报「本系统没有这项数据」（unsupported-platform：非 macOS——Linux / Windows 桌面客户端）后
 * 面板开着也不再 10 秒轮询、设备变化也不再重取（系统不会变）；probe-failed（命令偶发失败）照常重取。
 */
export function systemDevicesWorthRefetching(result: SystemAudioDevicesResult | undefined): boolean {
  return !(result?.supported === false && result.reason === 'unsupported-platform');
}

/** 面板 / 按钮角标 / 开始页提示用的设备概况（store 里的选择与会话实况 + 系统设备信息）。 */
export interface AudioDeviceSummary {
  input?: CurrentAudioDevice;
  output?: CurrentAudioDevice;
  echoRisk: boolean;
  /** 选中的麦克风没连上（设备名；会话中已回退系统默认时同样给出）。 */
  inputMissing?: string;
  /** 选中的输出设备没连上（只在浏览器支持指定输出时有意义）。 */
  outputMissing?: string;
}

export interface AudioDeviceSelection {
  micDevices: readonly AudioDeviceOption[];
  micDeviceId: string | undefined;
  micDeviceLabel: string | undefined;
  micActive: { label: string; deviceId: string | undefined; chosen: boolean } | null;
  micFallbackLabel: string | null;
  speakerDevices: readonly AudioDeviceOption[];
  speakerDeviceId: string | undefined;
  speakerDeviceLabel: string | undefined;
  sinkSupported: boolean;
}

/** 选择在当前列表里的设备名（列表还没名字时信选择时记下的名字；没连 = missing）。 */
function chosenOf(list: readonly AudioDeviceOption[], deviceId: string | undefined, label: string | undefined): { label?: string; missing: boolean } {
  if (deviceId === undefined) return { missing: false };
  if (!devicesAreLabelled(list)) return { ...(label !== undefined && label !== '' ? { label } : {}), missing: false };
  const resolved = resolvePreferredDevice(list, { deviceId, label: label ?? '' });
  return resolved.device !== undefined ? { label: resolved.device.label, missing: false } : { missing: true };
}

export function summarizeAudioDevices(selection: AudioDeviceSelection, system?: SystemAudioDevicesResult): AudioDeviceSummary {
  const mic = chosenOf(selection.micDevices, selection.micDeviceId, selection.micDeviceLabel);
  const speaker = selection.sinkSupported ? chosenOf(selection.speakerDevices, selection.speakerDeviceId, selection.speakerDeviceLabel) : { missing: false };
  const input = currentInputDevice({
    ...(mic.label !== undefined ? { chosenLabel: mic.label } : {}),
    ...(selection.micActive !== null ? { activeLabel: selection.micActive.label, activeIsChosen: selection.micActive.chosen } : {}),
    ...(system !== undefined ? { system } : {}),
  });
  const output = currentOutputDevice({ ...(speaker.label !== undefined ? { chosenLabel: speaker.label } : {}), ...(system !== undefined ? { system } : {}) });
  const inputMissing = selection.micFallbackLabel ?? (mic.missing ? (selection.micDeviceLabel ?? '') : undefined);
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    echoRisk: hasEchoRisk(input, output),
    ...(inputMissing !== undefined ? { inputMissing } : {}),
    ...(speaker.missing ? { outputMissing: selection.speakerDeviceLabel ?? '' } : {}),
  };
}
