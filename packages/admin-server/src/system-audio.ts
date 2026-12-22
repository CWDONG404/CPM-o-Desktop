/**
 * 系统音频设备（只读）：GET /system/audio-devices。
 * macOS 上跑 `system_profiler SPAudioDataType -json`，取默认输入 / 输出设备的名字与连接方式（内置 / 蓝牙 / USB / HDMI…），
 * 前端「音频设备」面板据此显示「当前输入 / 当前输出」并判定外放回声风险（每台设备带 headphones / speaker 两个名字特征，
 * 判定规则在 admin-web store/audioEcho.ts）；其它平台回 supported=false（unsupported-platform）。
 * - 结果缓存 AUDIO_DEVICES_CACHE_MS；同一时刻的多个请求合并成一次子进程；
 * - `?refresh=1`（前端收到 devicechange 时带）跳过缓存，但两次真跑之间至少隔 AUDIO_DEVICES_MIN_REFRESH_MS；
 * - 命令失败 / 输出解析不了 → supported=false（probe-failed + error 摘要），不回 500：面板照样能用，只是不显示系统设备。
 */
import { execFile } from 'node:child_process';
import type { Router } from 'express';
import { ok, type SystemAudioDevice, type SystemAudioDevicesResult, type SystemAudioTransport } from '@cpmo/protocol';

/** 缓存时长（插拔耳机后前端会带 refresh=1 重取，平时几秒内的重复请求直接回缓存）。 */
export const AUDIO_DEVICES_CACHE_MS = 5_000;
/** refresh=1 时两次真跑命令的最小间隔。 */
export const AUDIO_DEVICES_MIN_REFRESH_MS = 1_000;
/** 子进程超时（本机实测约 0.2s；卡住时别把请求挂太久）。 */
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_MAX_BUFFER = 4 * 1024 * 1024;
/** 绝对路径：桌面 sidecar 的 PATH 可能很短。 */
const SYSTEM_PROFILER = '/usr/sbin/system_profiler';
/** spaudio_yes = 是默认设备；spaudio_default = 数据源是缺省（不是具体名字）。 */
const SP_YES = 'spaudio_yes';
const SP_DEFAULT = 'spaudio_default';
const TRANSPORT_PREFIX = 'coreaudio_device_type_';

const TRANSPORTS: Readonly<Record<string, SystemAudioTransport>> = {
  builtin: 'builtin',
  bluetooth: 'bluetooth',
  bluetoothle: 'bluetooth',
  usb: 'usb',
  hdmi: 'hdmi',
  displayport: 'displayport',
  airplay: 'airplay',
  thunderbolt: 'thunderbolt',
  pci: 'pci',
  firewire: 'firewire',
  virtual: 'virtual',
  aggregate: 'aggregate',
};

/**
 * 耳机特征词（设备名随系统语言本地化，几种常见语言都认；内置耳机孔：Apple 芯片叫「外置耳机」，Intel 机型是数据源「耳机」）。
 * 另认几条名字里不带「耳机」的常见耳机：AirPods / EarPods、Galaxy / Pixel / Studio Buds、索尼 WH- / WF-、Bose QuietComfort / QC35、
 * Beats Solo / Studio / Fit / Flex / Powerbeats（Beats Pill 是音箱，不在内）。
 */
const HEADPHONE_PATTERN =
  /headphone|headset|earphone|earbud|airpods|earpods|\bbuds|(in|over|on)[- ]ear\b|\bw[hf]-[a-z0-9]|quietcomfort|\bqc ?\d{2}\b|powerbeats|beats (solo|studio|fit|flex)|耳机|耳機|耳麦|耳塞|ヘッドフォン|ヘッドホン|ヘッドセット|イヤホン|헤드폰|헤드셋|이어폰|casque|écouteur|oreillette|наушник|гарнитур|kopfhörer|auricular|audífono|cuffie|auricolar/i;
/** 音箱特征词（蓝牙 / USB 设备靠它判外放；内置扬声器的名字本身也会命中，无妨）。 */
const SPEAKER_PATTERN =
  /speaker|soundbar|sound bar|boombox|subwoofer|homepod|beats pill|音箱|音响|音響|扬声器|揚聲器|喇叭|スピーカー|스피커|haut-parleur|enceinte|динамик|колонк|lautsprecher|altavo|parlante|bocina|altoparlant/i;

/** coreaudio_device_transport → 归一的连接方式（认不出的记 other）。 */
export function normalizeTransport(raw: unknown): SystemAudioTransport {
  if (typeof raw !== 'string') return 'other';
  const key = raw.startsWith(TRANSPORT_PREFIX) ? raw.slice(TRANSPORT_PREFIX.length) : raw;
  return TRANSPORTS[key.toLowerCase()] ?? 'other';
}

/** 名字或数据源里有耳机特征词。 */
export function looksLikeHeadphones(...names: ReadonlyArray<string | undefined>): boolean {
  return names.some((name) => name !== undefined && HEADPHONE_PATTERN.test(name));
}

