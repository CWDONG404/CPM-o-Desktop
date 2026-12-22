/**
 * 会话启动时麦克风权限被拒（store/interactionSession.connect × utils/micMedia）：
 * 以前只写一行 state.error = '打不开麦克风：<英文 DOMException>' 纯文字；现在按机器码记 micTrouble（弹常驻指路、给按钮），
 * error 行也换成词表里按类取的一行（不再甩英文原文）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  failNext: null as null | { name: string; message: string },
}));

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    sinkSelectionSupported: () => false,
    createMicCapture: async () => {
      if (fake.failNext !== null) {
        const error = Object.assign(new Error(fake.failNext.message), { name: fake.failNext.name });
        fake.failNext = null;
        throw error;
      }
      return { label: 'mic', readLevel: () => 0, close() {}, pause() {}, resume() {} };
    },
    PcmPlayer: class {
      enqueue(): void {}
      clear(): boolean { return false; }
      outputLevel(): number { return 0; }
      isPlaying(): boolean { return false; }
      close(): void {}
      async setSinkId(): Promise<void> {}
    },
  };
});

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 1;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.onclose?.(); }
}

let store: typeof import('../src/store/interactionSession')['useInteractionSessionStore'];

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) },
    addEventListener: () => undefined, removeEventListener: () => undefined,
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('navigator', {
    language: 'zh-CN', languages: ['zh-CN'],
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [], getVideoTracks: () => [] }),
      enumerateDevices: async () => [],
      addEventListener: () => undefined,
    },
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) }));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
  const { useLocaleStore } = await import('../src/i18n/locale');
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
});

afterAll(() => { vi.unstubAllGlobals(); });

describe('connect：麦克风权限被拒写下 micTrouble', () => {
  it('NotAllowedError → micTrouble.code = mic-denied，error 是本地化的一行而不是英文 DOMException 原文', async () => {
    fake.failNext = { name: 'NotAllowedError', message: 'Permission denied' };
    await store.getState().connect({ muteOnConnect: false, video: false });
    expect(store.getState().micTrouble?.code).toBe('mic-denied');
    const error = store.getState().error ?? '';
    expect(error).not.toContain('Permission denied');
    expect(error).toContain('没有麦克风权限');
    expect(store.getState().status).not.toBe('connected');
    store.getState().disconnect();
  });

  it('其它类别各成码；用户关掉通知清空', async () => {
    for (const [name, code] of [['NotFoundError', 'mic-missing'], ['NotReadableError', 'mic-busy'], ['WeirdError', 'mic-failed']] as const) {
      fake.failNext = { name, message: name };
      await store.getState().connect({ muteOnConnect: false, video: false });
      expect(store.getState().micTrouble?.code, name).toBe(code);
      store.getState().disconnect();
    }
    store.getState().dismissMicTrouble();
    expect(store.getState().micTrouble).toBeNull();
  });

  it('同一种失败再来一次 seq 前移；成功打开后清空', async () => {
    fake.failNext = { name: 'NotAllowedError', message: 'x' };
    await store.getState().connect({ muteOnConnect: false, video: false });
    const first = store.getState().micTrouble?.seq ?? 0;
    store.getState().disconnect();
    fake.failNext = { name: 'NotAllowedError', message: 'x' };
    await store.getState().connect({ muteOnConnect: false, video: false });
    expect(store.getState().micTrouble).toEqual({ code: 'mic-denied', seq: first + 1 });
    store.getState().disconnect();
    await store.getState().connect({ muteOnConnect: false, video: false });
    FakeSocket.last?.onopen?.();
    expect(store.getState().micTrouble).toBeNull();
    store.getState().disconnect();
  });
});
