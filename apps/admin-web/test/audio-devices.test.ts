/**
 * 音频设备选择的纯逻辑（store/audioDevices.ts）与回声风险判定（store/audioEcho.ts）：
 * - 设备列表：去掉 Chrome 伪设备 / 空 id / 重复 / 别的种类；
 * - 选择持久化：往返、脏值回落跟随系统、两边都跟随系统时删键；
 * - 设备消失回退：按 id → 按名字认回 → 认不到算没连；没授权（无名字）时不判；
 * - 设备变化时会话里怎么换（planMicDeviceChange）、打开失败该不该退回系统默认；
 * - 当前输入 / 输出：harness 指定了设备以它为准，否则系统默认；
 * - 外放回声（10-04 拍板）：当前输入是内置麦克风，且输出不是耳机类——内置扬声器 / HDMI / DisplayPort / AirPlay 提示；
 *   有线耳机 / AirPods 不提示；蓝牙 / USB 认不出是耳机还是音箱不提示，名字明显是音箱才提示。
 * 系统设备样例照本机实采（中文系统：MacBook Pro麦克风 / MacBook Pro扬声器 / HDMI 显示器 Acer PE320QK）。
 */
import { describe, expect, it } from 'vitest';
import type { SystemAudioDevice, SystemAudioDevicesResult } from '@cpmo/protocol';
import {
  AUDIO_DEVICE_PREFS_KEY,
  cleanDeviceLabel,
  listAudioDevices,
  loadAudioDevicePrefs,
  planMicDeviceChange,
  resolvePreferredDevice,
  saveAudioDevicePrefs,
  shouldFallBackToDefault,
} from '../src/store/audioDevices';
import {
  currentInputDevice,
  hasEchoRisk,
  isLoudspeakerOutput,
  matchSystemDevice,
  resolveEchoCancelActive,
  summarizeAudioDevices,
  systemDevicesApplyTo,
  type AudioDeviceSelection,
  type CurrentAudioDevice,
} from '../src/store/audioEcho';

const info = (kind: MediaDeviceKind, deviceId: string, label: string): MediaDeviceInfo => ({ kind, deviceId, label, groupId: 'g', toJSON: () => ({}) }) as MediaDeviceInfo;

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const device = (partial: Partial<SystemAudioDevice> & { name: string }): SystemAudioDevice => ({
  transport: 'builtin',
  inputChannels: 0,
  outputChannels: 0,
  defaultInput: false,
  defaultOutput: false,
  headphones: false,
  speaker: false,
  ...partial,
});

/** 本机实采样例：默认输入 = 内置麦克风，默认输出 = 内置扬声器。 */
const MAC_BUILTIN: SystemAudioDevicesResult = {
  supported: true,
  platform: 'darwin',
  fetchedAt: 1,
  defaultInput: device({ name: 'MacBook Pro麦克风', inputChannels: 1, defaultInput: true }),
  defaultOutput: device({ name: 'MacBook Pro扬声器', outputChannels: 2, defaultOutput: true, speaker: true }),
  devices: [
    device({ name: 'Acer PE320QK', transport: 'hdmi', outputChannels: 2 }),
    device({ name: 'MacBook Pro麦克风', inputChannels: 1, defaultInput: true }),
    device({ name: 'MacBook Pro扬声器', outputChannels: 2, defaultOutput: true, speaker: true }),
    device({ name: 'AirPods Pro', transport: 'bluetooth', inputChannels: 1, outputChannels: 2, headphones: true }),
    device({ name: '外置耳机', outputChannels: 2, headphones: true }),
  ],
};

/** 同一台机器，系统默认输出换成某台设备（默认输入仍是内置麦克风）。 */
function withDefaultOutput(output: SystemAudioDevice): SystemAudioDevicesResult {
  if (!MAC_BUILTIN.supported) throw new Error('fixture');
  const flagged = { ...output, defaultOutput: true };
  return {
    ...MAC_BUILTIN,
    defaultOutput: flagged,
    devices: [...MAC_BUILTIN.devices.filter((item) => item.name !== output.name).map((item) => ({ ...item, defaultOutput: false })), flagged],
  };
}

