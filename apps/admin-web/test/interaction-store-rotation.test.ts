/**
 * 交互会话 store 接线（会话切换与记忆延续线）：用假 WebSocket 把 session.rotation 帧喂进真 store，验证
 * - 每帧整体替换 rotation 最近态（可选字段只在帧里有时才带）；idle 帧（只带占用率）也落 state 供用量条；
 * - switched 帧弹成功 toast「已延续记忆（第 N 段）」，failed 帧弹错误 toast（「切换失败，请重新连接」+ 原因）；
 *   其余阶段（armed / compressing / ready / cutting）不弹；
 * - 会话断开（teardown）后遮罩标记一定落 false（cutting 期间掉线不能把遮罩留在页上），其余信息保留；
 * - connect 换新会话时 rotation 清空（emptyView）；
 * - 回灌重建：台账里最后一条 session.rotation 帧 → 视图（blocking 一律 false），没有该帧 → null。
 * 纯 Node：window / WebSocket / fetch 用桩，utils/audio 整体替换，antd message 替换成计数桩（其余 antd 导出保持原样）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WireEventRecord } from '@cpmo/protocol';
import { rebuildRotation, rotationIsMediaSwitch, rotationMediaSwitchPending, rotationPercent, rotationShowsHint, rotationToastKind, rotationViewOf } from '../src/store/rotation';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

const toasts = vi.hoisted(() => ({ success: [] as string[], error: [] as string[], info: [] as string[] }));

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    message: {
      ...actual.message,
      success: (content: string) => void toasts.success.push(content),
      error: (content: string) => void toasts.error.push(content),
      info: (content: string) => void toasts.info.push(content),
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
  sent: Array<{ type: string }> = [];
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
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;

/** toast 文案按测试进程当前界面语言取（Node 里由系统语言决定，zh-CN / en 都可能）：断言走同一份文案包，不写死中文。 */
function toastWords() {
  return getMessages(useLocaleStore.getState().locale).rotation.toast;
}

function push(frame: Record<string, unknown>): void {
  FakeSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
}

async function connect(): Promise<void> {
  await store.getState().connect({ muteOnConnect: false, video: false });
  FakeSocket.last?.onopen?.();
}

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
  await connect();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('session.rotation 帧 → store.rotation + toast', () => {
  it('初始为 null；idle 帧（只带占用率）落 state 供用量条，不弹 toast', () => {
    expect(store.getState().status).toBe('connected');
    expect(store.getState().rotation).toBeNull();
    push({ type: 'session.rotation', phase: 'idle', generation: 1, ratio: 0.42, blocking: false, ts: 1_000 });
    expect(store.getState().rotation).toEqual({ phase: 'idle', generation: 1, ratio: 0.42, blocking: false, ts: 1_000 });
    expect(toasts.success).toEqual([]);
    expect(toasts.error).toEqual([]);
  });

  it('armed / compressing / ready / cutting 整帧替换、不弹 toast；cutting 带 blocking', () => {
    push({ type: 'session.rotation', phase: 'armed', generation: 1, ratio: 0.81, blocking: false, trigger: 'ratio', strategy: 'text', ts: 2_000 });
    expect(store.getState().rotation).toMatchObject({ phase: 'armed', trigger: 'ratio', strategy: 'text' });
    push({ type: 'session.rotation', phase: 'compressing', generation: 1, ratio: 0.82, blocking: false, trigger: 'ratio', strategy: 'text', ts: 3_000 });
    expect(rotationShowsHint(store.getState().rotation)).toBe(true);
    push({ type: 'session.rotation', phase: 'ready', generation: 1, ratio: 0.83, blocking: false, trigger: 'ratio', strategy: 'text', ts: 4_000 });
    expect(rotationShowsHint(store.getState().rotation)).toBe(true);
    push({ type: 'session.rotation', phase: 'cutting', generation: 1, ratio: 0.84, blocking: true, trigger: 'ratio', strategy: 'text', ts: 5_000 });
    expect(store.getState().rotation).toMatchObject({ phase: 'cutting', blocking: true });
    expect(rotationShowsHint(store.getState().rotation)).toBe(false);
    expect(toasts.success).toEqual([]);
    expect(toasts.error).toEqual([]);
  });

  it('switched 帧：代次 +1、遮罩解除、弹「已延续记忆（第 2 段）」', () => {
    push({ type: 'session.rotation', phase: 'switched', generation: 2, ratio: 0.05, blocking: false, trigger: 'ratio', strategy: 'text', memoryChars: 512, deltaChars: 300, latencyMs: 1_800, ts: 6_000 });
    expect(store.getState().rotation).toEqual({
      phase: 'switched',
      generation: 2,
      ratio: 0.05,
      blocking: false,
      trigger: 'ratio',
      strategy: 'text',
      memoryChars: 512,
      deltaChars: 300,
      latencyMs: 1_800,
      ts: 6_000,
    });
    expect(toasts.success).toEqual([toastWords().switched(2)]);
    expect(toastWords().switched(2)).toContain('2');
    expect(toasts.error).toEqual([]);
  });

  it('failed 帧：如实报错（修法 + 原因），不装成功', () => {
    push({ type: 'session.rotation', phase: 'failed', generation: 2, ratio: 0.93, blocking: false, trigger: 'force', strategy: 'recent', error: '新连接 10 秒内没有就绪', latencyMs: 10_000, ts: 7_000 });
    expect(store.getState().rotation).toMatchObject({ phase: 'failed', error: '新连接 10 秒内没有就绪', trigger: 'force', strategy: 'recent' });
    expect(toasts.error).toEqual([toastWords().failed('新连接 10 秒内没有就绪')]);
    expect(toasts.error[0]).toContain('新连接 10 秒内没有就绪');
    expect(toasts.success).toHaveLength(1);
  });

  it('会话断开后遮罩标记落 false、其余保留；重新 connect 清空', async () => {
    push({ type: 'session.rotation', phase: 'cutting', generation: 2, ratio: 0.9, blocking: true, trigger: 'ratio', strategy: 'text', ts: 8_000 });
    expect(store.getState().rotation?.blocking).toBe(true);
    FakeSocket.last?.close();
    expect(store.getState().status).toBe('idle');
    expect(store.getState().rotation).toMatchObject({ phase: 'cutting', generation: 2, blocking: false });
    await connect();
    expect(store.getState().rotation).toBeNull();
  });
});

