/**
 * 「音频设备」面板（components/audio/AudioDevicePanel.tsx 的纯视图，静态渲染）：
 * - 下拉选项：跟随系统默认（带系统默认设备名）+ 设备（没名字时「麦克风 N」）+ 选中了但没连上的那个（禁用）；
 * - 浏览器不能指定输出（setSinkId 不支持）：显示「输出跟随系统：xx（内置）」；桌面客户端给「打开声音设置」按钮（按系统措辞：
 *   macOS「系统设置 › 声音」/ Windows「声音设置」），浏览器与 Linux 桌面客户端只给文字；支持时换成输出下拉；
 * - 当前输入 / 输出两行；外放回声提示（文案逐字）与所选设备未连接提示；六种语言的连接方式名都有。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
  };
});

import { AudioDevicePanelView, FOLLOW_SYSTEM, audioDeviceOptions, formatAudioDevice, type AudioDevicePanelViewProps } from '../src/components/audio/AudioDevicePanel';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';

const zh = getMessages('zh-CN').audio;

function render(patch: Partial<AudioDevicePanelViewProps> = {}): string {
  const props: AudioDevicePanelViewProps = {
    words: zh,
    micDevices: [
      { deviceId: 'mic-1', label: 'MacBook Pro麦克风' },
      { deviceId: 'mic-2', label: 'AirPods Pro' },
    ],
    micDeviceId: undefined,
    micDeviceLabel: undefined,
    speakerDevices: [{ deviceId: 'spk-1', label: 'MacBook Pro扬声器' }],
    speakerDeviceId: undefined,
    speakerDeviceLabel: undefined,
    sinkSupported: false,
    soundSettings: 'mac',
    systemDefaultInput: 'MacBook Pro麦克风',
    systemDefaultOutput: 'MacBook Pro扬声器',
    summary: {
      input: { name: 'MacBook Pro麦克风', transport: 'builtin', from: 'system' },
      output: { name: 'MacBook Pro扬声器', transport: 'builtin', from: 'system' },
      echoRisk: true,
    },
    meter: { level: 0.4, muted: false, unavailable: false, error: null },
    echoCancel: 'auto',
    onSelectMic: () => undefined,
    onSelectSpeaker: () => undefined,
    onSelectEchoCancel: () => undefined,
    onOpenSoundSettings: () => undefined,
    ...patch,
  };
  return renderToStaticMarkup(<AudioDevicePanelView {...props} />);
}

describe('audioDeviceOptions', () => {
  it('跟随系统默认（带系统默认设备名）+ 设备 + 没名字的兜底名 + 选中但没连上的（禁用）', () => {
    const options = audioDeviceOptions({
      devices: [
        { deviceId: 'a', label: 'MacBook Pro麦克风' },
        { deviceId: 'b', label: '' },
      ],
      selected: 'usb',
      selectedLabel: 'USB Headset',
      systemDefaultName: 'MacBook Pro麦克风',
      words: zh.input,
      notConnected: zh.current.notConnected,
    });
    expect(options).toEqual([
      { value: FOLLOW_SYSTEM, label: '跟随系统默认（MacBook Pro麦克风）' },
      { value: 'a', label: 'MacBook Pro麦克风' },
      { value: 'b', label: '麦克风 2' },
      { value: 'usb', label: 'USB Headset（未连接）', disabled: true },
    ]);
    expect(audioDeviceOptions({ devices: [], selected: undefined, selectedLabel: undefined, systemDefaultName: undefined, words: zh.output, notConnected: zh.current.notConnected })).toEqual([
      { value: FOLLOW_SYSTEM, label: '跟随系统默认' },
    ]);
  });

  it('设备显示名：名字（连接方式）；六种语言的连接方式名都齐', () => {
    expect(formatAudioDevice({ name: 'MacBook Pro麦克风', transport: 'builtin', from: 'system' }, zh, '-')).toBe('MacBook Pro麦克风（内置）');
    expect(formatAudioDevice({ name: 'X', from: 'harness' }, zh, '-')).toBe('X');
    expect(formatAudioDevice(undefined, zh, '-')).toBe('-');
    for (const locale of LOCALES) {
      const words = getMessages(locale).audio;
      for (const value of Object.values(words.transport)) expect(value.trim(), locale).not.toBe('');
      expect(formatAudioDevice({ name: 'AirPods', transport: 'bluetooth', from: 'system' }, words, '')).toContain('AirPods');
    }
  });
});

describe('AudioDevicePanelView', () => {
  it('浏览器不能指定输出 + 桌面客户端：「输出跟随系统：MacBook Pro扬声器（内置）」+ 打开系统设置声音按钮；没有输出下拉', () => {
    const html = render();
    expect(html).toContain('输出跟随系统：MacBook Pro扬声器（内置）');
    expect(html).toContain('打开「系统设置 › 声音」');
    expect(html).not.toContain(`aria-label="${zh.output.label}"`);
    expect(html).toContain(`aria-label="${zh.input.label}"`);
    // 输入下拉当前是「跟随系统默认（系统默认设备名）」
    expect(html).toContain('跟随系统默认（MacBook Pro麦克风）');
  });

  it('浏览器里不能打开系统设置：只给文字提示，不出按钮', () => {
    const html = render({ soundSettings: null });
    expect(html).toContain(zh.output.browserHint);
    expect(html).not.toContain('打开「系统设置 › 声音」');
  });

  it('Windows 桌面客户端：按钮写「打开「声音设置」」，不出 macOS 的「系统设置 › 声音」；六种语言两档措辞都齐且不同', () => {
    const html = render({ soundSettings: 'windows' });
    expect(html).toContain(zh.output.openSoundSettings.windows);
    expect(html).not.toContain(zh.output.openSoundSettings.mac);
    expect(html).not.toContain(zh.output.browserHint);
    for (const locale of LOCALES) {
      const words = getMessages(locale).audio.output.openSoundSettings;
      expect(words.mac.trim(), locale).not.toBe('');
      expect(words.windows.trim(), locale).not.toBe('');
      expect(words.windows, locale).not.toBe(words.mac);
    }
  });

  it('支持 setSinkId：换成输出下拉，选中的输出设备显示在下拉里', () => {
    const html = render({ sinkSupported: true, speakerDeviceId: 'spk-1', speakerDeviceLabel: 'MacBook Pro扬声器' });
    expect(html).toContain(`aria-label="${zh.output.label}"`);
    expect(html).not.toContain('输出跟随系统');
    expect(html).toContain('MacBook Pro扬声器');
  });

  it('当前输入 / 当前输出两行', () => {
    const html = render();
    expect(html).toContain('当前输入</span><span>MacBook Pro麦克风（内置）</span>');
    expect(html).toContain('当前输出</span><span>MacBook Pro扬声器（内置）</span>');
  });

  it('回声消除开关常驻；外放风险 + 关闭 → 戴耳机告警；auto/on → 已开启软件 AEC 的成功提示', () => {
    // 关闭：下拉显示「关闭」，外放风险出「戴耳机」黄色告警（逐字）。
    // 注：antd Select 静态渲染只输出当前选中项标签，其它选项在未展开的浮层里，故只断言选中值。
    const off = render({ echoCancel: 'off' });
    expect(off).toContain(`aria-label="${zh.echo.cancelLabel}"`);
    expect(off).toContain(zh.echo.cancelOff);
    expect(off).toContain('外放 + 笔记本麦克风容易产生回声，会让语音模型不回复；建议戴耳机，并在这里选耳机的麦克风');
    expect(off).toContain('ant-alert-warning');
    expect(off).not.toContain('ant-alert-success');
    // auto（默认）：下拉显示「自动」，风险在 → AEC 生效 → 成功态提示，不再催戴耳机
    const auto = render();
    expect(auto).toContain(zh.echo.cancelAuto);
    expect(auto).toContain(zh.echo.cancelActive);
    expect(auto).toContain('ant-alert-success');
    expect(auto).not.toContain('ant-alert-warning');
    // on：下拉显示「始终开」，同样生效
    const on = render({ echoCancel: 'on' });
    expect(on).toContain(zh.echo.cancelOn);
    expect(on).toContain('ant-alert-success');
  });

  it('没有风险不出回声提示；所选麦克风没连上给出提示；电平说明随状态换', () => {
    const html = render({
      echoCancel: 'off',
      summary: { input: { name: 'AirPods Pro', transport: 'bluetooth', from: 'harness' }, output: { name: 'AirPods Pro', transport: 'bluetooth', from: 'system' }, echoRisk: false, inputMissing: 'USB Headset' },
      meter: { level: 0, muted: true, unavailable: false, error: null },
    });
    expect(html).not.toContain('ant-alert-warning');
    expect(html).not.toContain('ant-alert-success');
    expect(html).toContain('所选麦克风「USB Headset」未连接，正在用系统默认');
    expect(html).toContain(zh.input.levelMuted);
    expect(render({ meter: { level: 0, muted: false, unavailable: false, error: 'Permission denied' } })).toContain('打不开麦克风：Permission denied');
    expect(render({ summary: { echoRisk: false } })).toContain('当前输入</span><span>跟随系统默认</span>');
  });
});