describe('设备列表与选择持久化', () => {
  it('只留真实设备：去掉 default / communications 伪设备、空 id、重复 id 与别的种类，顺序不变', () => {
    const all = [
      info('audioinput', 'default', 'Default - MacBook Pro Microphone (Built-in)'),
      info('audioinput', 'communications', 'Communications - X'),
      info('audioinput', 'mic-1', 'MacBook Pro Microphone (Built-in)'),
      info('audioinput', 'mic-2', 'AirPods Pro (Bluetooth)'),
      info('audioinput', 'mic-2', 'AirPods Pro (Bluetooth)'),
      info('audioinput', '', ''),
      info('videoinput', 'cam-1', 'FaceTime HD Camera'),
      info('audiooutput', 'spk-1', 'MacBook Pro Speakers (Built-in)'),
    ];
    expect(listAudioDevices(all, 'audioinput')).toEqual([
      { deviceId: 'mic-1', label: 'MacBook Pro Microphone (Built-in)' },
      { deviceId: 'mic-2', label: 'AirPods Pro (Bluetooth)' },
    ]);
    expect(listAudioDevices(all, 'audiooutput')).toEqual([{ deviceId: 'spk-1', label: 'MacBook Pro Speakers (Built-in)' }]);
  });

  it('持久化往返（键 cpm-admin.audio-devices，v1）；脏值 / 版本不符 / 伪设备 id 都回落跟随系统；两边都跟随时删键', () => {
    const storage = memoryStorage();
    saveAudioDevicePrefs({ input: { deviceId: 'mic-2', label: 'AirPods Pro' }, output: { deviceId: 'spk-1', label: '耳机' } }, storage);
    expect(JSON.parse(storage.map.get(AUDIO_DEVICE_PREFS_KEY) ?? '{}')).toEqual({ v: 1, input: { deviceId: 'mic-2', label: 'AirPods Pro' }, output: { deviceId: 'spk-1', label: '耳机' } });
    expect(loadAudioDevicePrefs(storage)).toEqual({ input: { deviceId: 'mic-2', label: 'AirPods Pro' }, output: { deviceId: 'spk-1', label: '耳机' } });
    for (const raw of ['not json', '{"v":2,"input":{"deviceId":"x","label":"y"}}', '{"v":1,"input":{"deviceId":"default"}}', '{"v":1,"input":{"deviceId":3}}']) {
      storage.map.set(AUDIO_DEVICE_PREFS_KEY, raw);
      expect(loadAudioDevicePrefs(storage), raw).toEqual({});
    }
    saveAudioDevicePrefs({}, storage);
    expect(storage.map.has(AUDIO_DEVICE_PREFS_KEY)).toBe(false);
    expect(loadAudioDevicePrefs(undefined)).toEqual({});
  });

  it('设备名整理：去掉 Chrome 的「Default - 」前缀与连接方式 / USB id 后缀', () => {
    expect(cleanDeviceLabel('Default - MacBook Pro Microphone (Built-in)')).toBe('MacBook Pro Microphone');
    expect(cleanDeviceLabel('Jabra EVOLVE 20 MS (0b0e:0300)')).toBe('Jabra EVOLVE 20 MS');
    expect(cleanDeviceLabel('AirPods Pro (Bluetooth)')).toBe('AirPods Pro');
    expect(cleanDeviceLabel('Acer PE320QK (HDMI)')).toBe('Acer PE320QK');
    expect(cleanDeviceLabel('LG HDR 4K (DisplayPort)')).toBe('LG HDR 4K');
    expect(cleanDeviceLabel('MacBook Pro麦克风')).toBe('MacBook Pro麦克风');
  });

  it('选择 → 当前设备：先按 id，id 轮换了按名字认回，都不在算没连', () => {
    const list = [
      { deviceId: 'new-id', label: 'AirPods Pro (Bluetooth)' },
      { deviceId: 'mic-1', label: 'MacBook Pro Microphone (Built-in)' },
    ];
    expect(resolvePreferredDevice(list, { deviceId: 'mic-1', label: 'whatever' })).toEqual({ device: list[1], missing: false });
    expect(resolvePreferredDevice(list, { deviceId: 'old-id', label: 'AirPods Pro' })).toEqual({ device: list[0], missing: false });
    expect(resolvePreferredDevice(list, { deviceId: 'usb', label: 'USB Headset' })).toEqual({ missing: true });
    expect(resolvePreferredDevice(list, undefined)).toEqual({ missing: false });
  });
});