describe('中途启用视频（switchToVideo 上行 + trigger=media 的切换帧）', () => {
  it('switchToVideo：纯音频会话发 control media.video.on，连接不断、状态不变；视频会话不发', () => {
    const socket = FakeSocket.last!;
    push({ type: 'session.state', active: true, muted: false, sessionId: 'sess_v', mediaMode: 'audio', fcEnabled: true, startedAt: 1 });
    const before = socket.sent.length;
    store.getState().switchToVideo();
    expect(socket.sent.slice(before)).toEqual([{ type: 'control', action: 'media.video.on' }]);
    expect(store.getState().status).toBe('connected');
    expect(socket.readyState).toBe(FakeSocket.OPEN);
    expect(store.getState().session?.sessionId).toBe('sess_v');
    push({ type: 'session.state', active: true, muted: false, sessionId: 'sess_v', mediaMode: 'video', fcEnabled: true, startedAt: 1 });
    store.getState().switchToVideo();
    expect(socket.sent.length).toBe(before + 1);
  });

  it('media 切换帧：进行中 rotationMediaSwitchPending 为真；switched 弹「已切换到视频会话」、failed 弹「没能切换到视频会话」（不是「请重新连接」）；mediaMode 落视图', () => {
    const successBefore = toasts.success.length;
    const errorBefore = toasts.error.length;
    push({ type: 'session.rotation', phase: 'compressing', generation: 1, ratio: 0.3, blocking: false, trigger: 'media', strategy: 'recent', mediaMode: 'video', ts: 9_000 });
    expect(rotationIsMediaSwitch(store.getState().rotation)).toBe(true);
    expect(rotationMediaSwitchPending(store.getState().rotation)).toBe(true);
    expect(rotationShowsHint(store.getState().rotation)).toBe(true);
    push({ type: 'session.rotation', phase: 'cutting', generation: 1, ratio: 0.3, blocking: true, trigger: 'media', strategy: 'recent', mediaMode: 'video', ts: 9_100 });
    expect(store.getState().rotation).toMatchObject({ phase: 'cutting', blocking: true, trigger: 'media', mediaMode: 'video' });
    expect(rotationMediaSwitchPending(store.getState().rotation)).toBe(true);
    push({ type: 'session.rotation', phase: 'switched', generation: 2, ratio: 0.02, blocking: false, trigger: 'media', strategy: 'recent', mediaMode: 'video', memoryChars: 80, deltaChars: 120, latencyMs: 1_300, ts: 9_200 });
    expect(rotationMediaSwitchPending(store.getState().rotation)).toBe(false);
    expect(store.getState().rotation).toMatchObject({ phase: 'switched', generation: 2, mediaMode: 'video' });
    expect(toasts.success.slice(successBefore)).toEqual([toastWords().mediaSwitched(2)]);
    expect(toastWords().mediaSwitched(2)).not.toBe(toastWords().switched(2));
    push({ type: 'session.rotation', phase: 'failed', generation: 2, ratio: 0, blocking: false, trigger: 'media', mediaMode: 'video', error: '本会话已经是视频会话', ts: 9_300 });
    expect(toasts.error.slice(errorBefore)).toEqual([toastWords().mediaFailed('本会话已经是视频会话')]);
    expect(toasts.error.at(-1)).toContain('本会话已经是视频会话');
    expect(toastWords().mediaFailed('x')).not.toBe(toastWords().failed('x'));
    expect(toasts.success).toHaveLength(successBefore + 1);
  });
});

