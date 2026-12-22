/**
 * 交互会话 store 接线（音色核对）：用假 WebSocket 把 session.state 帧喂进真 store，验证
 * - voice.check 从缺省 / ok 变成 replaced / unreported 时弹一次 warning toast（约 8 秒），文案与 store/sessionVoice 一致；
 * - 同一场会话同一种结果不重复弹；换结果再弹一次；ok / 没有 voice 不弹；
 * - store.session 留着最近一帧（对话页提示读它）。
 * 纯 Node：window / WebSocket / fetch 用桩，utils/audio 整体替换，antd message 替换成计数桩（同 interaction-store-rotation.test.ts）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

const toasts = vi.hoisted(() => ({ warning: [] as Array<{ text: string; duration: unknown }> }));

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    message: {
      ...actual.message,
      success: () => undefined,
      error: () => undefined,
      info: () => undefined,
      warning: (text: string, duration?: unknown) => void toasts.warning.push({ text, duration }),
    },
  };
});

vi.mock('../src/utils/audio', () => ({
  PLAYBACK_DEFAULT_SAMPLE_RATE: 24_000,
  MIC_CHUNK_SAMPLES: 2_048,
  MIC_TARGET_SAMPLE_RATE: 16_000,
  sinkSelectionSupported: () => false,
  base64ToInt16: () => new Int16Array(1),
  int16ToBase64: () => '',
  analyserLevel: () => 0,
  createMicCapture: async () => ({ readLevel: () => 0, close: () => undefined, label: '', deviceId: undefined }),
  startFrameCapture: () => () => undefined,
  prefersReducedMotion: () => false,
  PcmPlayer: class {
    enqueue(): void {}
    clear(): boolean {
      return false;
    }
    close(): void {}
    async setSinkId(): Promise<void> {}
  },
}));

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(): void {}
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;

function push(frame: Record<string, unknown>): void {
  FakeSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
}

const words = () => getMessages(useLocaleStore.getState().locale).voices;
const state = (voice?: Record<string, unknown>) => ({ type: 'session.state', active: true, sessionId: 'core-1', startedAt: 1_000, ...(voice !== undefined ? { voice } : {}) });

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', search: '' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) }));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
  await store.getState().connect({ muteOnConnect: false, video: false });
  FakeSocket.last?.onopen?.();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('session.state.voice.check → toast', () => {
  it('没有 voice / 还没回报 / ok：不弹', () => {
    push(state());
    push(state({ id: 'v_0123456789abcdef', name: '小王' }));
    push(state({ id: 'v_0123456789abcdef', name: '小王', check: 'ok' }));
    expect(toasts.warning).toEqual([]);
    expect(store.getState().session?.voice).toEqual({ id: 'v_0123456789abcdef', name: '小王', check: 'ok' });
  });

  it('变成 replaced：弹一次 warning（8 秒）；同场同结果不再弹', () => {
    const voice = { id: 'v_0123456789abcdef', name: '小王', check: 'replaced', actual: { id: 'builtin:ref_minicpm_signature_fix.wav', name: '默认 · 温柔女声', builtin: true } };
    push(state(voice));
    push(state(voice));
    expect(toasts.warning).toEqual([{ text: words().session.replaced('小王', words().names.presets['o5-signature']), duration: 8 }]);
    expect(store.getState().session?.voice?.check).toBe('replaced');
  });

  it('换成 unreported 再弹一次；回到 replaced 不重复', () => {
    push(state({ id: 'v_0123456789abcdef', name: '小王', check: 'unreported' }));
    push(state({ id: 'v_0123456789abcdef', name: '小王', check: 'replaced' }));
    expect(toasts.warning.map((toast) => toast.text)).toEqual([words().session.replaced('小王', words().names.presets['o5-signature']), words().session.unreported('小王')]);
  });
});