describe('设备变化时会话里怎么换（planMicDeviceChange）', () => {
  const builtin = { deviceId: 'mic-1', label: 'MacBook Pro Microphone' };
  const headset = { deviceId: 'mic-2', label: 'AirPods Pro' };
  const chosenHeadset = { deviceId: 'mic-2', label: 'AirPods Pro' };

  it('选中的设备拔掉了（正用着它）→ 回退系统默认', () => {
    expect(planMicDeviceChange({ inputs: [builtin], previousInputs: [builtin, headset], chosen: chosenHeadset, requested: 'mic-2', capturing: true })).toEqual({ kind: 'switch', target: undefined, reason: 'lost' });
  });

  it('选中的设备回来了（正用着系统默认）→ 切回它；已经在用它就不动', () => {
    expect(planMicDeviceChange({ inputs: [builtin, headset], previousInputs: [builtin], chosen: chosenHeadset, requested: undefined, capturing: true })).toEqual({ kind: 'switch', target: 'mic-2', reason: 'restored' });
    expect(planMicDeviceChange({ inputs: [builtin, headset], previousInputs: [builtin], chosen: chosenHeadset, requested: 'mic-2', capturing: true })).toEqual({ kind: 'none' });
  });

  it('跟随系统：输入设备有增减 → 重开系统默认；没变化 / 首次枚举不动', () => {
    expect(planMicDeviceChange({ inputs: [builtin, headset], previousInputs: [builtin], chosen: undefined, requested: undefined, capturing: true })).toEqual({ kind: 'switch', target: undefined, reason: 'follow-system' });
    expect(planMicDeviceChange({ inputs: [builtin], previousInputs: [builtin], chosen: undefined, requested: undefined, capturing: true })).toEqual({ kind: 'none' });
    expect(planMicDeviceChange({ inputs: [builtin], previousInputs: [], chosen: undefined, requested: undefined, capturing: true })).toEqual({ kind: 'none' });
  });

  it('没有采集在跑（设备丢了）→ 重试：选中的在就用它，否则系统默认', () => {
    expect(planMicDeviceChange({ inputs: [builtin, headset], previousInputs: [], chosen: chosenHeadset, requested: 'mic-2', capturing: false })).toEqual({ kind: 'switch', target: 'mic-2', reason: 'retry' });
    expect(planMicDeviceChange({ inputs: [builtin], previousInputs: [], chosen: chosenHeadset, requested: 'mic-2', capturing: false })).toEqual({ kind: 'switch', target: undefined, reason: 'retry' });
  });

  it('还没授权（设备没名字）时不判「没连」', () => {
    const unlabelled = [{ deviceId: 'x', label: '' }];
    expect(planMicDeviceChange({ inputs: unlabelled, previousInputs: unlabelled, chosen: chosenHeadset, requested: 'mic-2', capturing: true })).toEqual({ kind: 'none' });
  });

  it('打开失败该不该退回系统默认：设备不在 / 被占用退，权限被拒不退', () => {
    for (const name of ['OverconstrainedError', 'NotFoundError', 'NotReadableError', 'AbortError']) expect(shouldFallBackToDefault({ name })).toBe(true);
    for (const name of ['NotAllowedError', 'SecurityError', 'TypeError']) expect(shouldFallBackToDefault(Object.assign(new Error('x'), { name }))).toBe(false);
    expect(shouldFallBackToDefault('boom')).toBe(false);
  });
});