describe('store/rotation 纯函数', () => {
  it('mediaMode 随帧 / 回灌保留；rotationMediaSwitchPending 只认 media 触发的进行中阶段', () => {
    const view = rotationViewOf({ type: 'session.rotation', phase: 'ready', generation: 1, ratio: 0.2, blocking: false, trigger: 'media', mediaMode: 'video', ts: 1 });
    expect(view).toEqual({ phase: 'ready', generation: 1, ratio: 0.2, blocking: false, trigger: 'media', mediaMode: 'video', ts: 1 });
    expect(rotationMediaSwitchPending(view)).toBe(true);
    expect(rotationMediaSwitchPending({ ...view, trigger: 'ratio' })).toBe(false);
    expect(rotationMediaSwitchPending({ ...view, phase: 'switched' })).toBe(false);
    expect(rotationMediaSwitchPending(null)).toBe(false);
    expect(rotationIsMediaSwitch(null)).toBe(false);
    const record: WireEventRecord = {
      sessionId: 'interaction-1',
      generation: 1,
      ordinal: 1,
      direction: 'down',
      eventType: 'session.rotation',
      eventJson: JSON.stringify({ type: 'session.rotation', phase: 'switched', generation: 2, ratio: 0.1, blocking: false, trigger: 'media', strategy: 'recent', mediaMode: 'video', ts: 10 }),
      sizeBytes: 10,
      createdAt: 10,
    };
    expect(rebuildRotation([record])).toEqual({ phase: 'switched', generation: 2, ratio: 0.1, blocking: false, trigger: 'media', strategy: 'recent', mediaMode: 'video', ts: 10 });
  });

  it('rotationViewOf 只带帧里有的可选字段；toast 只认 switched / failed；百分比取整封顶', () => {
    const view = rotationViewOf({ type: 'session.rotation', phase: 'idle', generation: 1, ratio: 0.333, blocking: false, ts: 1 });
    expect(Object.keys(view).sort()).toEqual(['blocking', 'generation', 'phase', 'ratio', 'ts']);
    expect(rotationToastKind(view)).toBeNull();
    expect(rotationToastKind({ ...view, phase: 'switched' })).toBe('switched');
    expect(rotationToastKind({ ...view, phase: 'failed' })).toBe('failed');
    expect(rotationPercent(0.333)).toBe(33);
    expect(rotationPercent(1.2)).toBe(120);
    expect(rotationPercent(Number.NaN)).toBe(0);
    expect(rotationPercent(-1)).toBe(0);
    expect(rotationPercent(99)).toBe(999);
  });

  it('rebuildRotation：取 ts 最新一帧、blocking 一律 false、脏行与非 rotation 帧跳过、没有帧回 null', () => {
    const row = (ordinal: number, createdAt: number, eventJson: string): WireEventRecord => ({
      sessionId: 'interaction-1',
      generation: 1,
      ordinal,
      direction: 'down',
      eventType: 'session.rotation',
      eventJson,
      sizeBytes: eventJson.length,
      createdAt,
    });
    expect(rebuildRotation([])).toBeNull();
    expect(rebuildRotation([row(1, 10, '{"type":"unit.tick","unitIndex":1}'), row(2, 11, 'not json')])).toBeNull();
    const view = rebuildRotation([
      row(1, 10, JSON.stringify({ type: 'session.rotation', phase: 'compressing', generation: 1, ratio: 0.8, blocking: false, ts: 10 })),
      row(3, 30, JSON.stringify({ type: 'session.rotation', phase: 'cutting', generation: 1, ratio: 0.85, blocking: true, trigger: 'ratio', strategy: 'text', ts: 30 })),
      row(2, 20, JSON.stringify({ type: 'session.rotation', phase: 'ready', generation: 1, ratio: 0.82, blocking: false, ts: 20 })),
      row(4, 40, JSON.stringify({ type: 'session.rotation', phase: 'bogus', generation: 1, ratio: 0.1, blocking: false, ts: 40 })),
    ]);
    expect(view).toEqual({ phase: 'cutting', generation: 1, ratio: 0.85, blocking: false, trigger: 'ratio', strategy: 'text', ts: 30 });
  });
});
