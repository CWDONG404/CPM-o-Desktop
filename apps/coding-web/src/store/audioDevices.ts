/**
 * 音频设备选择的纯逻辑（store/interactionSession 的麦克风 / 输出设备动作与「音频设备」面板共用；单测见 test/audio-devices.test.ts）：
 * - 选择持久化：localStorage `cpm-admin.audio-devices`（id + 设备名；id 会变时按名字认回来）；
 * - enumerateDevices 结果整理：去掉 Chrome 的 default / communications 伪设备，按 id 去重；
 * - 设备变化（插拔 / devicechange）时会话里该怎么换：选中的设备没了 → 回退系统默认；回来了 → 切回；跟随系统时设备增减 → 重开默认设备。
 * 回声风险判定在 store/audioEcho.ts。
 */

/** 选择的持久化键（与 cpm-admin.session-prefs 等同一前缀）。 */
export const AUDIO_DEVICE_PREFS_KEY = 'cpm-admin.audio-devices';
/** Chrome 的伪设备（跟随系统默认 / Windows 通信设备）：面板另有「跟随系统」，列表里不重复。 */
const PSEUDO_DEVICE_IDS: readonly string[] = ['default', 'communications'];

export interface AudioDevicePref {
  deviceId: string;
  /** 选的时候的设备名（id 轮换后按名字认回；也用于「设备未连接」提示）。 */
  label: string;
}

export interface AudioDevicePrefs {
  /** 输入（麦克风）；缺省 = 跟随系统默认。 */
  input?: AudioDevicePref;
  /** 输出（扬声器 / 耳机）；缺省 = 跟随系统默认（浏览器不支持指定输出时不生效）。 */
  output?: AudioDevicePref;
}

/** 面板 / store 用的设备条目（MediaDeviceInfo 的子集，便于测试构造）。 */
export interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function parsePref(value: unknown): AudioDevicePref | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { deviceId, label } = value as { deviceId?: unknown; label?: unknown };
  if (typeof deviceId !== 'string' || deviceId === '' || PSEUDO_DEVICE_IDS.includes(deviceId)) return undefined;
  return { deviceId, label: typeof label === 'string' ? label : '' };
}

/** 读选择（脏值 / 版本不符一律当没选：跟随系统默认）。 */
export function loadAudioDevicePrefs(storage: StorageLike | undefined = defaultStorage()): AudioDevicePrefs {
  try {
    const raw = storage?.getItem(AUDIO_DEVICE_PREFS_KEY);
    if (raw === null || raw === undefined) return {};
    const parsed = JSON.parse(raw) as { v?: unknown; input?: unknown; output?: unknown };
    if (parsed.v !== 1) return {};
    const input = parsePref(parsed.input);
    const output = parsePref(parsed.output);
    return { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}) };
  } catch {
    return {};
  }
}

/** 写选择（两边都跟随系统时删键；隐私模式等写不进去只影响记忆）。 */
export function saveAudioDevicePrefs(prefs: AudioDevicePrefs, storage: StorageLike | undefined = defaultStorage()): void {
  try {
    if (prefs.input === undefined && prefs.output === undefined) storage?.removeItem(AUDIO_DEVICE_PREFS_KEY);
    else storage?.setItem(AUDIO_DEVICE_PREFS_KEY, JSON.stringify({ v: 1, ...prefs }));
  } catch {
    // 写不进 localStorage：本次会话照常生效，下次启动回到跟随系统
  }
}