describe('当前设备与回声风险', () => {
  it('浏览器设备名认回系统设备：全名相等或前缀（Chrome 的后缀），只在同方向里找', () => {
    expect(matchSystemDevice('MacBook Pro麦克风 (Built-in)', MAC_BUILTIN.devices, 'input')?.name).toBe('MacBook Pro麦克风');
    expect(matchSystemDevice('AirPods Pro', MAC_BUILTIN.devices, 'input')?.transport).toBe('bluetooth');
    expect(matchSystemDevice('MacBook Pro扬声器', MAC_BUILTIN.devices, 'input')).toBeUndefined();
    expect(matchSystemDevice('', MAC_BUILTIN.devices, 'output')).toBeUndefined();
  });

  it('跟随系统：内置麦克风 + 内置扬声器 → 有回声风险（就是 10-04 用户那台机器的样子）', () => {
    const summary = summarizeAudioDevices(selection(), MAC_BUILTIN);
    expect(summary.input).toMatchObject({ name: 'MacBook Pro麦克风', transport: 'builtin', from: 'system' });
    expect(summary.output).toMatchObject({ name: 'MacBook Pro扬声器', transport: 'builtin', from: 'system' });
    expect(summary.echoRisk).toBe(true);
  });

  it('harness 指定了输入设备以它为准：会话中选了 AirPods 麦克风 → 不报风险；没会话时看选中的设备', () => {
    const live = summarizeAudioDevices(selection({ micDeviceId: 'mic-2', micDeviceLabel: 'AirPods Pro', micActive: { label: 'AirPods Pro', deviceId: 'mic-2', chosen: true } }), MAC_BUILTIN);
    expect(live.input).toMatchObject({ name: 'AirPods Pro', transport: 'bluetooth', from: 'harness' });
    expect(live.echoRisk).toBe(false);
    const idle = summarizeAudioDevices(selection({ micDeviceId: 'mic-2', micDeviceLabel: 'AirPods Pro' }), MAC_BUILTIN);
    expect(idle.input?.name).toBe('AirPods Pro');
    expect(idle.echoRisk).toBe(false);
    // 会话中跟随系统：以系统默认为准（采集轨道的名字只在拿不到系统信息时兜底）
    const following = currentInputDevice({ activeLabel: 'Default - X', activeIsChosen: false, system: MAC_BUILTIN });
    expect(following?.name).toBe('MacBook Pro麦克风');
    expect(currentInputDevice({ activeLabel: 'Default - X', activeIsChosen: false })?.name).toBe('X');
  });

  it('输出是耳机孔 / 蓝牙、或认不出连接方式 → 不报（不误报）', () => {
    const builtinMic = { name: 'm', transport: 'builtin', from: 'system' } as const;
    expect(hasEchoRisk(builtinMic, { name: '外置耳机', transport: 'builtin', headphones: true, from: 'system' })).toBe(false);
    expect(hasEchoRisk(builtinMic, { name: 'AirPods', transport: 'bluetooth', from: 'system' })).toBe(false);
    expect(hasEchoRisk(builtinMic, { name: '?', from: 'harness' })).toBe(false);
    expect(hasEchoRisk(undefined, { name: 's', transport: 'builtin', from: 'system' })).toBe(false);
    // 拿不到系统信息（非 macOS / 远程页面）：什么都不判
    expect(summarizeAudioDevices(selection(), undefined).echoRisk).toBe(false);
    expect(summarizeAudioDevices(selection(), { supported: false, platform: 'linux', reason: 'unsupported-platform', fetchedAt: 1 }).echoRisk).toBe(false);
  });

  it('浏览器能指定输出且选了内置扬声器以外的设备 → 以它为准；选中的没连 → 给出未连接提示', () => {
    const headphones = summarizeAudioDevices(selection({ sinkSupported: true, speakerDevices: [{ deviceId: 'spk-hp', label: '外置耳机' }], speakerDeviceId: 'spk-hp', speakerDeviceLabel: '外置耳机' }), MAC_BUILTIN);
    expect(headphones.output).toMatchObject({ name: '外置耳机', headphones: true });
    expect(headphones.echoRisk).toBe(false);
    const missing = summarizeAudioDevices(selection({ micDevices: [{ deviceId: 'mic-1', label: 'MacBook Pro麦克风' }], micDeviceId: 'usb', micDeviceLabel: 'USB Headset' }), MAC_BUILTIN);
    expect(missing.inputMissing).toBe('USB Headset');
    expect(missing.input?.name).toBe('MacBook Pro麦克风');
  });

});

