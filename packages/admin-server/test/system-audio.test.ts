/**
 * 系统音频设备（system-audio.ts + GET /system/audio-devices）：
 * - 解析 system_profiler SPAudioDataType -json（样例 fixture：本机实采的中文内置麦克风 + 内置扬声器 + HDMI 显示器、
 *   同一台机器默认输出换成 HDMI 显示器 + 蓝牙耳机 / 音箱 / 认不出的蓝牙设备 + AirPlay、
 *   英文 AirPods 默认、Intel 机型耳机数据源 + USB 耳麦 + 虚拟 / 未知连接方式）；
 * - 名字特征：像耳机（headphones，含 AirPods 等不带「耳机」字样的）/ 像音箱（speaker），认不出时两个都是 false；
 * - 非 macOS → supported=false（unsupported-platform），不跑命令；命令失败 / 输出坏 → probe-failed，不回 500；
 * - 缓存 / 并发合并 / refresh=1 的最小间隔；路由形状。
 * 全程假探测，不真跑 system_profiler。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemAudioDevicesResult } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import {
  AUDIO_DEVICES_CACHE_MS,
  AUDIO_DEVICES_MIN_REFRESH_MS,
  SystemAudioDevicesService,
  looksLikeHeadphones,
  looksLikeSpeaker,
  normalizeTransport,
  parseSystemProfilerAudio,
} from '../src/system-audio';

const FIXTURES = path.join(__dirname, 'fixtures', 'system-profiler');
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

describe('parseSystemProfilerAudio', () => {
  it('本机实采（中文）：默认输入 = 内置麦克风，默认输出 = 内置扬声器；HDMI 显示器只是列表里的一项', () => {
    const parsed = parseSystemProfilerAudio(JSON.parse(fixture('audio-builtin-zh.json')));
    expect(parsed.defaultInput).toMatchObject({ name: 'MacBook Pro麦克风', transport: 'builtin', inputChannels: 1, outputChannels: 0, defaultInput: true, headphones: false });
    expect(parsed.defaultOutput).toMatchObject({ name: 'MacBook Pro扬声器', transport: 'builtin', outputChannels: 2, defaultOutput: true, headphones: false, source: 'MacBook Pro扬声器' });
    expect(parsed.devices.map((device) => [device.name, device.transport])).toEqual([
      ['Acer PE320QK', 'hdmi'],
      ['MacBook Pro麦克风', 'builtin'],
      ['MacBook Pro扬声器', 'builtin'],
    ]);
    // spaudio_default 不是数据源名字
    expect(parsed.devices[0]?.source).toBeUndefined();
    expect(parsed.devices[0]?.transportRaw).toBe('coreaudio_device_type_hdmi');
  });

  it('AirPods 同时是默认输入和输出（蓝牙）；内置耳机孔的「External Headphones」认成耳机', () => {
    const parsed = parseSystemProfilerAudio(JSON.parse(fixture('audio-airpods-en.json')));
    expect(parsed.defaultInput?.name).toBe("Shui's AirPods Pro");
    expect(parsed.defaultOutput?.name).toBe("Shui's AirPods Pro");
    expect(parsed.defaultInput?.transport).toBe('bluetooth');
    expect(parsed.defaultOutput).toMatchObject({ headphones: true, speaker: false });
    const jack = parsed.devices.find((device) => device.name === 'External Headphones');
    expect(jack).toMatchObject({ transport: 'builtin', headphones: true, defaultOutput: false });
    expect(parsed.devices.find((device) => device.name === 'MacBook Pro Speakers')?.headphones).toBe(false);
  });

  it('Intel 机型：内置输出的数据源是「Headphones」→ 像耳机；USB / 虚拟 / 认不出的连接方式；没名字的条目跳过', () => {
    const parsed = parseSystemProfilerAudio(JSON.parse(fixture('audio-intel-mixed.json')));
    expect(parsed.defaultOutput).toMatchObject({ name: 'Built-in Output', transport: 'builtin', source: 'Headphones', headphones: true });
    expect(parsed.defaultInput).toMatchObject({ name: 'Built-in Microphone', source: 'Internal Microphone', inputChannels: 2 });
    expect(parsed.devices.map((device) => device.transport)).toEqual(['builtin', 'builtin', 'usb', 'virtual', 'other']);
    expect(parsed.devices.find((device) => device.transport === 'other')?.transportRaw).toBe('coreaudio_device_type_continuity_capture');
  });

  it('默认输出换成 HDMI 显示器（用户机器上那台 Acer）：HDMI 两个名字特征都不像；蓝牙耳机 / 音箱 / 认不出的各自标对', () => {
    const parsed = parseSystemProfilerAudio(JSON.parse(fixture('audio-hdmi-default-zh.json')));
    expect(parsed.defaultOutput).toMatchObject({ name: 'Acer PE320QK', transport: 'hdmi', headphones: false, speaker: false, defaultOutput: true });
    expect(parsed.defaultInput).toMatchObject({ name: 'MacBook Pro麦克风', transport: 'builtin' });
    const flags = Object.fromEntries(parsed.devices.map((device) => [device.name, [device.transport, device.headphones, device.speaker]]));
    expect(flags).toEqual({
      'Acer PE320QK': ['hdmi', false, false],
      'MacBook Pro麦克风': ['builtin', false, false],
      'MacBook Pro扬声器': ['builtin', false, true],
      'Shui的AirPods Pro': ['bluetooth', true, false],
      'JBL Flip 6': ['bluetooth', false, false],
      '小米蓝牙音箱': ['bluetooth', false, true],
      '客厅': ['airplay', false, false],
    });
  });

  it('结构不认识就抛错；空分组 / 非对象条目容忍', () => {
    expect(() => parseSystemProfilerAudio({})).toThrow(/SPAudioDataType/);
    expect(() => parseSystemProfilerAudio(null)).toThrow();
    expect(parseSystemProfilerAudio({ SPAudioDataType: [{}, { _items: [null, 3, { _name: '  ' }] }] })).toEqual({ defaultInput: null, defaultOutput: null, devices: [] });
  });

  it('连接方式归一与耳机特征词（多语言）', () => {
    expect(normalizeTransport('coreaudio_device_type_builtin')).toBe('builtin');
    expect(normalizeTransport('coreaudio_device_type_bluetoothle')).toBe('bluetooth');
    expect(normalizeTransport('coreaudio_device_type_displayport')).toBe('displayport');
    expect(normalizeTransport('coreaudio_device_type_airplay')).toBe('airplay');
    expect(normalizeTransport('coreaudio_device_type_aggregate')).toBe('aggregate');
    expect(normalizeTransport('weird')).toBe('other');
    expect(normalizeTransport(undefined)).toBe('other');
    for (const name of ['外置耳机', 'External Headphones', '耳機', 'ヘッドフォン', '헤드폰', 'Casque externe', 'Внешние наушники', 'Kopfhörer',
      "Shui's AirPods Pro", 'AirPods Max', 'Galaxy Buds2 Pro', 'Pixel Buds Pro', 'Sony WH-1000XM5', 'WF-1000XM4', 'Bose QC35 II', 'Bose QuietComfort Ultra', 'Beats Studio Pro', 'Powerbeats Pro', '漫步者耳麦']) {
      expect(looksLikeHeadphones(name), name).toBe(true);
    }
    for (const name of ['MacBook Pro扬声器', 'MacBook Pro Speakers', 'Acer PE320QK', 'Beats Pill', 'JBL Flip 6', 'Rosebuds', undefined]) {
      expect(looksLikeHeadphones(name), String(name)).toBe(false);
    }
    for (const name of ['MacBook Pro扬声器', 'MacBook Pro Speakers', '小米蓝牙音箱', '漫步者音响', 'Bose Smart Soundbar', 'HomePod mini', 'Beats Pill', 'スピーカー', '스피커', 'Haut-parleurs', 'Enceinte JBL', 'Колонка', 'Lautsprecher', 'Altavoz']) {
      expect(looksLikeSpeaker(name), name).toBe(true);
    }
    for (const name of ['JBL Flip 6', "Shui's AirPods Pro", 'Acer PE320QK', 'USB Audio Device', undefined]) {
      expect(looksLikeSpeaker(name), String(name)).toBe(false);
    }
  });
});

function service(options: { platform?: string; output?: () => string; clock?: { now: number } } = {}) {
  const calls = { count: 0 };
  const clock = options.clock ?? { now: 1_000_000 };
  const instance = new SystemAudioDevicesService({
    platform: options.platform ?? 'darwin',
    now: () => clock.now,
    probe: async () => {
      calls.count += 1;
      return (options.output ?? (() => fixture('audio-builtin-zh.json')))();
    },
  });
  return { instance, calls, clock };
}

describe('SystemAudioDevicesService', () => {
  it('非 macOS：supported=false（unsupported-platform），不跑命令', async () => {
    const { instance, calls } = service({ platform: 'linux' });
    const result = await instance.get();
    expect(result).toMatchObject({ supported: false, platform: 'linux', reason: 'unsupported-platform' });
    expect(calls.count).toBe(0);
  });

  it('命令失败 / 输出不是 JSON → probe-failed + 错误摘要', async () => {
    const failing = service({
      output: () => {
        throw new Error('spawn /usr/sbin/system_profiler ENOENT');
      },
    });
    expect(await failing.instance.get()).toMatchObject({ supported: false, reason: 'probe-failed', error: 'spawn /usr/sbin/system_profiler ENOENT' });
    const garbage = service({ output: () => 'not json' });
    const result = await garbage.instance.get();
    expect(result.supported).toBe(false);
    expect(result.supported === false && result.reason).toBe('probe-failed');
  });

  it('缓存：有效期内不重跑；refresh=1 跳过缓存但受最小间隔限制；并发请求合并成一次', async () => {
    const { instance, calls, clock } = service();
    const [a, b] = await Promise.all([instance.get(), instance.get()]);
    expect(calls.count).toBe(1);
    expect(a).toBe(b);
    clock.now += AUDIO_DEVICES_CACHE_MS - 1;
    await instance.get();
    expect(calls.count).toBe(1);
    clock.now += 1;
    await instance.get();
    expect(calls.count).toBe(2);
    await instance.get({ refresh: true });
    expect(calls.count).toBe(2); // 刚跑过，最小间隔内仍回缓存
    clock.now += AUDIO_DEVICES_MIN_REFRESH_MS;
    await instance.get({ refresh: true });
    expect(calls.count).toBe(3);
  });
});

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(instance: SystemAudioDevicesService): Promise<string> {
  const app = express();
  app.use('/api/v1', createApiRouter({ systemAudio: instance }));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

describe('GET /system/audio-devices', () => {
  it('不依赖 core：回 ApiResponse 壳，data 带默认输入 / 输出；refresh=1 透传', async () => {
    const { instance, calls, clock } = service();
    const base = await listen(instance);
    const res = await fetch(`${base}/system/audio-devices`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; data: SystemAudioDevicesResult };
    expect(body.code).toBe(0);
    expect(body.data.supported).toBe(true);
    if (body.data.supported) {
      expect(body.data.defaultInput?.name).toBe('MacBook Pro麦克风');
      expect(body.data.defaultOutput?.name).toBe('MacBook Pro扬声器');
    }
    clock.now += AUDIO_DEVICES_MIN_REFRESH_MS;
    await fetch(`${base}/system/audio-devices?refresh=1`);
    expect(calls.count).toBe(2);
  });

  it('非 macOS 也回 200（supported=false），前端据此只显示浏览器侧信息', async () => {
    const base = await listen(service({ platform: 'win32' }).instance);
    const body = (await (await fetch(`${base}/system/audio-devices`)).json()) as { code: number; data: SystemAudioDevicesResult };
    expect(body).toMatchObject({ code: 0, data: { supported: false, platform: 'win32', reason: 'unsupported-platform' } });
  });
});