/** enumerateDevices → 某一类真实设备（去掉伪设备、空 id 与重复 id；顺序不变）。 */
export function listAudioDevices(devices: readonly MediaDeviceInfo[], kind: 'audioinput' | 'audiooutput'): AudioDeviceOption[] {
  const seen = new Set<string>();
  const out: AudioDeviceOption[] = [];
  for (const device of devices) {
    if (device.kind !== kind || device.deviceId === '' || PSEUDO_DEVICE_IDS.includes(device.deviceId) || seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    out.push({ deviceId: device.deviceId, label: device.label });
  }
  return out;
}

/** 设备名整理：去掉 Chrome 的「Default - 」前缀与「 (Built-in)」「 (HDMI)」「 (046d:0a44)」这类连接方式 / USB id 后缀。 */
export function cleanDeviceLabel(label: string): string {
  return label
    .replace(/^(default|communications)\s*-\s*/i, '')
    .replace(/\s*\((built-in|bluetooth|virtual|usb|hdmi|displayport|airplay|thunderbolt|aggregate|pci|firewire|[0-9a-f]{4}:[0-9a-f]{4})\)\s*$/i, '')
    .trim();
}

/** 选择 → 当前列表里的设备：先按 id，id 轮换了再按设备名认；都不在 = missing（设备没连）。 */
export function resolvePreferredDevice(list: readonly AudioDeviceOption[], pref: AudioDevicePref | undefined): { device?: AudioDeviceOption; missing: boolean } {
  if (pref === undefined) return { missing: false };
  const byId = list.find((item) => item.deviceId === pref.deviceId);
  if (byId !== undefined) return { device: byId, missing: false };
  const name = cleanDeviceLabel(pref.label);
  const byLabel = name !== '' ? list.find((item) => cleanDeviceLabel(item.label) === name) : undefined;
  return byLabel !== undefined ? { device: byLabel, missing: false } : { missing: true };
}

/**
 * 列表里还没有设备名（还没授权麦克风：浏览器只给空 label，Safari / WKWebView 甚至只给一条空 id）——
 * 这时「选中的设备不在」不可信，不回退也不提示。
 */
export function devicesAreLabelled(list: readonly AudioDeviceOption[]): boolean {
  return list.some((item) => item.label !== '');
}

export type MicDeviceAction =
  | { kind: 'none' }
  /** 换一路采集；target undefined = 系统默认。 */
  | { kind: 'switch'; target: string | undefined; reason: 'lost' | 'restored' | 'follow-system' | 'retry' };

/**
 * 设备列表变了（devicechange）时会话里的麦克风该怎么换：
 * - 没有采集在跑（设备丢了、默认设备也没开起来）→ 重试（选中的在就用它，否则系统默认）；
 * - 选了设备：它没了而正用着它 → 回退系统默认；它回来了而没在用它 → 切回；
 * - 跟随系统：输入设备有增减 → 重开系统默认（macOS 插上耳机会把默认输入换过去，已开的采集不会自己跟）。
 */
export function planMicDeviceChange(input: {
  inputs: readonly AudioDeviceOption[];
  previousInputs: readonly AudioDeviceOption[];
  chosen: AudioDevicePref | undefined;
  /** 当前那一路请求的设备（undefined = 系统默认）；capturing=false 表示没有采集在跑。 */
  requested: string | undefined;
  capturing: boolean;
}): MicDeviceAction {
  const labelled = devicesAreLabelled(input.inputs);
  const resolved = labelled ? resolvePreferredDevice(input.inputs, input.chosen) : { missing: false };
  const chosenTarget = resolved.device?.deviceId;
  if (!input.capturing) return { kind: 'switch', target: chosenTarget, reason: 'retry' };
  if (input.chosen !== undefined) {
    if (chosenTarget !== undefined && input.requested !== chosenTarget) return { kind: 'switch', target: chosenTarget, reason: 'restored' };
    if (resolved.missing && input.requested !== undefined) return { kind: 'switch', target: undefined, reason: 'lost' };
    return { kind: 'none' };
  }
  if (input.requested !== undefined) return { kind: 'switch', target: undefined, reason: 'follow-system' };
  const before = input.previousInputs.map((item) => item.deviceId).sort().join('|');
  const after = input.inputs.map((item) => item.deviceId).sort().join('|');
  return before !== after && input.previousInputs.length > 0 ? { kind: 'switch', target: undefined, reason: 'follow-system' } : { kind: 'none' };
}

/** 打开指定设备失败时是否该退回系统默认（设备不在 / 被占用 / 约束不满足；权限被拒不退，照原样报）。 */
export function shouldFallBackToDefault(error: unknown): boolean {
  const name = error instanceof Error || (typeof error === 'object' && error !== null) ? String((error as { name?: unknown }).name ?? '') : '';
  return name === 'OverconstrainedError' || name === 'NotFoundError' || name === 'NotReadableError' || name === 'AbortError';
}