describe('回声规则：内置麦克风 + 非耳机类输出才提示', () => {
  const builtinMic: CurrentAudioDevice = { name: 'MacBook Pro麦克风', transport: 'builtin', headphones: false, speaker: false, from: 'system' };
  const out = (partial: Partial<CurrentAudioDevice> & { name: string }): CurrentAudioDevice => ({ headphones: false, speaker: false, from: 'system', ...partial });

  it('HDMI 外放（用户机器上的 Acer PE320QK）+ 内置麦克风 → 提示；DisplayPort / AirPlay 同样提示', () => {
    const summary = summarizeAudioDevices(selection(), withDefaultOutput(device({ name: 'Acer PE320QK', transport: 'hdmi', outputChannels: 2 })));
    expect(summary.output).toMatchObject({ name: 'Acer PE320QK', transport: 'hdmi' });
    expect(summary.input).toMatchObject({ name: 'MacBook Pro麦克风', transport: 'builtin' });
    expect(summary.echoRisk).toBe(true);
    expect(hasEchoRisk(builtinMic, out({ name: 'LG HDR 4K', transport: 'displayport' }))).toBe(true);
    expect(hasEchoRisk(builtinMic, out({ name: '客厅', transport: 'airplay' }))).toBe(true);
    expect(hasEchoRisk(builtinMic, out({ name: 'MacBook Pro扬声器', transport: 'builtin', speaker: true }))).toBe(true);
  });

  it('有线耳机 → 不提示（Apple 芯片的「外置耳机」、Intel 机型内置输出的数据源是耳机）', () => {
    const summary = summarizeAudioDevices(selection(), withDefaultOutput(device({ name: '外置耳机', outputChannels: 2, headphones: true })));
    expect(summary.output?.name).toBe('外置耳机');
    expect(summary.echoRisk).toBe(false);
    expect(hasEchoRisk(builtinMic, out({ name: 'Built-in Output', transport: 'builtin', headphones: true }))).toBe(false);
  });

  it('AirPods → 不提示（即使输入用的是笔记本麦克风）', () => {
    const summary = summarizeAudioDevices(selection(), withDefaultOutput(device({ name: 'AirPods Pro', transport: 'bluetooth', inputChannels: 1, outputChannels: 2, headphones: true })));
    expect(summary.output).toMatchObject({ name: 'AirPods Pro', transport: 'bluetooth', headphones: true });
    expect(summary.input?.transport).toBe('builtin');
    expect(summary.echoRisk).toBe(false);
  });

  it('认不出是耳机还是音箱的蓝牙 / USB 设备 → 不提示；名字明显是音箱 → 提示', () => {
    const unknownBt = summarizeAudioDevices(selection(), withDefaultOutput(device({ name: 'JBL Flip 6', transport: 'bluetooth', outputChannels: 2 })));
    expect(unknownBt.output).toMatchObject({ name: 'JBL Flip 6', transport: 'bluetooth' });
    expect(unknownBt.echoRisk).toBe(false);
    expect(hasEchoRisk(builtinMic, out({ name: 'USB Audio Device', transport: 'usb' }))).toBe(false);
    expect(hasEchoRisk(builtinMic, out({ name: '小米蓝牙音箱', transport: 'bluetooth', speaker: true }))).toBe(true);
    expect(hasEchoRisk(builtinMic, out({ name: 'Studio Display扬声器', transport: 'usb', speaker: true }))).toBe(true);
    // 名字既像耳机又像音箱：按耳机算（不误报）
    expect(hasEchoRisk(builtinMic, out({ name: 'Headset / Speaker', transport: 'usb', headphones: true, speaker: true }))).toBe(false);
  });

  it('虚拟 / 聚合 / 雷雳等认不出用途的输出不提示；拿不到连接方式不提示', () => {
    for (const transport of ['virtual', 'aggregate', 'thunderbolt', 'pci', 'firewire', 'other'] as const) {
      expect(isLoudspeakerOutput(out({ name: 'X', transport })), transport).toBe(false);
    }
    expect(isLoudspeakerOutput(out({ name: 'Y' }))).toBe(false);
    expect(isLoudspeakerOutput(undefined)).toBe(false);
  });

  it('输入不是内置麦克风（AirPods 麦克风 / 名字像耳麦）→ 不提示，哪怕输出是 HDMI 外放', () => {
    const hdmi = out({ name: 'Acer PE320QK', transport: 'hdmi' });
    expect(hasEchoRisk({ name: 'AirPods Pro', transport: 'bluetooth', headphones: true, from: 'harness' }, hdmi)).toBe(false);
    expect(hasEchoRisk({ name: 'Headset Microphone', transport: 'builtin', headphones: true, from: 'system' }, hdmi)).toBe(false);
    // harness 指定了输入 AirPods 麦克风：以它为准，不报
    const chosen = summarizeAudioDevices(
      selection({ micDeviceId: 'mic-2', micDeviceLabel: 'AirPods Pro', micActive: { label: 'AirPods Pro', deviceId: 'mic-2', chosen: true } }),
      withDefaultOutput(device({ name: 'Acer PE320QK', transport: 'hdmi', outputChannels: 2 })),
    );
    expect(chosen.echoRisk).toBe(false);
  });

  it('浏览器里指定了输出 = HDMI 显示器（setSinkId）：按系统设备认回连接方式，提示', () => {
    const summary = summarizeAudioDevices(
      selection({ sinkSupported: true, speakerDevices: [{ deviceId: 'spk-acer', label: 'Acer PE320QK (HDMI)' }], speakerDeviceId: 'spk-acer', speakerDeviceLabel: 'Acer PE320QK (HDMI)' }),
      MAC_BUILTIN,
    );
    expect(summary.output).toMatchObject({ name: 'Acer PE320QK', transport: 'hdmi', from: 'harness' });
    expect(summary.echoRisk).toBe(true);
  });
});