/** 名字或数据源里有音箱特征词。 */
export function looksLikeSpeaker(...names: ReadonlyArray<string | undefined>): boolean {
  return names.some((name) => name !== undefined && SPEAKER_PATTERN.test(name));
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function count(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toDevice(item: Record<string, unknown>): SystemAudioDevice | undefined {
  const name = text(item._name);
  if (name === undefined) return undefined;
  const transportRaw = text(item.coreaudio_device_transport);
  const manufacturer = text(item.coreaudio_device_manufacturer);
  const inputSource = text(item.coreaudio_input_source);
  const outputSource = text(item.coreaudio_output_source);
  const defaultInput = item.coreaudio_default_audio_input_device === SP_YES;
  const defaultOutput = item.coreaudio_default_audio_output_device === SP_YES;
  const inputChannels = count(item.coreaudio_device_input);
  const outputChannels = count(item.coreaudio_device_output);
  // 数据源：输出设备看输出数据源，纯输入设备看输入数据源；spaudio_default 不是名字
  const rawSource = outputChannels > 0 || defaultOutput ? (outputSource ?? inputSource) : (inputSource ?? outputSource);
  const source = rawSource !== undefined && rawSource !== SP_DEFAULT ? rawSource : undefined;
  return {
    name,
    transport: normalizeTransport(transportRaw),
    ...(transportRaw !== undefined ? { transportRaw } : {}),
    ...(manufacturer !== undefined ? { manufacturer } : {}),
    inputChannels,
    outputChannels,
    ...(source !== undefined ? { source } : {}),
    defaultInput,
    defaultOutput,
    headphones: looksLikeHeadphones(name, source),
    speaker: looksLikeSpeaker(name, source),
  };
}

/** 解析 system_profiler SPAudioDataType -json 的输出（结构不认识就抛错，由调用方折叠成 probe-failed）。 */
export function parseSystemProfilerAudio(json: unknown): { defaultInput: SystemAudioDevice | null; defaultOutput: SystemAudioDevice | null; devices: SystemAudioDevice[] } {
  const groups = (json as { SPAudioDataType?: unknown } | null)?.SPAudioDataType;
  if (!Array.isArray(groups)) throw new Error('输出里没有 SPAudioDataType');
  const devices: SystemAudioDevice[] = [];
  for (const group of groups) {
    const items = (group as { _items?: unknown } | null)?._items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const device = toDevice(item as Record<string, unknown>);
      if (device !== undefined) devices.push(device);
    }
  }
  return {
    defaultInput: devices.find((device) => device.defaultInput) ?? null,
    defaultOutput: devices.find((device) => device.defaultOutput) ?? null,
    devices,
  };
}

/** 跑一次探测，回 system_profiler 的标准输出（JSON 文本）。 */
export type AudioDeviceProbe = () => Promise<string>;

export function runSystemProfiler(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(SYSTEM_PROFILER, ['SPAudioDataType', '-json'], { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(String(stdout));
    });
  });
}

export interface SystemAudioServiceOptions {
  platform?: string;
  probe?: AudioDeviceProbe;
  now?: () => number;
  cacheMs?: number;
  minRefreshMs?: number;
}

/** 系统音频设备读取（缓存 + 并发合并 + 刷新限频）。 */
export class SystemAudioDevicesService {
  private readonly platform: string;
  private readonly probe: AudioDeviceProbe;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly minRefreshMs: number;
  private cached: { at: number; value: SystemAudioDevicesResult } | undefined;
  private inflight: Promise<SystemAudioDevicesResult> | undefined;

  constructor(options: SystemAudioServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.probe = options.probe ?? runSystemProfiler;
    this.now = options.now ?? Date.now;
    this.cacheMs = options.cacheMs ?? AUDIO_DEVICES_CACHE_MS;
    this.minRefreshMs = options.minRefreshMs ?? AUDIO_DEVICES_MIN_REFRESH_MS;
  }

  async get(options: { refresh?: boolean } = {}): Promise<SystemAudioDevicesResult> {
    if (this.platform !== 'darwin') {
      return { supported: false, platform: this.platform, reason: 'unsupported-platform', fetchedAt: this.now() };
    }
    if (this.inflight !== undefined) return this.inflight;
    const cached = this.cached;
    if (cached !== undefined) {
      const age = this.now() - cached.at;
      if (age < (options.refresh === true ? this.minRefreshMs : this.cacheMs)) return cached.value;
    }
    const run = this.read().finally(() => {
      this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  private async read(): Promise<SystemAudioDevicesResult> {
    let value: SystemAudioDevicesResult;
    try {
      const parsed = parseSystemProfilerAudio(JSON.parse(await this.probe()) as unknown);
      value = { supported: true, platform: this.platform, ...parsed, fetchedAt: this.now() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      value = { supported: false, platform: this.platform, reason: 'probe-failed', error: message.slice(0, 200), fetchedAt: this.now() };
    }
    this.cached = { at: this.now(), value };
    return value;
  }
}

/** GET /system/audio-devices（`?refresh=1` 跳过缓存）。 */
export function registerSystemAudioRoutes(router: Router, service: SystemAudioDevicesService = new SystemAudioDevicesService()): void {
  router.get('/system/audio-devices', (req, res) => {
    void service.get({ refresh: req.query.refresh === '1' }).then((result) => res.json(ok(result)));
  });
}
