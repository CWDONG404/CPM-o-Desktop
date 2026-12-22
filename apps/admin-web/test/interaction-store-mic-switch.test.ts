/**
 * 会话 store 的麦克风 / 输出设备（store/interactionSession.ts × utils/micUplink.ts）：真 store + 假 WebSocket + 假采集 + 假 mediaDevices，
 * 假时钟按 128ms 节拍推块，验证
 * - 记住的麦克风：开始会话时 getUserMedia 用 exact deviceId（经 createMicCapture 的 deviceId）；
 * - 会话中切换：重建采集管线、会话不断（没发 session.end、WS 没关），上行 audio.chunk 的 seq 连续、间隙是等长全零块，块数跟墙钟对得上；
 * - 切换失败：选择退回原样、旧设备照常发，给出错误提示；
 * - 设备拔掉（轨道结束 + devicechange）：回退系统默认并提示，选择保留；设备插回来自动切回；
 * - 输出设备：支持 setSinkId 时播放器跟着换。
 * 纯 Node：window / WebSocket / fetch / navigator 用桩，antd message 记成数组。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

interface FakeCapture {
  deviceId: string | undefined;
  label: string;
  closed: boolean;
  paused: boolean;
  setPaused(paused: boolean): void;
  onChunk(pcm16: Int16Array): void;
  onEnded?: () => void;
  readLevel(): number;
  close(): void;
}

const fake = vi.hoisted(() => ({
  captures: [] as FakeCapture[],
  failNext: null as null | { name: string; message: string },
  sinks: [] as string[],
  toasts: [] as Array<[string, string]>,
  devices: [] as Array<{ kind: string; deviceId: string; label: string; groupId: string }>,
  /** 跟随系统（不带 deviceId）时打开的那台设备的名字（模拟 macOS 换了默认输入）。 */
  defaultLabel: 'MacBook Pro麦克风',
  deviceChange: null as null | (() => void),
  videoTrack: { enabled: true, stop: () => {}, onended: null as null | (() => void) },
}));

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    sinkSelectionSupported: () => true,
    createMicCapture: async (onChunk: (pcm16: Int16Array) => void, options: { deviceId?: string; onEnded?: () => void } = {}) => {
      if (fake.failNext !== null) {
        const error = Object.assign(new Error(fake.failNext.message), { name: fake.failNext.name });
        fake.failNext = null;
        throw error;
      }
      const known = fake.devices.find((item) => item.kind === 'audioinput' && item.deviceId === options.deviceId);
      if (options.deviceId !== undefined && known === undefined) throw Object.assign(new Error('no such device'), { name: 'OverconstrainedError' });
      const capture: FakeCapture = {
        deviceId: options.deviceId ?? 'mic-builtin',
        label: known?.label ?? fake.defaultLabel,
        closed: false,
        paused: false,
        setPaused(paused) { capture.paused = paused; },
        onChunk,
        ...(options.onEnded !== undefined ? { onEnded: options.onEnded } : {}),
        readLevel: () => 0.3,
        close() {
          capture.closed = true;
        },
      };
      fake.captures.push(capture);
      return capture;
    },
    PcmPlayer: class {
      constructor(sinkId?: string) {
        if (sinkId !== undefined) fake.sinks.push(sinkId);
      }
      enqueue(): void {}
      clear(): boolean {
        return false;
      }
      // 电平轮询（本用例假时钟真跑 100ms 定时器）每拍读播放电平 / 是否在出声
      outputLevel(): number {
        return 0;
      }
      isPlaying(): boolean {
        return false;
      }
      close(): void {}
      async setSinkId(sinkId: string | undefined): Promise<void> {
        fake.sinks.push(sinkId ?? '');
      }
    },
  };
});

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  const record = (kind: string) => (text: unknown) => {
    fake.toasts.push([kind, String(text)]);
    return Promise.resolve(true);
  };
  return { ...actual, message: { warning: record('warning'), error: record('error'), success: record('success'), info: record('info') } };
});

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  sent: Array<{ type: string; seq?: number; pcm16?: string }> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { type: string });
  }
  close(): void {
    this.closed = true;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

const CHUNK = 2_048;
type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;

const live = (): FakeCapture => fake.captures.filter((capture) => !capture.closed).at(-1)!;
/** 当前采集推一块（首样本写标记，便于认出真块）。 */
function pushChunk(mark: number): void {
  const pcm = new Int16Array(CHUNK);
  pcm[0] = mark;
  live().onChunk(pcm);
}
/** 推进 ms，每 128ms 由当前采集推一块（设备丢了 / 正在打开时就不推）。 */
async function runClock(ms: number, mark: number, capturing = true): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 128) {
    await vi.advanceTimersByTimeAsync(128);
    if (capturing) pushChunk(mark);
  }
}
function chunks(): Array<{ seq: number; first: number }> {
  return (FakeSocket.last?.sent ?? [])
    .filter((frame) => frame.type === 'audio.chunk')
    .map((frame) => ({ seq: frame.seq ?? -1, first: new Int16Array(Uint8Array.from(atob(frame.pcm16 ?? ''), (c) => c.charCodeAt(0)).buffer)[0] ?? 0 }));
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  const storage = new Map<string, string>([['cpm-admin.audio-devices', JSON.stringify({ v: 1, input: { deviceId: 'mic-usb', label: 'USB Headset' } })]]);
  fake.devices = [
    { kind: 'audioinput', deviceId: 'mic-builtin', label: 'MacBook Pro麦克风', groupId: 'a' },
    { kind: 'audioinput', deviceId: 'mic-usb', label: 'USB Headset', groupId: 'b' },
    { kind: 'audiooutput', deviceId: 'spk-builtin', label: 'MacBook Pro扬声器', groupId: 'a' },
    { kind: 'audiooutput', deviceId: 'spk-usb', label: 'USB Headset', groupId: 'b' },
  ];
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('navigator', {
    language: 'zh-CN',
    languages: ['zh-CN'],
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [fake.videoTrack], getVideoTracks: () => [fake.videoTrack] }),
      enumerateDevices: async () => fake.devices.map((item) => ({ ...item, toJSON: () => item })),
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'devicechange') fake.deviceChange = listener;
      },
    },
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) }));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('会话中的麦克风设备', () => {
  it('记住的麦克风：开始会话时按 exact deviceId 打开', async () => {
    expect(store.getState().micDeviceId).toBe('mic-usb');
    await store.getState().connect({ muteOnConnect: false, video: false });
    FakeSocket.last?.onopen?.();
    expect(fake.captures.map((capture) => capture.deviceId)).toEqual(['mic-usb']);
    expect(store.getState().micActive).toEqual({ label: 'USB Headset', deviceId: 'mic-usb', chosen: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().micDevices.map((item) => item.deviceId)).toEqual(['mic-builtin', 'mic-usb']);
    await runClock(640, 1);
  });

  it('会话中切换：重建采集管线、会话不断，上行 seq 连续、间隙补等长全零块，块数跟墙钟对得上', async () => {
    const before = chunks().length;
    const switching = store.getState().setMicDevice('mic-builtin');
    await switching;
    expect(fake.captures.map((capture) => [capture.deviceId, capture.closed])).toEqual([
      ['mic-usb', true],
      ['mic-builtin', false],
    ]);
    expect(store.getState().micActive).toMatchObject({ deviceId: 'mic-builtin', chosen: true });
    // 新管线第一块要 300ms 才到：期间按节拍补零
    await vi.advanceTimersByTimeAsync(300);
    pushChunk(2);
    await runClock(512, 2);
    const all = chunks();
    expect(all.map((item) => item.seq)).toEqual(all.map((_, index) => index)); // seq 连续不跳
    const added = all.slice(before);
    expect(added.filter((item) => item.first === 0).length).toBeGreaterThanOrEqual(1);
    expect(added.filter((item) => item.first === 2)).toHaveLength(5);
    // 812ms 的墙钟 ≈ 6.3 块：补零 + 新设备的块合起来对得上（允许一块误差）
    expect(Math.abs(added.length - 812 / 128)).toBeLessThanOrEqual(1);
    expect(FakeSocket.last?.closed).toBe(false);
    expect(FakeSocket.last?.sent.some((frame) => frame.type === 'session.end')).toBe(false);
    expect(store.getState().status).toBe('connected');
    expect(JSON.parse(window.localStorage.getItem('cpm-admin.audio-devices') ?? '{}')).toMatchObject({ v: 1, input: { deviceId: 'mic-builtin', label: 'MacBook Pro麦克风' } });
  });

  it('切换失败（设备被占用）：选择退回原样、旧设备照常发，给出错误提示', async () => {
    fake.failNext = { name: 'NotReadableError', message: 'Device in use' };
    await store.getState().setMicDevice('mic-usb');
    expect(store.getState().micDeviceId).toBe('mic-builtin');
    expect(live().deviceId).toBe('mic-builtin');
    expect(fake.toasts.at(-1)?.[0]).toBe('error');
    expect(fake.toasts.at(-1)?.[1]).toContain('Device in use');
    const count = chunks().length;
    pushChunk(3);
    expect(chunks().length).toBe(count + 1);
  });

  it('选中的设备拔掉：补零不断流 → 回退系统默认并提示，选择保留；插回来自动切回', async () => {
    await store.getState().setMicDevice('mic-usb');
    await runClock(256, 4);
    // 拔掉 USB：轨道结束 + 设备列表里没了
    fake.devices = fake.devices.filter((item) => item.deviceId !== 'mic-usb' && item.deviceId !== 'spk-usb');
    const before = chunks().length;
    live().onEnded?.();
    expect(store.getState().micActive).toBeNull(); // 丢了的那一刻：没有输入，正发静音帧
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.captures.at(-1)?.deviceId).toBe('mic-builtin');
    expect(store.getState().micDeviceId).toBe('mic-usb');
    expect(store.getState().micFallbackLabel).toBe('USB Headset');
    expect(fake.toasts.at(-1)).toEqual(['warning', '麦克风「USB Headset」已断开，已切回系统默认（MacBook Pro麦克风），会话继续']);
    await vi.advanceTimersByTimeAsync(300);
    pushChunk(5);
    const added = chunks().slice(before);
    expect(added.filter((item) => item.first === 0).length).toBeGreaterThanOrEqual(2);
    expect(chunks().map((item) => item.seq)).toEqual(chunks().map((_, index) => index));

    // 插回来：devicechange → 切回所选设备
    fake.devices.push({ kind: 'audioinput', deviceId: 'mic-usb', label: 'USB Headset', groupId: 'b' });
    fake.deviceChange?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(live().deviceId).toBe('mic-usb');
    expect(store.getState().micFallbackLabel).toBeNull();
    expect(fake.toasts.at(-1)).toEqual(['success', '已切回麦克风「USB Headset」']);
    expect(store.getState().audioDeviceEpoch).toBe(1);
  });

  it('跟随系统：插上耳机（输入设备增加）→ 重开系统默认；实际设备变了才提示一句', async () => {
    await store.getState().setMicDevice(undefined);
    expect(live().deviceId).toBe('mic-builtin');
    const toastCount = fake.toasts.length;
    // 设备没增减：不动
    fake.deviceChange?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.toasts.length).toBe(toastCount);
    const opened = fake.captures.length;
    // 插上 AirPods：macOS 把默认输入换过去 → 重开默认设备、提示
    fake.defaultLabel = 'AirPods Pro';
    fake.devices.push({ kind: 'audioinput', deviceId: 'mic-airpods', label: 'AirPods Pro', groupId: 'c' });
    fake.deviceChange?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.captures.length).toBe(opened + 1);
    expect(store.getState().micActive).toMatchObject({ label: 'AirPods Pro', chosen: false });
    expect(fake.toasts.at(-1)).toEqual(['info', '麦克风已切换到「AirPods Pro」']);
    expect(store.getState().status).toBe('connected');
  });

  it('输出设备：支持 setSinkId 时播放跟着换，选回跟随系统即恢复默认', async () => {
    fake.sinks.length = 0;
    store.getState().setSpeakerDevice('spk-builtin');
    store.getState().setSpeakerDevice(undefined);
    expect(fake.sinks).toEqual(['spk-builtin', '']);
    expect(store.getState().speakerDeviceId).toBeUndefined();
  });

  it('切换时停止视频抓帧并禁用轨道，恢复后重新抓帧', async () => {
    // 抓帧跟着上行音频块走（utils/frameClock）：画布 / 离屏 <video> 用桩，帧内容就是一串固定的 base64
    vi.stubGlobal('document', {
      createElement: (tag: string) =>
        tag === 'canvas'
          ? { width: 0, height: 0, getContext: () => ({ drawImage: () => {}, fillRect: () => {} }), toDataURL: () => 'data:image/jpeg;base64,RlJBTUU=' }
          : { muted: false, playsInline: false, srcObject: null, videoWidth: 640, videoHeight: 480, play: async () => {} },
    });
    const sent = () => FakeSocket.last!.sent;
    const beforeLastChunk = () => sent()[sent().map((frame) => frame.type).lastIndexOf('audio.chunk') - 1];
    try {
      await store.getState().openCamera();
      pushChunk(7);
      expect(beforeLastChunk()?.type).toBe('video.frame'); // 来源一变下一块就补一帧
      FakeSocket.last!.onmessage?.({ data: JSON.stringify({ type: 'session.state', active: true, switching: true }) });
      expect(fake.videoTrack.enabled).toBe(false);
      const before = sent().length;
      pushChunk(8);
      pushChunk(9);
      expect(sent().length).toBe(before); // 切换中：画面和音频都不上行
      FakeSocket.last!.onmessage?.({ data: JSON.stringify({ type: 'session.state', active: true, switching: false }) });
      expect(fake.videoTrack.enabled).toBe(true);
      expect(sent().length).toBe(before);
      pushChunk(10);
      // 恢复：锁相时钟复位，下一块之前先补一帧，再发这块音频
      expect(sent().slice(before).map((frame) => frame.type)).toEqual(['video.frame', 'audio.chunk']);
      store.getState().closeVideo();
    } finally {
      vi.stubGlobal('document', undefined);
    }
  });

  it('切换时暂停采集和发送，恢复不补发十分钟空缺，保留静音选择和设备切换', async () => {
    const sessionState = (switching: boolean): void => FakeSocket.last?.onmessage?.({ data: JSON.stringify({
      type: 'session.state', active: true, switching, sessionId: 'switch-test', backendPhase: switching ? 'preparing' : 'ready',
    }) });
    store.getState().setMuted(true);
    sessionState(true);
    expect(live().paused).toBe(true);
    const before = FakeSocket.last!.sent.length;
    pushChunk(101);
    expect(store.getState().sendText('切换期间文字')).toBe(false);
    expect(store.getState().sendImage({ data: 'aW1hZ2U=', mimeType: 'image/jpeg' })).toBe(false);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(FakeSocket.last!.sent.length).toBe(before);
    expect(store.getState().micLevel).toBe(0);
    await store.getState().setMicDevice('mic-usb');
    expect(live().paused).toBe(true);
    pushChunk(102);
    sessionState(true); // retry state keeps capture paused
    expect(FakeSocket.last!.sent.length).toBe(before);
    sessionState(false);
    expect(live().paused).toBe(false);
    expect(store.getState().muted).toBe(true);
    expect(FakeSocket.last!.sent.length).toBe(before);
    pushChunk(103);
    expect(chunks().at(-1)?.first).toBe(0);
    store.getState().setMuted(false);
    pushChunk(104);
    expect(chunks().at(-1)?.first).toBe(104);
    expect(store.getState().sendText('恢复之后文字')).toBe(true);
    expect(chunks().map((item) => item.seq)).toEqual(chunks().map((_, index) => index));
    sessionState(true);
  });

  it('切换期间仍可结束会话：管线关掉、不再补零', async () => {
    store.getState().disconnect();
    expect(FakeSocket.last?.sent.at(-1)?.type).toBe('session.end');
    expect(fake.captures.every((capture) => capture.closed)).toBe(true);
    expect(store.getState().micActive).toBeNull();
    const count = FakeSocket.last?.sent.length ?? 0;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(FakeSocket.last?.sent.length).toBe(count);
  });
});