describe('软件回声消除启用判定（resolveEchoCancelActive）', () => {
  it('off 永不启用；on 始终启用；auto 跟随外放回声风险', () => {
    expect(resolveEchoCancelActive('off', true)).toBe(false);
    expect(resolveEchoCancelActive('off', false)).toBe(false);
    expect(resolveEchoCancelActive('on', false)).toBe(true);
    expect(resolveEchoCancelActive('on', true)).toBe(true);
    expect(resolveEchoCancelActive('auto', true)).toBe(true);
    expect(resolveEchoCancelActive('auto', false)).toBe(false);
  });

  it('auto + 内置麦克风 + 外放（回声风险）→ 启用；戴耳机（无风险）→ 不启用，零影响', () => {
    const risk = summarizeAudioDevices(selection(), MAC_BUILTIN).echoRisk;
    expect(resolveEchoCancelActive('auto', risk)).toBe(true);
    const headphones = summarizeAudioDevices(selection(), withDefaultOutput(device({ name: '外置耳机', outputChannels: 2, headphones: true }))).echoRisk;
    expect(resolveEchoCancelActive('auto', headphones)).toBe(false);
  });
});

describe('系统设备信息的适用范围', () => {
  it('只在页面来自本机时采信', () => {
    expect(systemDevicesApplyTo('127.0.0.1', false)).toBe(true);
    expect(systemDevicesApplyTo('localhost', false)).toBe(true);
    expect(systemDevicesApplyTo('[::1]', false)).toBe(true);
    expect(systemDevicesApplyTo('app.example.com', false)).toBe(false);
    expect(systemDevicesApplyTo('10.0.0.8', true)).toBe(true);
  });
});

function selection(partial: Partial<AudioDeviceSelection> = {}): AudioDeviceSelection {
  return {
    micDevices: [
      { deviceId: 'mic-1', label: 'MacBook Pro麦克风' },
      { deviceId: 'mic-2', label: 'AirPods Pro' },
    ],
    micDeviceId: undefined,
    micDeviceLabel: undefined,
    micActive: null,
    micFallbackLabel: null,
    speakerDevices: [],
    speakerDeviceId: undefined,
    speakerDeviceLabel: undefined,
    sinkSupported: false,
    ...partial,
  };
}
